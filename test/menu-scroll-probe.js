'use strict';

// Proves open dropdown menus close when the page/view scrolls, through the
// single document capture-phase passive scroll listener, while scrolls that
// originate inside the open menu keep it open:
//  - A track row's real [data-action="track-menu"] trigger opens a menu in
//    #menuRoot, and scrolling #view closes it.
//  - Re-opening a menu and scrolling inside .context-menu keeps it open.
//  - A shelf playlist card's context menu (a second openMenu kind) also
//    stays open on inside-menu scroll and closes on page scroll.
// /api/artist, cover/image and auxiliary calls are stubbed; no real network
// dependence, writes or audio. Uses a throwaway profile and APPDATA.
// Run from desktop-app/: node test/menu-scroll-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9394);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-menu-scroll-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, APPDATA: profile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({
    pass: false,
    probe: 'menu-scroll',
    error: 'probe watchdog timed out',
  }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 150000);
watchdog.unref();

async function targets() {
  for (let i = 0; i < 160; i += 1) {
    try {
      return await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  throw new Error('DevTools endpoint did not appear');
}

async function appTarget() {
  for (let i = 0; i < 160; i += 1) {
    const list = await targets();
    const page = list.find((entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:'));
    if (page) return page;
    await sleep(250);
  }
  throw new Error('App target did not appear');
}

function connect(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  const state = { coverStubbed: 0 };
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools connection did not open')), 10000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
  });
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  ws.onclose = () => {
    for (const entry of pending.values()) entry.reject(new Error('DevTools connection closed'));
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = message.params;
      if (/\/api\/(cover|image)(?:\b|\/|\?)/.test(request.url)) {
        state.coverStubbed += 1;
        send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
          body: PNG_1X1,
        }).catch(() => {});
      } else {
        send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value || a.description || '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails?.text || 'exception');
    }
  };
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { ws, ready, send, evaluate, consoleErrors, state };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const waitFor = async (fn, timeout = 6000, step = 25) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (fn()) return true; } catch {}
      await sleep(step);
    }
    return false;
  };
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const jsonRes = (data, status) => new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const pngBytes = () => {
    const bin = atob('${PNG_1X1}');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };

  const ARTIST_ID = 'UCMENUSCROLL';
  const tracks = Array.from({ length: 40 }, (_, i) => ({
    id: 'mnu' + String(i + 1).padStart(8, '0'),
    type: 'song',
    title: 'Menu Scroll Track ' + (i + 1),
    artist: 'Probe Menu Artist',
    duration: 180 + i,
    thumb: '',
  }));
  const ARTIST_PAGE = {
    kind: 'artist', id: ARTIST_ID, channelId: ARTIST_ID, subscribed: false,
    title: 'Probe Menu Artist', subtitle: 'Artist', description: '', meta: '', thumb: '',
    tracks, releases: [], latestRelease: null,
    shelves: [
      {
        title: 'Probe Shelf',
        items: [
          { id: 'PLPROBEMENU1', type: 'playlist', title: 'Probe Menu Playlist', subtitle: 'Playlist' },
        ],
      },
    ],
  };

  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || 'GET').toUpperCase();
    const urlPath = url.replace(/^https?:\/\/[^/]+/, '');
    if (method === 'GET' && urlPath.startsWith('/api/artist/')) {
      const id = decodeURIComponent(urlPath.slice('/api/artist/'.length).split('?')[0]);
      if (id === ARTIST_ID) return Promise.resolve(jsonRes(ARTIST_PAGE));
      return Promise.resolve(jsonRes({ error: 'missing artist' }, 404));
    }
    if (method === 'GET' && (urlPath.startsWith('/api/cover') || urlPath.startsWith('/api/image'))) {
      return Promise.resolve(new Response(pngBytes(), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    }
    if (
      urlPath.startsWith('/api/stream/') ||
      urlPath.startsWith('/api/local/') ||
      urlPath.startsWith('/api/history') ||
      urlPath.startsWith('/api/track/') ||
      urlPath.startsWith('/api/lyrics') ||
      urlPath.startsWith('/api/radio/') ||
      urlPath.startsWith('/api/stream-status/') ||
      urlPath.startsWith('/api/cache/audio/')
    ) {
      if (urlPath.startsWith('/api/radio/')) return Promise.resolve(jsonRes([]));
      if (urlPath.startsWith('/api/stream-status/')) return Promise.resolve(jsonRes({ ok: false, message: 'probe stub' }));
      if (method !== 'GET') return Promise.resolve(jsonRes({}));
      return Promise.resolve(jsonRes({}));
    }
    if (method !== 'GET' && urlPath.startsWith('/api/')) return Promise.resolve(jsonRes({}));
    return realFetch(input, init);
  };

  const scrollEvents = [];
  const onProbeScroll = (event) => {
    const target = event.target;
    scrollEvents.push({
      target: target === document
        ? 'document'
        : (target && (target.className || target.id || target.nodeName)) || String(target),
      inMenuRoot: Boolean(target instanceof Node && $('#menuRoot') && $('#menuRoot').contains(target)),
    });
  };
  document.addEventListener('scroll', onProbeScroll, { capture: true, passive: true });

  const waitMenuIdle = () => waitFor(() => {
    const root = $('#menuRoot');
    return !root || (!root.classList.contains('open') && !root.classList.contains('closing'));
  }, 2500);

  try {
    const openArtist = document.createElement('button');
    openArtist.dataset.action = 'open-artist';
    openArtist.dataset.id = ARTIST_ID;
    openArtist.dataset.name = 'Probe Menu Artist';
    openArtist.style.display = 'none';
    document.body.appendChild(openArtist);
    openArtist.click();
    openArtist.remove();
    const routed = await waitFor(() =>
      state.route.name === 'artist' &&
      state.route.params.id === ARTIST_ID &&
      !state.pageLoading &&
      state.page &&
      state.page.id === ARTIST_ID &&
      $('#view .artist-page') &&
      $$('#view .track-row').length === 5
    );
    await sleep(60);

    const view = $('#view');
    if (view && view.scrollHeight <= view.clientHeight) {
      const spacer = document.createElement('div');
      spacer.id = 'menuScrollProbeSpacer';
      spacer.style.height = '1600px';
      view.appendChild(spacer);
      await sleep(40);
    }
    const dom = {
      routed,
      rows: $$('#view .track-row').length,
      viewScrollHeight: view ? view.scrollHeight : 0,
      viewClientHeight: view ? view.clientHeight : 0,
    };
    results.dom = dom;
    check('stubbed artist page with real track-menu triggers is scrollable',
      // The compact artist page intentionally renders only the top 5 tracks;
      // the hero plus shelves still make #view scrollable for the menu checks.
      routed && Boolean(view) && dom.rows === 5 && dom.viewScrollHeight > dom.viewClientHeight,
      dom
    );

    const openTrackMenuViaUi = async () => {
      const row = $('#view .track-row[data-action="play-track"]');
      const button = row ? row.querySelector('[data-action="track-menu"]') : null;
      if (!button) return false;
      button.click();
      const opened = await waitFor(() => {
        const root = $('#menuRoot');
        return Boolean(root && root.classList.contains('open') && root.querySelector('.context-menu'));
      }, 3000);
      await sleep(40);
      return opened;
    };

    // --- Menu opens and closes on a real #view scroll outside the menu ----
    if (view) view.scrollTo({ top: 0, behavior: 'instant' });
    await waitMenuIdle();
    await sleep(40);
    scrollEvents.length = 0;
    const trackOpened = await openTrackMenuViaUi();
    const trackMenu = $('#menuRoot .context-menu');
    const trackMenuInfo = {
      opened: trackOpened,
      open: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('open')),
      hasContextMenu: Boolean(trackMenu),
      itemCount: trackMenu ? trackMenu.querySelectorAll('button').length : 0,
    };
    results.openTrackMenu = trackMenuInfo;
    check('track row menu opens through [data-action="track-menu"]',
      trackOpened && trackMenuInfo.open && trackMenuInfo.hasContextMenu && trackMenuInfo.itemCount >= 5,
      trackMenuInfo
    );

    const beforeTop = view ? Math.round(view.scrollTop) : -1;
    if (view) view.scrollTo({ top: beforeTop + 260, behavior: 'instant' });
    const pageScrolled = await waitFor(() => view && Math.round(view.scrollTop) > beforeTop + 40, 2000);
    const closedByPageScroll = await waitFor(() => !$('#menuRoot') || !$('#menuRoot').classList.contains('open'), 2000);
    await waitMenuIdle();
    results.pageScroll = {
      beforeTop,
      afterTop: view ? Math.round(view.scrollTop) : -1,
      pageScrolled,
      closedByPageScroll,
      menuOpenAfterScroll: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('open')),
      scrollEventTargets: scrollEvents.slice(),
    };
    check('view scroll moves a real scrollTop outside the menu', pageScrolled, results.pageScroll);
    check('menu closes when the page/view scrolls',
      closedByPageScroll && !results.pageScroll.menuOpenAfterScroll,
      results.pageScroll
    );

    // --- Re-open and scroll inside the menu: it must stay open ------------
    if (view) view.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(120);
    await waitMenuIdle();
    const reopened = await openTrackMenuViaUi();
    const scrollMenu = $('#menuRoot .context-menu');
    let insideScroll = null;
    if (scrollMenu) {
      scrollMenu.style.maxHeight = '72px';
      scrollMenu.style.overflowY = 'auto';
      await sleep(40);
      const metricsBefore = {
        scrollHeight: scrollMenu.scrollHeight,
        clientHeight: scrollMenu.clientHeight,
        scrollTop: scrollMenu.scrollTop,
      };
      scrollEvents.length = 0;
      scrollMenu.scrollTop = 48;
      const menuScrolled = await waitFor(() => scrollMenu.scrollTop > 0, 1500);
      const insideEventSeen = await waitFor(() => scrollEvents.some((entry) => entry.inMenuRoot), 1500);
      await sleep(140);
      insideScroll = {
        reopened,
        metricsBefore,
        scrollTopAfter: scrollMenu.scrollTop,
        menuScrolled,
        insideEventSeen,
        insideEventCount: scrollEvents.filter((entry) => entry.inMenuRoot).length,
        menuStillOpen: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('open')),
        menuClosing: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('closing')),
        scrollEventTargets: scrollEvents.slice(),
      };
    }
    results.menuScroll = insideScroll;
    check('menu reopens for the inside-scroll check', reopened && Boolean(scrollMenu), { reopened, hasMenu: Boolean(scrollMenu) });
    check('context menu scrolls inside #menuRoot',
      Boolean(insideScroll) && insideScroll.menuScrolled && insideScroll.insideEventSeen,
      insideScroll
    );
    check('scroll inside the menu keeps the menu open',
      Boolean(insideScroll) && insideScroll.menuStillOpen && !insideScroll.menuClosing,
      insideScroll
    );

    // --- Second openMenu kind: shelf card context menu ---------------------
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitMenuIdle();
    if (view) view.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(120);
    const shelfCard = $('#view .shelf-row .card[data-action="card"][data-type="playlist"]');
    if (shelfCard) {
      shelfCard.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 140,
        clientY: 140,
      }));
    }
    const cardOpened = await waitFor(() => {
      const root = $('#menuRoot');
      return Boolean(root && root.classList.contains('open') && root.querySelector('.context-menu button'));
    }, 3000);
    const cardLabels = $$('#menuRoot .context-menu button').map((el) => el.textContent.trim());
    results.cardMenu = { opened: cardOpened, hasCard: Boolean(shelfCard), labels: cardLabels };
    check('shelf card context menu opens through the card menu path',
      cardOpened && Boolean(shelfCard) && cardLabels.includes('Open playlist') && cardLabels.includes('Play playlist'),
      results.cardMenu
    );

    const cardMenu = $('#menuRoot .context-menu');
    let cardInside = null;
    if (cardMenu) {
      cardMenu.style.maxHeight = '72px';
      cardMenu.style.overflowY = 'auto';
      await sleep(40);
      scrollEvents.length = 0;
      cardMenu.scrollTop = 40;
      const cardMenuScrolled = await waitFor(() => cardMenu.scrollTop > 0, 1500);
      const cardInsideEventSeen = await waitFor(() => scrollEvents.some((entry) => entry.inMenuRoot), 1500);
      await sleep(140);
      cardInside = {
        metrics: {
          scrollHeight: cardMenu.scrollHeight,
          clientHeight: cardMenu.clientHeight,
          scrollTop: cardMenu.scrollTop,
        },
        menuScrolled: cardMenuScrolled,
        insideEventSeen: cardInsideEventSeen,
        menuStillOpen: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('open')),
        menuClosing: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('closing')),
      };
    }
    results.cardMenuInsideScroll = cardInside;
    check('card menu scrolls inside #menuRoot and stays open',
      Boolean(cardInside) && cardInside.menuScrolled && cardInside.insideEventSeen &&
      cardInside.menuStillOpen && !cardInside.menuClosing,
      cardInside
    );

    const cardBeforeTop = view ? Math.round(view.scrollTop) : -1;
    if (view) view.scrollTo({ top: cardBeforeTop + 180, behavior: 'instant' });
    const cardPageScrolled = await waitFor(() => view && Math.round(view.scrollTop) > cardBeforeTop + 30, 2000);
    const cardClosed = await waitFor(() => !$('#menuRoot') || !$('#menuRoot').classList.contains('open'), 2000);
    await waitMenuIdle();
    results.cardMenuScroll = {
      beforeTop: cardBeforeTop,
      afterTop: view ? Math.round(view.scrollTop) : -1,
      pageScrolled: cardPageScrolled,
      closed: cardClosed,
      menuOpenAfterScroll: Boolean($('#menuRoot') && $('#menuRoot').classList.contains('open')),
    };
    check('card menu closes on page scroll',
      cardOpened && cardPageScrolled && cardClosed && !results.cardMenuScroll.menuOpenAfterScroll,
      results.cardMenuScroll
    );
  } finally {
    window.fetch = realFetch;
    document.removeEventListener('scroll', onProbeScroll, { capture: true });
  }

  return { results, failures, pass: failures.length === 0 };
})()
`;

async function waitForChildExit(timeout = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    await sleep(100);
  }
  return child.exitCode !== null || child.signalCode !== null;
}

async function killAndRemoveProfile() {
  try {
    if (activeCdp) activeCdp.ws.close();
  } catch {
    // Already closed.
  }
  killTree();
  const processExited = await waitForChildExit(8000);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    // Reported through profileRemoved.
  }
  return { processExited, profileRemoved: !fs.existsSync(profile) };
}

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // Wait for the app shell and modules to finish booting before stubbing routes.
  let booted = false;
  for (let i = 0; i < 80 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#pbPlay') && document.querySelector('#view')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api/cover*' },
      { urlPattern: '*api/image*' },
      { urlPattern: '*api/stream*' },
      { urlPattern: '*api/local*' },
    ],
  });

  const report = await cdp.evaluate(PROBE_BODY);
  const failures = report.failures.slice();

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no unexpected renderer console or page errors', detail: cdp.consoleErrors });
  }

  const cleanup = await killAndRemoveProfile();
  if (!cleanup.processExited) {
    failures.push({ name: 'Electron process tree exits before exit', detail: cleanup });
  }
  if (!cleanup.profileRemoved) {
    failures.push({ name: 'temp profile is removed before exit', detail: cleanup });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'menu-scroll',
    failures,
    results: report.results,
    cleanup,
    coverStubbed: cdp.state.coverStubbed,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  }
}

function killTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({
      pass: false,
      probe: 'menu-scroll',
      error: error.message,
    }));
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
  })
  .finally(async () => {
    clearTimeout(watchdog);
    try {
      if (activeCdp) activeCdp.ws.close();
    } catch {
      // Already closed.
    }
    killTree();
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch {
      // Best effort.
    }
  });

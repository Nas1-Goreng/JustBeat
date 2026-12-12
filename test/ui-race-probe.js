'use strict';

// Proves the Wave 2 UI race fixes in the real Electron renderer:
//  - M-1: a slow album response cannot replace a newer album route.
//  - M-2: a slow search cannot replace a newer query, and the "Go to album"
//         fallback issues exactly one search request.
//  - M-3: a late Home response does not re-render a Settings page.
//  - M-5: one completion toast for a fast download across overlapping polls,
//         and no toast for a download that completed before the poll saw it.
// /api responses are mocked in the page; no server write or download runs.

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9351;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-ui-race-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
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
  return { ws, ready, send, evaluate };
}

async function evaluateModule(cdp, expression) {
  for (let i = 0; i < 20; i += 1) {
    try {
      return await cdp.evaluate(expression);
    } catch (error) {
      if (!/Failed to resolve module specifier/.test(error.message)) throw error;
      await sleep(250);
    }
  }
  return cdp.evaluate(expression);
}

// Embeds a JSON body as a Response constructor call in the page.
const response = (body) =>
  `new Response(JSON.stringify(${JSON.stringify(body)}), { status: 200, headers: { 'Content-Type': 'application/json' } })`;

const completedEntry = (id, title) => ({
  id,
  title,
  status: 'completed',
  progress: 100,
  exists: true,
  active: false,
  queued: false,
  batchId: '',
  file: '',
});

const albumPayload = (id, title) => ({
  kind: 'album',
  id,
  title,
  subtitle: 'Probe Artist',
  description: '',
  artist: 'Probe Artist',
  artistId: '',
  thumb: '',
  meta: '2026',
  tracks: [],
  shelves: [],
});

const homePayload = {
  greeting: 'Probe',
  quickPicks: [],
  shelves: [],
  jumpBack: [],
};

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  const ready = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (window.desktop && state.library && state.player) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
  assert(ready, 'app did not become ready');

  // M-5: one poll delivers the active entry, the next one delivers completion.
  // The completion must toast exactly once; an entry first seen already
  // completed must stay silent.
  const downloads = await evaluateModule(cdp, `(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    const root = document.querySelector('#toastRoot');
    const seen = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1 && node.classList && node.classList.contains('toast')) {
            seen.push(node.textContent || '');
          }
        }
      }
    });
    observer.observe(root, { childList: true });
    const realFetch = window.fetch.bind(window);
    const activeEntry = {
      id: 'probeDl0001', title: 'Fast Probe Download', status: 'downloading',
      progress: 40, exists: false, active: true, queued: false, batchId: '',
    };
    let phase = 1;
    window.fetch = (input, init = {}) => {
      const url = String(input && input.url ? input.url : input);
      if (url !== '/api/downloads') return realFetch(input, init);
      const body = phase === 1
        ? [activeEntry]
        : phase === 2
          ? [${JSON.stringify(completedEntry('probeDl0001', 'Fast Probe Download'))}]
          : [${JSON.stringify(completedEntry('probeDl0002', 'Background Probe Download'))}];
      return new Promise((resolve) => setTimeout(
        () => resolve(new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })),
        350
      ));
    };
    state.downloads = [];
    // Wait until a poll has actually delivered the active entry.
    let sawActive = false;
    const activeDeadline = Date.now() + 12000;
    while (Date.now() < activeDeadline) {
      if (state.downloads.some((entry) => entry.id === 'probeDl0001' && entry.status === 'downloading')) {
        sawActive = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    phase = 2;
    await new Promise((resolve) => setTimeout(resolve, 3400));
    const transitionToasts = seen.filter((text) => text.includes('Fast Probe Download'));
    phase = 3;
    state.downloads = [];
    await new Promise((resolve) => setTimeout(resolve, 3400));
    observer.disconnect();
    window.fetch = realFetch;
    state.downloads = [];
    return {
      sawActive,
      transitionToasts,
      backgroundToasts: seen.filter((text) => text.includes('Background Probe Download')),
      all: seen,
    };
  })()`);

  assert.strictEqual(downloads.sawActive, true, 'a poll must observe the active download');

  assert.strictEqual(
    downloads.transitionToasts.length,
    1,
    `a fast download must toast once, got ${downloads.transitionToasts.length}: ${JSON.stringify(downloads.all)}`
  );
  assert.strictEqual(
    downloads.backgroundToasts.length,
    0,
    'a download that was already completed when first seen must not toast'
  );
  console.log('M-5: one completion toast across overlapping polls; background completion silent');

  // M-1: Album A (slow) then Album B (fast). B must stay.
  const albums = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const realFetch = window.fetch.bind(window);
    const calls = [];
    window.fetch = (input, init = {}) => {
      const url = String(input && input.url ? input.url : input);
      calls.push(url);
      if (url === '/api/album/MPREb_PROBEA') {
        return new Promise((resolve) => setTimeout(
          () => resolve(${response(albumPayload('MPREb_PROBEA', 'Probe Album A'))}),
          900
        ));
      }
      if (url === '/api/album/MPREb_PROBEB') {
        return new Promise((resolve) => setTimeout(
          () => resolve(${response(albumPayload('MPREb_PROBEB', 'Probe Album B'))}),
          80
        ));
      }
      return realFetch(input, init);
    };
    const openAlbum = (id, trackId) => {
      state.player.current = {
        id: trackId,
        title: 'Probe ' + id,
        artist: 'Probe Artist',
        album: { id, name: id },
        duration: 180,
      };
      state.player.index = 0;
      const more = document.querySelector('#pbMore');
      more.disabled = false;
      more.click();
      const item = document.querySelector('#menuRoot [data-menu="album"]');
      if (!item) throw new Error('album menu item missing');
      item.click();
    };
    openAlbum('MPREb_PROBEA', 'probeA00001');
    await new Promise((resolve) => setTimeout(resolve, 60));
    openAlbum('MPREb_PROBEB', 'probeB00001');
    await new Promise((resolve) => setTimeout(resolve, 1300));
    window.fetch = realFetch;
    return {
      route: state.route,
      pageId: state.page && state.page.id,
      pageTitle: state.page && state.page.title,
      text: document.querySelector('#view').textContent,
      calls: calls.filter((url) => url.startsWith('/api/album/')),
    };
  })()`);

  assert.strictEqual(albums.route.name, 'album');
  assert.strictEqual(albums.route.params.id, 'MPREb_PROBEB', 'the newer album route must win');
  assert.strictEqual(albums.pageId, 'MPREb_PROBEB', 'a stale album response must not replace state.page');
  assert.strictEqual(albums.pageTitle, 'Probe Album B');
  assert.ok(albums.text.includes('Probe Album B'), 'the view must still show album B');
  assert.ok(!albums.text.includes('Probe Album A'), 'album A must never render after album B');
  assert.deepStrictEqual(albums.calls, ['/api/album/MPREb_PROBEA', '/api/album/MPREb_PROBEB']);
  console.log('M-1: slow album A did not replace album B');

  // M-2: slow search Alpha then fast search Beta; the Beta result must win and
  // the "Go to album" fallback must issue a single search.
  const search = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const realFetch = window.fetch.bind(window);
    const calls = [];
    const results = (query) => ({
      query, top: null, songs: [], albums: [], artists: [], playlists: [], videos: [], all: [],
    });
    window.fetch = (input, init = {}) => {
      const url = String(input && input.url ? input.url : input);
      if (url.startsWith('/api/search')) {
        calls.push(url);
        const query = new URL(url, location.origin).searchParams.get('q') || '';
        const delay = query === 'Probe Alpha' ? 900 : 80;
        return new Promise((resolve) => setTimeout(
          () => resolve(new Response(JSON.stringify(results(query)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })),
          delay
        ));
      }
      return realFetch(input, init);
    };
    const input = document.querySelector('#globalSearch');
    const submit = (value) => {
      input.value = value;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };
    submit('Probe Alpha');
    await new Promise((resolve) => setTimeout(resolve, 40));
    submit('Probe Beta');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const race = {
      route: state.route,
      query: state.search.query,
      resultQuery: state.search.results && state.search.results.query,
      heading: (document.querySelector('#view h1') || {}).textContent || '',
      calls: calls.slice(),
    };
    const before = calls.length;
    state.player.current = {
      id: 'probeC00001',
      title: 'Probe C',
      artist: 'Probe Artist',
      album: { name: 'Probe Album No Id' },
      duration: 180,
    };
    state.player.index = 0;
    const more = document.querySelector('#pbMore');
    more.disabled = false;
    more.click();
    const item = document.querySelector('#menuRoot [data-menu="album"]');
    if (!item) throw new Error('album menu item missing');
    item.click();
    await new Promise((resolve) => setTimeout(resolve, 500));
    window.fetch = realFetch;
    return {
      race,
      fallback: {
        route: state.route,
        query: state.search.query,
        resultQuery: state.search.results && state.search.results.query,
        calls: calls.slice(before),
      },
    };
  })()`);

  assert.strictEqual(search.race.route.name, 'search');
  assert.strictEqual(search.race.route.params.q, 'Probe Beta');
  assert.strictEqual(search.race.query, 'Probe Beta');
  assert.strictEqual(search.race.resultQuery, 'Probe Beta', 'a stale search must not replace the results');
  assert.strictEqual(search.race.heading, 'Probe Beta');
  assert.strictEqual(search.race.calls.length, 2, 'each query should issue one request');
  assert.strictEqual(search.fallback.route.params.q, 'Probe Artist Probe Album No Id');
  assert.strictEqual(search.fallback.resultQuery, 'Probe Artist Probe Album No Id');
  assert.strictEqual(
    search.fallback.calls.length,
    1,
    `Go to album must not run a second search: ${JSON.stringify(search.fallback.calls)}`
  );
  console.log('M-2: stale search ignored; Go to album searches once');

  // M-3: start a slow Home load, open Settings, then let Home resolve. The
  // Settings DOM must not be replaced by the late load.
  const home = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const realFetch = window.fetch.bind(window);
    let calls = 0;
    window.fetch = (input, init = {}) => {
      const url = String(input && input.url ? input.url : input);
      if (url !== '/api/home') return realFetch(input, init);
      calls += 1;
      return new Promise((resolve) => setTimeout(
        () => resolve(${response(homePayload)}),
        900
      ));
    };
    const deadline = Date.now() + 10000;
    while (state.homeLoading && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    state.home = null;
    document.querySelector('[data-action="nav-home"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    document.querySelector('[data-action="nav-settings"]').click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const marked = document.querySelector('#view .settings-page');
    if (marked) marked.dataset.probeMarker = 'keep';
    const before = Boolean(
      document.querySelector('#view .settings-page') &&
      document.querySelector('#view .settings-page').dataset.probeMarker
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
    window.fetch = realFetch;
    return {
      calls,
      route: state.route,
      before,
      marker: (document.querySelector('#view .settings-page') || {}).dataset?.probeMarker || '',
      inSettings: Boolean(document.querySelector('#view .settings-page')),
      homeVisible: Boolean(document.querySelector('#view .home-page')),
    };
  })()`);

  assert.ok(home.calls >= 1, 'the slow Home request must have started');
  assert.strictEqual(home.route.name, 'settings');
  assert.strictEqual(home.before, true, 'the settings page must render before Home resolves');
  assert.strictEqual(home.marker, 'keep', 'a late Home load must not re-render Settings');
  assert.strictEqual(home.inSettings, true);
  assert.strictEqual(home.homeVisible, false);
  console.log('M-3: late Home load did not re-render Settings');

  cdp.ws.close();
  console.log('ui race probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('ui race probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

'use strict';

// Proves the album page artist card shows the artist's profile picture and a
// centered user-icon fallback in the real Electron renderer:
//  - Albums with an artistId render the centered fallback while the lazy
//    /api/artist/:id lookup is pending, then swap in the thumbnail once loaded.
//  - The 500-entry artist thumbnail cache is reused on later album visits (one
//    request per artist) and failed lookups stay on the centered fallback
//    without retrying.
//  - Albums without an artistId, or without an artist name, render cleanly and
//    never leak a thumbnail from an earlier route that resolves late.
// /api/album, /api/artist and image requests are mocked in the probe; no write
// or download runs. Uses a throwaway profile and APPDATA.
// Run from desktop-app/: node test/album-artist-art-probe.js

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9352;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-album-art-'));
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
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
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
      if (/\/api\/(cover|image)\b/.test(request.url)) {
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
  return { ws, ready, send, evaluate, consoleErrors };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const waitFor = async (fn, timeout = 8000, step = 30) => {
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
  const realFetch = window.fetch.bind(window);
  const artistCalls = {};
  const artistTimers = {};
  const albums = {
    ALBUMART001: { artist: 'Probe Artist', artistId: 'UCPROBEARTIST' },
    ALBUMMISS01: { artist: 'Missing Artist', artistId: 'UCMISSARTIST' },
    ALBUMNOID01: { artist: 'No Id Artist', artistId: '' },
    ALBUMNOARTST: { artist: '', artistId: '' },
    ALBUMSLOW001: { artist: 'Slow Artist', artistId: 'UCSLOWARTIST' },
  };
  const artistPages = {
    UCPROBEARTIST: { delay: 400, thumb: '/api/cover/probe-artist-art' },
    UCSLOWARTIST: { delay: 550, thumb: '/api/cover/slow-artist-art' },
  };
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || 'GET').toUpperCase();
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    if (method === 'GET' && path.startsWith('/api/album/')) {
      const id = decodeURIComponent(path.slice('/api/album/'.length).split('?')[0]);
      const meta = albums[id];
      if (!meta) return Promise.resolve(jsonRes({ error: 'missing album' }, 404));
      return Promise.resolve(jsonRes({
        kind: 'album', id, playlistId: '', title: 'Probe Album ' + id, subtitle: meta.artist,
        description: '', meta: '', artist: meta.artist, artistId: meta.artistId,
        thumb: '', tracks: [], shelves: [],
      }));
    }
    if (method === 'GET' && path.startsWith('/api/artist/')) {
      const id = decodeURIComponent(path.slice('/api/artist/'.length).split('?')[0]);
      artistCalls[id] = (artistCalls[id] || 0) + 1;
      const page = artistPages[id];
      if (!page) return Promise.resolve(jsonRes({ error: 'missing artist' }, 404));
      return new Promise((resolve) => {
        artistTimers[id] = setTimeout(() => resolve(jsonRes({
          kind: 'artist', id, channelId: id, subscribed: false, title: 'Probe Artist',
          subtitle: 'Artist', description: '', meta: '', thumb: page.thumb,
          tracks: [], shelves: [],
        })), page.delay);
      });
    }
    return realFetch(input, init);
  };

  const gotoAlbum = async (id) => {
    const btn = document.createElement('button');
    btn.dataset.action = 'open-album';
    btn.dataset.id = id;
    btn.dataset.name = 'Probe Album ' + id;
    btn.style.display = 'none';
    document.body.appendChild(btn);
    btn.click();
    btn.remove();
    const routed = await waitFor(() =>
      state.route.name === 'album' &&
      state.route.params.id === id &&
      $('#view .hero-info h1')?.textContent === 'Probe Album ' + id
    );
    await sleep(40);
    return routed;
  };
  const leaveAlbum = async () => {
    $('[data-action="nav-home"]').click();
    await waitFor(() => state.route.name === 'home');
  };
  const avatarInfo = () => {
    const art = $('#view .artist-chip-art');
    const iconEl = art ? art.querySelector('.art-fallback .icon') : null;
    const img = art ? art.querySelector('img.art') : null;
    const ar = art ? art.getBoundingClientRect() : null;
    const ir = iconEl ? iconEl.getBoundingClientRect() : null;
    return {
      exists: Boolean(art),
      artistId: art ? art.dataset.artistId || '' : '',
      display: art ? getComputedStyle(art).display : '',
      imgSrc: img ? img.getAttribute('src') || '' : '',
      imgLoaded: Boolean(img && img.classList.contains('is-loaded')),
      fallbackOpacity: art ? getComputedStyle(art.querySelector('.art-fallback')).opacity : '',
      dx: ar && ir ? Math.abs((ir.left + ir.width / 2) - (ar.left + ar.width / 2)) : null,
      dy: ar && ir ? Math.abs((ir.top + ir.height / 2) - (ar.top + ar.height / 2)) : null,
      circle: ar ? [Math.round(ar.width), Math.round(ar.height)] : null,
      icon: ir ? [Math.round(ir.width), Math.round(ir.height)] : null,
      chipDisplay: $('#view .artist-chip') ? getComputedStyle($('#view .artist-chip')).display : '',
      infoDisplay: $('#view .artist-chip-info') ? getComputedStyle($('#view .artist-chip-info')).display : '',
      infoDirection: $('#view .artist-chip-info') ? getComputedStyle($('#view .artist-chip-info')).flexDirection : '',
      chipAction: $('#view .artist-chip') ? $('#view .artist-chip').dataset.action || '' : '',
      chipName: $('#view .artist-chip') ? $('#view .artist-chip').dataset.name || '' : '',
    };
  };

  // Album with an artist whose thumb is returned by /api/artist/:id.
  await gotoAlbum('ALBUMART001');
  const pending = avatarInfo();
  results.pending = pending;
  check('album artist chip exists for artist album', pending.exists && pending.chipAction === 'open-artist', pending);
  check('fallback visible while lookup pending', pending.exists && !pending.imgSrc && pending.artistId === 'UCPROBEARTIST', pending);
  check('fallback circle is a 44px grid', pending.display === 'grid' && pending.circle?.[0] === 44 && pending.circle?.[1] === 44, pending);
  check('fallback user icon is centered', pending.dx !== null && pending.dx < 0.6 && pending.dy < 0.6, pending);
  check('artist text keeps its column layout', pending.infoDisplay === 'flex' && pending.infoDirection === 'column', pending);
  check('artist lookup starts once per album artist', artistCalls.UCPROBEARTIST === 1, artistCalls);

  const loaded = await waitFor(() => {
    const img = $('#view .artist-chip-art img.art');
    return Boolean(img && img.classList.contains('is-loaded'));
  }, 5000);
  await sleep(60);
  const after = avatarInfo();
  results.profileLoaded = after;
  check('artist profile image rendered and loaded', loaded && after.imgSrc.includes('/api/cover/probe-artist-art') && after.imgLoaded, after);
  check('fallback hidden under the loaded image', after.fallbackOpacity === '0', after);
  check('fallback stays centered under the image', after.dx !== null && after.dx < 0.6 && after.dy < 0.6, after);

  // Returning to the same album renders the cached thumb immediately.
  await leaveAlbum();
  await gotoAlbum('ALBUMART001');
  const cachedLoaded = await waitFor(() => {
    const img = $('#view .artist-chip-art img.art');
    return Boolean(img && img.classList.contains('is-loaded'));
  }, 3000);
  const cached = avatarInfo();
  results.cached = cached;
  check('cached thumb renders on revisit without another lookup', cachedLoaded && cached.imgSrc.includes('/api/cover/probe-artist-art') && artistCalls.UCPROBEARTIST === 1, { cached, artistCalls });

  // Album whose artist lookup fails stays on the centered fallback icon.
  await gotoAlbum('ALBUMMISS01');
  await waitFor(() => s.hasArtistThumb('UCMISSARTIST'), 4000);
  await sleep(80);
  const miss = avatarInfo();
  results.missFallback = miss;
  check('failed artist lookup has no image', miss.exists && !miss.imgSrc && miss.artistId === 'UCMISSARTIST', miss);
  check('failed artist lookup keeps centered fallback', miss.dx !== null && miss.dx < 0.6 && miss.dy < 0.6 && miss.fallbackOpacity === '1', miss);
  check('failed artist lookup called once', artistCalls.UCMISSARTIST === 1, artistCalls);
  await leaveAlbum();
  await gotoAlbum('ALBUMMISS01');
  await sleep(120);
  const missAgain = avatarInfo();
  results.missCached = { ...missAgain, calls: artistCalls.UCMISSARTIST };
  check('cached miss keeps centered fallback', !missAgain.imgSrc && missAgain.dx !== null && missAgain.dx < 0.6 && missAgain.dy !== null && missAgain.dy < 0.6, missAgain);
  check('cached miss does not retry lookup', artistCalls.UCMISSARTIST === 1, artistCalls);

  // Album without an artistId stays on the centered fallback without a lookup.
  await gotoAlbum('ALBUMNOID01');
  await sleep(140);
  const noId = avatarInfo();
  results.noId = noId;
  check('album without artistId has no lookup attribute', noId.exists && noId.artistId === '' && noId.chipName === 'No Id Artist', noId);
  check('album without artistId shows centered fallback', !noId.imgSrc && noId.dx !== null && noId.dx < 0.6 && noId.dy !== null && noId.dy < 0.6 && noId.fallbackOpacity === '1', noId);
  check('album without artistId issues no artist request', Object.keys(artistCalls).sort().join(',') === 'UCMISSARTIST,UCPROBEARTIST', artistCalls);

  // Album without an artist name omits the artist card entirely.
  await gotoAlbum('ALBUMNOARTST');
  await sleep(80);
  const noArtist = avatarInfo();
  results.noArtist = { exists: noArtist.exists, chips: document.querySelectorAll('#view .artist-chip').length };
  check('album without artist name omits the artist card', !noArtist.exists && results.noArtist.chips === 0, results.noArtist);

  // A lookup that resolves after leaving its album must not paint another page.
  await gotoAlbum('ALBUMSLOW001');
  const slowPending = avatarInfo();
  check('slow artist fallback is centered while pending', slowPending.exists && !slowPending.imgSrc && slowPending.dx !== null && slowPending.dx < 0.6 && slowPending.dy !== null && slowPending.dy < 0.6, slowPending);
  await gotoAlbum('ALBUMNOID01');
  await sleep(700);
  const leakCheck = avatarInfo();
  results.lateLookup = { route: state.route.params.id, ...leakCheck, calls: { ...artistCalls } };
  check('late artist lookup does not leak onto another album', leakCheck.artistId === '' && !leakCheck.imgSrc && leakCheck.dx !== null && leakCheck.dx < 0.6 && leakCheck.dy !== null && leakCheck.dy < 0.6, leakCheck);
  check('slow artist lookup was requested once', artistCalls.UCSLOWARTIST === 1, artistCalls);
  await gotoAlbum('ALBUMSLOW001');
  const slowCached = await waitFor(() => {
    const img = $('#view .artist-chip-art img.art');
    return Boolean(img && img.classList.contains('is-loaded'));
  }, 3000);
  const slowRevisit = avatarInfo();
  results.slowRevisit = slowRevisit;
  check('late lookup result is cached for the next album visit', slowCached && slowRevisit.imgSrc.includes('/api/cover/slow-artist-art') && artistCalls.UCSLOWARTIST === 1, { slowRevisit, artistCalls });

  await leaveAlbum();
  for (const timer of Object.values(artistTimers)) clearTimeout(timer);
  window.fetch = realFetch;
  return { results, failures, pass: failures.length === 0, artistCalls };
})()
`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*api/cover*' }, { urlPattern: '*api/image*' }],
  });

  // Wait for the app shell and modules to finish booting.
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
  assert.ok(booted, 'app shell did not boot');
  await sleep(400);

  const report = await cdp.evaluate(PROBE_BODY);
  for (const [name, detail] of report.failures.map((entry) => [entry.name, entry.detail])) {
    console.error('FAILED:', name, JSON.stringify(detail));
  }
  assert.deepStrictEqual(report.failures, [], 'album artist art checks failed');
  assert.deepStrictEqual(cdp.consoleErrors, [], 'renderer console errors');
  console.log('album artist art probe: all checks passed');
  console.log('artistCalls:', JSON.stringify(report.artistCalls));
  cdp.ws.close();
}

main()
  .catch((error) => {
    console.error('album artist art probe failed:', error.message);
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

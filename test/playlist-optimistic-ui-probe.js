'use strict';

// Playlist add/remove optimistic UI probe. Boots the dev app in an isolated
// profile, seeds a local playlist with one track, then delays the track write
// requests. The picker must close and the row must disappear immediately, while
// the request is still in flight. A mocked 401 must roll both changes back and
// show the session-expired toast.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9343;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-optimistic-'));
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
  const evaluate = async (expression, { awaitPromise = true } = {}, retries = 6) => {
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        const result = await send('Runtime.evaluate', {
          expression,
          awaitPromise,
          returnByValue: true,
          userGesture: true,
        });
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        }
        return result.result.value;
      } catch (error) {
        // Fast startup can expose the page target before the document commits;
        // retry transient context replacement during the initial navigation.
        if (
          attempt < retries - 1 &&
          /Execution context was destroyed|Cannot find context|Inspected target navigated|Failed to resolve module specifier/i.test(
            error.message
          )
        ) {
          await sleep(500);
          continue;
        }
        throw error;
      }
    }
    return undefined;
  };
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForApp(cdp) {
  return cdp.evaluate(`(async () => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      let state;
      try {
        ({ state } = await import('/js/state.js'));
      } catch {
        // The DevTools target can appear before its document commits, which
        // leaves no base URL for the module specifier. Retry until it loads.
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      if (
        window.desktop &&
        document.querySelector('.nav-item[data-nav="home"]') &&
        state.settings &&
        state.account &&
        state.route.name === 'home' &&
        state.home
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
}

async function waitForRoute(cdp, name, id) {
  return cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === ${JSON.stringify(name)} && state.route.params.id === ${JSON.stringify(
        id
      )}) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  })()`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const origin = new URL(page.url).origin;
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  assert(await waitForApp(cdp), 'app did not become ready');

  const ids = await cdp.evaluate(`(async () => {
    const post = async (url, body) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(url + ' -> ' + response.status + ' ' + (await response.text()));
      return response.json();
    };
    const stamp = Date.now();
    const source = 'local_probe_source_' + stamp;
    const target = 'local_probe_target_' + stamp;
    await post('/api/playlists', { id: source, name: 'Probe Source' });
    await post('/api/playlists', { id: target, name: 'Probe Target' });
    await post('/api/playlists/' + encodeURIComponent(source) + '/tracks', {
      track: {
        id: 'probe000001',
        title: 'Probe Song',
        artist: 'Probe Artist',
        duration: 180,
        thumb: '',
        type: 'song',
      },
    });
    return { source, target };
  })()`);
  console.log('playlists:', JSON.stringify(ids));

  await cdp.evaluate('location.reload()');
  await sleep(500);
  assert(await waitForApp(cdp), 'app did not come back after reload');

  await cdp.evaluate(
    `document.querySelector('.side-playlist[data-id="${ids.source}"]').click()`
  );
  assert(await waitForRoute(cdp, 'local-playlist', ids.source), 'source playlist did not open');
  await sleep(300);
  const sourceRows = await cdp.evaluate(`document.querySelectorAll('#view .track-row').length`);
  assert(sourceRows === 1, `expected one seeded track row, got ${sourceRows}`);

  await cdp.evaluate(`(() => {
    const realFetch = window.fetch.bind(window);
    window.__probeRealFetch = realFetch;
    window.__probeMode = 'delay';
    window.__probeTrackCalls = 0;
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      const method = String(init.method || input?.method || 'GET').toUpperCase();
      if (/\\/api\\/playlists\\/[^/]+\\/tracks/.test(url) && (method === 'POST' || method === 'DELETE')) {
        window.__probeTrackCalls += 1;
        if (window.__probeMode === 'fail401') {
          return new Promise((resolve) => {
            setTimeout(() => resolve(new Response(
              JSON.stringify({ error: 'Session expired. Please sign in again.' }),
              { status: 401, headers: { 'Content-Type': 'application/json' } }
            )), 800);
          });
        }
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            realFetch(input, init).then(resolve, reject);
          }, 1500);
        });
      }
      return realFetch(input, init);
    };
  })()`);

  const add = await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('#view .track-row [data-action="track-menu"]').click();
    await sleep(50);
    document.querySelector('#menuRoot [data-menu="playlist"]').click();
    await sleep(50);
    const pick = document.querySelector(
      '#modalRoot [data-modal="add-to-playlist"][data-id="${ids.target}"]'
    );
    if (!pick) return { missing: true };
    const started = performance.now();
    pick.click();
    const elapsed = performance.now() - started;
    const modalOpen = document.querySelector('#modalRoot').classList.contains('open');
    const toast = document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || '';
    return { elapsed, modalOpen, toast };
  })()`);
  console.log('add:', JSON.stringify(add));
  assert(!add.missing, 'target playlist was missing from the picker');
  assert(!add.modalOpen, 'picker stayed open while the add request was in flight');
  assert(add.elapsed < 250, `add handler blocked for ${add.elapsed.toFixed(0)} ms`);
  assert(add.toast === 'Added to Probe Target', `unexpected add toast: ${add.toast}`);

  await sleep(2200);
  const afterAdd = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const target = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(ids.target)});
    return { tracks: target ? target.tracks.length : -1, calls: window.__probeTrackCalls };
  })()`);
  const libraryAfterAdd = await (await fetch(`${origin}/api/library`)).json();
  const serverTarget = libraryAfterAdd.playlists.find((entry) => entry.id === ids.target);
  console.log('after add:', JSON.stringify(afterAdd), 'server tracks:', serverTarget?.tracks.length);
  assert(afterAdd.tracks === 1, 'optimistic add did not stay applied after the request finished');
  assert(serverTarget?.tracks.length === 1, 'server did not persist the added track');

  const remove = await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('#view .track-row [data-action="track-menu"]').click();
    await sleep(50);
    const started = performance.now();
    document.querySelector('#menuRoot [data-menu="remove-from-playlist"]').click();
    const elapsed = performance.now() - started;
    const rowGone = !document.querySelector('#view .track-row');
    const toast = document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || '';
    return { elapsed, rowGone, toast };
  })()`);
  console.log('remove:', JSON.stringify(remove));
  assert(remove.rowGone, 'track row stayed visible while the remove request was in flight');
  assert(remove.elapsed < 250, `remove handler blocked for ${remove.elapsed.toFixed(0)} ms`);
  assert(remove.toast === 'Removed from Probe Source', `unexpected remove toast: ${remove.toast}`);

  await sleep(2200);
  const libraryAfterRemove = await (await fetch(`${origin}/api/library`)).json();
  const serverSource = libraryAfterRemove.playlists.find((entry) => entry.id === ids.source);
  console.log('server source tracks after remove:', serverSource?.tracks.length);
  assert(serverSource?.tracks.length === 0, 'server did not persist the removed track');

  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${ids.target}"]').click()`);
  assert(await waitForRoute(cdp, 'local-playlist', ids.target), 'target playlist did not open');
  await sleep(300);

  await cdp.evaluate(`window.__probeMode = 'fail401'`);
  const addFail = await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('#view .track-row [data-action="track-menu"]').click();
    await sleep(50);
    document.querySelector('#menuRoot [data-menu="playlist"]').click();
    await sleep(50);
    const pick = document.querySelector(
      '#modalRoot [data-modal="add-to-playlist"][data-id="${ids.source}"]'
    );
    if (!pick) return { missing: true };
    const started = performance.now();
    pick.click();
    const elapsed = performance.now() - started;
    return {
      elapsed,
      modalOpen: document.querySelector('#modalRoot').classList.contains('open'),
      toast: document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || '',
    };
  })()`);
  console.log('add 401 immediate:', JSON.stringify(addFail));
  assert(!addFail.missing, 'source playlist was missing from the picker');
  assert(!addFail.modalOpen && addFail.elapsed < 250, 'picker waited for the failing add request');

  await sleep(1800);
  const afterAddFail = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const source = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(ids.source)});
    const toasts = [...document.querySelectorAll('#toastRoot .toast')];
    const last = toasts[toasts.length - 1];
    return {
      sourceTracks: source ? source.tracks.length : -1,
      lastToast: last?.querySelector('.toast-message')?.textContent || '',
      lastKind: last?.className || '',
    };
  })()`);
  console.log('after add 401:', JSON.stringify(afterAddFail));
  assert(afterAddFail.sourceTracks === 0, 'failed add was not rolled back');
  assert(
    afterAddFail.lastToast === 'Session expired. Please sign in again.',
    `unexpected failure toast: ${afterAddFail.lastToast}`
  );
  assert(afterAddFail.lastKind.includes('error'), 'failure toast was not an error toast');

  const removeFail = await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('#view .track-row [data-action="track-menu"]').click();
    await sleep(50);
    const started = performance.now();
    document.querySelector('#menuRoot [data-menu="remove-from-playlist"]').click();
    const elapsed = performance.now() - started;
    return {
      elapsed,
      rowGone: !document.querySelector('#view .track-row'),
      toast: document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || '',
    };
  })()`);
  console.log('remove 401 immediate:', JSON.stringify(removeFail));
  assert(removeFail.rowGone, 'row stayed visible while the failing remove request was in flight');
  assert(removeFail.elapsed < 250, 'remove handler waited for the failing request');

  await sleep(1800);
  const afterRemoveFail = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const target = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(ids.target)});
    const toasts = [...document.querySelectorAll('#toastRoot .toast')];
    const last = toasts[toasts.length - 1];
    return {
      targetTracks: target ? target.tracks.length : -1,
      rows: document.querySelectorAll('#view .track-row').length,
      lastToast: last?.querySelector('.toast-message')?.textContent || '',
    };
  })()`);
  const libraryAfterFail = await (await fetch(`${origin}/api/library`)).json();
  const serverTargetAfterFail = libraryAfterFail.playlists.find((entry) => entry.id === ids.target);
  console.log(
    'after remove 401:',
    JSON.stringify(afterRemoveFail),
    'server tracks:',
    serverTargetAfterFail?.tracks.length
  );
  assert(afterRemoveFail.targetTracks === 1, 'failed remove was not rolled back');
  assert(afterRemoveFail.rows === 1, 'playlist page did not restore the removed row');
  assert(serverTargetAfterFail?.tracks.length === 1, 'server lost the track after a failed remove');

  cdp.ws.close();
  console.log('playlist optimistic UI probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('playlist optimistic UI probe failed:', error.message);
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

'use strict';

// Playlist reorder queue probe. Boots the dev app with an ON playlist and checks
// that reorder requests are serialized, whenPlaylistIdle() waits for both a
// pointer drag and the reorder queue, a focus pull sync is deferred until the
// drag and queue settle, and a pull that lands mid-drag is discarded.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9372;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-reorder-queue-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function track(id, title, setVideoId) {
  return {
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist' }],
    album: null,
    duration: 180,
    thumb: '',
    type: 'song',
    setVideoId,
  };
}

const A = track('probe200001', 'Probe A', 'sv-a');
const B = track('probe200002', 'Probe B', 'sv-b');
const C = track('probe200003', 'Probe C', 'sv-c');
const playlistId = 'local_probe_reorder_queue';

fs.writeFileSync(
  path.join(profile, 'library.json'),
  JSON.stringify({
    playlists: [
      {
        id: playlistId,
        name: 'Probe Reorder Queue',
        description: '',
        thumb: '',
        tracks: [A, B, C],
        syncMode: 'on',
        origin: 'user',
        remotePlaylistId: 'PLprobe_reorder_queue',
        remoteOwned: true,
        remoteAccountId: 'probe@example.com',
        syncedTrackIds: [A.id, B.id, C.id],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
    settings: {},
  })
);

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
  const evaluate = async (expression, retries = 6) => {
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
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
      } catch (error) {
        // Startup is fast enough now that the first evaluate can race the
        // initial page navigation; retry transient context replacement.
        if (
          attempt < retries - 1 &&
          /Execution context was destroyed|Cannot find context|Inspected target navigated/i.test(error.message)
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
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      if (
        window.desktop &&
        document.querySelector('.nav-item[data-nav="home"]') &&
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

async function waitForRoute(cdp, id) {
  return cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === 'local-playlist' && state.route.params.id === ${JSON.stringify(id)}) {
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
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  assert(await waitForApp(cdp), 'app did not become ready');

  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${playlistId}"]')?.click()`);
  assert(await waitForRoute(cdp, playlistId), 'playlist did not open');
  await sleep(300);

  // A signed-in account is not needed for the queue itself; the focus sync path
  // only needs the public account projection to look signed in.
  console.log('installing probe fetch');
  const setup = await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    state.account.signedIn = true;
    state.account.email = 'probe@example.com';
    state.settings.useLoginForBrowse = true;
    window.__probe = {
      realFetch: window.fetch.bind(window),
      reorderActive: 0,
      reorderMax: 0,
      reorderStarts: [],
      reorderDelay: 250,
      syncCalls: 0,
      syncDelay: 120,
    };
    window.fetch = (url, options) => {
      const value = String(url);
      const probe = window.__probe;
      if (value.includes('/reorder')) {
        probe.reorderActive += 1;
        probe.reorderMax = Math.max(probe.reorderMax, probe.reorderActive);
        probe.reorderStarts.push(JSON.parse(options.body).trackId);
        return new Promise((resolve) => {
          setTimeout(() => {
            probe.reorderActive -= 1;
            resolve(new Response(JSON.stringify({
              changed: true,
              pushed: true,
              playlist: { updatedAt: Date.now() },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }, probe.reorderDelay);
        });
      }
      if (value.includes('/sync')) {
        probe.syncCalls += 1;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(new Response(JSON.stringify({
              synced: true,
              changed: false,
              playlist: { updatedAt: Date.now() },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }, probe.syncDelay);
        });
      }
      return probe.realFetch(url, options);
    };
    return { route: state.route.name, id: state.route.params.id };
  })()`);
  assert(setup.route === 'local-playlist' && setup.id === playlistId, 'probe route is wrong');
  console.log('probe fetch installed');

  // Serialized queue: three rapid moves produce at most one in-flight request
  // and start in the order they were queued.
  console.log('running queue test');
  const queue = await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    const probe = window.__probe;
    probe.reorderActive = 0;
    probe.reorderMax = 0;
    probe.reorderStarts = [];
    const ids = ${JSON.stringify([A.id, B.id, C.id])};
    const promises = ids.map((trackId) =>
      mod.enqueuePlaylistReorder(${JSON.stringify(playlistId)}, { trackId, predecessorId: null })
    );
    const editingDuring = mod.isPlaylistEditing(${JSON.stringify(playlistId)});
    const results = await Promise.all(promises);
    return {
      max: probe.reorderMax,
      starts: probe.reorderStarts,
      editingDuring,
      editingAfter: mod.isPlaylistEditing(${JSON.stringify(playlistId)}),
      results: results.length,
    };
  })()`);
  assert(queue.max === 1, `reorder queue ran ${queue.max} requests at once`);
  assert(queue.starts.join(',') === [A.id, B.id, C.id].join(','), `queue order is ${queue.starts.join(',')}`);
  assert(queue.editingDuring === true, 'queue did not mark the playlist as editing');
  assert(queue.editingAfter === false, 'queue did not clear the editing count');
  assert(queue.results === 3, 'queue lost a result');
  console.log('queue: one request at a time, FIFO order, editing count cleared');

  // whenPlaylistIdle() waits for a pointer drag and for the queue.
  console.log('running idle test');
  const idle = await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    const probe = window.__probe;
    probe.reorderDelay = 300;
    let dragResolved = false;
    mod.setPlaylistDragging(true, ${JSON.stringify(playlistId)});
    mod.whenPlaylistIdle(${JSON.stringify(playlistId)}).then(() => {
      dragResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const duringDrag = dragResolved;
    mod.setPlaylistDragging(false, ${JSON.stringify(playlistId)});
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterDrag = dragResolved;

    let queueResolved = false;
    const job = mod.enqueuePlaylistReorder(${JSON.stringify(playlistId)}, {
      trackId: ${JSON.stringify(A.id)},
      predecessorId: null,
    });
    mod.whenPlaylistIdle(${JSON.stringify(playlistId)}).then(() => {
      queueResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const duringQueue = queueResolved;
    await job;
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { duringDrag, afterDrag, duringQueue, afterQueue: queueResolved };
  })()`);
  assert(idle.duringDrag === false, 'whenPlaylistIdle resolved during a drag');
  assert(idle.afterDrag === true, 'whenPlaylistIdle did not resolve after the drag');
  assert(idle.duringQueue === false, 'whenPlaylistIdle resolved while a reorder was queued');
  assert(idle.afterQueue === true, 'whenPlaylistIdle did not resolve after the queue');
  console.log('idle: waits for the drag and the reorder queue');

  // A pull sync that arrives during a drag and a queued move waits for both,
  // then runs once.
  console.log('running deferred sync test');
  const deferred = await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    const probe = window.__probe;
    probe.syncCalls = 0;
    probe.reorderDelay = 450;
    mod.setPlaylistDragging(true, ${JSON.stringify(playlistId)});
    const job = mod.enqueuePlaylistReorder(${JSON.stringify(playlistId)}, {
      trackId: ${JSON.stringify(B.id)},
      predecessorId: null,
    });
    // Bypass the 15 s focus-sync throttle so this probe does not depend on
    // whether the window already received focus while the playlist was open.
    const realNow = Date.now;
    Date.now = () => realNow() + 20000;
    window.dispatchEvent(new Event('focus'));
    Date.now = realNow;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const duringDrag = probe.syncCalls;
    mod.setPlaylistDragging(false, ${JSON.stringify(playlistId)});
    await new Promise((resolve) => setTimeout(resolve, 160));
    const duringQueue = probe.syncCalls;
    await job;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { duringDrag, duringQueue, after: probe.syncCalls };
  })()`);
  assert(deferred.duringDrag === 0, `pull sync ran during the drag (${deferred.duringDrag})`);
  assert(deferred.duringQueue === 0, `pull sync ran during the queue (${deferred.duringQueue})`);
  assert(deferred.after === 1, `pull sync did not run after the queue (${deferred.after})`);
  console.log('pull sync: deferred through drag + queue, then ran once');

  // A pull response that lands while a drag is active is discarded.
  console.log('running mid-flight pull test');
  const midFlight = await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    const playlist = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(playlistId)});
    const before = playlist.tracks.map((entry) => entry.id).join(',');
    mod.setPlaylistDragging(true, ${JSON.stringify(playlistId)});
    const result = await mod.syncPlaylist(${JSON.stringify(playlistId)});
    const after = playlist.tracks.map((entry) => entry.id).join(',');
    mod.setPlaylistDragging(false, ${JSON.stringify(playlistId)});
    return { stale: result?.stale, before, after };
  })()`);
  assert(midFlight.stale === true, 'mid-drag pull was not marked stale');
  assert(midFlight.before === midFlight.after, 'mid-drag pull replaced the local order');
  console.log('mid-drag pull: discarded as stale, local order kept');

  await cdp.evaluate(`window.fetch = window.__probe.realFetch`);
  cdp.ws.close();
  child.kill();
  console.log('playlist reorder queue probe: all checks passed');
}

main().catch((error) => {
  console.error('playlist reorder queue probe failed:', error);
  if (stderr) console.error(stderr.slice(-4000));
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  process.exit(1);
});

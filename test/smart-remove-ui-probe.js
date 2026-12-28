'use strict';

// Smart remove UI probe. Boots the dev app with a seeded playlist and completed
// downloads, then checks: not downloaded, shared file (kept silently), and an
// unshared file deleted automatically. Every path uses the same
// "Removed from <playlist>" toast and no dialog.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9361;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-smart-remove-ui-'));
const downloadDir = path.join(profile, 'downloads');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TRACKS = {
  one: { id: 'probe000001', title: 'Probe Auto Delete', artist: 'Probe Artist' },
  two: { id: 'probe000002', title: 'Probe Standalone Shared', artist: 'Probe Artist' },
  three: { id: 'probe000003', title: 'Probe Linked Shared', artist: 'Probe Artist' },
  four: { id: 'probe000004', title: 'Probe Not Downloaded', artist: 'Probe Artist' },
  five: { id: 'probe000005', title: 'Probe Standalone Auto Delete', artist: 'Probe Artist' },
  six: { id: 'probe000006', title: 'Probe Second Standalone Auto Delete', artist: 'Probe Artist' },
};

function track(value) {
  return {
    id: value.id,
    title: value.title,
    artist: value.artist,
    artists: [{ name: value.artist }],
    album: null,
    duration: 180,
    thumb: '',
    type: 'song',
  };
}

function download(id, file, playlistId = '') {
  return {
    id,
    title: TRACKS[Object.keys(TRACKS).find((key) => TRACKS[key].id === id)]?.title || id,
    artist: 'Probe Artist',
    album: '',
    thumb: '',
    duration: 180,
    status: 'completed',
    progress: 100,
    size: 2048,
    file,
    error: '',
    attempts: 0,
    retryAt: 0,
    createdAt: Date.now(),
    queuedAt: Date.now(),
    completedAt: Date.now(),
    playlistId,
    playlistTitle: playlistId ? 'Probe Smart Remove' : '',
    batchId: playlistId,
    batchTitle: playlistId ? 'Probe Smart Remove' : '',
  };
}

fs.mkdirSync(downloadDir, { recursive: true });
const files = {
  one: path.join(downloadDir, 'probe000001.m4a'),
  two: path.join(downloadDir, 'probe000002.m4a'),
  three: path.join(downloadDir, 'probe000003.m4a'),
  five: path.join(downloadDir, 'probe000005.m4a'),
  six: path.join(downloadDir, 'probe000006.m4a'),
};
for (const file of Object.values(files)) fs.writeFileSync(file, Buffer.alloc(2048, 1));

const playlistId = 'local_probe_smart_ui';
const otherId = 'local_probe_smart_other';
// --user-data-dir points Electron's userData at the profile root, so the app
// reads <profile>/library.json (not <profile>/Just Beat/library.json).
fs.writeFileSync(
  path.join(profile, 'library.json'),
  JSON.stringify({
    playlists: [
      {
        id: playlistId,
        name: 'Probe Smart Remove',
        description: '',
        thumb: '',
        tracks: [
          track(TRACKS.one),
          track(TRACKS.two),
          track(TRACKS.three),
          track(TRACKS.four),
          track(TRACKS.five),
          track(TRACKS.six),
        ],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: otherId,
        name: 'Probe Other Playlist',
        description: '',
        thumb: '',
        tracks: [track(TRACKS.two), track(TRACKS.three)],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
    downloads: [
      download(TRACKS.one.id, files.one, playlistId),
      download(TRACKS.two.id, files.two),
      download(TRACKS.three.id, files.three, playlistId),
      download(TRACKS.five.id, files.five),
      download(TRACKS.six.id, files.six),
    ],
    settings: { downloadDir },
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

async function openRemoveMenu(cdp, id) {
  return cdp.evaluate(`(async () => {
    const row = document.querySelector('#view .track-row[data-id="${id}"]');
    if (!row) return { missing: true };
    row.querySelector('[data-action="track-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const item = document.querySelector('#menuRoot [data-menu="remove-from-playlist"]');
    if (!item) return { missing: true };
    item.click();
    return { clicked: true };
  })()`);
}

async function lastToast(cdp) {
  return cdp.evaluate(
    `document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || ''`
  );
}

async function rowExists(cdp, id) {
  return cdp.evaluate(`Boolean(document.querySelector('#view .track-row[data-id="${id}"]'))`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  assert(await waitForApp(cdp), 'app did not become ready');

  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${playlistId}"]').click()`);
  assert(await waitForRoute(cdp, 'local-playlist', playlistId), 'playlist did not open');
  await sleep(300);
  const rows = await cdp.evaluate(`document.querySelectorAll('#view .track-row').length`);
  assert(rows === 6, `expected 6 seeded rows, got ${rows}`);
  console.log('seeded playlist open with 6 rows');

  // 1. Not downloaded: remove immediately, no dialog.
  const notDownloaded = await openRemoveMenu(cdp, TRACKS.four.id);
  assert(notDownloaded.clicked, 'remove menu was missing for the not-downloaded track');
  await sleep(250);
  assert(!(await rowExists(cdp, TRACKS.four.id)), 'not-downloaded row stayed visible');
  const notDownloadedToast = await lastToast(cdp);
  assert(notDownloadedToast === 'Removed from Probe Smart Remove', `unexpected toast: ${notDownloadedToast}`);
  assert(
    !(await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)),
    'not-downloaded removal opened a dialog'
  );
  console.log('not downloaded: removed silently');

  // 2. Shared by another playlist: remove and keep the file without asking.
  const linkedShared = await openRemoveMenu(cdp, TRACKS.three.id);
  assert(linkedShared.clicked, 'remove menu was missing for the shared track');
  await sleep(250);
  assert(!(await rowExists(cdp, TRACKS.three.id)), 'shared row stayed visible');
  assert(
    (await lastToast(cdp)) === 'Removed from Probe Smart Remove',
    `unexpected shared toast: ${await lastToast(cdp)}`
  );
  assert(fs.existsSync(files.three), 'shared linked file was deleted');
  assert(
    !(await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)),
    'shared removal opened a file dialog'
  );
  console.log('shared linked file: removed, file kept silently, no dialog');

  // 3. Standalone download used by another playlist: same shared path.
  const standaloneShared = await openRemoveMenu(cdp, TRACKS.two.id);
  assert(standaloneShared.clicked, 'remove menu was missing for the standalone shared track');
  await sleep(250);
  assert(!(await rowExists(cdp, TRACKS.two.id)), 'standalone shared row stayed visible');
  assert(
    (await lastToast(cdp)) === 'Removed from Probe Smart Remove',
    `unexpected standalone shared toast: ${await lastToast(cdp)}`
  );
  assert(fs.existsSync(files.two), 'standalone shared file was deleted');
  console.log('standalone shared file: removed, file kept silently, no dialog');

  // 4. Downloaded and unshared: the file and its download entry are deleted
  // automatically, with no dialog and the normal toast.
  const unshared = await openRemoveMenu(cdp, TRACKS.one.id);
  assert(unshared.clicked, 'remove menu was missing for the unshared track');
  await sleep(1200);
  assert(!(await rowExists(cdp, TRACKS.one.id)), 'unshared row stayed visible');
  assert(!fs.existsSync(files.one), 'unshared removal left the audio file');
  assert(
    (await lastToast(cdp)) === 'Removed from Probe Smart Remove',
    `unexpected unshared toast: ${await lastToast(cdp)}`
  );
  assert(
    !(await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)),
    'unshared removal opened a dialog'
  );
  console.log('unshared file: row, file, and download entry removed silently');

  // 5. Standalone download not used by another playlist: deleted automatically.
  const standalone = await openRemoveMenu(cdp, TRACKS.five.id);
  assert(standalone.clicked, 'remove menu was missing for the standalone track');
  await sleep(1200);
  assert(!(await rowExists(cdp, TRACKS.five.id)), 'standalone row stayed visible');
  assert(!fs.existsSync(files.five), 'standalone removal left the audio file');
  assert(
    (await lastToast(cdp)) === 'Removed from Probe Smart Remove',
    `unexpected standalone toast: ${await lastToast(cdp)}`
  );
  console.log('standalone download: removed and deleted automatically');

  // 6. A second standalone download follows the same silent delete path; there
  // is no file dialog anymore.
  const secondStandalone = await openRemoveMenu(cdp, TRACKS.six.id);
  assert(secondStandalone.clicked, 'remove menu was missing for the second standalone track');
  await sleep(1200);
  assert(!(await rowExists(cdp, TRACKS.six.id)), 'second standalone row stayed visible');
  assert(!fs.existsSync(files.six), 'second standalone removal left the audio file');
  assert(
    (await lastToast(cdp)) === 'Removed from Probe Smart Remove',
    `unexpected second standalone toast: ${await lastToast(cdp)}`
  );
  assert(
    !(await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)),
    'second standalone removal opened a dialog'
  );
  console.log('second standalone download: removed and deleted automatically');

  const library = await (await fetch(`${new URL(page.url).origin}/api/library`)).json();
  const playlist = library.playlists.find((entry) => entry.id === playlistId);
  const other = library.playlists.find((entry) => entry.id === otherId);
  assert(playlist?.tracks.length === 0, `server playlist still has ${playlist?.tracks.length} tracks`);
  assert(other?.tracks.length === 2, 'other playlist changed');
  const downloads = await (await fetch(`${new URL(page.url).origin}/api/downloads`)).json();
  const ids = (Array.isArray(downloads) ? downloads : downloads.entries || []).map(
    (entry) => entry.id
  );
  assert(!ids.includes(TRACKS.one.id), 'deleted download entry still on the server');
  assert(ids.includes(TRACKS.two.id), 'standalone shared entry was removed');
  assert(ids.includes(TRACKS.three.id), 'linked shared entry was removed');
  assert(!ids.includes(TRACKS.five.id), 'standalone download entry was not removed');
  assert(!ids.includes(TRACKS.six.id), 'second standalone download entry was not removed');
  console.log('server state: playlist emptied, only shared downloads remain');

  cdp.ws.close();
  child.kill();
  console.log('smart remove UI probe: all checks passed');
}

main().catch((error) => {
  console.error('smart remove UI probe failed:', error);
  if (stderr) console.error(stderr.slice(-4000));
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  process.exit(1);
});

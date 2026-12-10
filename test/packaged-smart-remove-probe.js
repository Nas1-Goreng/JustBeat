'use strict';

// Throwaway probe: extract the release zip into a fresh folder, launch the
// packaged exe with a temp profile, and check Smart Remove on a seeded
// playlist. Verifies the shipped asar contains the change.

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const zip = path.join(__dirname, '..', '..', 'Just Beat-Desktop-Windows.zip');
const port = 9371;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-packaged-smart-remove-'));
const appDir = path.join(root, 'app');
const profile = path.join(root, 'profile');
const downloadDir = path.join(profile, 'downloads');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TRACKS = {
  downloaded: { id: 'probe000011', title: 'Probe Packaged Keep', artist: 'Probe Artist' },
  plain: { id: 'probe000012', title: 'Probe Packaged Plain', artist: 'Probe Artist' },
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

const playlistId = 'local_probe_packaged';
const audioFile = path.join(downloadDir, `${TRACKS.downloaded.id}.m4a`);

console.log('extracting', zip);
fs.mkdirSync(appDir, { recursive: true });
fs.mkdirSync(downloadDir, { recursive: true });
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zip.replace(/'/g, "''")}', '${appDir.replace(/'/g, "''")}')`,
  ],
  { stdio: 'inherit' }
);
fs.writeFileSync(audioFile, Buffer.alloc(2048, 1));
fs.writeFileSync(
  path.join(profile, 'library.json'),
  JSON.stringify({
    playlists: [
      {
        id: playlistId,
        name: 'Probe Packaged Smart Remove',
        description: '',
        thumb: '',
        tracks: [track(TRACKS.downloaded), track(TRACKS.plain)],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
    downloads: [
      {
        id: TRACKS.downloaded.id,
        title: TRACKS.downloaded.title,
        artist: TRACKS.downloaded.artist,
        album: '',
        thumb: '',
        duration: 180,
        status: 'completed',
        progress: 100,
        size: 2048,
        file: audioFile,
        error: '',
        attempts: 0,
        retryAt: 0,
        createdAt: Date.now(),
        queuedAt: Date.now(),
        completedAt: Date.now(),
        playlistId,
        playlistTitle: 'Probe Packaged Smart Remove',
        batchId: playlistId,
        batchTitle: 'Probe Packaged Smart Remove',
      },
    ],
    settings: { downloadDir },
  })
);

const extractedDir = fs.existsSync(path.join(appDir, 'Just Beat.exe'))
  ? appDir
  : path.join(appDir, 'Just Beat-Desktop-Windows');
const exe = path.join(extractedDir, 'Just Beat.exe');
if (!fs.existsSync(exe)) throw new Error(`Packaged exe not found: ${exe}`);
const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: extractedDir,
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
  for (let i = 0; i < 240; i += 1) {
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
  for (let i = 0; i < 240; i += 1) {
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForApp(cdp) {
  return cdp.evaluate(`(async () => {
    const deadline = Date.now() + 40000;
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

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const origin = new URL(page.url).origin;
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  assert(await waitForApp(cdp), 'app did not become ready');

  const health = await (await fetch(`${origin}/api/health`)).json();
  assert(health.ok === true, 'health check failed');
  assert(typeof health.ytdlp === 'string' && health.ytdlp.length > 0, 'yt-dlp was not resolved');
  console.log('health ok, ytdlp resolved');

  const precheck = await (
    await fetch(
      `${origin}/api/track-removal?trackId=${TRACKS.downloaded.id}&playlistId=${playlistId}`
    )
  ).json();
  assert(precheck.downloaded === true, 'seeded download was not detected');
  assert(precheck.isShared === false, 'seeded standalone download was reported shared');
  console.log('track-removal pre-check ok');

  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${playlistId}"]').click()`);
  assert(await waitForRoute(cdp, 'local-playlist', playlistId), 'playlist did not open');
  await sleep(300);
  const rows = await cdp.evaluate(`document.querySelectorAll('#view .track-row').length`);
  assert(rows === 2, `expected 2 seeded rows, got ${rows}`);
  console.log('packaged playlist open with 2 rows');

  const plain = await openRemoveMenu(cdp, TRACKS.plain.id);
  assert(plain.clicked, 'remove menu was missing for the not-downloaded track');
  await sleep(250);
  assert(
    !(await cdp.evaluate(`Boolean(document.querySelector('#view .track-row[data-id="${TRACKS.plain.id}"]'))`)),
    'not-downloaded row stayed visible'
  );
  console.log('not downloaded: removed silently');

  const downloaded = await openRemoveMenu(cdp, TRACKS.downloaded.id);
  assert(downloaded.clicked, 'remove menu was missing for the downloaded track');
  await sleep(1200);
  assert(
    !(await cdp.evaluate(`Boolean(document.querySelector('#view .track-row[data-id="${TRACKS.downloaded.id}"]'))`)),
    'unshared row stayed visible'
  );
  assert(!fs.existsSync(audioFile), 'packaged removal left the audio file');
  const toast = await cdp.evaluate(
    `document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || ''`
  );
  assert(
    toast === 'Removed from Probe Packaged Smart Remove',
    `unexpected packaged toast: ${toast}`
  );
  assert(
    !(await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)),
    'packaged removal opened a file dialog'
  );
  console.log('unshared file: row, file, and download entry removed silently');

  const library = await (await fetch(`${origin}/api/library`)).json();
  const playlist = library.playlists.find((entry) => entry.id === playlistId);
  assert(playlist?.tracks.length === 0, `server playlist still has ${playlist?.tracks.length} tracks`);
  const downloads = await (await fetch(`${origin}/api/downloads`)).json();
  const ids = (Array.isArray(downloads) ? downloads : downloads.entries || []).map(
    (entry) => entry.id
  );
  assert(!ids.includes(TRACKS.downloaded.id), 'download entry was not removed');
  console.log('server state: playlist and download entry emptied');

  cdp.ws.close();
  child.kill();
  console.log('packaged smart remove probe: all checks passed');
}

main().catch((error) => {
  console.error('packaged smart remove probe failed:', error);
  if (stderr) console.error(stderr.slice(-4000));
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  process.exit(1);
});

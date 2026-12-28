'use strict';

// Track menu "Remove from download" probe. Boots the dev app in a throwaway
// profile with a local playlist and a stubbed /api/downloads route, then checks:
//  - a completed download entry renders the menu action as "Remove from download";
//  - activating it sends DELETE /api/downloads/<id>, starts no POST download,
//    shows a success toast, and removes the entry from live state;
//  - a non-downloaded track still shows "Download" and POSTs a new download
//    without any DELETE;
//  - a rejected DELETE shows an error toast with the server message and starts
//    no new download.
// Run from desktop-app/: node test/track-menu-remove-download-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9362);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-remove-download-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const child = spawn(
  electron,
  ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`],
  {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, APPDATA: profile },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(
    JSON.stringify({
      pass: false,
      probe: 'track-menu-remove-download',
      error: 'probe watchdog timed out',
    })
  );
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
      consoleErrors.push(message.params.args.map((arg) => arg.value || arg.description || '').join(' '));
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
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn, timeout = 4000, step = 25) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (fn()) return true;
      } catch {
        // Keep waiting while the UI settles.
      }
      await sleep(step);
    }
    return false;
  };

  const T_DOWNLOADED = 'rmdlprobe01';
  const T_PLAIN = 'rmdlprobe02';
  const T_FAIL = 'rmdlprobe03';
  const PLAYLIST_ID = 'local_remove_download_probe';

  const makeTrack = (id, title) => ({
    id: id,
    title: title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: null,
    duration: 180,
    thumb: '',
    type: 'song',
  });
  const playlist = {
    id: PLAYLIST_ID,
    name: 'Probe Remove Download',
    description: '',
    thumb: '',
    tracks: [
      makeTrack(T_DOWNLOADED, 'Probe Downloaded'),
      makeTrack(T_PLAIN, 'Probe Plain'),
      makeTrack(T_FAIL, 'Probe Failing Download'),
    ],
    syncMode: 'off',
    origin: 'user',
    createdAt: 1760000000000,
    updatedAt: 1760000000000,
  };

  const response = (data, status) => ({
    ok: status >= 200 && status < 300,
    status: status,
    json: async () => data,
  });
  const pngBytes = () => {
    const bin = atob('${PNG_1X1}');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };

  let downloads = [
    {
      id: T_DOWNLOADED,
      title: 'Probe Downloaded',
      artist: 'Probe Artist',
      status: 'completed',
      progress: 100,
      size: 2048,
      exists: true,
      error: '',
    },
    {
      id: T_FAIL,
      title: 'Probe Failing Download',
      artist: 'Probe Artist',
      status: 'completed',
      progress: 100,
      size: 2048,
      exists: true,
      error: '',
    },
  ];
  const requests = [];
  const failDeleteIds = new Set([T_FAIL]);
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const options = init || {};
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((input && input.method) || options.method || 'GET').toUpperCase();
    const urlPath = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (urlPath === '/api/downloads' || urlPath.startsWith('/api/downloads/')) {
      requests.push({
        method: method,
        path: urlPath,
        body: typeof options.body === 'string' ? options.body : '',
      });
      if (method === 'GET' && urlPath === '/api/downloads') {
        return Promise.resolve(response(downloads.slice(), 200));
      }
      if (method === 'POST' && urlPath === '/api/downloads') {
        let parsed = {};
        try {
          parsed = JSON.parse(options.body || '{}');
        } catch {
          parsed = {};
        }
        const track = parsed.track || {};
        const id = String(track.id || '');
        if (id && !downloads.some((entry) => entry.id === id)) {
          downloads = downloads.concat([
            {
              id: id,
              title: track.title || '',
              artist: track.artist || '',
              status: 'queued',
              progress: 0,
              size: 0,
              exists: false,
              error: '',
            },
          ]);
        }
        return Promise.resolve(response({ id: id, status: 'queued' }, 200));
      }
      if (method === 'DELETE' && urlPath.startsWith('/api/downloads/')) {
        const id = decodeURIComponent(urlPath.slice('/api/downloads/'.length));
        if (failDeleteIds.has(id)) {
          return Promise.resolve(response({ error: 'Probe removal refused' }, 500));
        }
        downloads = downloads.filter((entry) => entry.id !== id);
        return Promise.resolve(response({ deleted: 1 }, 200));
      }
      return Promise.resolve(response({}, 200));
    }
    if (urlPath.startsWith('/api/cover') || urlPath.startsWith('/api/image')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: async () => new Blob([pngBytes()], { type: 'image/png' }),
        json: async () => ({}),
      });
    }
    return realFetch(input, init);
  };

  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name: name, detail: detail === undefined ? null : detail });
  };
  const lastToast = () => {
    const nodes = document.querySelectorAll('#toastRoot .toast');
    const node = nodes[nodes.length - 1];
    if (!node) return null;
    const label = node.querySelector('.toast-message');
    return {
      message: label ? label.textContent : '',
      className: String(node.className || ''),
    };
  };

  try {
    const mod = await import('/js/state.js');
    const state = mod.state;

    state.library.playlists = [playlist];
    // Absorb any downloads refresh that was already in flight before the stub,
    // then load the probe's simulated downloads list through the stub.
    await mod.refreshDownloads();
    await mod.refreshDownloads();
    mod.emit('library:changed');
    await sleep(150);

    const nav = document.querySelector('#playlistNav .side-playlist[data-id="' + PLAYLIST_ID + '"]');
    if (nav) nav.click();
    const routeOpened = await waitFor(
      () =>
        state.route.name === 'local-playlist' &&
        state.route.params &&
        state.route.params.id === PLAYLIST_ID &&
        document.querySelectorAll('#view .track-row[data-id]').length === 3,
      5000
    );
    await sleep(250);
    results.boot = {
      routeOpened: routeOpened,
      route: state.route.name,
      rows: document.querySelectorAll('#view .track-row[data-id]').length,
      downloads: state.downloads.map((entry) => ({ id: entry.id, status: entry.status, exists: entry.exists })),
    };
    check(
      'seeded local playlist opens with the three probe rows',
      routeOpened && results.boot.rows === 3 && results.boot.downloads.length === 2,
      results.boot
    );

    const startDownloadMenuAction = async (id) => {
      const before = requests.length;
      const row = document.querySelector('#view .track-row[data-id="' + id + '"]');
      const trigger = row ? row.querySelector('[data-action="track-menu"]') : null;
      if (!trigger) return { opened: false, label: '', before: before, error: 'missing row menu trigger' };
      const idle = await waitFor(() => {
        const root = document.querySelector('#menuRoot');
        return !root || (!root.classList.contains('open') && !root.classList.contains('closing'));
      }, 1500);
      if (!idle) await sleep(120);
      trigger.click();
      const opened = await waitFor(() => {
        const root = document.querySelector('#menuRoot');
        return Boolean(root && root.classList.contains('open') && root.querySelector('.context-menu'));
      }, 2500);
      const item = document.querySelector('#menuRoot [data-menu="download"]');
      const label = item ? item.textContent.replace(/\s+/g, ' ').trim() : '';
      if (!opened || !item) {
        return { opened: opened, label: label, before: before, error: 'download menu item missing' };
      }
      item.click();
      return { opened: true, label: label, before: before, error: '' };
    };

    // 1. Already downloaded: action reads "Remove from download"; activating
    // sends DELETE, starts no POST download, and shows a success toast.
    const removedStart = await startDownloadMenuAction(T_DOWNLOADED);
    const removedSettled = await waitFor(() => {
      const slice = requests.slice(removedStart.before);
      const toast = lastToast();
      return (
        slice.some((entry) => entry.method === 'DELETE') &&
        Boolean(toast && toast.message === 'Removed from download')
      );
    }, 4000);
    await sleep(180);
    const removedRequests = requests.slice(removedStart.before);
    const removedToast = lastToast();
    results.downloadedRemoval = {
      start: removedStart,
      settled: removedSettled,
      requests: removedRequests,
      toast: removedToast,
      downloadsAfter: state.downloads.map((entry) => entry.id),
    };
    check(
      'downloaded track menu action reads exactly "Remove from download"',
      removedStart.opened && removedStart.label === 'Remove from download',
      removedStart
    );
    check(
      'activating "Remove from download" sends DELETE /api/downloads/<id>',
      removedRequests.some(
        (entry) => entry.method === 'DELETE' && entry.path === '/api/downloads/' + T_DOWNLOADED
      ),
      removedRequests
    );
    check(
      'removing a download does not start a new download',
      removedSettled && !removedRequests.some((entry) => entry.method === 'POST'),
      removedRequests
    );
    check(
      'removing a download shows a success toast',
      Boolean(
        removedToast &&
          removedToast.message === 'Removed from download' &&
          /\bsuccess\b/.test(removedToast.className)
      ),
      removedToast
    );
    check(
      'removing a download clears the entry from live state',
      !results.downloadedRemoval.downloadsAfter.includes(T_DOWNLOADED),
      results.downloadedRemoval.downloadsAfter
    );

    // 2. Not downloaded: still "Download"; activating POSTs a download with no
    // DELETE for that track.
    const plainStart = await startDownloadMenuAction(T_PLAIN);
    const plainSettled = await waitFor(() => {
      const slice = requests.slice(plainStart.before);
      const toast = lastToast();
      return (
        slice.some((entry) => entry.method === 'POST' && entry.path === '/api/downloads') &&
        Boolean(toast && toast.message.indexOf('Probe Plain') >= 0)
      );
    }, 4000);
    await sleep(180);
    const plainRequests = requests.slice(plainStart.before);
    const plainToast = lastToast();
    let plainPostId = '';
    const plainPost = plainRequests.find(
      (entry) => entry.method === 'POST' && entry.path === '/api/downloads'
    );
    if (plainPost) {
      try {
        plainPostId = String(JSON.parse(plainPost.body || '{}').track?.id || '');
      } catch {
        plainPostId = '';
      }
    }
    results.plainDownload = {
      start: plainStart,
      settled: plainSettled,
      requests: plainRequests,
      toast: plainToast,
      postId: plainPostId,
    };
    check(
      'non-downloaded track menu action still reads exactly "Download"',
      plainStart.opened && plainStart.label === 'Download',
      plainStart
    );
    check(
      'activating "Download" POSTs /api/downloads for the track without any DELETE',
      plainSettled &&
        plainPostId === T_PLAIN &&
        !plainRequests.some((entry) => entry.method === 'DELETE'),
      results.plainDownload
    );

    // 3. Failure path: a rejected DELETE shows the server error toast and does
    // not fall back to starting a download.
    const failStart = await startDownloadMenuAction(T_FAIL);
    const failSettled = await waitFor(() => {
      const slice = requests.slice(failStart.before);
      const toast = lastToast();
      return (
        slice.some((entry) => entry.method === 'DELETE') &&
        Boolean(toast && toast.message === 'Probe removal refused')
      );
    }, 4000);
    await sleep(180);
    const failRequests = requests.slice(failStart.before);
    const failToast = lastToast();
    results.failedRemoval = {
      start: failStart,
      settled: failSettled,
      requests: failRequests,
      toast: failToast,
      downloadsAfter: state.downloads.map((entry) => entry.id),
    };
    check(
      'failing track menu action reads exactly "Remove from download"',
      failStart.opened && failStart.label === 'Remove from download',
      failStart
    );
    check(
      'rejected DELETE shows an error toast with the error message',
      Boolean(
        failToast &&
          failToast.message === 'Probe removal refused' &&
          /\berror\b/.test(failToast.className)
      ),
      failToast
    );
    check(
      'rejected DELETE starts no new download',
      failSettled && !failRequests.some((entry) => entry.method === 'POST'),
      failRequests
    );
    check(
      'rejected DELETE sends only the targeted remove request',
      failRequests.some(
        (entry) => entry.method === 'DELETE' && entry.path === '/api/downloads/' + T_FAIL
      ) && !failRequests.some((entry) => entry.method === 'DELETE' && entry.path !== '/api/downloads/' + T_FAIL),
      failRequests
    );
  } finally {
    window.fetch = realFetch;
  }

  return { results: results, failures: failures, pass: failures.length === 0 };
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

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  let booted = false;
  for (let i = 0; i < 80 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && s.state.route && s.state.route.name === 'home' && s.state.home && document.querySelector('#playlistNav')); } catch { return false; } })()"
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
    ],
  });

  const report = await cdp.evaluate(PROBE_BODY);
  const failures = report.failures.slice();

  const cleanup = await killAndRemoveProfile();
  if (!cleanup.processExited) {
    failures.push({ name: 'Electron process tree exits before exit', detail: cleanup });
  }
  if (!cleanup.profileRemoved) {
    failures.push({ name: 'temp profile is removed before exit', detail: cleanup });
  }

  console.log(
    JSON.stringify(
      {
        pass: failures.length === 0,
        probe: 'track-menu-remove-download',
        failures: failures,
        results: report.results,
        cleanup: cleanup,
        coverStubbed: cdp.state.coverStubbed,
        consoleErrors: cdp.consoleErrors,
      },
      null,
      2
    )
  );
  if (failures.length) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(
      JSON.stringify({
        pass: false,
        probe: 'track-menu-remove-download',
        error: error.message,
      })
    );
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

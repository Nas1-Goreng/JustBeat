'use strict';

// Playlist download UI probe. Boots the real renderer in an isolated profile,
// then checks the Download action, the progress banner, the Downloaded badge,
// the Library card badge, the offline "Not downloaded" labels, and the
// account-only "Save & download" label.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9352;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-download-ui-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let origin = '';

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
    for (let attempt = 0; attempt < 40; attempt += 1) {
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
        if (/Execution context was destroyed|Cannot find context|Failed to fetch dynamically imported module|Importing a module script failed/i.test(error.message)) {
          await sleep(250);
          continue;
        }
        throw error;
      }
    }
    throw new Error('Execution context did not stabilize');
  };
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForApp(cdp) {
  return cdp.evaluate(`(async () => {
    const { state } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (
        window.desktop &&
        state.route &&
        state.route.name === 'home' &&
        state.home &&
        document.querySelector('#playlistNav') &&
        document.querySelector('.nav-item[data-nav="home"]')
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  origin = new URL(page.url).origin;
  const cdp = connect(page);
  await cdp.ready;
  assert(await waitForApp(cdp), 'app did not finish booting');

  const partial = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const track = (id, title) => ({ id, title, artist: 'Probe', type: 'song' });
    state.library.playlists = [{
      id: 'local_dl',
      name: 'Download Me',
      syncMode: 'off',
      tracks: [track('dddddddddd1', 'One'), track('dddddddddd2', 'Two'), track('dddddddddd3', 'Three')],
    }];
    state.downloads = [
      { id: 'dddddddddd1', status: 'completed', exists: true },
      { id: 'dddddddddd2', status: 'completed', exists: true },
      { id: 'dddddddddd3', status: 'queued', exists: false, playlistId: 'local_dl' },
    ];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 120));
    document.querySelector('#playlistNav .side-playlist[data-id="local_dl"]').click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    return {
      route: state.route.name,
      button: document.querySelector('[data-action="download-local-playlist"]')?.textContent.trim() || '',
      badge: document.querySelector('#playlistDownloadBadge')?.textContent.trim() || '',
      banner: document.querySelector('#playlistDownloadBanner')?.textContent.replace(/\\s+/g, ' ').trim() || '',
      cancel: Boolean(document.querySelector('[data-action="cancel-playlist-download"]')),
      rows: document.querySelectorAll('#view .track-row').length,
      layout: (() => {
        const row = document.querySelector('#view .track-row');
        const num = row?.querySelector('.track-num')?.getBoundingClientRect();
        const slot = row?.querySelector('.track-download')?.getBoundingClientRect();
        const art = row?.querySelector('.track-art')?.getBoundingClientRect();
        return {
          children: row?.children.length || 0,
          ordered: Boolean(num && slot && art) && num.right <= slot.left && slot.right <= art.left,
          slotWidth: Math.round(slot?.width || 0),
        };
      })(),
      indicators: [...document.querySelectorAll('#view .track-row')].map((row) => {
        const slot = row.querySelector('.track-download');
        return {
          id: row.dataset.id,
          state: slot?.dataset.state || '',
          progress: slot?.dataset.progress || '',
          title: slot?.title || '',
          downloaded: Boolean(row.querySelector('.track-dl-mark.downloaded')),
          queued: Boolean(row.querySelector('.track-dl-mark.queued')),
          ring: Boolean(row.querySelector('.download-ring-progress')),
        };
      }),
      sidebar: (() => {
        const row = document.querySelector('#playlistNav .side-playlist[data-id="local_dl"]');
        const progress = row?.querySelector('.side-playlist-progress');
        const fill = progress?.querySelector('span');
        return {
          icon: row?.querySelector('.side-playlist-icon')?.dataset.icon || '',
          progressHidden: progress?.hidden ?? null,
          progressWidth: fill?.style.width || '',
          progressTitle: progress?.title || '',
          progressHeight: progress ? getComputedStyle(progress).height : '',
          progressColor: fill ? getComputedStyle(fill).backgroundColor : '',
          doneHidden: row?.querySelector('.side-playlist-done')?.hidden ?? null,
        };
      })(),
    };
  })()`);

  assert(partial.route === 'local-playlist', `route is ${partial.route}`);
  assert(partial.button.includes('Download'), `download button missing: ${partial.button}`);
  assert(partial.badge.includes('2/3'), `partial badge is ${partial.badge}`);
  assert(partial.banner.includes('Downloading playlist'), `banner is ${partial.banner}`);
  assert(partial.banner.includes('2/3'), `banner progress is ${partial.banner}`);
  assert(partial.cancel, 'banner Cancel button missing');
  assert(partial.rows === 3, `playlist rendered ${partial.rows} rows`);
  assert(partial.layout.children === 8, `track row has ${partial.layout.children} cells`);
  assert(partial.layout.ordered, 'download slot is not between the track number and artwork');
  assert(partial.layout.slotWidth === 20, `download slot is ${partial.layout.slotWidth}px wide`);
  const partialById = Object.fromEntries(partial.indicators.map((entry) => [entry.id, entry]));
  assert(partialById.dddddddddd1?.downloaded, 'completed row has no check mark');
  assert(partialById.dddddddddd2?.downloaded, 'second completed row has no check mark');
  assert(partialById.dddddddddd3?.queued, 'queued row has no clock');
  assert(partialById.dddddddddd3?.title === 'Queued', `queued title is ${partialById.dddddddddd3?.title}`);
  console.log('track row downloaded and queued indicators: ok');

  assert(partial.sidebar.icon === 'folder', `local playlist icon is ${partial.sidebar.icon}`);
  assert(partial.sidebar.progressHidden === false, 'sidebar progress bar stayed hidden');
  assert(partial.sidebar.progressWidth === '67%', `sidebar progress is ${partial.sidebar.progressWidth}`);
  assert(
    partial.sidebar.progressTitle === '2 of 3 downloaded',
    `sidebar progress title is ${partial.sidebar.progressTitle}`
  );
  assert(partial.sidebar.progressHeight === '2px', `sidebar bar height is ${partial.sidebar.progressHeight}`);
  assert(
    partial.sidebar.progressColor === 'rgb(242, 184, 198)',
    `sidebar bar color is ${partial.sidebar.progressColor}`
  );
  assert(partial.sidebar.doneHidden === true, 'sidebar check appeared before completion');
  console.log('sidebar partial progress bar: ok');

  const ring = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const views = await import(${JSON.stringify(origin)} + '/js/views.js');
    state.downloads = [
      { id: 'dddddddddd1', status: 'completed', exists: true },
      { id: 'dddddddddd2', status: 'downloading', exists: false, progress: 42 },
      { id: 'dddddddddd3', status: 'error', exists: false, error: 'HTTP Error 404' },
    ];
    emit('downloads:changed', state.downloads);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const slot = document.querySelector('.track-row[data-id="dddddddddd2"] .track-download');
    const circle = slot?.querySelector('.download-ring-progress');
    const firstOffset = circle?.getAttribute('stroke-dashoffset') || '';
    const firstTitle = slot?.title || '';
    const firstState = slot?.dataset.state || '';
    const firstNode = circle;
    state.downloads[1].progress = 78;
    emit('downloads:changed', state.downloads);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = document.querySelector('.track-row[data-id="dddddddddd2"] .track-download');
    const afterCircle = after?.querySelector('.download-ring-progress');
    const secondOffset = afterCircle?.getAttribute('stroke-dashoffset') || '';
    const afterState = after?.dataset.state || '';
    const afterTitle = after?.title || '';
    const afterProgress = after?.dataset.progress || '';
    const errorSlot = document.querySelector('.track-row[data-id="dddddddddd3"] .track-download');
    const errorState = errorSlot?.dataset.state || '';
    const errorTitle = errorSlot?.title || '';
    const errorMark = Boolean(
      document.querySelector('.track-row[data-id="dddddddddd3"] .track-dl-mark.failed')
    );
    state.downloads = [];
    emit('downloads:changed', state.downloads);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const emptySlot = document.querySelector('.track-row[data-id="dddddddddd1"] .track-download');
    return {
      firstState,
      firstTitle,
      firstOffset,
      secondOffset,
      sameCircle: Boolean(firstNode) && afterCircle === firstNode,
      expectedFirst: views.downloadRingOffset(42).toFixed(2),
      expectedSecond: views.downloadRingOffset(78).toFixed(2),
      afterState,
      afterTitle,
      afterProgress,
      errorState,
      errorTitle,
      errorMark,
      emptyState: emptySlot?.dataset.state || '',
      emptyChildren: emptySlot?.children.length ?? -1,
      emptyWidth: Math.round(emptySlot?.getBoundingClientRect().width || 0),
    };
  })()`);
  assert(ring.firstState === 'downloading', `downloading slot state is ${ring.firstState}`);
  assert(ring.firstTitle === 'Downloading 42%', `downloading title is ${ring.firstTitle}`);
  assert(ring.firstOffset === ring.expectedFirst, `first ring offset is ${ring.firstOffset}`);
  assert(ring.sameCircle, 'progress tick replaced the ring node instead of patching it');
  assert(ring.afterState === 'downloading', `second downloading state is ${ring.afterState}`);
  assert(ring.afterTitle === 'Downloading 78%', `second downloading title is ${ring.afterTitle}`);
  assert(ring.afterProgress === '78', `second progress attribute is ${ring.afterProgress}`);
  assert(ring.secondOffset === ring.expectedSecond, `second ring offset is ${ring.secondOffset}`);
  assert(ring.errorState === 'error', `error slot state is ${ring.errorState}`);
  assert(ring.errorTitle === 'Download failed', `error title is ${ring.errorTitle}`);
  assert(ring.errorMark, 'error row has no red exclamation');
  assert(ring.emptyState === 'none', `empty slot state is ${ring.emptyState}`);
  assert(ring.emptyChildren === 0, `empty slot has ${ring.emptyChildren} children`);
  assert(ring.emptyWidth === 20, `empty slot collapsed to ${ring.emptyWidth}px`);
  console.log('track row progress ring, in-place tick, error mark and placeholder: ok');

  const complete = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    state.downloads = [
      { id: 'dddddddddd1', status: 'completed', exists: true },
      { id: 'dddddddddd2', status: 'completed', exists: true },
      { id: 'dddddddddd3', status: 'completed', exists: true },
    ];
    emit('downloads:changed', state.downloads);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      badge: document.querySelector('#playlistDownloadBadge')?.textContent.trim() || '',
      banner: document.querySelector('#playlistDownloadBanner')?.textContent.trim() || '',
      sidebar: (() => {
        const row = document.querySelector('#playlistNav .side-playlist[data-id="local_dl"]');
        const progress = row?.querySelector('.side-playlist-progress');
        const done = row?.querySelector('.side-playlist-done');
        return {
          progressHidden: progress?.hidden ?? null,
          doneHidden: done?.hidden ?? null,
          doneIcon: done?.dataset.icon || '',
        };
      })(),
    };
  })()`);
  assert(complete.badge.includes('Downloaded'), `complete badge is ${complete.badge}`);
  assert(complete.banner === '', 'banner stayed visible after completion');
  assert(complete.sidebar.progressHidden === true, 'sidebar progress bar stayed visible after completion');
  assert(complete.sidebar.doneHidden === false, 'sidebar completion check stayed hidden');
  console.log('completed badge and banner removal: ok');

  const library = await cdp.evaluate(`(async () => {
    const { emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    document.querySelector('[data-action="nav-library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const card = document.querySelector('#view .card.local-playlist[data-id="local_dl"]');
    return {
      title: card?.querySelector('.card-title')?.textContent || '',
      badge: card?.querySelector('.download-badge')?.textContent.trim() || '',
      icon: card?.querySelector('.playlist-fallback')?.dataset.icon || '',
    };
  })()`);
  assert(library.title === 'Download Me', `library card title is ${library.title}`);
  assert(library.badge.includes('Downloaded'), `library card badge is ${library.badge}`);
  console.log('library card badge: ok');

  const offline = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    document.querySelector('#playlistNav .side-playlist[data-id="local_dl"]').click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    state.downloads = [{ id: 'dddddddddd1', status: 'completed', exists: true }];
    emit('downloads:changed', state.downloads);
    const proto = Object.getPrototypeOf(navigator);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'onLine');
    let applied = false;
    try {
      Object.defineProperty(proto, 'onLine', { configurable: true, get: () => false });
      applied = navigator.onLine === false;
    } catch {
      applied = false;
    }
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = {
      applied,
      missing: [...document.querySelectorAll('#view .offline-missing')].map((el) => el.textContent.trim()),
      rows: document.querySelectorAll('#view .track-row').length,
    };
    if (descriptor) Object.defineProperty(proto, 'onLine', descriptor);
    return result;
  })()`);
  assert(offline.applied, 'could not simulate offline mode');
  assert(offline.rows === 3, `offline playlist rendered ${offline.rows} rows`);
  assert(offline.missing.length === 2, `expected 2 not-downloaded labels, got ${offline.missing.length}`);
  assert(offline.missing.every((text) => text.includes('Not downloaded')), 'offline label text is wrong');
  console.log('offline "Not downloaded" labels: ok');

  const remote = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    state.account.signedIn = true;
    state.account.email = 'download-ui@example.com';
    state.account.name = 'Download UI';
    state.accountPlaylists = [{ id: 'VLPLsave', title: 'Save Me', trackCount: 2 }];
    state.library.playlists = [];
    state.downloads = [{ id: 'ssssssssss1', status: 'completed', exists: true }];
    emit('library:changed');
    emit('downloads:changed', state.downloads);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const originalFetch = window.fetch;
    let queued = [];
    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    window.fetch = async (url, options) => {
      const text = String(url);
      if (text.includes('/api/playlist/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            kind: 'playlist',
            id: 'VLPLsave',
            remotePlaylistId: 'PLsave',
            title: 'Save Me',
            subtitle: '2 songs',
            description: '',
            meta: '',
            thumb: '',
            savable: true,
            owned: false,
            tracks: [
              { id: 'ssssssssss1', title: 'Save One', artist: 'Probe', type: 'song' },
              { id: 'ssssssssss2', title: 'Save Two', artist: 'Probe', type: 'song' },
            ],
          }),
        };
      }
      if (text.includes('/api/saved/playlist')) {
        const body = JSON.parse(options.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            saved: true,
            pushed: false,
            localOnly: true,
            playlist: {
              id: body.localId,
              name: 'Save Me',
              tracks: body.playlist.tracks,
              syncMode: 'remote',
              remotePlaylistId: 'PLsave',
              remoteOwned: false,
              remoteSaved: true,
            },
          }),
        };
      }
      if (text.includes('/api/downloads/batch')) {
        queued = [
          { id: 'ssssssssss1', status: 'queued', exists: false },
          { id: 'ssssssssss2', status: 'queued', exists: false },
        ];
        return response({ queued: 2, skipped: 0, accountMismatch: false });
      }
      if (text.includes('/api/downloads')) return response(queued);
      return originalFetch(url, options);
    };
    document.querySelector('#playlistNav .side-playlist[data-id="VLPLsave"]').click();
    const deadline = Date.now() + 5000;
    let button = null;
    while (Date.now() < deadline) {
      button = document.querySelector('[data-action="save-download-remote-playlist"]');
      if (button) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const before = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      id: el.dataset.id,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon || '',
      action: el.dataset.action || '',
    }));
    button?.click();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const after = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      id: el.dataset.id,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon || '',
      action: el.dataset.action || '',
      title: el.querySelector('.side-playlist-name')?.textContent || '',
    }));
    const result = {
      route: state.route.name,
      title: state.page?.title || '',
      button: button?.textContent.replace(/\\s+/g, ' ').trim() || '',
      before,
      after,
      mirrors: state.library.playlists.map((entry) => ({
        id: entry.id,
        syncMode: entry.syncMode,
        remotePlaylistId: entry.remotePlaylistId,
      })),
    };
    window.fetch = originalFetch;
    return result;
  })()`);
  assert(remote.route === 'playlist', `remote route is ${remote.route}`);
  assert(remote.title === 'Save Me', `remote page title is ${remote.title}`);
  assert(remote.button.includes('Save & download'), `remote download button is ${remote.button}`);
  assert(remote.before.length === 1 && remote.before[0].icon === 'cloud', 'account-only row is not a plain cloud');
  assert(remote.before[0].action === 'open-remote-playlist', 'account-only row opened the wrong route');
  assert(remote.after.length === 1, `sidebar rendered ${remote.after.length} rows after save`);
  assert(remote.after[0].icon === 'cloudDownload', `saved mirror icon is ${remote.after[0].icon}`);
  assert(remote.after[0].action === 'open-local-playlist', `saved mirror action is ${remote.after[0].action}`);
  assert(remote.after[0].title === 'Save Me', `saved mirror title is ${remote.after[0].title}`);
  assert(remote.mirrors.length === 1 && remote.mirrors[0].syncMode === 'remote', 'saved mirror was not created');
  assert(remote.mirrors[0].remotePlaylistId === 'PLsave', 'saved mirror lost the remote id');
  console.log('account-only Save & download creates one cloudDownload sidebar row: ok');

  const downloadOnly = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tracks = [
      { id: 'oooooooooo1', title: 'Owned One', artist: 'Probe', type: 'song' },
      { id: 'oooooooooo2', title: 'Owned Two', artist: 'Probe', type: 'song' },
    ];
    state.account.signedIn = true;
    state.account.email = 'download-only@example.com';
    state.account.name = 'Download Only';
    state.accountPlaylists = [{ id: 'VLPLowned', title: 'Owned Download', trackCount: 2 }];
    state.library.playlists = [];
    state.downloads = [];
    emit('library:changed');
    emit('downloads:changed', state.downloads);
    await sleep(120);
    const originalFetch = window.fetch;
    let batchBody = null;
    let queued = [];
    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    window.fetch = async (url, options) => {
      const text = String(url);
      if (text.includes('/api/playlist/')) {
        return response({
          kind: 'playlist',
          id: 'VLPLowned',
          remotePlaylistId: 'PLowned',
          title: 'Owned Download',
          subtitle: '2 songs',
          description: '',
          meta: '',
          thumb: '',
          savable: false,
          remoteOwned: true,
          tracks,
        });
      }
      if (text.includes('/api/downloads/batch')) {
        batchBody = JSON.parse(options.body);
        queued = tracks.map((track) => ({
          id: track.id,
          status: 'queued',
          exists: false,
          playlistId: batchBody.localId,
        }));
        return response({
          queued: 2,
          skipped: 0,
          accountMismatch: false,
          playlist: {
            id: batchBody.localId,
            name: 'Owned Download',
            description: '',
            thumb: '',
            tracks,
            syncMode: 'remote',
            origin: 'youtube',
            remotePlaylistId: 'PLowned',
            remoteOwned: Boolean(batchBody.playlist?.remoteOwned),
            remoteSaved: true,
          },
        });
      }
      if (text.includes('/api/downloads')) return response(queued);
      return originalFetch(url, options);
    };
    document.querySelector('#playlistNav .side-playlist[data-id="VLPLowned"]').click();
    const deadline = Date.now() + 5000;
    let button = null;
    while (Date.now() < deadline) {
      button = document.querySelector('[data-action="download-remote-page"]');
      if (button) break;
      await sleep(100);
    }
    const before = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      id: el.dataset.id,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon || '',
      action: el.dataset.action || '',
    }));
    button?.click();
    await sleep(300);
    const after = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      id: el.dataset.id,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon || '',
      action: el.dataset.action || '',
      title: el.querySelector('.side-playlist-name')?.textContent || '',
    }));
    const mirror = state.library.playlists.find((entry) => entry.remotePlaylistId === 'PLowned') || null;
    state.downloads = [
      { id: 'oooooooooo1', status: 'completed', exists: true },
      { id: 'oooooooooo2', status: 'downloading', exists: false, progress: 30, playlistId: mirror?.id || '' },
    ];
    emit('downloads:changed', state.downloads);
    await sleep(100);
    const row = document.querySelector('#playlistNav .side-playlist[data-id="' + (mirror?.id || '') + '"]');
    const progress = row?.querySelector('.side-playlist-progress');
    const result = {
      route: state.route.name,
      page: state.page?.title || '',
      button: button?.textContent.replace(/\\s+/g, ' ').trim() || '',
      before,
      after,
      batchBody,
      mirror: mirror
        ? {
            id: mirror.id,
            syncMode: mirror.syncMode,
            remotePlaylistId: mirror.remotePlaylistId,
            remoteOwned: mirror.remoteOwned,
            tracks: mirror.tracks.length,
          }
        : null,
      progress: {
        hidden: progress?.hidden ?? null,
        width: progress?.querySelector('span')?.style.width || '',
        title: progress?.title || '',
        doneHidden: row?.querySelector('.side-playlist-done')?.hidden ?? null,
      },
    };
    window.fetch = originalFetch;
    return result;
  })()`);
  assert(downloadOnly.route === 'playlist', `owned route is ${downloadOnly.route}`);
  assert(downloadOnly.page === 'Owned Download', `owned page title is ${downloadOnly.page}`);
  assert(
    downloadOnly.button.includes('Download') && !downloadOnly.button.includes('Save'),
    `owned download button is ${downloadOnly.button}`
  );
  assert(
    downloadOnly.before.length === 1 && downloadOnly.before[0].icon === 'cloud',
    'owned row did not start as a plain cloud'
  );
  assert(downloadOnly.after.length === 1, `owned sidebar rendered ${downloadOnly.after.length} rows`);
  assert(downloadOnly.after[0].icon === 'cloudDownload', `owned mirror icon is ${downloadOnly.after[0].icon}`);
  assert(downloadOnly.after[0].action === 'open-local-playlist', `owned mirror action is ${downloadOnly.after[0].action}`);
  assert(downloadOnly.mirror?.syncMode === 'remote', 'plain Download did not create a remote mirror');
  assert(downloadOnly.mirror?.remoteOwned === true, 'owned Download mirror is not editable');
  assert(downloadOnly.mirror?.tracks === 2, 'plain Download mirror lost its tracks');
  assert(downloadOnly.batchBody?.remotePlaylistId === 'PLowned', 'batch request lost the remote playlist id');
  assert(downloadOnly.batchBody?.playlist?.name === 'Owned Download', 'batch request lost the playlist metadata');
  assert(downloadOnly.batchBody?.playlist?.remoteOwned === true, 'batch request lost the ownership flag');
  assert(downloadOnly.batchBody?.localId === downloadOnly.mirror?.id, 'batch request lost the optimistic mirror id');
  assert(downloadOnly.progress.hidden === false, 'owned mirror progress bar stayed hidden');
  assert(downloadOnly.progress.width === '50%', `owned mirror progress is ${downloadOnly.progress.width}`);
  assert(downloadOnly.progress.doneHidden === true, 'owned mirror check appeared early');
  console.log('plain Download on an account-only playlist creates a mirror + progress: ok');

  const bulk = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const views = await import(${JSON.stringify(origin)} + '/js/views.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tracks = [
      { id: 'bbbbbbbbbb1', title: 'Bulk One', artist: 'Probe', type: 'song' },
      { id: 'bbbbbbbbbb2', title: 'Bulk Two', artist: 'Probe', type: 'song' },
      { id: 'bbbbbbbbbb3', title: 'Bulk Three', artist: 'Probe', type: 'song' },
    ];
    state.account.signedIn = true;
    state.account.email = 'bulk@example.com';
    state.accountPlaylists = [];
    state.library.playlists = [{
      id: 'local_bulk',
      name: 'Bulk List',
      syncMode: 'remote',
      remotePlaylistId: 'PLbulk',
      remoteOwned: false,
      remoteSaved: true,
      tracks,
    }];
    state.downloads = [
      { id: 'bbbbbbbbbb1', status: 'completed', exists: true, playlistId: 'local_bulk' },
      { id: 'bbbbbbbbbb2', status: 'completed', exists: true },
      { id: 'bbbbbbbbbb3', status: 'queued', exists: false },
    ];
    emit('library:changed');
    emit('downloads:changed', state.downloads);
    await sleep(150);
    const row = () => document.querySelector('#playlistNav .side-playlist[data-id="local_bulk"]');
    const iconBefore = row()?.querySelector('.side-playlist-icon')?.dataset.icon || '';
    row()?.click();
    await sleep(250);
    const playlistButton = document.querySelector('[data-action="delete-playlist-downloads"]');
    const playlistButtonText = playlistButton?.textContent.replace(/\\s+/g, ' ').trim() || '';
    const downloadsButtonBefore = views.viewDownloads().includes('data-action="clear-downloads"');
    const originalFetch = window.fetch;
    const removeBodies = [];
    let downloadsAfter = [];
    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    window.fetch = async (url, options) => {
      const text = String(url);
      if (text.includes('/api/downloads/remove')) {
        const body = JSON.parse(options.body);
        removeBodies.push(body);
        downloadsAfter = [];
        return response({ deleted: body.ids.length, cancelled: 1 });
      }
      if (text.includes('/api/downloads')) return response(downloadsAfter);
      return originalFetch(url, options);
    };
    playlistButton?.click();
    await sleep(80);
    const playlistDialog = {
      title: document.querySelector('#modalRoot h2')?.textContent || '',
      text: document.querySelector('#modalRoot .modal-text')?.textContent || '',
    };
    document.querySelector('#modalRoot [data-modal="confirm"]')?.click();
    await sleep(350);
    const iconAfter = row()?.querySelector('.side-playlist-icon')?.dataset.icon || '';
    const playlistButtonAfter = Boolean(document.querySelector('[data-action="delete-playlist-downloads"]'));
    const playlistRemoveBody = removeBodies[0] || null;
    const toastText = [...document.querySelectorAll('.toast-message')]
      .map((node) => node.textContent)
      .join(' | ');
    const albumPage = {
      kind: 'album',
      id: 'ALbulk',
      title: 'Bulk Album',
      subtitle: '2 songs',
      description: '',
      meta: '',
      thumb: '',
      tracks: [
        { id: 'aaaaaaaaaa1', title: 'Album One', artist: 'Probe', type: 'song' },
        { id: 'aaaaaaaaaa2', title: 'Album Two', artist: 'Probe', type: 'song' },
      ],
    };
    state.route = { name: 'album', params: { id: 'ALbulk' } };
    state.page = albumPage;
    state.downloads = [
      { id: 'aaaaaaaaaa1', status: 'completed', exists: true, batchId: 'album:ALbulk' },
    ];
    emit('downloads:changed', state.downloads);
    const albumButtonBefore = views.viewAlbum(albumPage).includes('data-action="delete-album-downloads"');
    const albumButton = document.createElement('button');
    albumButton.dataset.action = 'delete-album-downloads';
    albumButton.dataset.id = 'ALbulk';
    document.body.appendChild(albumButton);
    albumButton.click();
    await sleep(80);
    const albumDialogTitle = document.querySelector('#modalRoot h2')?.textContent || '';
    document.querySelector('#modalRoot [data-modal="confirm"]')?.click();
    await sleep(350);
    const albumRemoveBody = removeBodies[1] || null;
    const albumButtonAfter = views.viewAlbum(albumPage).includes('data-action="delete-album-downloads"');
    const downloadsButtonAfter = views.viewDownloads().includes('data-action="clear-downloads"');
    window.fetch = originalFetch;
    albumButton.remove();
    return {
      iconBefore,
      iconAfter,
      playlistButton: Boolean(playlistButton),
      playlistButtonText,
      playlistButtonAfter,
      playlistDialog,
      playlistRemoveBody,
      toastText,
      albumButtonBefore,
      albumButtonAfter,
      albumDialogTitle,
      albumRemoveBody,
      downloadsButtonBefore,
      downloadsButtonAfter,
    };
  })()`);
  assert(bulk.iconBefore === 'cloudDownload', `bulk mirror icon is ${bulk.iconBefore}`);
  assert(bulk.playlistButton, 'playlist delete-downloads button missing');
  assert(bulk.playlistButtonText.includes('Delete downloads'), `playlist delete button is ${bulk.playlistButtonText}`);
  assert(
    bulk.playlistDialog.title === 'Delete all downloaded songs from Bulk List?',
    `playlist dialog title is ${bulk.playlistDialog.title}`
  );
  assert(
    bulk.playlistDialog.text.includes('2 files will be deleted from disk') &&
      bulk.playlistDialog.text.includes('1 active download will be cancelled'),
    `playlist dialog text is ${bulk.playlistDialog.text}`
  );
  assert(
    bulk.playlistRemoveBody?.ids?.length === 3,
    `playlist remove ids are ${JSON.stringify(bulk.playlistRemoveBody?.ids)}`
  );
  assert(bulk.iconAfter === 'cloud', `mirror icon after deleting downloads is ${bulk.iconAfter}`);
  assert(!bulk.playlistButtonAfter, 'playlist delete-downloads button stayed after the files were removed');
  assert(bulk.toastText.includes('Deleted 3 downloaded songs'), `bulk toast is ${bulk.toastText}`);
  assert(bulk.albumButtonBefore, 'album delete-downloads button missing');
  assert(bulk.albumDialogTitle === 'Delete all downloaded songs from Bulk Album?', `album dialog title is ${bulk.albumDialogTitle}`);
  assert(
    bulk.albumRemoveBody?.ids?.length === 1 && bulk.albumRemoveBody.ids[0] === 'aaaaaaaaaa1',
    `album remove ids are ${JSON.stringify(bulk.albumRemoveBody?.ids)}`
  );
  assert(!bulk.albumButtonAfter, 'album delete-downloads button stayed after the file was removed');
  assert(bulk.downloadsButtonBefore && bulk.downloadsButtonAfter, 'Downloads page Delete all button missing');
  console.log('bulk download delete + cloud icon revert: ok');

  console.log('PROBE PASSED');
  cdp.ws.close();
  child.kill();
}

main().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  if (stderr) console.error(stderr.slice(-4000));
  child.kill();
  process.exitCode = 1;
});

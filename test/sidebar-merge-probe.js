'use strict';

// Unified sidebar probe. Boots the real renderer in an isolated profile, mocks
// local and account playlists, then checks merge/dedupe/sorting/icons/counts,
// routing, and the cached-while-revalidating boot path with a failing network.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9351;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-sidebar-merge-'));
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
  console.log('page:', page.url, page.title);
  origin = new URL(page.url).origin;
  const cdp = connect(page);
  await cdp.ready;

  assert(await waitForApp(cdp), 'app did not finish booting');

  const merge = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const track = (id) => ({ id, title: id, artist: 'Probe', type: 'song' });
    state.library.playlists = [
      { id: 'local_a', name: 'Local A', tracks: [track('aaaaaaaaaaa'), track('bbbbbbbbbbb'), track('ccccccccccc')], remotePlaylistId: 'PLdup', syncMode: 'off' },
      { id: 'local_b', name: 'Local B', tracks: [track('ddddddddddd')], syncMode: 'off' },
      { id: 'local_c', name: 'Zeta', tracks: [track('eeeeeeeeeee'), track('fffffffffff'), track('ggggggggggg'), track('hhhhhhhhhhh'), track('iiiiiiiiiii')], syncMode: 'off' },
      { id: 'local_on', name: 'Synced', tracks: [track('jjjjjjjjjjj'), track('kkkkkkkkkkk')], remotePlaylistId: 'PLon', syncMode: 'on' },
      { id: 'local_mirror', name: 'Mirror', tracks: [track('lllllllllll')], remotePlaylistId: 'PLmirror', syncMode: 'remote', remoteOwned: false },
    ];
    state.account.signedIn = true;
    state.account.email = 'merge-probe@example.com';
    state.accountPlaylists = [
      { id: 'VLPLdup', title: 'Duplicate Account', trackCount: 99 },
      { id: 'VLLM', title: 'Liked Music', trackCount: 200 },
      { id: 'VLSE', title: 'Library', trackCount: 201 },
      { id: 'VLPLcloud', title: 'Cloud Alpha', trackCount: 7 },
      { id: 'VLPLcloud2', title: 'Aardvark', trackCount: 7 },
      { id: 'VLPLzero', title: 'Zero', trackCount: 0 },
    ];
    // A saved mirror only shows the cloud-download icon while it has a
    // downloaded track; give it one so the mode icon still proves the merge.
    state.downloads = [{ id: 'lllllllllll', status: 'completed', exists: true }];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rows = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      action: el.dataset.action,
      id: el.dataset.id,
      name: el.querySelector('.side-playlist-name')?.textContent,
      count: el.querySelector('.side-playlist-count')?.textContent,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon,
      nameColor: getComputedStyle(el.querySelector('.side-playlist-name')).color,
      countColor: getComputedStyle(el.querySelector('.side-playlist-count')).color,
    }));
    return {
      rows,
      bodyColor: getComputedStyle(document.body).color,
      stats: document.querySelector('#sidebarStats')?.textContent || '',
    };
  })()`);

  const rows = merge.rows;
  console.log('rows:', rows.map((row) => `${row.name}:${row.count}:${row.icon}`).join(' | '));
  assert(rows.length === 8, `expected 8 merged rows, got ${rows.length}`);
  assert(
    rows.map((row) => row.id).join(',') ===
      'VLPLcloud2,VLPLcloud,local_c,local_a,local_on,local_b,local_mirror,VLPLzero',
    `unexpected order: ${rows.map((row) => row.id).join(',')}`
  );
  assert(!rows.some((row) => row.id === 'VLPLdup'), 'local/remote duplicate was rendered twice');
  assert(!rows.some((row) => row.id === 'VLLM' || row.id === 'VLSE'), 'system playlist leaked into the sidebar');
  assert(
    rows.filter((row) => row.icon === 'cloud').map((row) => row.id).join(',') === 'VLPLcloud2,VLPLcloud,VLPLzero',
    'cloud icons do not match account-only entries'
  );
  assert(
    rows.filter((row) => row.icon === 'folder').map((row) => row.id).join(',') === 'local_c,local_a,local_b',
    'folder icons do not match local-only entries'
  );
  assert(
    rows.filter((row) => row.icon === 'sync').map((row) => row.id).join(',') === 'local_on',
    'sync icon does not match the ON playlist'
  );
  assert(
    rows.filter((row) => row.icon === 'cloudDownload').map((row) => row.id).join(',') === 'local_mirror',
    'cloud-download icon does not match the saved mirror'
  );
  assert(
    rows.find((row) => row.id === 'local_a')?.count === '3',
    'local track count did not use tracks.length'
  );
  assert(
    rows.find((row) => row.id === 'VLPLcloud')?.count === '7',
    'account track count did not use trackCount'
  );
  assert(
    rows.find((row) => row.id === 'VLPLzero')?.count === '0',
    'zero track count was not rendered'
  );
  const nameColors = new Set(rows.map((row) => row.nameColor));
  assert(nameColors.size === 1, `playlist names use ${nameColors.size} colors`);
  assert(rows.every((row) => row.nameColor === merge.bodyColor), 'playlist name color is not var(--text)');
  const countColors = new Set(rows.map((row) => row.countColor));
  assert(countColors.size === 1, 'track counts do not share one muted color');
  assert(!countColors.has(rows[0].nameColor), 'track count color is not muted');
  assert(merge.stats.includes('8 playlist'), `sidebar count did not include merged playlists: ${merge.stats}`);
  console.log('merge, dedupe, sort, icons, counts, colors: ok');

  const cache = await cdp.evaluate(`(async () => {
    const { state, emit, applyAccountStatus, loadAccountPlaylistsFromCache, loadAccountPlaylists } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const originalFetch = window.fetch;
    const initialToasts = document.querySelectorAll('#toastRoot .toast').length;
    let liveCalls = 0;
    window.fetch = async (url, options) => {
      const value = String(url);
      if (value.includes('/api/account/playlists?cached=true')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cached: true,
            playlists: [
              { id: 'VLCACHED1', title: 'Cached One', subtitle: '4 songs', thumb: '', type: 'playlist', trackCount: 4 },
              { id: 'VLCACHED2', title: 'Cached Two', subtitle: '', thumb: '', type: 'playlist', trackCount: 0 },
            ],
          }),
        };
      }
      if (value.includes('/api/account/playlists')) {
        liveCalls += 1;
        throw new TypeError('offline probe');
      }
      return originalFetch(url, options);
    };
    state.account.signedIn = true;
    state.account.email = 'cache-probe@example.com';
    state.accountPlaylists = [];
    state.accountPlaylistsState = 'idle';
    state.library.playlists = [];
    const loaded = await loadAccountPlaylistsFromCache();
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const bootRows = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
      id: el.dataset.id,
      name: el.querySelector('.side-playlist-name')?.textContent,
      count: el.querySelector('.side-playlist-count')?.textContent,
      icon: el.querySelector('.side-playlist-icon')?.dataset.icon,
    }));
    const changedPair = await Promise.all([
      loadAccountPlaylists({ force: true }),
      loadAccountPlaylists({ force: true }),
    ]);
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterFailureRows = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => el.dataset.id);
    const refreshState = state.accountPlaylistsState;
    const refreshCount = state.accountPlaylists.length;
    const refreshError = state.accountPlaylistsError;
    applyAccountStatus({ signedIn: false });
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const signedOutRows = document.querySelectorAll('#playlistNav .side-playlist').length;
    const result = {
      loaded,
      changed: changedPair.every(Boolean),
      liveCalls,
      bootRows,
      afterFailureRows,
      signedOutRows,
      state: refreshState,
      count: refreshCount,
      error: refreshError,
      signedOutState: state.accountPlaylistsState,
      toasts: document.querySelectorAll('#toastRoot .toast').length - initialToasts,
    };
    window.fetch = originalFetch;
    return result;
  })()`);

  console.log('cache boot rows:', cache.bootRows.map((row) => `${row.name}:${row.count}:${row.icon}`).join(' | '));
  assert(cache.loaded === true, 'cached playlist loader did not report a load');
  assert(cache.bootRows.length === 2, `cached boot rendered ${cache.bootRows.length} rows`);
  assert(cache.bootRows.some((row) => row.id === 'VLCACHED1' && row.count === '4'), 'cached row lost trackCount');
  assert(cache.bootRows.some((row) => row.id === 'VLCACHED2' && row.icon === 'cloud'), 'cached row lost the cloud icon');
  assert(cache.changed === true, 'background refresh did not report a change');
  assert(cache.liveCalls === 1, `concurrent refreshes made ${cache.liveCalls} live requests`);
  assert(cache.state === 'ready', `background failure moved state to ${cache.state}`);
  assert(cache.count === 2, 'background failure dropped the cached playlists');
  assert(cache.error === '', 'background failure stored a user-facing error');
  assert(cache.afterFailureRows.length === 2, 'background failure blanked the sidebar');
  assert(cache.signedOutRows === 0, 'sign-out left account rows in the sidebar');
  assert(cache.signedOutState === 'idle', `sign-out left account playlist state at ${cache.signedOutState}`);
  assert(cache.toasts === 0, 'background failure emitted a toast');
  console.log('cached boot + silent background failure + sign-out clear: ok');

  const localRoute = await cdp.evaluate(`(async () => {
    const { state, emit } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const track = (id) => ({ id, title: id, artist: 'Probe', type: 'song' });
    state.library.playlists = [
      { id: 'local_a', name: 'Local A', tracks: [track('aaaaaaaaaaa'), track('bbbbbbbbbbb'), track('ccccccccccc')], syncMode: 'off' },
    ];
    state.accountPlaylists = [{ id: 'VLPLcloud', title: 'Cloud Alpha', trackCount: 7 }];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    document.querySelector('#playlistNav .side-playlist[data-id="local_a"]').click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { name: state.route.name, id: state.route.params.id, active: document.querySelector('#playlistNav .side-playlist.active')?.dataset.id || '' };
  })()`);
  assert(localRoute.name === 'local-playlist' && localRoute.id === 'local_a', 'local row did not route to local-playlist');
  assert(localRoute.active === 'local_a', 'local row was not marked active');
  console.log('local routing: ok');

  const remoteRoute = await cdp.evaluate(`(async () => {
    const { state } = await import(${JSON.stringify(origin)} + '/js/state.js');
    document.querySelector('#playlistNav .side-playlist[data-id="VLPLcloud"]').click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { name: state.route.name, id: state.route.params.id, active: document.querySelector('#playlistNav .side-playlist.active')?.dataset.id || '' };
  })()`);
  assert(remoteRoute.name === 'playlist' && remoteRoute.id === 'VLPLcloud', 'cloud row did not route to the remote playlist');
  assert(remoteRoute.active === 'VLPLcloud', 'cloud row was not marked active');
  console.log('remote routing: ok');

  const refresh = await cdp.evaluate(`(async () => {
    const { state } = await import(${JSON.stringify(origin)} + '/js/state.js');
    const originalFetch = window.fetch;
    const calls = [];
    const freshCard = {
      id: 'VLPLfresh',
      title: 'Fresh playlist',
      subtitle: 'Playlist • 9 songs',
      thumb: '',
      type: 'playlist',
      trackCount: 9,
    };
    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    window.fetch = async (url, options) => {
      const value = String(url);
      calls.push(value);
      if (value.includes('/api/account/library?type=playlists&force=true')) {
        return response({ type: 'playlists', items: [freshCard], complete: true, empty: false });
      }
      if (value.includes('/api/account/playlists?force=true')) {
        return response({ playlists: [freshCard], empty: false });
      }
      if (value.includes('/api/account/playlists')) {
        return response({ playlists: [], empty: true });
      }
      if (value.includes('/api/account/library')) {
        return response({ type: 'playlists', items: [], complete: true, empty: true });
      }
      return originalFetch(url, options);
    };
    const idleDeadline = Date.now() + 5000;
    while (state.accountPlaylistsState === 'loading' && Date.now() < idleDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    state.account.signedIn = true;
    state.account.email = 'refresh-probe@example.com';
    state.account.name = 'Refresh Probe';
    state.accountPlaylists = [{ id: 'VLPLold', title: 'Old playlist', trackCount: 2 }];
    state.accountPlaylistsState = 'ready';
    state.librarySource = 'account';
    state.accountLibraryTab = 'playlists';
    state.accountLibrary.playlists = [];
    state.accountLibraryState.playlists = 'ready';
    state.accountLibraryError.playlists = '';
    document.querySelector('[data-action="nav-library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const button = document.querySelector('[data-action="reload-account-tab"]');
    if (!button) {
      window.fetch = originalFetch;
      return { error: 'refresh button missing' };
    }
    button.click();
    const deadline = Date.now() + 5000;
    let rows = [];
    let grid = [];
    while (Date.now() < deadline) {
      rows = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => ({
        id: el.dataset.id,
        name: el.querySelector('.side-playlist-name')?.textContent || '',
        count: el.querySelector('.side-playlist-count')?.textContent || '',
      }));
      grid = [...document.querySelectorAll('#view .card-grid .card-title')].map(
        (el) => el.textContent || ''
      );
      if (rows.some((row) => row.id === 'VLPLfresh') && grid.includes('Fresh playlist')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const result = {
      calls,
      rows,
      grid,
      accountPlaylists: state.accountPlaylists.map((item) => item.id),
      accountLibrary: state.accountLibrary.playlists.map((item) => item.id),
      route: state.route.name,
    };
    window.fetch = originalFetch;
    return result;
  })()`);

  assert(!refresh.error, refresh.error || 'refresh button test failed');
  assert(refresh.route === 'library', `refresh test ended on route ${refresh.route}`);
  assert(
    refresh.calls.some((url) => url.includes('/api/account/library?type=playlists&force=true')),
    'Refresh did not force the Library Playlists tab'
  );
  assert(
    refresh.calls.some((url) => url.includes('/api/account/playlists?force=true')),
    'Refresh did not force the sidebar playlist list'
  );
  assert(
    refresh.rows.some((row) => row.id === 'VLPLfresh' && row.name === 'Fresh playlist' && row.count === '9'),
    'sidebar did not show the refreshed playlist'
  );
  assert(!refresh.rows.some((row) => row.id === 'VLPLold'), 'sidebar kept the old account playlist list');
  assert(refresh.grid.includes('Fresh playlist'), 'library grid did not show the refreshed playlist');
  console.log('refresh button: library tab and sidebar stay in sync');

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

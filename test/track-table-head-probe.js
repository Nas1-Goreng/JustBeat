'use strict';

// Track-table header probe. Renders every trackRows-based view in the real
// Electron renderer (the same views.js/CSS the app serves) and checks:
//  - Every non-empty track table starts with one .track-table-head directly
//    before its .track-list; empty states never render a header.
//  - Labels mirror the cells each list actually renders: Album tables show
//    # Title Album Time, search and Artist Top Songs show # Title Plays Time,
//    and the dedicated Artist Songs page keeps # Title Plays Release Time.
//  - Header spans and row cells share one grid at 1440x900 and 1100x720:
//    matching left/right edges, centered #, right-aligned Plays and Time,
//    same typography/border style as the Artist Songs header, and no
//    horizontal overflow.
//  - Views covered: Liked page + Library Liked/History tabs, local playlist,
//    remote playlist, album, Artist Top Songs, Artist Songs, search top/more
//    songs, account liked/songs/history, plus all empty states. Downloads
//    keeps its own card list without a track header.
// Uses a throwaway profile and APPDATA outside the repo; no API writes.
// Run from desktop-app/: node test/track-table-head-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9381);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-track-table-head-'));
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
  console.error(JSON.stringify({ pass: false, probe: 'track-table-head', error: 'probe watchdog timed out' }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 120000);
watchdog.unref();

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
      if (/\/api\/(cover|image)(?:\b|\/|\?)/.test(request.url)) {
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
  const s = await import('/js/state.js');
  const views = await import('/js/views.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const textOf = (el) => (el ? el.textContent.trim() : '');

  const saved = {
    library: {
      liked: state.library.liked,
      playlists: state.library.playlists,
      savedAlbums: state.library.savedAlbums,
      savedArtists: state.library.savedArtists,
      history: state.library.history,
      downloads: state.library.downloads,
    },
    likedIds: state.likedIds,
    savedAlbumIds: state.savedAlbumIds,
    savedArtistIds: state.savedArtistIds,
    account: { ...state.account },
    librarySource: state.librarySource,
    libraryTab: state.libraryTab,
    accountLibraryTab: state.accountLibraryTab,
    accountHistory: state.accountHistory,
    accountHistoryState: state.accountHistoryState,
    accountHistoryError: state.accountHistoryError,
    accountLiked: state.accountLiked,
    accountLikedState: state.accountLikedState,
    accountLikedError: state.accountLikedError,
    accountLibrary: state.accountLibrary,
    accountLibraryState: state.accountLibraryState,
    accountLibraryError: state.accountLibraryError,
    accountPlaylists: state.accountPlaylists,
    accountPlaylistsState: state.accountPlaylistsState,
    accountPlaylistsError: state.accountPlaylistsError,
    downloads: state.downloads,
    search: state.search,
    page: state.page,
    pageError: state.pageError,
    pageLoading: state.pageLoading,
  };

  const reset = () => {
    state.library.liked = [];
    state.library.playlists = [];
    state.library.savedAlbums = [];
    state.library.savedArtists = [];
    state.library.history = [];
    state.library.downloads = [];
    state.likedIds = new Set();
    state.savedAlbumIds = new Set();
    state.savedArtistIds = new Set();
    Object.assign(state.account, { signedIn: false, name: '', email: '', channelHandle: '', savedAt: 0 });
    state.librarySource = 'local';
    state.libraryTab = 'playlists';
    state.accountLibraryTab = 'liked';
    state.accountHistory = [];
    state.accountHistoryState = 'idle';
    state.accountHistoryError = '';
    state.accountLiked = [];
    state.accountLikedState = 'idle';
    state.accountLikedError = '';
    state.accountLibrary = { playlists: [], songs: [], albums: [], artists: [] };
    state.accountLibraryState = { playlists: 'idle', songs: 'idle', albums: 'idle', artists: 'idle' };
    state.accountLibraryError = { playlists: '', songs: '', albums: '', artists: '' };
    state.accountPlaylists = [];
    state.accountPlaylistsState = 'idle';
    state.accountPlaylistsError = '';
    state.downloads = [];
    state.search = { query: '', results: null, loading: false, error: '', filter: 'all', history: [] };
    state.page = null;
    state.pageError = '';
    state.pageLoading = false;
  };

  const restore = () => {
    state.library.liked = saved.library.liked;
    state.library.playlists = saved.library.playlists;
    state.library.savedAlbums = saved.library.savedAlbums;
    state.library.savedArtists = saved.library.savedArtists;
    state.library.history = saved.library.history;
    state.library.downloads = saved.library.downloads;
    state.likedIds = saved.likedIds;
    state.savedAlbumIds = saved.savedAlbumIds;
    state.savedArtistIds = saved.savedArtistIds;
    Object.assign(state.account, saved.account);
    state.librarySource = saved.librarySource;
    state.libraryTab = saved.libraryTab;
    state.accountLibraryTab = saved.accountLibraryTab;
    state.accountHistory = saved.accountHistory;
    state.accountHistoryState = saved.accountHistoryState;
    state.accountHistoryError = saved.accountHistoryError;
    state.accountLiked = saved.accountLiked;
    state.accountLikedState = saved.accountLikedState;
    state.accountLikedError = saved.accountLikedError;
    state.accountLibrary = saved.accountLibrary;
    state.accountLibraryState = saved.accountLibraryState;
    state.accountLibraryError = saved.accountLibraryError;
    state.accountPlaylists = saved.accountPlaylists;
    state.accountPlaylistsState = saved.accountPlaylistsState;
    state.accountPlaylistsError = saved.accountPlaylistsError;
    state.downloads = saved.downloads;
    state.search = saved.search;
    state.page = saved.page;
    state.pageError = saved.pageError;
    state.pageLoading = saved.pageLoading;
  };

  const track = (id, title, extra = {}) => ({
    id,
    type: 'song',
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: 'UCprobeartist' }],
    album: { id: 'MPREb_probealbum', name: 'Probe Album' },
    duration: 215,
    thumb: '',
    explicit: false,
    plays: '1.2M plays',
    ...extra,
  });
  const tracks = [
    track('probetrk001', 'Dimension', { plays: '2.4M plays' }),
    track('probetrk002', 'Flow', { plays: '1.2M plays', album: { id: 'MPREb_probe2', name: 'Flow Album' } }),
    track('probetrk003', 'Crazy', { plays: '840K plays' }),
    track('probetrk004', 'Stratosphere', { plays: '512K plays', duration: 198 }),
    track('probetrk005', 'Night Drive', { plays: '120K plays', duration: 242 }),
    track('probetrk006', 'Afterglow', { plays: '64K plays', duration: 187 }),
    track('probetrk007', 'Last Light', { plays: '12K plays', duration: 203 }),
  ];
  const artistPage = {
    kind: 'artist',
    id: 'UCprobeartist',
    channelId: 'UCprobeartist',
    title: 'Probe Artist',
    subtitle: 'Artist',
    description: '',
    meta: '',
    thumb: '',
    tracks,
    releases: [],
    latestRelease: null,
    shelves: [],
  };
  const albumPage = {
    kind: 'album',
    id: 'MPREb_probealbum',
    title: 'Probe Album',
    subtitle: 'Probe Artist',
    description: '',
    meta: '',
    thumb: '',
    artist: 'Probe Artist',
    artistId: 'UCprobeartist',
    tracks,
  };
  const remotePlaylistPage = {
    kind: 'playlist',
    id: 'VLPLprobehead',
    remotePlaylistId: 'VLPLprobehead',
    title: 'Probe Remote Playlist',
    subtitle: 'Playlist',
    description: '',
    meta: '',
    thumb: '',
    tracks,
    remoteOwned: false,
    savable: true,
  };
  const localPlaylist = {
    id: 'local_probe_head',
    name: 'Probe Local Playlist',
    description: '',
    thumb: '',
    tracks,
    syncMode: 'off',
    origin: 'user',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const searchResults = {
    query: 'probe',
    top: tracks[0],
    songs: tracks,
    albums: [],
    artists: [],
    playlists: [],
    all: tracks,
  };
  const downloadEntry = {
    ...tracks[0],
    status: 'completed',
    size: 1234567,
    progress: 100,
    cover: '',
    filePath: 'C:\\Temp\\probe.webm',
  };

  const defaultHead = ['#', '', '', 'Title', 'Album', 'Time', '', ''];
  const playsHead = ['#', '', '', 'Title', 'Plays', 'Time', '', ''];
  const artistHead = ['#', '', 'Title', 'Plays', 'Release', 'Time', '', ''];
  const fixtures = [];
  const add = (name, html, expected) => fixtures.push({ name, html, expected });

  reset();
  state.library.liked = tracks;
  add('liked-page', views.viewLiked(), { heads: [defaultHead] });

  reset();
  state.library.liked = tracks;
  state.libraryTab = 'liked';
  add('library-liked', views.viewLibrary(), { heads: [defaultHead] });

  reset();
  state.library.history = tracks.map((entry, index) => ({
    ...entry,
    entryId: 'historyprobe' + index,
    playedAt: new Date(Date.now() - index * 60000).toISOString(),
  }));
  state.libraryTab = 'history';
  add('library-history', views.viewLibrary(), { heads: [defaultHead] });

  reset();
  state.library.playlists = [localPlaylist];
  add('local-playlist', views.viewLocalPlaylist(localPlaylist), { heads: [defaultHead] });

  reset();
  add('remote-playlist', views.viewRemotePlaylist(remotePlaylistPage), { heads: [defaultHead] });

  reset();
  add('album', views.viewAlbum(albumPage), { heads: [defaultHead] });

  reset();
  add('artist-top-songs', views.viewArtist(artistPage, { catalog: null, catalogLoading: false, catalogError: '' }), {
    heads: [playsHead],
  });

  reset();
  add(
    'artist-songs',
    views.viewArtistSongs(artistPage, {
      catalog: { topSongs: tracks.slice(0, 5), songs: tracks, latestRelease: null },
      catalogLoading: false,
      catalogError: '',
    }),
    { heads: [artistHead] }
  );

  reset();
  state.search = { query: 'probe', results: searchResults, loading: false, error: '', filter: 'all', history: [] };
  add('search-all', views.viewSearch(), { heads: [playsHead, playsHead] });

  reset();
  state.account.signedIn = true;
  state.account.name = 'Probe User';
  state.accountLikedState = 'ready';
  state.accountLiked = tracks;
  state.librarySource = 'account';
  state.accountLibraryTab = 'liked';
  add('account-liked', views.viewLibrary(), { heads: [defaultHead] });

  reset();
  state.account.signedIn = true;
  state.account.name = 'Probe User';
  state.accountLibrary.songs = tracks;
  state.accountLibraryState.songs = 'ready';
  state.librarySource = 'account';
  state.accountLibraryTab = 'songs';
  add('account-songs', views.viewLibrary(), { heads: [defaultHead] });

  reset();
  state.account.signedIn = true;
  state.account.name = 'Probe User';
  state.accountHistory = tracks;
  state.accountHistoryState = 'available';
  state.libraryTab = 'remote-history';
  add('account-history', views.viewLibrary(), { heads: [defaultHead] });

  reset();
  add('liked-empty', views.viewLiked(), { heads: [], emptySelector: '.empty-inline' });

  reset();
  add('album-empty', views.viewAlbum({ ...albumPage, tracks: [] }), { heads: [], emptySelector: '.empty-inline' });

  reset();
  add('remote-playlist-empty', views.viewRemotePlaylist({ ...remotePlaylistPage, tracks: [] }), {
    heads: [],
    emptySelector: '.empty-inline',
  });

  reset();
  add('local-playlist-empty', views.viewLocalPlaylist({ ...localPlaylist, tracks: [] }), {
    heads: [],
    emptySelector: '.empty-state',
  });

  reset();
  state.libraryTab = 'history';
  add('library-history-empty', views.viewLibrary(), { heads: [], emptySelector: '.empty-state' });

  reset();
  state.account.signedIn = true;
  state.accountLikedState = 'empty';
  state.librarySource = 'account';
  state.accountLibraryTab = 'liked';
  add('account-liked-empty', views.viewLibrary(), { heads: [], emptySelector: '.empty-state' });

  reset();
  state.account.signedIn = true;
  state.accountHistoryState = 'empty';
  state.libraryTab = 'remote-history';
  add('account-history-empty', views.viewLibrary(), { heads: [], emptySelector: '.empty-state' });

  reset();
  add('artist-top-empty', views.viewArtist({ ...artistPage, tracks: [] }, { catalog: null, catalogLoading: false, catalogError: '' }), {
    heads: [],
    emptySelector: '.empty-inline',
  });

  reset();
  add(
    'artist-songs-empty',
    views.viewArtistSongs(artistPage, {
      catalog: { topSongs: [], songs: [], latestRelease: null },
      catalogLoading: false,
      catalogError: '',
    }),
    { heads: [], emptySelector: '.artist-songs-empty' }
  );

  reset();
  state.search = {
    query: 'nothing',
    results: { query: 'nothing', top: null, songs: [], albums: [], artists: [], playlists: [], all: [] },
    loading: false,
    error: '',
    filter: 'all',
    history: [],
  };
  add('search-empty', views.viewSearch(), { heads: [], emptySelector: '.error-state' });

  reset();
  state.downloads = [downloadEntry];
  add('downloads-custom-list', views.viewDownloads(), {
    heads: [],
    emptySelector: '.download-list',
  });

  reset();
  add('downloads-empty', views.viewDownloads(), { heads: [], emptySelector: '.empty-state' });

  restore();

  const probePure = () => {
    const failures = [];
    const parse = (html) =>
      new DOMParser().parseFromString('<!doctype html><html><body>' + html + '</body></html>', 'text/html').body;
    const labelsOf = (body) => $$('.track-table-head > span', body).map(textOf);
    const check = (name, ok, detail) => {
      if (!ok) failures.push({ name: 'pure: ' + name, detail: detail === undefined ? null : detail });
    };

    const defaultBody = parse(views.trackRows(tracks.slice(0, 2), { context: 'page' }));
    check('default trackRows head labels and placement',
      JSON.stringify(labelsOf(defaultBody)) === JSON.stringify(defaultHead) &&
      defaultBody.children.length === 2 &&
      defaultBody.children[0].classList.contains('track-table-head') &&
      defaultBody.children[1].classList.contains('track-list'),
      { labels: labelsOf(defaultBody), children: defaultBody.children.length }
    );

    const searchHeadBody = parse(views.trackRows(tracks.slice(0, 2), { context: 'search', showAlbum: false }));
    check('search trackRows head labels',
      JSON.stringify(labelsOf(searchHeadBody)) === JSON.stringify(playsHead),
      labelsOf(searchHeadBody)
    );

    const topBody = parse(views.trackRows(tracks.slice(0, 2), { context: 'page', showAlbum: false, showPlays: true }));
    check('Artist Top Songs head labels',
      JSON.stringify(labelsOf(topBody)) === JSON.stringify(playsHead),
      labelsOf(topBody)
    );

    const artistRowsBody = parse(views.trackRows(tracks.slice(0, 2), {
      context: 'artist-songs',
      showAlbum: true,
      showPlays: true,
      showDownload: false,
      playsFallback: '-',
      listClass: 'artist-songs-list',
    }));
    check('Artist Songs trackRows head labels',
      JSON.stringify(labelsOf(artistRowsBody)) === JSON.stringify(artistHead),
      labelsOf(artistRowsBody)
    );

    const showHeadFalse = parse(views.trackRows(tracks.slice(0, 2), {
      context: 'artist-songs',
      showAlbum: true,
      showPlays: true,
      showDownload: false,
      showHead: false,
    }));
    check('showHead:false omits the head and keeps the rows',
      $$('.track-table-head', showHeadFalse).length === 0 && $$('.track-row', showHeadFalse).length === 2,
      { heads: $$('.track-table-head', showHeadFalse).length, rows: $$('.track-row', showHeadFalse).length }
    );

    const emptyBody = parse(views.trackRows([], { context: 'page' }));
    check('empty trackRows renders no head',
      $$('.track-table-head', emptyBody).length === 0 &&
      $$('.track-list', emptyBody).length === 0 &&
      $$('.empty-inline', emptyBody).length === 1,
      { heads: $$('.track-table-head', emptyBody).length }
    );

    const oneRowBody = parse(views.trackRows(tracks.slice(0, 1), { context: 'page' }));
    check('one-row list still renders one head and one row',
      $$('.track-table-head', oneRowBody).length === 1 &&
      $$('.track-row', oneRowBody).length === 1,
      { heads: $$('.track-table-head', oneRowBody).length, rows: $$('.track-row', oneRowBody).length }
    );

    return { failures };
  };

  const measure = (width, height) => {
    const failures = [];
    const results = {};
    const styleMap = {};
    const fail = (name, detail) => failures.push({ name, detail: detail === undefined ? null : detail });
    const view = $('#view');
    const originalHtml = view.innerHTML;
    const originalScroll = view.scrollTop;
    const styleSnapshot = (el) => {
      const cs = getComputedStyle(el);
      return {
        display: cs.display,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        letterSpacing: cs.letterSpacing,
        textTransform: cs.textTransform,
        color: cs.color,
        borderBottomWidth: cs.borderBottomWidth,
        borderBottomStyle: cs.borderBottomStyle,
        borderBottomColor: cs.borderBottomColor,
        paddingBottom: cs.paddingBottom,
      };
    };

    for (const fixture of fixtures) {
      view.innerHTML = fixture.html;
      const heads = $$('.track-table-head', view);
      const lists = $$('.track-list', view);
      const expectedHeads = fixture.expected.heads;
      const report = { heads: [], lists: lists.length, boxes: [] };

      if (heads.length !== expectedHeads.length) {
        fail(fixture.name + ' header count', {
          viewport: width + 'x' + height,
          got: heads.length,
          expected: expectedHeads.length,
        });
      }
      if (lists.length !== expectedHeads.length) {
        fail(fixture.name + ' track-list count', {
          viewport: width + 'x' + height,
          got: lists.length,
          expected: expectedHeads.length,
        });
      }
      if (fixture.expected.emptySelector && !view.querySelector(fixture.expected.emptySelector)) {
        fail(fixture.name + ' empty/custom state', {
          viewport: width + 'x' + height,
          selector: fixture.expected.emptySelector,
        });
      }
      if (fixture.name === 'downloads-custom-list') {
        const downloadRows = $$('.download-list .download-row', view).length;
        if (downloadRows !== 1 || $$('.track-table-head', view).length !== 0) {
          fail('Downloads keeps its custom card list without a track header', { downloadRows });
        }
      }

      heads.forEach((head, headIndex) => {
        const labels = $$(':scope > span', head).map(textOf);
        report.heads.push(labels);
        styleMap[fixture.name + '#' + headIndex] = styleSnapshot(head);
        if (JSON.stringify(labels) !== JSON.stringify(expectedHeads[headIndex])) {
          fail(fixture.name + ' head labels', {
            viewport: width + 'x' + height,
            got: labels,
            expected: expectedHeads[headIndex],
          });
        }
        const list = head.nextElementSibling;
        if (!list || !list.classList.contains('track-list')) {
          fail(fixture.name + ' head is directly before its track-list', {
            viewport: width + 'x' + height,
            next: list ? list.className : null,
          });
          return;
        }
        const row = list.querySelector('.track-row');
        if (!row) {
          fail(fixture.name + ' loaded row exists', { viewport: width + 'x' + height });
          return;
        }
        const spanRect = head.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        if (!(spanRect.top < rowRect.top)) {
          fail(fixture.name + ' head sits above the rows', {
            viewport: width + 'x' + height,
            headTop: spanRect.top,
            rowTop: rowRect.top,
          });
        }
        if (Math.abs(spanRect.width - listRect.width) > 1.5) {
          fail(fixture.name + ' head fits the track-list width', {
            viewport: width + 'x' + height,
            headWidth: spanRect.width,
            listWidth: listRect.width,
          });
        }
        if ($$('.track-table-head', list).length !== 0) {
          fail(fixture.name + ' head is outside .track-list', { viewport: width + 'x' + height });
        }
        const spans = Array.from(head.children).filter((el) => getComputedStyle(el).display !== 'none');
        const cells = Array.from(row.children).filter((el) => getComputedStyle(el).display !== 'none');
        if (spans.length !== cells.length) {
          fail(fixture.name + ' visible column count matches row', {
            viewport: width + 'x' + height,
            headCells: spans.length,
            rowCells: cells.length,
            labels,
            cellClasses: cells.map((el) => el.className),
          });
          report.boxes.push({ columns: spans.length, rowCells: cells.length });
          return;
        }
        const columns = [];
        spans.forEach((span, index) => {
          const label = textOf(span);
          const cell = cells[index];
          const hr = span.getBoundingClientRect();
          const cr = cell.getBoundingClientRect();
          const entry = {
            label,
            cellClass: cell.className,
            headerLeft: Math.round(hr.left * 10) / 10,
            rowLeft: Math.round(cr.left * 10) / 10,
            headerRight: Math.round(hr.right * 10) / 10,
            rowRight: Math.round(cr.right * 10) / 10,
            headerAlign: getComputedStyle(span).textAlign,
            rowAlign: getComputedStyle(cell).textAlign,
          };
          columns.push(entry);
          if (!label) return;
          if (Math.abs(hr.left - cr.left) > 1.5) {
            fail(fixture.name + ' column left edge aligns: ' + label, {
              viewport: width + 'x' + height,
              headerLeft: hr.left,
              rowLeft: cr.left,
              cellClass: cell.className,
            });
          }
          if (Math.abs(hr.right - cr.right) > 1.5) {
            fail(fixture.name + ' column right edge aligns: ' + label, {
              viewport: width + 'x' + height,
              headerRight: hr.right,
              rowRight: cr.right,
              cellClass: cell.className,
            });
          }
          if (label === 'Plays' || label === 'Time') {
            if (entry.headerAlign !== 'right' || entry.rowAlign !== 'right') {
              fail(fixture.name + ' ' + label + ' is right aligned', {
                viewport: width + 'x' + height,
                headerAlign: entry.headerAlign,
                rowAlign: entry.rowAlign,
              });
            }
          }
          if (label === '#') {
            if (entry.headerAlign !== 'center' || entry.rowAlign !== 'center') {
              fail(fixture.name + ' # is centered', {
                viewport: width + 'x' + height,
                headerAlign: entry.headerAlign,
                rowAlign: entry.rowAlign,
              });
            }
          }
        });
        report.boxes.push(columns);
      });

      if (fixture.expected.emptySelector) {
        const strayList = $$('.track-list', view).length;
        if (strayList) fail(fixture.name + ' empty state has no track-list', { viewport: width + 'x' + height, strayList });
      }

      const viewOverflow = view.scrollWidth - view.clientWidth;
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      report.viewOverflow = viewOverflow;
      if (docOverflow > 1) {
        fail(fixture.name + ' fits the window horizontally', {
          viewport: width + 'x' + height,
          docOverflow,
        });
      }
      results[fixture.name] = report;
    }

    const canonicalKey = Object.keys(styleMap).find((key) => key.startsWith('artist-songs#'));
    const canonical = canonicalKey ? styleMap[canonicalKey] : null;
    if (!canonical) {
      fail('Artist Songs header style baseline exists', { viewport: width + 'x' + height });
    } else {
      for (const [key, style] of Object.entries(styleMap)) {
        if (JSON.stringify(style) !== JSON.stringify(canonical)) {
          fail(key + ' matches Artist Songs header style', {
            viewport: width + 'x' + height,
            got: style,
            expected: canonical,
          });
        }
      }
    }

    view.innerHTML = originalHtml;
    view.scrollTop = originalScroll;
    return { failures, results };
  };

  window.__trackTableHeadProbe = {
    measure,
    showFixture(name) {
      const fixture = fixtures.find((entry) => entry.name === name);
      if (!fixture) return false;
      const view = $('#view');
      view.innerHTML = fixture.html;
      view.scrollTop = 0;
      return true;
    },
  };
  const pure = probePure();
  return { pureFailures: pure.failures, fixtureNames: fixtures.map((fixture) => fixture.name) };
})()
`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront').catch(() => {});

  let booted = false;
  for (let i = 0; i < 120 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#view') && document.querySelector('#pbPlay')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(500);

  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api/cover*' },
      { urlPattern: '*api/image*' },
    ],
  });

  const setup = await cdp.evaluate(PROBE_BODY);
  const failures = setup.pureFailures.slice();
  const results = { fixtureNames: setup.fixtureNames, layouts: {} };

  for (const [width, height] of [
    [1440, 900],
    [1100, 720],
  ]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(200);
    const measured = await cdp.evaluate(`window.__trackTableHeadProbe.measure(${width}, ${height})`);
    for (const failure of measured.failures) failures.push(failure);
    const summary = {};
    for (const [name, report] of Object.entries(measured.results)) {
      summary[name] = {
        heads: report.heads,
        lists: report.lists,
        firstBoxes: (report.boxes[0] || []).map((entry) => ({
          label: entry.label,
          cellClass: entry.cellClass,
          headerLeft: entry.headerLeft,
          rowLeft: entry.rowLeft,
          headerRight: entry.headerRight,
          rowRight: entry.rowRight,
          headerAlign: entry.headerAlign,
          rowAlign: entry.rowAlign,
        })),
      };
    }
    results.layouts[width + 'x' + height] = summary;
  }

  const shotsDir = process.env.JB_PROBE_SHOTS_DIR || '';
  if (shotsDir) {
    fs.mkdirSync(shotsDir, { recursive: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    for (const name of ['album', 'local-playlist', 'artist-top-songs', 'artist-songs', 'search-all', 'liked-page']) {
      const shown = await cdp.evaluate(`window.__trackTableHeadProbe.showFixture(${JSON.stringify(name)})`);
      if (!shown) continue;
      await sleep(160);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotsDir, name + '.png'), Buffer.from(shot.data, 'base64'));
    }
  }

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'zero renderer console/page errors', detail: cdp.consoleErrors });
  }

  try {
    cdp.ws.close();
  } catch {
    // Already closed.
  }
  killTree();
  await sleep(300);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Best effort.
  }

  const payload = {
    pass: failures.length === 0,
    probe: 'track-table-head',
    failures,
    results,
    consoleErrors: cdp.consoleErrors,
  };
  if (process.env.JB_PROBE_REPORT) {
    try {
      fs.writeFileSync(process.env.JB_PROBE_REPORT, JSON.stringify(payload, null, 2));
    } catch {
      // Best effort.
    }
  }
  console.log(JSON.stringify(payload, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  clearTimeout(watchdog);
  console.error(error);
  if (stderr) console.error(stderr.slice(-4000));
  try {
    if (activeCdp) activeCdp.ws.close();
  } catch {
    // Already closed.
  }
  killTree();
  process.exit(1);
});

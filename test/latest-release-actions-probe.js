'use strict';

// Proves the Latest Release card's interaction markup, navigation, Play and
// Add flows in the real Electron renderer:
//  - The artist page renders .latest-release with its existing look pieces
//    and role="button" + tabindex="0" + data-action="release-card" + data-id.
//  - Exactly two right-side pills live in .latest-release-actions: a primary
//    accent Play pill and a ghost Add pill carrying the playlist_add icon and
//    the exact tooltip "Add all songs to a playlist".
//  - No /api/release/ request happens before a Play or Add click; each loads
//    only that release's tracklist on demand. Play queues it; Add opens the
//    picker ("N songs · <title>") and adds missing songs to a local, account
//    or new playlist with the batch toasts. Both inner pills keep the artist
//    route and request no album (inner buttons win over the card click).
//  - Clicking Play loads only that release's tracklist, queues every track in
//    release order from track 1, shows a busy/disabled state, ignores repeat
//    clicks while loading, and restores the label/icon when done.
//  - A failed Play shows an error toast, queues/plays nothing and restores the
//    Play pill.
//  - Clicking the card body navigates to the release album route and requests
//    /api/album/:id.
//  - Enter on the focused card activates navigation; Enter on a focused inner
//    pill does not navigate.
// /api/artist, /api/album, /api/release/:id/tracks, cover/image and auxiliary
// calls are stubbed; no real network stream, playback or write. Uses a throwaway
// profile and APPDATA.
// Run from desktop-app/: node test/latest-release-actions-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9395);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-latest-release-'));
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
  console.error(JSON.stringify({
    pass: false,
    probe: 'latest-release-actions',
    error: 'probe watchdog timed out',
  }));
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
      } else if (/\/api\/(stream|local)(?:\b|\/|\?)/.test(request.url)) {
        // Leave audio requests paused so the probe never touches streaming.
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
  return { ws, ready, send, evaluate, consoleErrors, state };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const icons = await import('/js/icons.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const textOf = (el) => (el ? el.textContent.trim() : null);
  const buttonLook = (btn) => {
    if (!btn) return '';
    const icon = btn.querySelector('svg.icon');
    const path = icon ? icon.querySelector('path') : null;
    const text = (btn.textContent || '').replace(/\s+/g, ' ').trim();
    return [
      btn.className || '',
      text,
      icon ? (icon.getAttribute('viewBox') || '') : '',
      path ? (path.getAttribute('d') || '') : '',
    ].join('|');
  };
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
  const pngBytes = () => {
    const bin = atob('${PNG_1X1}');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
  // Parse icon markup with pure string operations (no DOM parsing) so the raw
  // icons template and the live DOM compare in one canonical form: attributes
  // are normalized into a sorted map and self-closing <path/> tags are rewritten
  // as <path></path>, matching how the browser serializes the live SVG.
  const attrMap = (tagAttrs) => {
    const attrs = {};
    const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match;
    while ((match = re.exec(String(tagAttrs || '')))) {
      attrs[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
    }
    return attrs;
  };
  const canonicalAttrs = (attrs) =>
    Object.keys(attrs).sort().map((name) => name + '="' + attrs[name] + '"').join(' ');
  const parseIconMarkup = (markup) => {
    const src = String(markup || '');
    const svgMatch = /<svg\b([^>]*)>/i.exec(src);
    if (!svgMatch) return null;
    const svgAttrs = attrMap(svgMatch[1]);
    const paths = [];
    const pathRe = /<path\b([^>]*)>/gi;
    let pathMatch;
    while ((pathMatch = pathRe.exec(src))) {
      paths.push(attrMap(pathMatch[1]).d || '');
    }
    return {
      outer: '<svg ' + canonicalAttrs(svgAttrs) + '>' +
        paths.map((d) => '<path d="' + d + '"></path>').join('') + '</svg>',
      viewBox: svgAttrs.viewbox !== undefined ? svgAttrs.viewbox : null,
      className: svgAttrs.class !== undefined ? svgAttrs.class : null,
      paths,
    };
  };
  const accessibleName = (el) => {
    if (!el) return '';
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) return aria;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return text;
    return (el.getAttribute('title') || '').trim();
  };

  const ARTIST_ID = 'UCPROBELATEST';
  const RELEASE_ID = 'MPREbLATEST01';
  const RELEASE_TITLE = 'Probe Latest Album';
  const artistTracks = [
    { id: 'lrptrack001', type: 'song', title: 'Probe Latest Song 1', artist: 'Probe Latest Artist', duration: 201, thumb: '' },
    { id: 'lrptrack002', type: 'song', title: 'Probe Latest Song 2', artist: 'Probe Latest Artist', duration: 188, thumb: '' },
    { id: 'lrptrack003', type: 'song', title: 'Probe Latest Song 3', artist: 'Probe Latest Artist', duration: 174, thumb: '' },
  ];
  const releaseTracks = [
    { id: 'MPREbTRK001', type: 'song', title: 'Release Song One', artist: 'Probe Latest Artist', duration: 201, thumb: '', album: { id: RELEASE_ID, name: RELEASE_TITLE } },
    { id: 'MPREbTRK002', type: 'song', title: 'Release Song Two', artist: 'Probe Latest Artist', duration: 188, thumb: '', album: { id: RELEASE_ID, name: RELEASE_TITLE } },
    { id: 'MPREbTRK003', type: 'song', title: 'Release Song Three', artist: 'Probe Latest Artist', duration: 174, thumb: '', album: { id: RELEASE_ID, name: RELEASE_TITLE } },
  ];
  const RELEASE_TRACKS = releaseTracks;
  const RELEASE_ENVELOPE = {
    artistId: ARTIST_ID,
    releaseId: RELEASE_ID,
    title: RELEASE_TITLE,
    tracks: RELEASE_TRACKS,
  };
  const releaseStub = { mode: 'ok', delayMs: 0, status: 500 };
  const ARTIST_PAGE = {
    kind: 'artist', id: ARTIST_ID, channelId: ARTIST_ID, subscribed: false,
    title: 'Probe Latest Artist', subtitle: 'Artist', description: '', meta: '', thumb: '',
    tracks: artistTracks,
    releases: [
      { id: RELEASE_ID, title: RELEASE_TITLE, typeLabel: 'Album', year: '2026', thumb: '/api/cover/latest-rel' },
    ],
    latestRelease: { id: RELEASE_ID, title: RELEASE_TITLE, typeLabel: 'Album', year: '2026', thumb: '/api/cover/latest-rel' },
    shelves: [],
  };
  const ALBUM_PAGE = {
    kind: 'album', id: RELEASE_ID, playlistId: '', title: RELEASE_TITLE, subtitle: 'Probe Latest Artist',
    description: '', meta: '', artist: 'Probe Latest Artist', artistId: '', thumb: '',
    tracks: releaseTracks, shelves: [],
  };
  const probeMixId = 'local_probe_mix';
  const probeFullId = 'local_probe_full';
  const cloudRemoteId = 'ProbeCloud01';
  const cloudLocalId = 'local_probe_cloud';
  const playlistWrites = [];
  let cloudPlaylist = null;

  const requests = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || 'GET').toUpperCase();
    const urlPath = url.replace(/^https?:\/\/[^/]+/, '');
    requests.push(method + ' ' + urlPath);
    if (method === 'GET' && urlPath.startsWith('/api/artist/')) {
      const id = decodeURIComponent(urlPath.slice('/api/artist/'.length).split('?')[0]);
      if (id === ARTIST_ID) return Promise.resolve(jsonRes(ARTIST_PAGE));
      return Promise.resolve(jsonRes({ error: 'missing artist' }, 404));
    }
    if (method === 'GET' && urlPath.startsWith('/api/album/')) {
      const id = decodeURIComponent(urlPath.slice('/api/album/'.length).split('?')[0]);
      if (id === RELEASE_ID) return Promise.resolve(jsonRes(ALBUM_PAGE));
      return Promise.resolve(jsonRes({ error: 'missing album' }, 404));
    }
    if (method === 'GET' && /^\/api\/release\/[^/]+\/tracks(?:\?.*)?$/.test(urlPath)) {
      const id = decodeURIComponent(urlPath.slice('/api/release/'.length).split('/')[0]);
      const respond = () => {
        if (id !== RELEASE_ID) return jsonRes({ error: 'missing release' }, 404);
        if (releaseStub.mode === 'error') return jsonRes({ error: 'boom' }, releaseStub.status);
        return jsonRes(RELEASE_ENVELOPE);
      };
      const delay = releaseStub.mode === 'slow' ? releaseStub.delayMs : 0;
      if (delay > 0) {
        return new Promise((resolve) => setTimeout(() => resolve(respond()), delay));
      }
      return Promise.resolve(respond());
    }
    if (method === 'GET' && (urlPath.startsWith('/api/cover') || urlPath.startsWith('/api/image'))) {
      return Promise.resolve(new Response(pngBytes(), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    }
    if (
      urlPath.startsWith('/api/stream/') ||
      urlPath.startsWith('/api/local/') ||
      urlPath.startsWith('/api/history') ||
      urlPath.startsWith('/api/track/') ||
      urlPath.startsWith('/api/lyrics') ||
      urlPath.startsWith('/api/radio/') ||
      urlPath.startsWith('/api/stream-status/') ||
      urlPath.startsWith('/api/cache/audio/')
    ) {
      if (urlPath.startsWith('/api/radio/')) return Promise.resolve(jsonRes([]));
      if (urlPath.startsWith('/api/stream-status/')) return Promise.resolve(jsonRes({ ok: false, message: 'probe stub' }));
      return Promise.resolve(jsonRes({}));
    }
    if (method === 'POST' && urlPath === '/api/playlists') {
      const body = init && init.body ? JSON.parse(String(init.body)) : {};
      const playlist = {
        id: body.id || 'local_probe_new',
        name: body.name || '',
        description: body.description || '',
        thumb: body.track?.thumb || '',
        tracks: body.track ? [body.track] : [],
        syncMode: body.syncMode === 'on' ? 'on' : 'off',
        origin: 'user',
        remoteAccountId: '',
        remotePlaylistId: '',
        remoteOwned: false,
        remoteSaved: false,
        syncedTrackIds: [],
        lastSyncedAt: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      playlistWrites.push({ path: urlPath, body });
      return Promise.resolve(jsonRes(playlist));
    }
    if (method === 'POST' && /^\/api\/playlists\/[^/]+\/tracks$/.test(urlPath)) {
      const body = init && init.body ? JSON.parse(String(init.body)) : {};
      const id = decodeURIComponent(urlPath.slice('/api/playlists/'.length).split('/')[0]);
      playlistWrites.push({ path: urlPath, body });
      const playlist = state.library.playlists.find((entry) => entry.id === id);
      if (!playlist) return Promise.resolve(jsonRes({ error: 'Playlist not found' }, 404));
      if (body.track && !playlist.tracks.some((entry) => entry.id === body.track.id)) {
        playlist.tracks.push(body.track);
      }
      playlist.updatedAt = Date.now();
      return Promise.resolve(jsonRes(playlist));
    }
    if (method === 'POST' && /^\/api\/playlists\/remote\/[^/]+\/tracks$/.test(urlPath)) {
      const body = init && init.body ? JSON.parse(String(init.body)) : {};
      playlistWrites.push({ path: urlPath, body });
      if (!cloudPlaylist) {
        cloudPlaylist = {
          id: cloudLocalId,
          name: 'Probe Cloud',
          description: '',
          thumb: body.track?.thumb || '',
          tracks: [],
          syncMode: 'remote',
          origin: 'youtube',
          remoteAccountId: state.account.email || '',
          remotePlaylistId: cloudRemoteId,
          remoteOwned: true,
          remoteSaved: true,
          syncedTrackIds: [],
          lastSyncedAt: 0,
          createdAt: 1,
          updatedAt: 1,
        };
      }
      if (body.track && !cloudPlaylist.tracks.some((entry) => entry.id === body.track.id)) {
        cloudPlaylist.tracks.push(body.track);
      }
      cloudPlaylist.updatedAt = Date.now();
      return Promise.resolve(
        jsonRes({ playlist: cloudPlaylist, pushed: true, localOnly: false })
      );
    }
    if (method !== 'GET' && urlPath.startsWith('/api/')) return Promise.resolve(jsonRes({}));
    return realFetch(input, init);
  };

  const gotoArtist = async () => {
    const btn = document.createElement('button');
    btn.dataset.action = 'open-artist';
    btn.dataset.id = ARTIST_ID;
    btn.dataset.name = 'Probe Latest Artist';
    btn.style.display = 'none';
    document.body.appendChild(btn);
    btn.click();
    btn.remove();
    const routed = await waitFor(() =>
      state.route.name === 'artist' &&
      state.route.params.id === ARTIST_ID &&
      !state.pageLoading &&
      state.page &&
      state.page.id === ARTIST_ID &&
      $('#view .artist-page') &&
      $('#view .latest-release')
    );
    await sleep(60);
    return routed;
  };

  const routeIsArtist = () =>
    state.route.name === 'artist' &&
    state.route.params &&
    state.route.params.id === ARTIST_ID &&
    Boolean($('#view .artist-page'));
  const routeIsReleaseAlbum = () =>
    state.route.name === 'album' &&
    state.route.params &&
    state.route.params.id === RELEASE_ID &&
    !state.pageLoading &&
    state.page &&
    state.page.id === RELEASE_ID &&
    textOf($('#view .hero-info h1')) === RELEASE_TITLE;

  const playerSnapshot = () => JSON.stringify({
    queue: state.player.queue.map((track) => track.id),
    current: state.player.current ? state.player.current.id : null,
    index: state.player.index,
    context: state.player.context,
  });
  const toastSuccessTexts = () =>
    $$('#toastRoot .toast.success .toast-message').map((node) => textOf(node));
  const seedPlaylists = () => {
    const makePlaylist = (id, name, tracks) => ({
      id,
      name,
      description: '',
      thumb: '',
      tracks,
      syncMode: 'off',
      origin: 'user',
      remoteAccountId: '',
      remotePlaylistId: '',
      remoteOwned: false,
      remoteSaved: false,
      syncedTrackIds: [],
      lastSyncedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    state.library.playlists = [
      makePlaylist(probeMixId, 'Probe Mix', [RELEASE_TRACKS[0]]),
      makePlaylist(probeFullId, 'Probe Full', RELEASE_TRACKS.slice()),
    ];
    state.accountPlaylists = [
      { id: 'VLProbeCloud01', title: 'Probe Cloud', trackCount: 0 },
    ];
  };
  const waitPickerOpen = (expectedSubtitle) =>
    waitFor(() => {
      const root = $('#modalRoot');
      if (!root || !root.classList.contains('open')) return false;
      if (textOf(root.querySelector('h2')) !== 'Add to playlist') return false;
      if (expectedSubtitle !== undefined && textOf(root.querySelector('.modal-text')) !== expectedSubtitle) {
        return false;
      }
      return Boolean(root.querySelector('.playlist-picker'));
    }, 5000);
  const waitModalClosed = () =>
    waitFor(() => {
      const root = $('#modalRoot');
      return Boolean(root) && !root.classList.contains('open') && !root.querySelector('.modal');
    }, 3000);
  const closePicker = async () => {
    const cancel = $('#modalRoot [data-modal="cancel"]');
    if (cancel) cancel.click();
    await waitModalClosed();
  };

  try {
    // --- Markup: card + exactly two pills --------------------------------
    const artistRouted = await gotoArtist();
    check('stubbed artist page renders with the latest release card', artistRouted,
      { route: state.route, pageLoading: state.pageLoading, hasArtistPage: Boolean($('#view .artist-page')), hasCard: Boolean($('#view .latest-release')) }
    );

    const card = $('#view .latest-release');
    const meta = textOf(card ? card.querySelector('.latest-release-meta') : null);
    const cardInfo = {
      exists: Boolean(card),
      tag: card ? card.tagName.toLowerCase() : null,
      classes: card ? card.className : null,
      role: card ? card.getAttribute('role') : null,
      tabindex: card ? card.getAttribute('tabindex') : null,
      dataAction: card ? (card.dataset.action || null) : null,
      dataId: card ? (card.dataset.id || null) : null,
      dataName: card ? (card.dataset.name || null) : null,
      ariaLabel: card ? card.getAttribute('aria-label') : null,
      hasArt: Boolean(card && card.querySelector('.latest-release-art')),
      label: textOf(card ? card.querySelector('.latest-release-label') : null),
      title: textOf(card ? card.querySelector('.latest-release-title') : null),
      meta,
      hasInfo: Boolean(card && card.querySelector('.latest-release-info')),
    };
    results.card = cardInfo;
    check('latest release card keeps its look pieces (art, label, title, meta)',
      cardInfo.exists && cardInfo.hasArt && cardInfo.hasInfo &&
      cardInfo.label === 'LATEST RELEASE' &&
      cardInfo.title === RELEASE_TITLE &&
      meta === 'Album • 2026',
      cardInfo
    );
    check('latest release card is an activatable button-role target',
      cardInfo.role === 'button' &&
      cardInfo.tabindex === '0' &&
      cardInfo.dataAction === 'release-card' &&
      cardInfo.dataId === RELEASE_ID &&
      cardInfo.dataName === RELEASE_TITLE &&
      Boolean(cardInfo.ariaLabel && cardInfo.ariaLabel.includes(RELEASE_TITLE)),
      cardInfo
    );

    const actions = card ? card.querySelector('.latest-release-actions') : null;
    const pillEls = actions ? $$(':scope > button', actions) : [];
    const playBtn = card ? card.querySelector('.latest-release-play') : null;
    const addBtn = card ? card.querySelector('.latest-release-add') : null;
    const expectedAddIconParts = parseIconMarkup(icons.icon('playlist_add', 16));
    const addIconSvg = addBtn ? addBtn.querySelector('svg.icon') : null;
    const addIconParts = parseIconMarkup(addIconSvg ? addIconSvg.outerHTML : '');
    results.pills = {
      hasActions: Boolean(actions),
      pillCount: pillEls.length,
      play: playBtn ? {
        tag: playBtn.tagName.toLowerCase(),
        type: playBtn.getAttribute('type'),
        classes: playBtn.className,
        dataAction: playBtn.dataset.action,
        dataId: playBtn.dataset.id,
        title: playBtn.getAttribute('title'),
        ariaLabel: playBtn.getAttribute('aria-label'),
        name: accessibleName(playBtn),
        text: (playBtn.textContent || '').replace(/\s+/g, ' ').trim(),
        hasIcon: Boolean(playBtn.querySelector('svg.icon')),
        background: getComputedStyle(playBtn).backgroundColor,
      } : null,
      add: addBtn ? {
        tag: addBtn.tagName.toLowerCase(),
        type: addBtn.getAttribute('type'),
        classes: addBtn.className,
        dataAction: addBtn.dataset.action,
        dataId: addBtn.dataset.id,
        title: addBtn.getAttribute('title'),
        ariaLabel: addBtn.getAttribute('aria-label'),
        name: accessibleName(addBtn),
        text: (addBtn.textContent || '').replace(/\s+/g, ' ').trim(),
        hasIcon: Boolean(addBtn.querySelector('svg.icon')),
        background: getComputedStyle(addBtn).backgroundColor,
      } : null,
      expectedAddIcon: expectedAddIconParts ? expectedAddIconParts.outer : '',
      addIconMarkup: addIconParts ? addIconParts.outer : '',
      expectedAddIconParts,
      addIconParts,
    };
    check('exactly two real button pills render inside .latest-release-actions',
      Boolean(actions) && pillEls.length === 2 &&
      Boolean(playBtn) && Boolean(addBtn) &&
      playBtn.tagName === 'BUTTON' && addBtn.tagName === 'BUTTON' &&
      playBtn.getAttribute('type') === 'button' && addBtn.getAttribute('type') === 'button',
      { hasActions: Boolean(actions), pillCount: pillEls.length, playTag: playBtn ? playBtn.tagName : null, addTag: addBtn ? addBtn.tagName : null }
    );
    check('Play pill is a primary accent button with a Play accessible name',
      Boolean(playBtn) &&
      playBtn.classList.contains('btn') &&
      playBtn.classList.contains('primary') &&
      !playBtn.classList.contains('ghost') &&
      playBtn.dataset.action === 'release-play' &&
      playBtn.dataset.id === RELEASE_ID &&
      results.pills.play.text === 'Play' &&
      results.pills.play.hasIcon &&
      results.pills.play.name.length > 0 &&
      /play/i.test(results.pills.play.name) &&
      results.pills.play.background !== 'rgba(0, 0, 0, 0)' &&
      results.pills.play.background !== 'transparent',
      results.pills.play
    );
    check('Add pill is a ghost button with the playlist_add icon, exact tooltip and accessible name',
      Boolean(addBtn) &&
      addBtn.classList.contains('btn') &&
      addBtn.classList.contains('ghost') &&
      !addBtn.classList.contains('primary') &&
      addBtn.dataset.action === 'release-add' &&
      addBtn.dataset.id === RELEASE_ID &&
      addBtn.getAttribute('title') === 'Add all songs to a playlist' &&
      results.pills.add.name.length > 0 &&
      results.pills.add.hasIcon &&
      results.pills.addIconMarkup === results.pills.expectedAddIcon &&
      Boolean(expectedAddIconParts && addIconParts) &&
      addIconParts.viewBox === expectedAddIconParts.viewBox &&
      addIconParts.className === expectedAddIconParts.className &&
      addIconParts.paths.length > 0 &&
      addIconParts.paths.length === expectedAddIconParts.paths.length &&
      addIconParts.paths.every((d, i) => d === expectedAddIconParts.paths[i]),
      results.pills.add
    );
    check('Play pill accent background differs from the ghost Add pill',
      Boolean(playBtn && addBtn) &&
      results.pills.play.background !== results.pills.add.background,
      { play: results.pills.play ? results.pills.play.background : null, add: results.pills.add ? results.pills.add.background : null }
    );

    // --- 8.4 Add flow: the Add pill loads only this release on click and
    // opens the picker for every song in release order ---------------------
    seedPlaylists();
    const addSetupIdx = requests.length;
    const addArtist = await gotoArtist();
    const addPreClickRequests = requests.slice(addSetupIdx);
    const addBeforePlayer = playerSnapshot();
    const addPill = $('#view .latest-release-add');
    const beforeAddClickIdx = requests.length;
    if (addPill) addPill.click();
    const addPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    await sleep(80);
    const addClickRequests = requests.slice(beforeAddClickIdx);
    const addReleaseRequests = addClickRequests.filter((entry) => entry.includes('/api/release/'));
    const addPickerNames = $$('#modalRoot [data-modal="add-to-playlist"]').map(
      (entry) => entry.dataset.name
    );
    results.releaseAddOpen = {
      addArtist,
      preClickReleaseRequests: addPreClickRequests.filter((entry) => entry.includes('/api/release/')),
      pickerOpen: addPickerOpen,
      subtitle: textOf($('#modalRoot .modal-text')),
      releaseRequests: addReleaseRequests,
      albumRequests: addClickRequests.filter((entry) => entry.includes('/api/album/')),
      pickerNames: addPickerNames,
      playerUnchanged: playerSnapshot() === addBeforePlayer,
      routeIsArtist: routeIsArtist(),
      cardStillPresent: Boolean($('#view .latest-release')),
    };
    check('no /api/release/ request happens on a fresh artist page before Add is clicked',
      addArtist && results.releaseAddOpen.preClickReleaseRequests.length === 0,
      results.releaseAddOpen
    );
    check('Add fetches this release tracklist once and opens the picker with "N songs · <title>"',
      addArtist &&
      addPickerOpen &&
      results.releaseAddOpen.releaseRequests.length === 1 &&
      results.releaseAddOpen.releaseRequests[0].includes('/api/release/' + RELEASE_ID + '/tracks') &&
      results.releaseAddOpen.subtitle === '3 songs · ' + RELEASE_TITLE &&
      addPickerNames.includes('Probe Mix') &&
      addPickerNames.includes('Probe Full') &&
      addPickerNames.includes('Probe Cloud'),
      results.releaseAddOpen
    );
    check('Add opens only the picker: no album request, route and playback unchanged',
      results.releaseAddOpen.albumRequests.length === 0 &&
      results.releaseAddOpen.playerUnchanged &&
      results.releaseAddOpen.routeIsArtist &&
      results.releaseAddOpen.cardStillPresent,
      results.releaseAddOpen
    );
    await closePicker();

    const slowAddArtist = await gotoArtist();
    releaseStub.mode = 'slow';
    releaseStub.delayMs = 700;
    const slowAddBtn = $('#view .latest-release-add');
    const slowAddOriginalLook = slowAddBtn ? buttonLook(slowAddBtn) : '';
    const beforeSlowAddIdx = requests.length;
    const slowAddBeforePlayer = playerSnapshot();
    if (slowAddBtn) slowAddBtn.click();
    const slowAddBusyImmediate = slowAddBtn ? {
      disabled: slowAddBtn.disabled,
      busy: slowAddBtn.dataset.busy || null,
      text: (slowAddBtn.textContent || '').replace(/\s+/g, ' ').trim(),
      hasSpinner: Boolean(slowAddBtn.querySelector('.btn-spinner')),
    } : null;
    await sleep(50);
    const slowAddBusyMid = slowAddBtn ? {
      disabled: slowAddBtn.disabled,
      busy: slowAddBtn.dataset.busy || null,
      text: (slowAddBtn.textContent || '').replace(/\s+/g, ' ').trim(),
      hasSpinner: Boolean(slowAddBtn.querySelector('.btn-spinner')),
    } : null;
    if (slowAddBtn) {
      slowAddBtn.click();
      slowAddBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    const slowAddPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    const slowAddRestored = await waitFor(() =>
      slowAddBtn && !slowAddBtn.disabled && !slowAddBtn.dataset.busy
    , 3000);
    await sleep(80);
    const slowAddReleaseRequests = requests
      .slice(beforeSlowAddIdx)
      .filter((entry) => entry.includes('/api/release/'));
    const slowAddButtonAfter = slowAddBtn ? {
      disabled: slowAddBtn.disabled,
      busy: slowAddBtn.dataset.busy || null,
      text: textOf(slowAddBtn),
      hasIcon: Boolean(slowAddBtn.querySelector('svg.icon')),
      lookRestored: slowAddBtn ? buttonLook(slowAddBtn) === slowAddOriginalLook : false,
    } : null;
    results.releaseAddBusy = {
      slowAddArtist,
      busyImmediate: slowAddBusyImmediate,
      busyMidFlight: slowAddBusyMid,
      pickerOpen: slowAddPickerOpen,
      settled: slowAddRestored,
      releaseRequests: slowAddReleaseRequests,
      buttonAfter: slowAddButtonAfter,
      playerUnchanged: playerSnapshot() === slowAddBeforePlayer,
    };
    check('Add shows a busy disabled state while loading and ignores repeat clicks',
      slowAddArtist &&
      slowAddBusyImmediate &&
      slowAddBusyImmediate.disabled === true &&
      slowAddBusyImmediate.busy === '1' &&
      slowAddBusyImmediate.hasSpinner &&
      slowAddBusyImmediate.text.includes('Loading') &&
      slowAddBusyMid &&
      slowAddBusyMid.disabled === true &&
      slowAddBusyMid.busy === '1' &&
      slowAddBusyMid.hasSpinner &&
      slowAddReleaseRequests.length === 1 &&
      slowAddPickerOpen &&
      slowAddRestored,
      results.releaseAddBusy
    );
    check('Add restores the pill after loading (enabled, no busy marker, label/icon back)',
      Boolean(slowAddButtonAfter) &&
      slowAddButtonAfter.disabled === false &&
      slowAddButtonAfter.busy === null &&
      slowAddButtonAfter.text === 'Add' &&
      slowAddButtonAfter.hasIcon === true &&
      slowAddButtonAfter.lookRestored === true &&
      results.releaseAddBusy.playerUnchanged,
      results.releaseAddBusy
    );
    await closePicker();
    releaseStub.mode = 'ok';
    releaseStub.delayMs = 0;

    // --- 8.4 Add to a local playlist: only missing songs, in release order ---
    const mixArtist = await gotoArtist();
    playlistWrites.length = 0;
    const toastRootMix = $('#toastRoot');
    if (toastRootMix) toastRootMix.replaceChildren();
    const mixAddBtn = $('#view .latest-release-add');
    if (mixAddBtn) mixAddBtn.click();
    const mixPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    const mixRow = $$('#modalRoot [data-modal="add-to-playlist"]').find(
      (entry) => entry.dataset.name === 'Probe Mix'
    );
    if (mixRow) mixRow.click();
    const mixPlaylist = state.library.playlists.find((entry) => entry.id === probeMixId);
    const mixSettled = await waitFor(() =>
      Boolean(mixPlaylist) &&
      mixPlaylist.tracks.length === RELEASE_TRACKS.length &&
      playlistWrites.length === 2,
      5000
    );
    await waitModalClosed();
    await sleep(60);
    const mixWrites = playlistWrites.slice();
    results.releaseAddMix = {
      mixArtist,
      pickerOpen: mixPickerOpen,
      rowFound: Boolean(mixRow),
      settled: mixSettled,
      writes: mixWrites.map((entry) => ({
        path: entry.path,
        trackId: entry.body?.track?.id || null,
      })),
      tracks: mixPlaylist ? mixPlaylist.tracks.map((track) => track.id) : [],
      toastTexts: toastSuccessTexts(),
      modalClosed: !$('#modalRoot').classList.contains('open'),
    };
    check('adding to Probe Mix writes only the missing release songs in order',
      mixArtist &&
      mixPickerOpen &&
      Boolean(mixRow) &&
      mixSettled &&
      mixWrites.length === 2 &&
      mixWrites.every((entry) => entry.path === '/api/playlists/' + probeMixId + '/tracks') &&
      mixWrites[0].body?.track?.id === RELEASE_TRACKS[1].id &&
      mixWrites[1].body?.track?.id === RELEASE_TRACKS[2].id &&
      JSON.stringify(results.releaseAddMix.tracks) ===
        JSON.stringify(RELEASE_TRACKS.map((track) => track.id)),
      results.releaseAddMix
    );
    check('Probe Mix announces "Added 2 songs to Probe Mix"',
      results.releaseAddMix.toastTexts.includes('Added 2 songs to Probe Mix'),
      results.releaseAddMix
    );

    // --- 8.4 Add to a playlist that already has every song ----------------
    const fullArtist = await gotoArtist();
    playlistWrites.length = 0;
    const toastRootFull = $('#toastRoot');
    if (toastRootFull) toastRootFull.replaceChildren();
    const fullAddBtn = $('#view .latest-release-add');
    if (fullAddBtn) fullAddBtn.click();
    const fullPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    const fullRow = $$('#modalRoot [data-modal="add-to-playlist"]').find(
      (entry) => entry.dataset.name === 'Probe Full'
    );
    if (fullRow) fullRow.click();
    await waitModalClosed();
    await sleep(100);
    const fullPlaylist = state.library.playlists.find((entry) => entry.id === probeFullId);
    results.releaseAddFull = {
      fullArtist,
      pickerOpen: fullPickerOpen,
      rowFound: Boolean(fullRow),
      writes: playlistWrites.map((entry) => entry.path),
      tracks: fullPlaylist ? fullPlaylist.tracks.map((track) => track.id) : [],
      toastTexts: toastSuccessTexts(),
    };
    check('adding to a playlist that already has the release writes nothing and says Already in Probe Full',
      fullArtist &&
      fullPickerOpen &&
      Boolean(fullRow) &&
      playlistWrites.length === 0 &&
      results.releaseAddFull.toastTexts.includes('Already in Probe Full') &&
      JSON.stringify(results.releaseAddFull.tracks) ===
        JSON.stringify(RELEASE_TRACKS.map((track) => track.id)),
      results.releaseAddFull
    );

    // --- 8.4 Add to an account playlist: every song goes to the remote route ---
    const cloudArtist = await gotoArtist();
    playlistWrites.length = 0;
    const toastRootCloud = $('#toastRoot');
    if (toastRootCloud) toastRootCloud.replaceChildren();
    const cloudAddBtn = $('#view .latest-release-add');
    if (cloudAddBtn) cloudAddBtn.click();
    const cloudPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    const cloudRow = $$('#modalRoot [data-modal="add-to-playlist"]').find(
      (entry) => entry.dataset.name === 'Probe Cloud'
    );
    if (cloudRow) cloudRow.click();
    const cloudSettled = await waitFor(() => playlistWrites.length === 3, 5000);
    await sleep(120);
    const cloudWrites = playlistWrites.slice();
    results.releaseAddCloud = {
      cloudArtist,
      pickerOpen: cloudPickerOpen,
      rowFound: Boolean(cloudRow),
      rowRemoteId: cloudRow ? cloudRow.dataset.remoteId : null,
      settled: cloudSettled,
      writes: cloudWrites.map((entry) => ({
        path: entry.path,
        trackId: entry.body?.track?.id || null,
      })),
      toastTexts: toastSuccessTexts(),
    };
    check('adding to account playlist Probe Cloud posts all release songs to the remote route in order',
      cloudArtist &&
      cloudPickerOpen &&
      Boolean(cloudRow) &&
      cloudSettled &&
      results.releaseAddCloud.rowRemoteId === cloudRemoteId &&
      cloudWrites.length === 3 &&
      cloudWrites.every((entry) => entry.path.startsWith('/api/playlists/remote/')) &&
      cloudWrites.map((entry) => entry.body?.track?.id).join(',') ===
        RELEASE_TRACKS.map((track) => track.id).join(','),
      results.releaseAddCloud
    );
    check('Probe Cloud announces "Added 3 songs to Probe Cloud"',
      results.releaseAddCloud.toastTexts.includes('Added 3 songs to Probe Cloud'),
      results.releaseAddCloud
    );

    // --- 8.4 Add via New playlist: the created playlist holds all songs -----
    const newArtist = await gotoArtist();
    playlistWrites.length = 0;
    const toastRootNew = $('#toastRoot');
    if (toastRootNew) toastRootNew.replaceChildren();
    const newAddBtn = $('#view .latest-release-add');
    if (newAddBtn) newAddBtn.click();
    const newPickerOpen = await waitPickerOpen('3 songs · ' + RELEASE_TITLE);
    const newPlaylistTrigger = $('#modalRoot [data-modal="new-playlist"]');
    if (newPlaylistTrigger) newPlaylistTrigger.click();
    const newFormOpen = await waitFor(() => {
      const form = $('#newPlaylistForm');
      return Boolean(form && $('#modalRoot').classList.contains('open'));
    }, 4000);
    const newPlaylistName = 'Probe Release Set';
    if (newFormOpen) {
      const nameInput = $('#newPlaylistForm input[name="name"]');
      if (nameInput) nameInput.value = newPlaylistName;
      const form = $('#newPlaylistForm');
      if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
    const createdPlaylist = state.library.playlists.find(
      (entry) => entry.name === newPlaylistName
    );
    const newSettled = await waitFor(() =>
      Boolean(createdPlaylist) &&
      createdPlaylist.tracks.length === RELEASE_TRACKS.length &&
      playlistWrites.length === 3,
      5000
    );
    await sleep(100);
    const newWrites = playlistWrites.slice();
    const createWrite = newWrites.find((entry) => entry.path === '/api/playlists');
    const followUpWrites = newWrites.filter((entry) => /\/tracks$/.test(entry.path));
    results.releaseAddNewPlaylist = {
      newArtist,
      pickerOpen: newPickerOpen,
      formOpen: newFormOpen,
      settled: newSettled,
      tracks: createdPlaylist ? createdPlaylist.tracks.map((track) => track.id) : [],
      createTrack: createWrite?.body?.track?.id || null,
      followUpTracks: followUpWrites.map((entry) => entry.body?.track?.id || null),
      writePaths: newWrites.map((entry) => entry.path),
      toastTexts: toastSuccessTexts(),
      modalClosed: !$('#modalRoot').classList.contains('open'),
    };
    check('New playlist from the Add picker seeds all release songs in order',
      newArtist &&
      newPickerOpen &&
      newFormOpen &&
      newSettled &&
      newWrites.length === 3 &&
      Boolean(createWrite) &&
      createWrite.body?.track?.id === RELEASE_TRACKS[0].id &&
      followUpWrites.length === 2 &&
      followUpWrites[0].body?.track?.id === RELEASE_TRACKS[1].id &&
      followUpWrites[1].body?.track?.id === RELEASE_TRACKS[2].id &&
      JSON.stringify(results.releaseAddNewPlaylist.tracks) ===
        JSON.stringify(RELEASE_TRACKS.map((track) => track.id)),
      results.releaseAddNewPlaylist
    );
    check('New playlist keeps the "Playlist created" toast',
      results.releaseAddNewPlaylist.toastTexts.includes('Playlist created'),
      results.releaseAddNewPlaylist
    );

    // --- 8.4 Add failure: error toast, no picker, no writes, pill restored ---
    await waitModalClosed();
    const failAddArtist = await gotoArtist();
    playlistWrites.length = 0;
    const toastRootFailAdd = $('#toastRoot');
    if (toastRootFailAdd) toastRootFailAdd.replaceChildren();
    const failAddBeforePlayer = playerSnapshot();
    releaseStub.mode = 'error';
    releaseStub.status = 500;
    const failAddBtn = $('#view .latest-release-add');
    const failAddOriginalLook = failAddBtn ? buttonLook(failAddBtn) : '';
    const beforeFailAddIdx = requests.length;
    if (failAddBtn) failAddBtn.click();
    const failAddFinished = await waitFor(() =>
      Boolean($('#toastRoot .toast.error .toast-message')) &&
      failAddBtn && !failAddBtn.disabled && !failAddBtn.dataset.busy,
      5000);
    await sleep(80);
    const failAddRequests = requests.slice(beforeFailAddIdx);
    const failAddToast = textOf($('#toastRoot .toast.error .toast-message'));
    const failAddButtonAfter = failAddBtn ? {
      disabled: failAddBtn.disabled,
      busy: failAddBtn.dataset.busy || null,
      text: textOf(failAddBtn),
      hasIcon: Boolean(failAddBtn.querySelector('svg.icon')),
      lookRestored: failAddBtn ? buttonLook(failAddBtn) === failAddOriginalLook : false,
    } : null;
    results.releaseAddFailure = {
      failAddArtist,
      finished: failAddFinished,
      toastText: failAddToast,
      releaseRequests: failAddRequests.filter((entry) => entry.includes('/api/release/')),
      albumRequests: failAddRequests.filter((entry) => entry.includes('/api/album/')),
      playlistWrites: playlistWrites.slice().map((entry) => entry.path),
      modalOpen: $('#modalRoot').classList.contains('open'),
      modalContent: Boolean($('#modalRoot .modal')),
      routeIsArtist: routeIsArtist(),
      playerUnchanged: playerSnapshot() === failAddBeforePlayer,
      button: failAddButtonAfter,
    };
    check('failed Add shows an error toast, opens no picker and writes nothing to playlists',
      failAddArtist &&
      failAddFinished &&
      results.releaseAddFailure.toastText &&
      results.releaseAddFailure.toastText.includes('Could not load this release') &&
      results.releaseAddFailure.releaseRequests.length === 1 &&
      results.releaseAddFailure.albumRequests.length === 0 &&
      results.releaseAddFailure.playlistWrites.length === 0 &&
      !results.releaseAddFailure.modalOpen &&
      !results.releaseAddFailure.modalContent &&
      results.releaseAddFailure.routeIsArtist &&
      results.releaseAddFailure.playerUnchanged,
      results.releaseAddFailure
    );
    check('failed Add restores the Add pill (enabled, no busy marker, original label/icon)',
      results.releaseAddFailure.button &&
      results.releaseAddFailure.button.disabled === false &&
      results.releaseAddFailure.button.busy === null &&
      results.releaseAddFailure.button.text === 'Add' &&
      results.releaseAddFailure.button.hasIcon === true &&
      results.releaseAddFailure.button.lookRestored === true,
      results.releaseAddFailure
    );
    releaseStub.mode = 'ok';
    releaseStub.status = 500;

    // --- 8.2/8.3 Inner-button priority: Play loads only the release
    // tracklist and queues it in order without navigating -------------------
    const playArtist = await gotoArtist();
    const beforePlayIdx = requests.length;
    const playPill = $('#view .latest-release-play');
    const playOriginalLook = playPill ? buttonLook(playPill) : '';
    if (playPill) playPill.click();
    const playSettled = await waitFor(() =>
      state.player.queue.length === RELEASE_TRACKS.length &&
      state.player.queue.every((track, index) => track.id === RELEASE_TRACKS[index].id) &&
      state.player.index === 0 &&
      state.player.current &&
      state.player.current.id === RELEASE_TRACKS[0].id &&
      playPill && !playPill.disabled && !playPill.dataset.busy
    , 5000);
    await sleep(80);
    const playRequests = requests.slice(beforePlayIdx);
    const playReleaseRequests = playRequests.filter((entry) => entry.includes('/api/release/'));
    results.releasePlaySuccess = {
      playArtist,
      settled: playSettled,
      releaseRequests: playReleaseRequests,
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      current: state.player.current ? state.player.current.id : null,
      context: state.player.context,
      contextMatches: JSON.stringify(state.player.context) === JSON.stringify({ type: 'album', id: RELEASE_ID }),
      albumRequests: playRequests.filter((entry) => entry.includes('/api/album/')),
      routeIsArtist: routeIsArtist(),
      artistPageRendered: Boolean($('#view .artist-page')),
      cardStillPresent: Boolean($('#view .latest-release')),
      button: playPill ? {
        disabled: playPill.disabled,
        busy: playPill.dataset.busy || null,
        lookRestored: playPill ? buttonLook(playPill) === playOriginalLook : false,
        text: textOf(playPill),
        hasIcon: Boolean(playPill.querySelector('svg.icon')),
      } : null,
    };
    check('clicking Play loads only this release tracklist (one request)',
      playArtist && playReleaseRequests.length === 1 &&
      playReleaseRequests[0].includes('/api/release/' + RELEASE_ID + '/tracks'),
      results.releasePlaySuccess
    );
    check('Play queues every release track from track 1 in release order with an album context',
      playSettled &&
      results.releasePlaySuccess.queue.length === RELEASE_TRACKS.length &&
      results.releasePlaySuccess.queue.every((id, index) => id === RELEASE_TRACKS[index].id) &&
      results.releasePlaySuccess.index === 0 &&
      results.releasePlaySuccess.current === RELEASE_TRACKS[0].id &&
      results.releasePlaySuccess.contextMatches,
      results.releasePlaySuccess
    );
    check('clicking the Play pill leaves the artist page and makes no album request',
      playArtist &&
      results.releasePlaySuccess.routeIsArtist &&
      results.releasePlaySuccess.artistPageRendered &&
      results.releasePlaySuccess.cardStillPresent &&
      results.releasePlaySuccess.albumRequests.length === 0,
      results.releasePlaySuccess
    );
    check('Play pill is restored after loading (enabled, no busy marker, label/icon back)',
      Boolean(playPill) &&
      results.releasePlaySuccess.button.disabled === false &&
      results.releasePlaySuccess.button.busy === null &&
      results.releasePlaySuccess.button.lookRestored === true &&
      results.releasePlaySuccess.button.text === 'Play' &&
      results.releasePlaySuccess.button.hasIcon === true,
      results.releasePlaySuccess
    );

    // --- Card click on the body navigates to the album route -------------
    await gotoArtist();
    const beforeCardIdx = requests.length;
    const titleEl = $('#view .latest-release-title');
    if (titleEl) titleEl.click();
    const cardRouteReached = await waitFor(routeIsReleaseAlbum, 6000);
    const cardRequests = requests.slice(beforeCardIdx);
    results.cardClick = {
      reached: cardRouteReached,
      route: state.route,
      albumId: state.page ? state.page.id : null,
      heading: textOf($('#view .hero-info h1')),
      albumRequests: cardRequests.filter((entry) => entry.includes('/api/album/')),
    };
    check('clicking the card body navigates to the release album route',
      cardRouteReached && results.cardClick.heading === RELEASE_TITLE,
      results.cardClick
    );
    check('card navigation requests /api/album/:id for the release id',
      results.cardClick.albumRequests.some((entry) => entry.includes('/api/album/' + RELEASE_ID)),
      results.cardClick
    );

    // --- Keyboard: Enter on card navigates; Enter on pill does not -------
    const kbArtist = await gotoArtist();
    const kbCard = $('#view .latest-release[data-action="release-card"]');
    let cardFocused = false;
    let cardEnterPrevented = false;
    if (kbCard) {
      kbCard.focus();
      cardFocused = document.activeElement === kbCard;
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      kbCard.dispatchEvent(ev);
      cardEnterPrevented = ev.defaultPrevented;
    }
    const kbCardReached = await waitFor(routeIsReleaseAlbum, 6000);
    results.cardKeyboard = {
      kbArtist,
      focused: cardFocused,
      defaultPrevented: cardEnterPrevented,
      reached: kbCardReached,
      route: state.route.name,
      albumId: state.page ? state.page.id : null,
    };
    check('Enter on the focused card activates navigation to the album route',
      kbArtist && cardFocused && kbCardReached && results.cardKeyboard.albumId === RELEASE_ID,
      results.cardKeyboard
    );

    const pillArtist = await gotoArtist();
    const beforePillKeyIdx = requests.length;
    const kbPill = $('#view .latest-release-add');
    let pillFocused = false;
    let pillKeyPrevented = null;
    if (kbPill) {
      kbPill.focus();
      pillFocused = document.activeElement === kbPill;
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      kbPill.dispatchEvent(ev);
      pillKeyPrevented = ev.defaultPrevented;
    }
    await sleep(300);
    const pillKeyRequests = requests.slice(beforePillKeyIdx);
    results.pillKeyboard = {
      pillArtist,
      focused: pillFocused,
      defaultPrevented: pillKeyPrevented,
      route: state.route.name,
      artistPageRendered: Boolean($('#view .artist-page')),
      albumRequests: pillKeyRequests.filter((entry) => entry.includes('/api/album/')),
    };
    check('Enter on a focused inner pill does not navigate to the album route',
      pillArtist && pillFocused && routeIsArtist() &&
      results.pillKeyboard.artistPageRendered &&
      results.pillKeyboard.albumRequests.length === 0,
      results.pillKeyboard
    );

    // --- 8.3 Busy state + repeat-click guard while loading ------------------
    const slowArtist = await gotoArtist();
    state.player.queue = [];
    state.player.current = null;
    state.player.index = 0;
    state.player.context = null;
    releaseStub.mode = 'slow';
    releaseStub.delayMs = 700;
    const slowBtn = $('#view .latest-release-play');
    const slowOriginalLook = slowBtn ? buttonLook(slowBtn) : '';
    const beforeSlowIdx = requests.length;
    if (slowBtn) slowBtn.click();
    const busyImmediate = slowBtn ? {
      disabled: slowBtn.disabled,
      busy: slowBtn.dataset.busy || null,
      text: (slowBtn.textContent || '').replace(/\s+/g, ' ').trim(),
      hasSpinner: Boolean(slowBtn.querySelector('.btn-spinner')),
    } : null;
    await sleep(50);
    const busyMidFlight = slowBtn ? {
      disabled: slowBtn.disabled,
      busy: slowBtn.dataset.busy || null,
      text: (slowBtn.textContent || '').replace(/\s+/g, ' ').trim(),
      hasSpinner: Boolean(slowBtn.querySelector('.btn-spinner')),
    } : null;
    if (slowBtn) {
      slowBtn.click();
      slowBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    const slowSettled = await waitFor(() =>
      state.player.queue.length === RELEASE_TRACKS.length &&
      state.player.queue.every((track, index) => track.id === RELEASE_TRACKS[index].id) &&
      state.player.index === 0 &&
      state.player.current &&
      state.player.current.id === RELEASE_TRACKS[0].id &&
      slowBtn && !slowBtn.disabled && !slowBtn.dataset.busy
    , 6000);
    await sleep(100);
    const slowRequests = requests.slice(beforeSlowIdx);
    const slowReleaseRequests = slowRequests.filter((entry) => entry.includes('/api/release/'));
    const slowButtonAfter = slowBtn ? {
      disabled: slowBtn.disabled,
      busy: slowBtn.dataset.busy || null,
      text: (slowBtn.textContent || '').replace(/\s+/g, ' ').trim(),
      hasIcon: Boolean(slowBtn.querySelector('svg.icon')),
      lookRestored: slowBtn ? buttonLook(slowBtn) === slowOriginalLook : false,
    } : null;
    results.releasePlayBusy = {
      slowArtist,
      busyImmediate,
      busyMidFlight,
      settled: slowSettled,
      releaseRequests: slowReleaseRequests,
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      current: state.player.current ? state.player.current.id : null,
      context: state.player.context,
      contextMatches: JSON.stringify(state.player.context) === JSON.stringify({ type: 'album', id: RELEASE_ID }),
      buttonAfter: slowButtonAfter,
    };
    check('Play shows a busy disabled state while loading and ignores repeat clicks',
      slowArtist &&
      busyImmediate && busyImmediate.disabled === true && busyImmediate.busy === '1' &&
      busyImmediate.hasSpinner && busyImmediate.text.includes('Loading') &&
      busyMidFlight && busyMidFlight.disabled === true && busyMidFlight.busy === '1' &&
      busyMidFlight.hasSpinner &&
      slowReleaseRequests.length === 1 &&
      slowSettled &&
      slowButtonAfter && slowButtonAfter.disabled === false && slowButtonAfter.busy === null,
      results.releasePlayBusy
    );
    check('slow Play queues the release tracks once in order and restores the Play label/icon',
      slowSettled &&
      results.releasePlayBusy.queue.length === RELEASE_TRACKS.length &&
      results.releasePlayBusy.queue.every((id, index) => id === RELEASE_TRACKS[index].id) &&
      results.releasePlayBusy.index === 0 &&
      results.releasePlayBusy.current === RELEASE_TRACKS[0].id &&
      results.releasePlayBusy.contextMatches &&
      slowButtonAfter && slowButtonAfter.text === 'Play' &&
      slowButtonAfter.hasIcon === true &&
      slowButtonAfter.lookRestored === true,
      results.releasePlayBusy
    );
    releaseStub.mode = 'ok';
    releaseStub.delayMs = 0;

    // --- 8.3 Failure path: error toast, nothing played, button restored -----
    const failArtist = await gotoArtist();
    state.player.queue = [];
    state.player.current = null;
    state.player.index = 0;
    state.player.context = null;
    const beforeFailState = {
      queue: state.player.queue.map((track) => track.id),
      current: state.player.current ? state.player.current.id : null,
      index: state.player.index,
      context: state.player.context,
    };
    const toastRoot = $('#toastRoot');
    if (toastRoot) toastRoot.replaceChildren();
    releaseStub.mode = 'error';
    releaseStub.status = 500;
    const failBtn = $('#view .latest-release-play');
    const failOriginalLook = failBtn ? buttonLook(failBtn) : '';
    const beforeFailIdx = requests.length;
    if (failBtn) failBtn.click();
    const failFinished = await waitFor(() =>
      Boolean($('#toastRoot .toast.error .toast-message')) &&
      failBtn && !failBtn.disabled && !failBtn.dataset.busy
    , 5000);
    await sleep(80);
    const failRequests = requests.slice(beforeFailIdx);
    const failReleaseRequests = failRequests.filter((entry) => entry.includes('/api/release/'));
    const failToast = $('#toastRoot .toast.error .toast-message');
    const failQueue = state.player.queue.map((track) => track.id);
    results.releasePlayFailure = {
      failArtist,
      finished: failFinished,
      toastText: textOf(failToast),
      releaseRequests: failReleaseRequests,
      albumRequests: failRequests.filter((entry) => entry.includes('/api/album/')),
      queue: failQueue,
      noneOfReleaseQueued: failQueue.every((id) =>
        !RELEASE_TRACKS.some((track) => track.id === id)
      ),
      current: state.player.current ? state.player.current.id : null,
      index: state.player.index,
      context: state.player.context,
      stateUnchanged:
        JSON.stringify(beforeFailState.queue) === JSON.stringify(failQueue) &&
        beforeFailState.current === (state.player.current ? state.player.current.id : null) &&
        beforeFailState.index === state.player.index &&
        JSON.stringify(beforeFailState.context) === JSON.stringify(state.player.context),
      routeIsArtist: routeIsArtist(),
      button: failBtn ? {
        disabled: failBtn.disabled,
        busy: failBtn.dataset.busy || null,
        lookRestored: failBtn ? buttonLook(failBtn) === failOriginalLook : false,
        text: textOf(failBtn),
        hasIcon: Boolean(failBtn.querySelector('svg.icon')),
      } : null,
    };
    check('failed Play shows an error toast and plays nothing',
      failArtist &&
      failFinished &&
      results.releasePlayFailure.toastText &&
      results.releasePlayFailure.toastText.includes('Could not load this release') &&
      failReleaseRequests.length === 1 &&
      results.releasePlayFailure.albumRequests.length === 0 &&
      results.releasePlayFailure.stateUnchanged &&
      results.releasePlayFailure.noneOfReleaseQueued &&
      results.releasePlayFailure.current === null &&
      results.releasePlayFailure.routeIsArtist,
      results.releasePlayFailure
    );
    check('failed Play restores the Play pill (enabled, no busy marker, original label/icon)',
      Boolean(failBtn) &&
      results.releasePlayFailure.button.disabled === false &&
      results.releasePlayFailure.button.busy === null &&
      results.releasePlayFailure.button.lookRestored === true &&
      results.releasePlayFailure.button.text === 'Play' &&
      results.releasePlayFailure.button.hasIcon === true,
      results.releasePlayFailure
    );
    releaseStub.mode = 'ok';
    releaseStub.status = 500;
  } finally {
    window.fetch = realFetch;
  }

  return { results, failures, pass: failures.length === 0 };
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

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // Wait for the app shell and modules to finish booting before stubbing routes.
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
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api/cover*' },
      { urlPattern: '*api/image*' },
      { urlPattern: '*api/stream*' },
      { urlPattern: '*api/local*' },
    ],
  });

  const report = await cdp.evaluate(PROBE_BODY);
  const failures = report.failures.slice();

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no unexpected renderer console or page errors', detail: cdp.consoleErrors });
  }

  const cleanup = await killAndRemoveProfile();
  if (!cleanup.processExited) {
    failures.push({ name: 'Electron process tree exits before exit', detail: cleanup });
  }
  if (!cleanup.profileRemoved) {
    failures.push({ name: 'temp profile is removed before exit', detail: cleanup });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'latest-release-actions',
    failures,
    results: report.results,
    cleanup,
    coverStubbed: cdp.state.coverStubbed,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  }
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

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({
      pass: false,
      probe: 'latest-release-actions',
      error: error.message,
    }));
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

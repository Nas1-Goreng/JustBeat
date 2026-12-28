import { api, applyAccent, hexToRgb, isTrackId, maskEmail } from './util.js';

const listeners = new Map();

export function on(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return () => listeners.get(event)?.delete(handler);
}

export function emit(event, detail) {
  for (const handler of listeners.get(event) || []) {
    try {
      handler(detail);
    } catch (error) {
      console.error(`[event:${event}]`, error);
    }
  }
}

export const state = {
  library: {
    liked: [],
    playlists: [],
    savedAlbums: [],
    savedArtists: [],
    history: [],
    downloads: [],
    stats: { plays: 0, seconds: 0 },
  },
  settings: {
    accent: 'dynamic',
    customAccent: '#f2c46d',
    quality: 'high',
    downloadDir: '',
    volume: 0.8,
    muted: false,
    normalize: false,
    playbackRate: 1,
    eq: { enabled: false, preset: 'Flat', preamp: 0, gains: Array(10).fill(0) },
    animations: true,
    lyricsPanel: true,
    imageCacheLimit: 200,
    songCacheLimit: 1024,
    useLoginForBrowse: true,
    songsOnly: false,
    allowAgeRestricted: true,
    discordRpcEnabled: false,
    discordShowPaused: true,
    discordActivityType: 2,
    discordPresenceStatus: 'online',
    discordDetailsSource: 'song',
    discordStateSource: 'artist',
    discordLargeTextSource: 'album',
    discordLargeImage: 'album',
    discordSmallImage: 'playpause',
    kawarpReactive: true,
    kawarpAnimationSpeed: 1,
    kawarpBlurPasses: 8,
    kawarpWarpIntensity: 0.65,
    kawarpAudioReactivity: 0.6,
    kawarpSaturation: 1.5,
    lyricsAutoFollow: true,
    lyricsFontSize: 'medium',
    lyricsFontSizeCustom: null,
    lyricsLineSpacing: 'normal',
    lyricsLineSpacingCustom: null,
    sleepDefaultFadeSeconds: 10,
    sleepDefaultAction: 'pause',
    sleepDefaultWaitTrackEnd: true,
    sleepDefaultCountSkipped: true,
    motionSpeed: 1,
    downloadMaxConcurrent: 2,
    sidebarWidth: 'normal',
    showExplicitBadge: true,
    showTrackNumbers: true,
  },
  account: {
    signedIn: false,
    name: '',
    email: '',
    channelHandle: '',
    savedAt: 0,
    useLoginForBrowse: true,
    encryption: { available: true, reason: '' },
    busy: false,
  },
  accountPlaylists: [],
  accountPlaylistsState: 'idle',
  accountPlaylistsError: '',
  accountHistory: [],
  accountHistoryState: 'idle',
  accountHistoryError: '',
  accountLiked: [],
  accountLikedState: 'idle',
  accountLikedError: '',
  accountLibrary: { playlists: [], songs: [], albums: [], artists: [] },
  accountLibraryState: { playlists: 'idle', songs: 'idle', albums: 'idle', artists: 'idle' },
  accountLibraryError: { playlists: '', songs: '', albums: '', artists: '' },
  discord: {
    loggedIn: false,
    profile: null,
    enabled: false,
    encryption: { available: true, reason: '' },
    gateway: {
      supported: false,
      ready: false,
      status: 'online',
      error: '',
      statusError: '',
      statusUnsupported: false,
      needsReconnect: false,
    },
    busy: false,
  },
  librarySource: 'local',
  accountLibraryTab: 'liked',
  likedIds: new Set(),
  savedAlbumIds: new Set(),
  savedArtistIds: new Set(),
  downloads: [],
  // Last color sampled from the current track's artwork while dynamic accent
  // is active. Kept separately so unrelated settings patches (volume, mute,
  // EQ, playlists…) never re-apply the default accent over the album color.
  currentAccent: null,
  cache: { image: null, audio: null, covers: null },
  route: { name: 'home', params: {} },
  navStack: [{ name: 'home', params: {} }],
  navIndex: 0,
  home: null,
  homeLoading: false,
  homeError: '',
  explore: {
    charts: null,
    chartsLoading: true,
    chartsError: '',
    country: '',
    moods: null,
    moodsLoading: true,
    moodsError: '',
    mood: null,
    moodLoading: false,
    moodError: '',
    moodParams: '',
    moodTitle: '',
  },
  search: {
    query: '',
    results: null,
    loading: false,
    error: '',
    filter: 'all',
    history: JSON.parse(localStorage.getItem('jb.searchHistory') || '[]'),
  },
  libraryTab: 'playlists',
  playlistSync: {},
  playlistDragging: false,
  playlistDragId: '',
  reorderUnlockedId: '',
  page: null,
  pageLoading: false,
  pageError: '',
  player: {
    queue: [],
    index: -1,
    current: null,
    detachedCurrent: false,
    playing: false,
    loading: false,
    time: 0,
    duration: 0,
    buffered: 0,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: 'off',
    lyrics: null,
    lyricsFor: '',
    lyricsLoading: false,
    related: [],
    panelOpen: true,
    panelTab: 'lyrics',
    fullOpen: false,
    fullTab: 'lyrics',
    context: null,
  },
  stats: { plays: 0, seconds: 0 },
  version: '1.0.5',
  updater: {
    status: 'idle',
    currentVersion: '',
    version: '',
    releaseName: '',
    releaseNotes: '',
    percent: 0,
    error: '',
  },
  ready: false,
};

// Bumped whenever loadLibrary() replaces the whole library from the server. An
// in-flight optimistic write captures this value and skips its rollback if a
// reload (sign-out, account switch, expiry) already replaced the data. Without
// this guard a late failure could splice old account-era entries back into the
// fresh library.
let libraryRevision = 0;

// Rapid toggles (Like -> Unlike, save -> unsave) are sent one at a time so the
// server sees the same order the user clicked. Only the latest intent may roll
// back, and it restores the last server-confirmed state instead of the state
// from the middle of the burst. Without this, two failing requests could leave
// the UI showing the opposite of the library on disk.
const itemWriteQueues = new Map();

function queueItemWrite(key, createState, task) {
  let item = itemWriteQueues.get(key);
  if (!item) {
    item = {
      pending: 0,
      generation: 0,
      tail: Promise.resolve(),
      ...createState(),
    };
    itemWriteQueues.set(key, item);
  }
  item.pending += 1;
  item.generation += 1;
  const generation = item.generation;
  const run = item.tail.catch(() => {}).then(() => task(item, generation));
  item.tail = run.catch(() => {});
  return run.finally(() => {
    item.pending -= 1;
    if (item.pending === 0 && itemWriteQueues.get(key) === item) {
      itemWriteQueues.delete(key);
    }
  });
}

export async function loadLibrary() {
  const data = await api.get('/api/library');
  state.library = {
    liked: (data.liked || []).filter((track) => isTrackId(track?.id)),
    playlists: (data.playlists || []).map((playlist) => ({
      ...playlist,
      tracks: (playlist.tracks || []).filter((track) => isTrackId(track?.id)),
    })),
    savedAlbums: data.savedAlbums || [],
    savedArtists: data.savedArtists || [],
    history: (data.history || []).filter((track) => isTrackId(track?.id)),
    downloads: data.downloads || [],
    stats: data.stats || { plays: 0, seconds: 0 },
  };
  libraryRevision += 1;
  state.settings = { ...state.settings, ...(data.settings || {}) };
  state.settings.eq = { ...state.settings.eq, ...(data.settings?.eq || {}) };
  state.likedIds = new Set(state.library.liked.map((track) => track.id));
  state.savedAlbumIds = new Set(state.library.savedAlbums.map((album) => album.id));
  state.savedArtistIds = new Set(state.library.savedArtists.map((artist) => artist.id));
  state.downloads = state.library.downloads || [];
  state.stats = state.library.stats || { plays: 0, seconds: 0 };
  state.player.volume = Number(state.settings.volume ?? 0.8);
  state.player.muted = Boolean(state.settings.muted);
  adoptSettingsSnapshot();
  applyTheme();
  emit('library:changed');
  return data;
}

export function applyAccountStatus(info) {
  if (!info) return false;
  const previous = state.account;
  const emailChanged = Boolean(info.signedIn) && info.email !== previous.email;
  const changed = previous.signedIn !== Boolean(info.signedIn) || emailChanged;
  const reset = !info.signedIn || emailChanged;
  state.account = {
    ...previous,
    signedIn: Boolean(info.signedIn),
    name: info.name || '',
    email: info.email || '',
    channelHandle: info.channelHandle || '',
    savedAt: Number(info.savedAt) || 0,
    useLoginForBrowse: info.useLoginForBrowse !== false,
    encryption: info.encryption || previous.encryption,
  };
  state.settings.useLoginForBrowse = state.account.useLoginForBrowse;
  if (reset) {
    state.playlistSync = {};
    state.accountPlaylists = [];
    state.accountPlaylistsState = 'idle';
    state.accountPlaylistsError = '';
    accountPlaylistsRequest = null;
    accountPlaylistsGeneration += 1;
    state.accountHistory = [];
    state.accountHistoryState = 'idle';
    state.accountHistoryError = '';
    state.accountLiked = [];
    state.accountLikedState = 'idle';
    state.accountLikedError = '';
    state.accountLibrary = { playlists: [], songs: [], albums: [], artists: [] };
    state.accountLibraryState = { playlists: 'idle', songs: 'idle', albums: 'idle', artists: 'idle' };
    state.accountLibraryError = { playlists: '', songs: '', albums: '', artists: '' };
    state.accountLibraryTab = 'liked';
    if (!state.account.signedIn) {
      state.librarySource = 'local';
      if (state.libraryTab === 'remote-history') {
        state.libraryTab = 'history';
      }
    }
  }
  return changed;
}

export async function loadAccount() {
  const data = await api.get('/api/account');
  applyAccountStatus(data);
  return state.account;
}

export function applyDiscordStatus(info) {
  if (!info) return state.discord;
  state.discord = {
    ...state.discord,
    loggedIn: info.loggedIn === true,
    profile: info.profile || null,
    enabled: info.enabled === true,
    encryption: info.encryption || state.discord.encryption,
    gateway: info.gateway || state.discord.gateway,
  };
  emit('discord:changed', state.discord);
  return state.discord;
}

export async function loadDiscord() {
  if (!window.desktop?.discordStatus) {
    state.discord.encryption = {
      available: false,
      reason: 'Discord Rich Presence is only available in the desktop app.',
    };
    return state.discord;
  }
  const data = await window.desktop.discordStatus();
  return applyDiscordStatus(data);
}

export async function signInDiscord() {
  if (!window.desktop?.discordLogin) {
    throw new Error('Discord sign-in is only available in the desktop app');
  }
  state.discord.busy = true;
  emit('discord:busy', true);
  try {
    const result = await window.desktop.discordLogin();
    if (!result?.ok) {
      if (result?.cancelled) return { ok: false, cancelled: true };
      throw new Error(result?.error || 'Discord sign-in failed');
    }
    if (result.status) applyDiscordStatus(result.status);
    return result;
  } finally {
    state.discord.busy = false;
    emit('discord:busy', false);
  }
}

export async function signOutDiscord() {
  if (!window.desktop?.discordLogout) {
    throw new Error('Discord sign-out is only available in the desktop app');
  }
  state.discord.busy = true;
  emit('discord:busy', true);
  try {
    const result = await window.desktop.discordLogout();
    if (result?.status) applyDiscordStatus(result.status);
    return result;
  } finally {
    state.discord.busy = false;
    emit('discord:busy', false);
  }
}

// Artist artwork is resolved lazily through the normal artist page, then
// cached by channel id. The small Discord image is optional, so a failure only
// falls back to the play/pause asset.
const ARTIST_THUMB_CACHE_LIMIT = 500;
const artistThumbCache = new Map();
const artistThumbInflight = new Map();

// Map iteration order is insertion order, so trimming the first key evicts the
// oldest entry (FIFO). Without a cap a long session with many artists would
// keep every thumbnail URL in memory.
function rememberArtistThumb(id, thumb) {
  if (artistThumbCache.has(id)) artistThumbCache.delete(id);
  artistThumbCache.set(id, thumb);
  while (artistThumbCache.size > ARTIST_THUMB_CACHE_LIMIT) {
    const oldest = artistThumbCache.keys().next().value;
    if (oldest === undefined) break;
    artistThumbCache.delete(oldest);
  }
}

// Generic artist artwork lookup shared by the Discord presence image and the
// Listening stats artist cards/rows. Returns an already-cached thumbnail URL
// (or '' for a cached miss) without starting a request.
export function artistThumb(id) {
  const key = String(id || '').trim();
  return key ? artistThumbCache.get(key) || '' : '';
}

export function hasArtistThumb(id) {
  const key = String(id || '').trim();
  return Boolean(key) && artistThumbCache.has(key);
}

export function ensureArtistThumb(id) {
  const key = String(id || '').trim();
  if (!key) return Promise.resolve('');
  if (artistThumbCache.has(key)) return Promise.resolve(artistThumbCache.get(key));
  if (artistThumbInflight.has(key)) return artistThumbInflight.get(key);
  const request = api
    .get(`/api/artist/${encodeURIComponent(key)}`)
    .then((data) => {
      const thumb = String(data?.thumb || '').trim();
      rememberArtistThumb(key, thumb);
      return thumb;
    })
    .catch(() => {
      // Cache the miss so a broken artist page cannot be retried on every
      // render tick.
      rememberArtistThumb(key, '');
      return '';
    })
    .finally(() => {
      artistThumbInflight.delete(key);
    });
  artistThumbInflight.set(key, request);
  return request;
}

function discordArtistId(track) {
  const artist = Array.isArray(track?.artists)
    ? track.artists.find((entry) => entry && String(entry.id || '').trim())
    : null;
  return artist ? String(artist.id).trim() : '';
}

export function discordArtistThumb(track) {
  return artistThumb(discordArtistId(track));
}

export function ensureDiscordArtistThumb(track) {
  return ensureArtistThumb(discordArtistId(track));
}

// The main process owns the Discord tokens and decides whether presence is on.
// The renderer only describes the current player state; it never sees a token.
export function syncDiscordPresence({ force = false } = {}) {
  const bridge = window.desktop;
  if (!bridge?.discordUpdatePresence || !state.discord.loggedIn) return Promise.resolve(null);
  const player = state.player;
  const track = player.current;
  const artistList = Array.isArray(track?.artists)
    ? track.artists
        .map((entry) => String(entry?.name || '').trim())
        .filter(Boolean)
        .join(', ')
    : '';
  const album = track?.album && typeof track.album === 'object' ? track.album.name : track?.album;
  const artistThumb = discordArtistThumb(track);
  const wantsArtistArtwork = state.settings.discordSmallImage === 'artist';

  if (wantsArtistArtwork && track && !artistThumb) {
    ensureDiscordArtistThumb(track)
      .then((thumb) => {
        if (!thumb || state.player.current?.id !== track.id) return;
        emit('discord:preview');
        syncDiscordPresence({ force: true });
      })
      .catch(() => {});
  }

  return bridge
    .discordUpdatePresence({
      force: Boolean(force),
      playing: Boolean(player.playing),
      position: Number(player.time) || 0,
      track: track
        ? {
            id: String(track.id || ''),
            title: String(track.title || ''),
            artist: String(track.artist || artistList || ''),
            album: String(album || ''),
            thumb: String(track.thumb || ''),
            artistThumb: String(artistThumb || ''),
            duration: Number(track.duration) || Number(player.duration) || 0,
          }
        : null,
    })
    .catch((error) => {
      console.warn('[discord] Could not send presence:', error.message);
      return null;
    });
}

let accountPlaylistsRequest = null;
let accountPlaylistsGeneration = 0;

function accountPlaylistsStale(email) {
  return !state.account.signedIn || state.account.email !== email;
}

export async function loadAccountPlaylistsFromCache() {
  if (!state.account.signedIn) return false;
  const email = state.account.email;
  try {
    const data = await api.get('/api/account/playlists?cached=true');
    if (accountPlaylistsStale(email)) return false;
    const playlists = Array.isArray(data?.playlists) ? data.playlists : [];
    if (!playlists.length) return false;
    state.accountPlaylists = playlists;
    state.accountPlaylistsState = 'ready';
    state.accountPlaylistsError = '';
    emit('account:playlists', state.accountPlaylistsState);
    return true;
  } catch {
    // The cache is an optimisation; the live fetch below is the source of truth.
    return false;
  }
}

export async function loadAccountPlaylists({ force = false, supersede = false } = {}) {
  if (!state.account.signedIn) {
    state.accountPlaylists = [];
    state.accountPlaylistsState = 'signedout';
    return false;
  }
  if (!force && ['ready', 'empty', 'signedout'].includes(state.accountPlaylistsState)) return false;
  if (!force && state.accountPlaylistsState === 'loading') return false;
  // Home and the boot refresh can ask at the same time; share one request per
  // account so two library reads cannot race or double the network cost. A
  // post-delete refresh passes supersede:true so it cannot join a request that
  // was already in flight before the delete and resurrect the ghost row.
  if (!supersede && accountPlaylistsRequest && accountPlaylistsRequest.email === state.account.email) {
    return accountPlaylistsRequest.promise;
  }
  const generation = ++accountPlaylistsGeneration;
  state.accountPlaylistsState = 'loading';
  state.accountPlaylistsError = '';
  emit('account:playlists', state.accountPlaylistsState);
  const email = state.account.email;
  const request = { email, promise: null };
  request.promise = (async () => {
    try {
      const data = await api.get(`/api/account/playlists${force ? '?force=true' : ''}`);
      if (accountPlaylistsStale(email) || generation !== accountPlaylistsGeneration) return false;
      state.accountPlaylists = Array.isArray(data?.playlists) ? data.playlists : [];
      state.accountPlaylistsState = state.accountPlaylists.length ? 'ready' : 'empty';
      return true;
    } catch (error) {
      if (accountPlaylistsStale(email) || generation !== accountPlaylistsGeneration) return false;
      if (error.status === 401) {
        state.accountPlaylists = [];
        state.accountPlaylistsState = 'signedout';
        loadAccount().catch(() => {});
      } else if (state.accountPlaylists.length) {
        // Stale-while-revalidate: a failed background refresh keeps the cached
        // rows instead of blanking the sidebar.
        state.accountPlaylistsState = 'ready';
        state.accountPlaylistsError = '';
      } else {
        state.accountPlaylistsState = 'error';
        state.accountPlaylistsError = error.message || 'Could not load account playlists';
      }
      return true;
    } finally {
      if (accountPlaylistsRequest === request) accountPlaylistsRequest = null;
      if (generation === accountPlaylistsGeneration) {
        emit('account:playlists', state.accountPlaylistsState);
      }
    }
  })();
  accountPlaylistsRequest = request;
  return request.promise;
}

export async function loadAccountHistory({ force = false } = {}) {
  if (!state.account.signedIn) {
    state.accountHistory = [];
    state.accountHistoryState = 'signedout';
    return false;
  }
  if (!force && ['available', 'empty', 'unsupported', 'signedout'].includes(state.accountHistoryState)) {
    return false;
  }
  if (!force && state.accountHistoryState === 'loading') return false;
  state.accountHistoryState = 'loading';
  state.accountHistoryError = '';
  emit('account:history', state.accountHistoryState);
  try {
    const data = await api.get('/api/account/history');
    if (data?.available === false) {
      state.accountHistory = [];
      state.accountHistoryState = 'unsupported';
    } else {
      state.accountHistory = Array.isArray(data?.tracks) ? data.tracks : [];
      state.accountHistoryState = state.accountHistory.length ? 'available' : 'empty';
    }
    return true;
  } catch (error) {
    if (error.status === 401) {
      state.accountHistory = [];
      state.accountHistoryState = 'signedout';
      loadAccount().catch(() => {});
    } else {
      state.accountHistory = [];
      state.accountHistoryState = 'error';
      state.accountHistoryError = error.message || 'Could not load YouTube Music history';
    }
    return true;
  } finally {
    emit('account:history', state.accountHistoryState);
  }
}

export const ACCOUNT_LIBRARY_TYPES = ['playlists', 'songs', 'albums', 'artists'];

export async function loadAccountLiked({ force = false } = {}) {
  if (!state.account.signedIn) {
    state.accountLiked = [];
    state.accountLikedState = 'signedout';
    return false;
  }
  if (!force && ['ready', 'empty', 'signedout'].includes(state.accountLikedState)) return false;
  if (!force && state.accountLikedState === 'loading') return false;
  state.accountLikedState = 'loading';
  state.accountLikedError = '';
  emit('account:liked', state.accountLikedState);
  try {
    const data = await api.get('/api/account/liked');
    state.accountLiked = Array.isArray(data?.tracks) ? data.tracks : [];
    state.accountLikedState = state.accountLiked.length ? 'ready' : 'empty';
    return true;
  } catch (error) {
    if (error.status === 401) {
      state.accountLiked = [];
      state.accountLikedState = 'signedout';
      loadAccount().catch(() => {});
    } else {
      state.accountLiked = [];
      state.accountLikedState = 'error';
      state.accountLikedError = error.message || 'Could not load liked songs';
    }
    return true;
  } finally {
    emit('account:liked', state.accountLikedState);
  }
}

export async function loadAccountLibrary(type, { force = false } = {}) {
  const value = String(type || '');
  if (!ACCOUNT_LIBRARY_TYPES.includes(value)) return false;
  if (!state.account.signedIn) {
    state.accountLibrary[value] = [];
    state.accountLibraryState[value] = 'signedout';
    return false;
  }
  const status = state.accountLibraryState[value];
  if (!force && ['ready', 'empty', 'signedout'].includes(status)) return false;
  if (!force && status === 'loading') return false;
  state.accountLibraryState[value] = 'loading';
  state.accountLibraryError[value] = '';
  emit('account:library', { type: value, state: 'loading' });
  try {
    const data = await api.get(
      `/api/account/library?type=${encodeURIComponent(value)}${force ? '&force=true' : ''}`
    );
    state.accountLibrary[value] = Array.isArray(data?.items) ? data.items : [];
    state.accountLibraryState[value] = state.accountLibrary[value].length ? 'ready' : 'empty';
    return true;
  } catch (error) {
    if (error.status === 401) {
      state.accountLibrary[value] = [];
      state.accountLibraryState[value] = 'signedout';
      loadAccount().catch(() => {});
    } else {
      state.accountLibrary[value] = [];
      state.accountLibraryState[value] = 'error';
      state.accountLibraryError[value] = error.message || 'Could not load your YouTube Music library';
    }
    return true;
  } finally {
    emit('account:library', { type: value, state: state.accountLibraryState[value] });
  }
}

function requireDesktopAccount() {
  if (!window.desktop?.accountLogin) {
    throw new Error('Signing in is only available in the desktop app');
  }
  return window.desktop;
}

export async function signInAccount() {
  const desktop = requireDesktopAccount();
  state.account.busy = true;
  emit('account:busy', true);
  try {
    const result = await desktop.accountLogin();
    if (!result?.ok) {
      if (result?.cancelled) return { ok: false, cancelled: true };
      throw new Error(result?.error || 'YouTube sign-in failed');
    }
    await loadAccount();
    emit('account:changed', state.account);
    return result;
  } finally {
    state.account.busy = false;
    emit('account:busy', false);
  }
}

export async function signOutAccount() {
  const desktop = requireDesktopAccount();
  state.account.busy = true;
  emit('account:busy', true);
  try {
    const result = await desktop.accountLogout();
    applyAccountStatus(result?.account);
    emit('account:changed', state.account);
    return result;
  } finally {
    state.account.busy = false;
    emit('account:busy', false);
  }
}

export async function switchAccount() {
  const desktop = requireDesktopAccount();
  state.account.busy = true;
  emit('account:busy', true);
  try {
    const result = await desktop.accountSwitch();
    await loadAccount().catch(() => {});
    emit('account:changed', state.account);
    return result;
  } finally {
    state.account.busy = false;
    emit('account:busy', false);
  }
}

export function applyTheme() {
  const accent = state.settings.accent;
  if (accent === 'custom') {
    applyAccent(state.settings.customAccent || '#f2c46d', hexToRgb(state.settings.customAccent));
  } else if (accent === 'dynamic') {
    const current = state.player.current;
    const cached = state.currentAccent;
    const hasArtwork = Boolean(current && (current.displayThumb || current.thumb));
    if (cached?.hex && cached.trackId === current?.id) {
      applyAccent(cached.hex, cached.rgb);
    } else if (!hasArtwork) {
      // Fall back to amber only when there is no artwork to sample.
      applyAccent('#f2c46d', '242, 196, 109');
    }
  } else {
    applyAccent('#f2c46d', '242, 196, 109');
  }
  document.body.classList.toggle('no-animations', !state.settings.animations);
}

export function isLiked(id) {
  return state.likedIds.has(id);
}

function makeLocalPlaylistId() {
  return `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

const REMOTE_SYSTEM_PLAYLISTS = new Set(['LM', 'SE', 'WL']);

function normalizeRemotePlaylistId(value) {
  const id = String(value || '').trim();
  return id.startsWith('VL') ? id.slice(2) : id;
}

// A download from an account-only page has no local playlist to attach progress
// to. Add the mirror optimistically so the sidebar swaps cloud -> cloudDownload
// before the batch request returns; the server creates the same entry when it
// is missing (for example after a reload).
function addDownloadMirror(page) {
  const remotePlaylistId = normalizeRemotePlaylistId(page?.remotePlaylistId);
  if (!remotePlaylistId || REMOTE_SYSTEM_PLAYLISTS.has(remotePlaylistId)) return null;
  const existing = state.library.playlists.find(
    (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === remotePlaylistId
  );
  if (existing) return existing;
  const now = Date.now();
  const tracks = Array.isArray(page.tracks) ? page.tracks.slice() : [];
  const mirror = {
    id: makeLocalPlaylistId(),
    name: page.title || page.name || 'Playlist',
    description: page.description || '',
    thumb: page.thumb || '',
    tracks,
    syncMode: 'remote',
    origin: 'youtube',
    remoteAccountId: state.account.email || '',
    remotePlaylistId,
    remoteOwned: isOwnedPlaylistPage(page),
    remoteSaved: true,
    syncedTrackIds: tracks.filter((track) => isTrackId(track?.id)).map((track) => track.id),
    lastSyncedAt: 0,
    createdAt: now,
    updatedAt: now,
  };
  state.library.playlists.unshift(mirror);
  return mirror;
}

// Pull sync must not replace the tracks while a local add/remove/rename,
// reorder request, or pointer drag is in flight. The counters are per playlist;
// waiters resolve only when every one of those has settled.
const playlistWriteCounts = new Map();
const playlistReorderCounts = new Map();
const playlistIdleWaiters = new Map();
const playlistOrderRevisions = new Map();
const reorderQueue = [];
let reorderActive = false;

function beginPlaylistWrite(id) {
  playlistWriteCounts.set(id, (playlistWriteCounts.get(id) || 0) + 1);
}

function resolvePlaylistIdle(id) {
  if (isPlaylistEditing(id)) return;
  const waiters = playlistIdleWaiters.get(id);
  if (!waiters) return;
  playlistIdleWaiters.delete(id);
  for (const resolve of waiters) resolve();
}

function endPlaylistWrite(id) {
  const next = (playlistWriteCounts.get(id) || 1) - 1;
  if (next > 0) {
    playlistWriteCounts.set(id, next);
    return;
  }
  playlistWriteCounts.delete(id);
  resolvePlaylistIdle(id);
}

export function setPlaylistDragging(active, id = '') {
  const wasActive = state.playlistDragging;
  const previousId = state.playlistDragId;
  state.playlistDragging = Boolean(active);
  state.playlistDragId = active ? String(id || '') : '';
  if (wasActive && !state.playlistDragging && previousId) resolvePlaylistIdle(previousId);
}

function beginPlaylistReorder(id) {
  playlistReorderCounts.set(id, (playlistReorderCounts.get(id) || 0) + 1);
}

function endPlaylistReorder(id) {
  const next = (playlistReorderCounts.get(id) || 1) - 1;
  if (next > 0) {
    playlistReorderCounts.set(id, next);
    return;
  }
  playlistReorderCounts.delete(id);
  resolvePlaylistIdle(id);
}

export function isPlaylistEditing(id) {
  return (
    (playlistWriteCounts.get(id) || 0) > 0 ||
    (playlistReorderCounts.get(id) || 0) > 0 ||
    (state.playlistDragging && state.playlistDragId === id)
  );
}

export function whenPlaylistIdle(id) {
  if (!isPlaylistEditing(id)) return Promise.resolve();
  return new Promise((resolve) => {
    if (!playlistIdleWaiters.has(id)) playlistIdleWaiters.set(id, new Set());
    playlistIdleWaiters.get(id).add(resolve);
  });
}

function playlistOrderKey(playlist) {
  return (playlist?.tracks || [])
    .map((track) => `${track.id}:${track.setVideoId || ''}`)
    .join('|');
}

// A playlist can be reordered when it is local or owned and every repeated
// video id has its own setVideoId. `unlocked` controls whether the drag handles
// are active; a read-only playlist keeps a disabled header lock so the tooltip
// explains why. A live owned page uses the same checks; it has no syncMode,
// which is intentional.
export function playlistReorderState(playlist, pageMode = false) {
  const key = playlistReorderKey(playlist, pageMode);
  if (!playlist) {
    return { enabled: false, unlocked: false, key, reason: 'Playlist not found.' };
  }
  if (playlistAccountMismatch(playlist)) {
    return {
      enabled: false,
      unlocked: false,
      key,
      reason: playlistAccountLockReason(playlist),
    };
  }
  if (playlist.syncMode === 'remote' && !playlist.remoteOwned) {
    return {
      enabled: false,
      unlocked: false,
      key,
      reason: 'This playlist is read-only in your library.',
    };
  }
  const tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
  if (tracks.length < 2) {
    return { enabled: false, unlocked: false, key, reason: 'Add at least two songs to reorder.' };
  }
  const seen = new Map();
  for (const track of tracks) {
    if (!isTrackId(track?.id)) continue;
    const info = seen.get(track.id) || { count: 0, setVideoIds: new Set() };
    info.count += 1;
    info.setVideoIds.add(String(track.setVideoId || ''));
    seen.set(track.id, info);
    if (info.count > 1 && (info.setVideoIds.has('') || info.setVideoIds.size < info.count)) {
      return {
        enabled: false,
        unlocked: false,
        key,
        reason: 'This playlist has duplicate songs that cannot be told apart.',
      };
    }
  }
  return {
    enabled: true,
    unlocked: isPlaylistReorderUnlocked(playlist, pageMode),
    key,
    reason: 'Drag to reorder',
  };
}

// Reordering is unlocked per playlist from the header lock, not per row. The
// key keeps a local playlist and a live YouTube page separate even when they
// mirror the same remote id; a route change clears it.
export function playlistReorderKey(playlist, pageMode = false) {
  if (!playlist) return '';
  if (pageMode) {
    const id = String(playlist.remotePlaylistId || playlist.id || '').replace(/^VL/, '');
    return id ? `page:${id}` : '';
  }
  return playlist.id ? `local:${playlist.id}` : '';
}

export function isPlaylistReorderUnlocked(playlist, pageMode = false) {
  const key = playlistReorderKey(playlist, pageMode);
  return Boolean(key) && state.reorderUnlockedId === key;
}

export function setPlaylistReorderUnlocked(playlist, unlocked, pageMode = false) {
  const key = playlistReorderKey(playlist, pageMode);
  state.reorderUnlockedId = unlocked && key ? key : '';
}

export function clearPlaylistReorderUnlocked() {
  state.reorderUnlockedId = '';
}

// Patch the playlist order before the request. The caller moves the matching
// DOM row immediately; the returned snapshot lets a failure restore only this
// move when no later reorder has landed. Live owned pages use the same path
// with their own revision key, because they have no local playlist yet.
function moveTracksLocally(
  target,
  key,
  { trackId, predecessorId = null, trackSetVideoId = '', predecessorSetVideoId = '' } = {}
) {
  if (!target || !Array.isArray(target.tracks) || !isTrackId(trackId)) return null;
  const before = target.tracks.slice();
  const findIndex = (videoId, setVideoId) => {
    const exact = setVideoId
      ? target.tracks.findIndex(
          (entry) => entry.id === videoId && entry.setVideoId === setVideoId
        )
      : -1;
    return exact >= 0 ? exact : target.tracks.findIndex((entry) => entry.id === videoId);
  };
  const from = findIndex(trackId, String(trackSetVideoId || ''));
  if (from < 0) return null;
  const [moved] = target.tracks.splice(from, 1);
  let insertAt = 0;
  if (predecessorId) {
    const at = findIndex(predecessorId, String(predecessorSetVideoId || ''));
    if (at < 0) {
      target.tracks.splice(from, 0, moved);
      return null;
    }
    insertAt = at + 1;
  }
  if (insertAt === from) {
    target.tracks.splice(from, 0, moved);
    return null;
  }
  target.tracks.splice(insertAt, 0, moved);
  target.updatedAt = Date.now();
  const revision = (playlistOrderRevisions.get(key) || 0) + 1;
  playlistOrderRevisions.set(key, revision);
  return {
    target,
    key,
    before,
    revision,
    libraryRevision,
    afterKey: playlistOrderKey(target),
  };
}

export function movePlaylistTrackLocally(playlistId, body) {
  const playlist = state.library.playlists.find((entry) => entry.id === playlistId);
  const result = moveTracksLocally(playlist, playlistId, body || {});
  return result ? { ...result, playlist } : null;
}

export function movePageTrackLocally(page, body) {
  const remoteId = normalizeRemotePlaylistId(page?.remotePlaylistId);
  if (!remoteId) return null;
  const result = moveTracksLocally(page, `remote:${remoteId}`, body || {});
  return result ? { ...result, page } : null;
}

export function restorePlaylistOrder(playlistId, optimistic) {
  if (!optimistic) return false;
  if (optimistic.libraryRevision !== libraryRevision) return false;
  const target =
    optimistic.target ||
    state.library.playlists.find((entry) => entry.id === playlistId);
  if (!target) return false;
  if ((playlistOrderRevisions.get(optimistic.key || playlistId) || 0) !== optimistic.revision) {
    return false;
  }
  target.tracks = optimistic.before.slice();
  target.updatedAt = Date.now();
  playlistOrderRevisions.set(optimistic.key || playlistId, optimistic.revision + 1);
  return true;
}

// A live page may already have a mirror from an older build that is still
// marked read-only. The server rejects reorders for that mirror, so the handle
// and the track menu must agree with it instead of trusting the page alone.
export function livePageReorderState(page) {
  const remoteId = normalizeRemotePlaylistId(page?.remotePlaylistId);
  const mirror = state.library.playlists.find(
    (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === remoteId
  );
  if (mirror && playlistAccountMismatch(mirror)) {
    return {
      enabled: false,
      unlocked: false,
      key: playlistReorderKey(page, true),
      reason: playlistAccountLockReason(mirror),
    };
  }
  if (mirror && mirror.syncMode === 'remote' && !mirror.remoteOwned) {
    return {
      enabled: false,
      unlocked: false,
      key: playlistReorderKey(page, true),
      reason: 'This playlist is read-only in your library.',
    };
  }
  return playlistReorderState(page, true);
}

// One reorder request is in flight at a time. A rapid second drop waits, and
// pull sync waits for the whole queue through whenPlaylistIdle().
export function enqueuePlaylistReorder(playlistId, body) {
  beginPlaylistReorder(playlistId);
  return new Promise((resolve, reject) => {
    reorderQueue.push({ playlistId, body, resolve, reject });
    pumpPlaylistReorderQueue();
  });
}

async function pumpPlaylistReorderQueue() {
  if (reorderActive) return;
  const job = reorderQueue.shift();
  if (!job) return;
  reorderActive = true;
  try {
    const result = await api.patch(
      `/api/playlists/${encodeURIComponent(job.playlistId)}/reorder`,
      job.body
    );
    job.resolve(result);
  } catch (error) {
    job.reject(error);
  } finally {
    reorderActive = false;
    endPlaylistReorder(job.playlistId);
    pumpPlaylistReorderQueue();
  }
}

export function canSyncPlaylists() {
  return Boolean(state.account.signedIn && state.settings.useLoginForBrowse !== false);
}

// A remote playlist page can be edited before it has a local mirror. The
// backend returns `remoteOwned`; keep accepting the older `owned` field while
// cached pages from an older server are still in memory.
export function isOwnedPlaylistPage(page) {
  return Boolean(page?.remotePlaylistId && (page.remoteOwned === true || page.owned === true));
}

export function playlistAccountMismatch(playlist) {
  // A local-only playlist has no account link, even if an old library kept a
  // stale owner email. Only a playlist that is still linked to YouTube can be
  // owned by the previous account.
  if (!playlist || (!playlist.remotePlaylistId && (!playlist.syncMode || playlist.syncMode === 'off'))) {
    return false;
  }
  const email = String(state.account.email || '').toLowerCase();
  const owner = String(playlist?.remoteAccountId || '').toLowerCase();
  return Boolean(owner && email && owner !== email);
}

// A playlist linked to another Google account is read-only until the user
// signs back into that account. The local copy stays playable and can be
// removed from this PC, but syncing, downloading and every edit are locked.
const PLAYLIST_LOCK_REASON =
  'This playlist is linked to another account. Sign in to that account to sync, download or edit it.';

export function playlistAccountLockReason(playlist) {
  const owner = maskEmail(playlist?.remoteAccountId);
  return owner
    ? `This playlist is locked to ${owner}. Sign in to that account to sync, download or edit it.`
    : PLAYLIST_LOCK_REASON;
}

function lockedPlaylistError(playlist) {
  const error = new Error(playlistAccountLockReason(playlist));
  error.code = 'account-mismatch';
  return error;
}

export function describeWriteError(error) {
  if (error?.code === 'auth' || error?.status === 401) return 'Session expired. Please sign in again.';
  if (error?.code === 'forbidden' || error?.status === 403) {
    return 'YouTube rejected this action. You may need to sign in again or wait a moment.';
  }
  if (error?.code === 'network' || (!error?.status && !error?.code)) {
    return 'Network error, please try again.';
  }
  return error?.message || 'Something went wrong.';
}

function rethrowWrite(error) {
  const expired = error?.code === 'auth' || error?.status === 401;
  const next = new Error(describeWriteError(error));
  next.status = error?.status;
  next.code = error?.code;
  if (expired) {
    loadAccount()
      .then(() => emit('account:expired', state.account))
      .catch(() => {});
  }
  throw next;
}

export function toggleLike(track) {
  if (!isTrackId(track?.id)) return Promise.resolve(false);
  const beforeIndex = state.library.liked.findIndex((entry) => entry.id === track.id);
  const beforeEntry = beforeIndex >= 0 ? state.library.liked[beforeIndex] : null;
  const baseline = {
    confirmedLiked: beforeIndex >= 0,
    confirmedEntry: beforeEntry,
    confirmedIndex: Math.max(0, beforeIndex),
    revision: libraryRevision,
  };
  const liked = !state.likedIds.has(track.id);
  const likedEntry = liked ? { ...track, likedAt: Date.now() } : null;
  if (liked) {
    state.likedIds.add(track.id);
    state.library.liked.unshift(likedEntry);
  } else {
    state.likedIds.delete(track.id);
    state.library.liked = state.library.liked.filter((entry) => entry.id !== track.id);
  }
  emit('like:changed', { id: track.id, liked });
  return queueItemWrite(`like:${track.id}`, () => baseline, async (item, generation) => {
    try {
      const result = await api.post('/api/like', { track, liked });
      const serverLiked = Boolean(result?.liked ?? liked);
      item.confirmedLiked = serverLiked;
      item.confirmedEntry = serverLiked
        ? likedEntry || { ...track, likedAt: Date.now() }
        : null;
      item.confirmedIndex = 0;
      return serverLiked;
    } catch (error) {
      // Only the last click in a burst restores state, and it restores what the
      // server last confirmed, not an intermediate optimistic value.
      if (generation === item.generation && item.revision === libraryRevision) {
        if (item.confirmedLiked) {
          state.likedIds.add(track.id);
          const current = state.library.liked.findIndex((entry) => entry.id === track.id);
          const restored = item.confirmedEntry || { ...track, likedAt: Date.now() };
          if (current < 0) {
            const at = Math.min(item.confirmedIndex || 0, state.library.liked.length);
            state.library.liked.splice(at, 0, restored);
          } else if (state.library.liked[current] !== restored) {
            // A later optimistic click created a fresh entry. Put the
            // server-confirmed entry back so likedAt and order survive.
            state.library.liked.splice(current, 1, restored);
          }
        } else {
          state.likedIds.delete(track.id);
          state.library.liked = state.library.liked.filter((entry) => entry.id !== track.id);
        }
        emit('like:changed', { id: track.id, liked: item.confirmedLiked });
      }
      rethrowWrite(error);
    }
  });
}

const HISTORY_LIMIT = 5000;
const HISTORY_ENTRY_ID = /^[A-Za-z0-9_-]{6,64}$/;
const HISTORY_SOURCES = new Set(['on_this_pc', 'offline_downloads', 'cached_streams', 'unknown']);
// Registration POSTs and listenedSeconds PATCHes share one FIFO so a PATCH can
// never overtake the POST that creates its entry. Failures are swallowed and
// the next flush retries with the larger cumulative total.
let historyWriteChain = Promise.resolve();

function makeHistoryEntryId() {
  try {
    if (globalThis.crypto?.randomUUID) return `h_${globalThis.crypto.randomUUID()}`;
  } catch {}
  return `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

const HISTORY_TEXT_LIMIT = 300;
const HISTORY_ID_LIMIT = 128;
const HISTORY_THUMB_LIMIT = 2048;
const HISTORY_ARTIST_LIMIT = 8;
const HISTORY_DURATION_MAX = 86400;

function historyText(value, limit = HISTORY_TEXT_LIMIT) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) : text;
}

function historyThumb(value) {
  const text = historyText(value, HISTORY_THUMB_LIMIT);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/api\//.test(text)) return text;
  return '';
}

function historyArtists(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (out.length >= HISTORY_ARTIST_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const name = historyText(raw.name);
    const id = historyText(raw.id, HISTORY_ID_LIMIT);
    const thumb = historyThumb(raw.thumb);
    if (!name && !id) continue;
    const artist = { name };
    if (id) artist.id = id;
    if (thumb) artist.thumb = thumb;
    out.push(artist);
  }
  return out;
}

function historyAlbum(value) {
  if (typeof value === 'string') {
    const name = historyText(value);
    return name ? { id: '', name } : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = historyText(value.id, HISTORY_ID_LIMIT);
  const name = historyText(value.name);
  const thumb = historyThumb(value.thumb);
  const artist = historyText(value.artist);
  if (!id && !name && !thumb && !artist) return null;
  const album = { id, name };
  if (thumb) album.thumb = thumb;
  if (artist) album.artist = artist;
  return album;
}

// Mirrors lib/store.js sanitization so optimistic entries and library.json
// agree on bounds and allowed thumbnail schemes.
export function sanitizeHistoryTrack(track) {
  const artists = historyArtists(track?.artists);
  const album = historyAlbum(track?.album);
  const fallbackArtist = artists
    .map((artist) => artist.name)
    .filter(Boolean)
    .join(', ');
  const rawDuration = track?.duration;
  return {
    title: historyText(track?.title),
    artist: historyText(track?.artist) || fallbackArtist,
    artists,
    album,
    thumb: historyThumb(track?.thumb) || historyThumb(track?.displayThumb),
    duration:
      typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
        ? Math.min(Math.round(rawDuration), HISTORY_DURATION_MAX)
        : 0,
    explicit: track?.explicit === true,
  };
}

export function recordHistory(track, options = {}) {
  if (!isTrackId(track?.id)) return null;
  const history = Array.isArray(state.library.history) ? state.library.history : [];
  const requestedId =
    typeof options.entryId === 'string' && HISTORY_ENTRY_ID.test(options.entryId)
      ? options.entryId
      : '';
  const entryId =
    requestedId && !history.some((entry) => entry.entryId === requestedId)
      ? requestedId
      : makeHistoryEntryId();
  // Optimistic prediction until the server's cache/download check answers.
  const downloaded =
    Array.isArray(state.downloads) &&
    state.downloads.some((entry) => entry.id === track.id && entry.status === 'completed');
  const entry = {
    ...track,
    ...sanitizeHistoryTrack(track),
    entryId,
    playedAt: new Date().toISOString(),
    source: downloaded ? 'offline_downloads' : 'on_this_pc',
    listenedSeconds: 0,
  };
  state.library.history = [entry, ...history.slice(0, HISTORY_LIMIT - 1)];
  state.stats.plays = (Number(state.stats.plays) || 0) + 1;
  emit('stats:changed');
  historyWriteChain = historyWriteChain
    .catch(() => {})
    .then(async () => {
      let result = null;
      try {
        result = await api.post('/api/history', { track, entryId });
      } catch {
        return null;
      }
      if (!result || typeof result !== 'object') return result;
      const target =
        state.library.history.find((item) => item.entryId === entryId) ||
        (typeof result.entryId === 'string' &&
          state.library.history.find((item) => item.entryId === result.entryId)) ||
        entry;
      if (
        typeof result.entryId === 'string' &&
        HISTORY_ENTRY_ID.test(result.entryId) &&
        result.entryId !== target.entryId
      ) {
        target.entryId = result.entryId;
      }
      if (typeof result.playedAt === 'string' && Number.isFinite(Date.parse(result.playedAt))) {
        target.playedAt = result.playedAt;
      }
      if (HISTORY_SOURCES.has(result.source)) target.source = result.source;
      if (result.metadata && typeof result.metadata === 'object') {
        Object.assign(target, sanitizeHistoryTrack({ ...target, ...result.metadata }));
      }
      return result;
    });
  return entry;
}

export function updateHistoryListened(entryId, totalSeconds) {
  const id = String(entryId || '');
  if (!HISTORY_ENTRY_ID.test(id)) return Promise.resolve(null);
  const seconds = Math.max(0, Math.min(Math.floor(Number(totalSeconds) || 0), 604800));
  const entry = state.library.history.find((item) => item.entryId === id);
  if (entry) {
    const previous =
      typeof entry.listenedSeconds === 'number' &&
      Number.isFinite(entry.listenedSeconds) &&
      entry.listenedSeconds >= 0
        ? entry.listenedSeconds
        : 0;
    entry.listenedSeconds = Math.max(previous, seconds);
  }
  emit('stats:changed');
  const request = historyWriteChain
    .catch(() => {})
    .then(() => api.patch(`/api/history/${encodeURIComponent(id)}`, { listenedSeconds: seconds }))
    .catch(() => null);
  historyWriteChain = request.catch(() => {});
  return request;
}

export async function clearHistory() {
  // Let any queued POST /api/history or listenedSeconds PATCH land before the
  // DELETE, otherwise a late POST would recreate an entry after the clear.
  await historyWriteChain.catch(() => {});
  await api.del('/api/history');
  state.library.history = [];
  emit('library:changed');
  emit('stats:changed');
}

export function addListeningSeconds(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  state.stats.seconds = (state.stats.seconds || 0) + seconds;
  emit('stats:changed');
  api.post('/api/stats', { seconds }).catch(() => {});
}

// Settings are patched optimistically, then persisted one request at a time.
// A newer intent for a key always wins: responses only adopt keys whose
// revision did not move, a failed request only rolls back keys with no newer
// intent, and pending patches coalesce into the next request. Without this a
// slow slider PATCH could land after a preset and restore the old value on
// disk, or a failure could leave the UI showing a value the server rejected.
const settingsPatchRevisions = new Map();
// Last settings object the server confirmed (or the last loaded library
// snapshot). Rollbacks restore from here, never from a half-applied patch.
let confirmedSettings = null;
let pendingSettingsPatch = null;
let pendingSettingsWaiters = [];
let inFlightSettingsPatch = null;
let settingsWriteInFlight = false;
let settingsWriteGeneration = 0;
let settingsIdleWaiters = [];

function cloneSettingValue(value) {
  if (Array.isArray(value)) return value.map(cloneSettingValue);
  if (value && typeof value === 'object') {
    const copy = {};
    Object.keys(value).forEach((key) => {
      copy[key] = cloneSettingValue(value[key]);
    });
    return copy;
  }
  return value;
}

function settingsValuesEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => settingsValuesEqual(value, right[index]))
    );
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        settingsValuesEqual(left[key], right[key])
    );
  }
  return false;
}

function mergeSettingsPatch(base, next) {
  const merged = { ...(base || {}), ...(next || {}) };
  if ((base && base.eq) || (next && next.eq)) {
    merged.eq = { ...(base?.eq || {}), ...(next?.eq || {}) };
  }
  return merged;
}

function confirmedSnapshot() {
  if (!confirmedSettings) confirmedSettings = cloneSettingValue(state.settings);
  return confirmedSettings;
}

// A library load (boot, account change, backup import) is authoritative for
// everything the server has on disk. Adopt it so a later failed write rolls
// back to the restored values instead of the pre-import ones.
export function adoptSettingsSnapshot(settings = state.settings) {
  confirmedSettings = cloneSettingValue(settings);
}

function applySettingsPatchLocally(patch) {
  state.settings = mergeSettingsPatch(state.settings, patch);
  // Volume, mute and other unrelated patches must not touch the accent CSS
  // variables; only accent/animation settings actually change the theme.
  if ('accent' in patch || 'customAccent' in patch || 'animations' in patch) applyTheme();
  emit('settings:changed', patch);
}

function resolveSettingsIdle() {
  if (settingsWriteInFlight || pendingSettingsPatch) return;
  const waiters = settingsIdleWaiters;
  settingsIdleWaiters = [];
  waiters.forEach((resolve) => resolve());
}

// Resolve with true when the latest intent for the waiter's keys was saved,
// false when it failed, or 'superseded' when a newer intent replaced it before
// this request settled. It never rejects, so UI handlers do not need a
// try/catch just to avoid unhandled rejections.
function resolveSettingsWaiters(waiters, failedKeys) {
  waiters.forEach((waiter) => {
    const superseded = waiter.keys.some(
      (key) => settingsPatchRevisions.get(key) !== waiter.revisions[key]
    );
    if (superseded) {
      waiter.resolve('superseded');
      return;
    }
    if (!failedKeys) {
      waiter.resolve(true);
      return;
    }
    waiter.resolve(waiter.keys.some((key) => failedKeys.has(key)) ? false : true);
  });
}

function handleSettingsSuccess(saved, patch, revisions, waiters) {
  if (saved && typeof saved === 'object') {
    confirmedSettings = cloneSettingValue(mergeSettingsPatch(confirmedSnapshot(), saved));
  }
  const adopted = {};
  Object.keys(patch).forEach((key) => {
    if (settingsPatchRevisions.get(key) !== revisions[key]) return;
    if (key === 'eq') {
      if (!saved?.eq) return;
      const nextEq = { ...state.settings.eq, ...saved.eq };
      if (!settingsValuesEqual(state.settings.eq, nextEq)) {
        state.settings.eq = nextEq;
        adopted.eq = nextEq;
      }
      return;
    }
    if (!saved || !Object.prototype.hasOwnProperty.call(saved, key)) return;
    if (!settingsValuesEqual(state.settings[key], saved[key])) {
      state.settings[key] = saved[key];
      adopted[key] = saved[key];
    }
  });
  if (Object.keys(adopted).length) {
    if ('accent' in adopted || 'customAccent' in adopted || 'animations' in adopted) {
      applyTheme();
    }
    emit('settings:changed', adopted);
  }
  resolveSettingsWaiters(waiters, null);
}

function handleSettingsFailure(error, patch, revisions, waiters) {
  console.error('[settings]', error);
  const confirmed = confirmedSnapshot();
  const reverted = {};
  const failedKeys = new Set();
  Object.keys(patch).forEach((key) => {
    // A newer intent is queued for this key: let that request decide the final
    // value instead of rolling back under it.
    if (settingsPatchRevisions.get(key) !== revisions[key]) return;
    failedKeys.add(key);
    if (key === 'eq') {
      const nextEq = cloneSettingValue(confirmed.eq || state.settings.eq);
      if (!settingsValuesEqual(state.settings.eq, nextEq)) {
        state.settings.eq = nextEq;
        reverted.eq = nextEq;
      }
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(confirmed, key)) return;
    if (!settingsValuesEqual(state.settings[key], confirmed[key])) {
      state.settings[key] = cloneSettingValue(confirmed[key]);
      reverted[key] = cloneSettingValue(confirmed[key]);
    }
  });
  if (Object.keys(reverted).length) {
    if ('accent' in reverted || 'customAccent' in reverted || 'animations' in reverted) {
      applyTheme();
    }
    emit('settings:changed', reverted);
  }
  if (failedKeys.size) {
    emit('toast', {
      message: "Couldn't save setting. Please try again.",
      kind: 'error',
    });
  }
  resolveSettingsWaiters(waiters, failedKeys.size ? failedKeys : null);
}

function pumpSettingsWrites() {
  if (settingsWriteInFlight) return;
  if (!pendingSettingsPatch) {
    resolveSettingsIdle();
    return;
  }
  const patch = pendingSettingsPatch;
  const waiters = pendingSettingsWaiters;
  const revisions = {};
  Object.keys(patch).forEach((key) => {
    revisions[key] = settingsPatchRevisions.get(key) || 0;
  });
  const generation = settingsWriteGeneration;
  pendingSettingsPatch = null;
  pendingSettingsWaiters = [];
  inFlightSettingsPatch = patch;
  settingsWriteInFlight = true;
  api.patch('/api/settings', patch).then(
    (saved) => {
      settingsWriteInFlight = false;
      inFlightSettingsPatch = null;
      try {
        if (generation === settingsWriteGeneration) {
          handleSettingsSuccess(saved, patch, revisions, waiters);
        } else {
          waiters.forEach((waiter) => waiter.resolve('superseded'));
        }
      } finally {
        pumpSettingsWrites();
      }
    },
    (error) => {
      settingsWriteInFlight = false;
      inFlightSettingsPatch = null;
      try {
        if (generation === settingsWriteGeneration) {
          handleSettingsFailure(error, patch, revisions, waiters);
        } else {
          waiters.forEach((waiter) => waiter.resolve('superseded'));
        }
      } finally {
        pumpSettingsWrites();
      }
    }
  );
}

export function patchSettings(patch) {
  if (!patch || typeof patch !== 'object') return Promise.resolve(false);
  const keys = Object.keys(patch);
  if (!keys.length) return Promise.resolve(true);
  const normalized = mergeSettingsPatch({}, patch);
  const revisions = {};
  keys.forEach((key) => {
    const revision = (settingsPatchRevisions.get(key) || 0) + 1;
    settingsPatchRevisions.set(key, revision);
    revisions[key] = revision;
  });
  applySettingsPatchLocally(normalized);
  return new Promise((resolve) => {
    pendingSettingsWaiters.push({ keys, revisions, resolve });
    pendingSettingsPatch = pendingSettingsPatch
      ? mergeSettingsPatch(pendingSettingsPatch, normalized)
      : normalized;
    pumpSettingsWrites();
  });
}

// A preset/reset is about to replace a key's value: drop that key from the
// coalesced queue and move its revision so an in-flight response cannot adopt
// or roll back the stale value when it lands.
export function invalidateSettingsPatches(keys) {
  if (!Array.isArray(keys) || !keys.length) return;
  const invalidated = new Set(keys);
  invalidated.forEach((key) => {
    settingsPatchRevisions.set(key, (settingsPatchRevisions.get(key) || 0) + 1);
  });
  if (pendingSettingsPatch) {
    const next = { ...pendingSettingsPatch };
    invalidated.forEach((key) => {
      delete next[key];
    });
    pendingSettingsPatch = Object.keys(next).length ? next : null;
    if (!pendingSettingsPatch) {
      const waiters = pendingSettingsWaiters;
      pendingSettingsWaiters = [];
      waiters.forEach((waiter) => {
        if (waiter.keys.every((key) => invalidated.has(key))) {
          waiter.resolve('superseded');
        } else {
          pendingSettingsWaiters.push(waiter);
        }
      });
    }
  }
  resolveSettingsIdle();
}

// Backup import replaces the whole library. Bump the generation so a response
// from before the import can never write its old values back into the restored
// state, and release anyone waiting on the discarded queue.
export function resetSettingsWrites() {
  settingsWriteGeneration += 1;
  const waiters = pendingSettingsWaiters;
  pendingSettingsPatch = null;
  pendingSettingsWaiters = [];
  inFlightSettingsPatch = null;
  waiters.forEach((waiter) => waiter.resolve('superseded'));
  resolveSettingsIdle();
}

// The import dialog must not race an in-flight PATCH: wait for the queue to
// drain before replacing library.json.
export function flushSettingsWrites() {
  if (!settingsWriteInFlight && !pendingSettingsPatch) return Promise.resolve();
  return new Promise((resolve) => settingsIdleWaiters.push(resolve));
}

function playlistWritePath(playlist, suffix = '') {
  // Route by sync mode, not by the remote id. An ON playlist exists locally for
  // a moment before its YouTube copy has an id; the remote routes wait for that
  // create instead of treating the edit as local only.
  const remote = playlist.syncMode !== 'off' || Boolean(playlist.remotePlaylistId);
  const base = remote
    ? `/api/playlists/remote/${encodeURIComponent(playlist.id)}`
    : `/api/playlists/${encodeURIComponent(playlist.id)}`;
  return base + suffix;
}

function validUniqueTracks(tracks) {
  const seen = new Set();
  const list = [];
  for (const track of Array.isArray(tracks) ? tracks : []) {
    if (!isTrackId(track?.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    list.push(track);
  }
  return list;
}

// The new local playlist exists in state before this function returns, so the
// caller can navigate immediately. `done` settles after the remote push. An ON
// playlist uses the remote route and is pushed once; an OFF playlist uses the
// local route and never touches the network.
export function createPlaylist(
  name,
  description = '',
  { id = makeLocalPlaylistId(), track = null, tracks = null, syncMode = 'off' } = {}
) {
  const mode = syncMode === 'on' ? 'on' : 'off';
  const now = Date.now();
  const revision = libraryRevision;
  const seeds = validUniqueTracks(Array.isArray(tracks) && tracks.length ? tracks : [track]);
  const seed = seeds[0] || null;
  const playlist = {
    id,
    name,
    description,
    thumb: seed?.thumb || '',
    tracks: seeds.slice(),
    syncMode: mode,
    origin: 'user',
    remoteAccountId: mode === 'on' ? state.account.email || '' : '',
    remotePlaylistId: '',
    remoteOwned: false,
    remoteSaved: false,
    syncedTrackIds: mode === 'on' ? seeds.map((entry) => entry.id) : [],
    lastSyncedAt: 0,
    createdAt: now,
    updatedAt: now,
  };
  state.library.playlists.unshift(playlist);
  emit('library:changed');
  beginPlaylistWrite(playlist.id);
  const path = mode === 'on' ? '/api/playlists/remote' : '/api/playlists';
  let created = false;
  const done = api
    .post(path, { id: playlist.id, name, description, track: seed || undefined, syncMode: mode })
    .then(async (result) => {
      const saved = result?.playlist || result;
      if (!saved) return playlist;
      if (saved.deleted) return saved;
      created = true;
      let target = playlist;
      if (saved.id && saved.id !== playlist.id) {
        // A different local id means the server rejected the optimistic id (a
        // collision). Adopt its entry so later writes address the real one.
        const optimisticTracks = playlist.tracks.slice();
        if (optimisticTracks.length > 1) saved.tracks = optimisticTracks;
        const at = state.library.playlists.findIndex((entry) => entry.id === playlist.id);
        if (at >= 0) state.library.playlists[at] = saved;
        emit('library:changed');
        target = saved;
      } else {
        // Adopt only the remote link. The response can predate a rename or a
        // track edit that waited for this create, so the fields the user changed
        // stay as they are.
        const previousMode = playlist.syncMode;
        if (saved.remotePlaylistId) playlist.remotePlaylistId = saved.remotePlaylistId;
        if (typeof saved.remoteOwned === 'boolean') playlist.remoteOwned = saved.remoteOwned;
        if (typeof saved.remoteSaved === 'boolean') playlist.remoteSaved = saved.remoteSaved;
        if (saved.remoteAccountId) playlist.remoteAccountId = saved.remoteAccountId;
        if (saved.syncMode && saved.syncMode !== playlist.syncMode) playlist.syncMode = saved.syncMode;
        if (playlist.syncMode === 'off') {
          playlist.syncedTrackIds = [];
        } else if (Array.isArray(saved.syncedTrackIds)) {
          playlist.syncedTrackIds = Array.from(
            new Set([...(playlist.syncedTrackIds || []), ...saved.syncedTrackIds])
          );
        }
        if (saved.lastSyncedAt) {
          playlist.lastSyncedAt = Math.max(playlist.lastSyncedAt || 0, saved.lastSyncedAt);
        }
        if (playlist.syncMode !== previousMode) emit('library:changed');
      }
      const remaining = seeds.slice(1);
      for (let index = 0; index < remaining.length; index += 1) {
        const extra = remaining[index];
        try {
          await api.post(playlistWritePath(target, '/tracks'), { track: extra });
        } catch (error) {
          // Drop the failed track and any later seeds that never reached the
          // server, keeping the created playlist and the tracks that did save.
          if (revision === libraryRevision) {
            const unsent = new Set(remaining.slice(index).map((entry) => entry.id));
            target.tracks = (target.tracks || []).filter((entry) => !unsent.has(entry.id));
            target.updatedAt = Date.now();
            emit('library:changed');
          }
          throw error;
        }
      }
      return target;
    })
    .catch((error) => {
      if (!created && revision === libraryRevision) {
        state.library.playlists = state.library.playlists.filter((entry) => entry.id !== playlist.id);
        emit('library:changed');
      }
      rethrowWrite(error);
    })
    .finally(() => endPlaylistWrite(playlist.id));
  return { playlist, done };
}

export async function updatePlaylist(id, changes) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist) {
    const error = new Error('Playlist not found');
    error.code = 'local';
    throw error;
  }
  if (playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  const revision = libraryRevision;
  const previous = { name: playlist.name, description: playlist.description };
  const applied = {};
  if (typeof changes.name === 'string') {
    playlist.name = changes.name.trim() || playlist.name;
    applied.name = playlist.name;
  }
  if (typeof changes.description === 'string') {
    playlist.description = changes.description;
    applied.description = playlist.description;
  }
  playlist.updatedAt = Date.now();
  emit('library:changed');
  beginPlaylistWrite(id);
  try {
    const result = await api.patch(playlistWritePath(playlist), changes);
    const saved = result?.playlist || result;
    if (saved) Object.assign(playlist, saved);
    return playlist;
  } catch (error) {
    // Restore only the fields this request wrote, and only while they still
    // hold that value. A concurrent edit to the other field stays.
    if (revision === libraryRevision) {
      if (applied.name !== undefined && playlist.name === applied.name) {
        playlist.name = previous.name;
      }
      if (applied.description !== undefined && playlist.description === applied.description) {
        playlist.description = previous.description;
      }
      playlist.updatedAt = Date.now();
      emit('library:changed');
    }
    rethrowWrite(error);
  } finally {
    endPlaylistWrite(id);
  }
}

export async function deletePlaylist(id, { remote = false } = {}) {
  const index = state.library.playlists.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  const revision = libraryRevision;
  const playlist = state.library.playlists[index];
  const path =
    playlist.syncMode !== 'off' || playlist.remotePlaylistId
      ? `/api/playlists/remote/${encodeURIComponent(id)}?remote=${remote ? '1' : '0'}`
      : `/api/playlists/${encodeURIComponent(id)}`;
  state.library.playlists.splice(index, 1);
  emit('library:changed');
  beginPlaylistWrite(id);
  try {
    return await api.del(path);
  } catch (error) {
    // Put back only this playlist, at its old position, if a reload or another
    // action has not already restored it. A 404 means the server no longer has
    // it (for example a failed synced create removed it), so do not resurrect.
    if (
      error.status !== 404 &&
      revision === libraryRevision &&
      !state.library.playlists.some((entry) => entry.id === playlist.id)
    ) {
      const at = Math.min(Math.max(0, index), state.library.playlists.length);
      state.library.playlists.splice(at, 0, playlist);
      emit('library:changed');
    }
    rethrowWrite(error);
  } finally {
    endPlaylistWrite(id);
  }
}

export async function addToPlaylist(id, track) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist) {
    const error = new Error('Playlist not found');
    error.code = 'local';
    throw error;
  }
  if (playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  if (playlist.tracks.some((entry) => entry.id === track.id)) return playlist;
  const revision = libraryRevision;
  const previousThumb = playlist.thumb;
  playlist.tracks.push(track);
  if (!playlist.thumb) playlist.thumb = track.thumb || '';
  playlist.updatedAt = Date.now();
  emit('library:changed');
  beginPlaylistWrite(id);
  try {
    const result = await api.post(playlistWritePath(playlist, '/tracks'), { track });
    const saved = result?.playlist || result;
    if (saved) Object.assign(playlist, saved);
    return playlist;
  } catch (error) {
    // Remove only the track this request added. A different track added while
    // YouTube was handling the push stays.
    if (revision === libraryRevision) {
      const at = playlist.tracks.findIndex((entry) => entry.id === track.id);
      if (at >= 0) playlist.tracks.splice(at, 1);
      if (!previousThumb && playlist.thumb === (track.thumb || '')) playlist.thumb = '';
      playlist.updatedAt = Date.now();
      emit('library:changed');
    }
    rethrowWrite(error);
  } finally {
    endPlaylistWrite(id);
  }
}

export async function addTracksToPlaylist(id, tracks) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist) {
    const error = new Error('Playlist not found');
    error.code = 'local';
    throw error;
  }
  if (playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  const existing = new Set(playlist.tracks.map((entry) => entry.id));
  const missing = validUniqueTracks(tracks).filter((track) => !existing.has(track.id));
  for (const track of missing) {
    await addToPlaylist(id, track);
  }
  return { playlist, added: missing.length };
}

export async function removeFromPlaylist(id, trackId, { fromPage = false } = {}) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist) {
    const error = new Error('Playlist not found');
    error.code = 'local';
    throw error;
  }
  if (playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  const revision = libraryRevision;
  const removedIndex = playlist.tracks.findIndex((entry) => entry.id === trackId);
  const removedTrack = removedIndex >= 0 ? playlist.tracks[removedIndex] : null;
  playlist.tracks = playlist.tracks.filter((entry) => entry.id !== trackId);
  playlist.updatedAt = Date.now();
  emit('library:changed');
  beginPlaylistWrite(id);
  try {
    const result = await api.del(
      playlistWritePath(playlist, `/tracks/${encodeURIComponent(trackId)}`) +
        (fromPage ? '?from=page' : '')
    );
    const saved = result?.playlist || result;
    if (saved) Object.assign(playlist, saved);
    return playlist;
  } catch (error) {
    // Put back only the track this request removed, at its old position. A
    // different add or remove that landed meanwhile stays.
    if (revision === libraryRevision) {
      if (removedTrack && !playlist.tracks.some((entry) => entry.id === trackId)) {
        const at = Math.min(Math.max(0, removedIndex), playlist.tracks.length);
        playlist.tracks.splice(at, 0, removedTrack);
      }
      playlist.updatedAt = Date.now();
      emit('library:changed');
    }
    rethrowWrite(error);
  } finally {
    endPlaylistWrite(id);
  }
}

// A remote playlist page can add or remove a track before the playlist has a
// local mirror. The server creates the mirror silently, then pushes the write;
// this helper adopts the returned mirror so the sidebar and local page update
// without a reload.
export async function addToAccountPlaylist(remoteId, track, info = {}) {
  const id = normalizeRemotePlaylistId(remoteId);
  if (!id) throw new Error('Playlist not found');
  const mirror = state.library.playlists.find(
    (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === id
  );
  if (mirror) return addToPlaylist(mirror.id, track);
  const result = await api.post(`/api/playlists/remote/${encodeURIComponent(id)}/tracks`, {
    track,
    playlist: { name: info.name || '', thumb: info.thumb || '' },
  });
  const saved = result?.playlist;
  if (saved && !state.library.playlists.some((entry) => entry.id === saved.id)) {
    state.library.playlists.unshift(saved);
    emit('library:changed');
  }
  return saved || null;
}

export async function addTracksToAccountPlaylist(remoteId, tracks, info = {}) {
  const id = normalizeRemotePlaylistId(remoteId);
  if (!id) throw new Error('Playlist not found');
  const mirror = state.library.playlists.find(
    (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === id
  );
  if (mirror) return addTracksToPlaylist(mirror.id, tracks);
  const list = validUniqueTracks(tracks);
  let playlist = null;
  for (const track of list) {
    const saved = await addToAccountPlaylist(remoteId, track, info);
    if (saved) playlist = saved;
  }
  return { playlist, added: list.length };
}

export async function removeFromAccountPlaylist(remoteId, trackId, { fromPage = false } = {}) {
  const id = normalizeRemotePlaylistId(remoteId);
  if (!id) throw new Error('Playlist not found');
  const mirror = state.library.playlists.find(
    (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === id
  );
  if (mirror) return removeFromPlaylist(mirror.id, trackId, { fromPage });
  const result = await api.del(
    `/api/playlists/remote/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}${
      fromPage ? '?from=page' : ''
    }`
  );
  const saved = result?.playlist;
  if (saved && !state.library.playlists.some((entry) => entry.id === saved.id)) {
    state.library.playlists.unshift(saved);
    emit('library:changed');
  }
  return saved || null;
}

// A reorder started on a live YouTube page is resolved by the server into a
// local mirror. Adopt the returned playlist so the sidebar swaps the account
// row for the saved copy and the local page can take over immediately.
export function adoptPlaylistMirror(playlist) {
  if (!playlist?.id) return null;
  const existing = state.library.playlists.find((entry) => entry.id === playlist.id);
  if (existing) {
    Object.assign(existing, playlist);
    return existing;
  }
  state.library.playlists.unshift(playlist);
  return playlist;
}

// Smart remove pre-check. The server looks at every local playlist and the
// download entry so the renderer knows whether deleting the file is safe.
export async function trackRemovalInfo({ playlistId = '', remotePlaylistId = '', trackId } = {}) {
  const params = new URLSearchParams();
  params.set('trackId', String(trackId || ''));
  if (playlistId) params.set('playlistId', String(playlistId));
  const remoteId = normalizeRemotePlaylistId(remotePlaylistId);
  if (remoteId) params.set('remotePlaylistId', remoteId);
  return api.get(`/api/track-removal?${params.toString()}`);
}

// Delete an owned playlist that has no local mirror. The server verifies
// ownership with the saved session before calling YouTube.
export async function deleteAccountPlaylist(remoteId) {
  const id = normalizeRemotePlaylistId(remoteId);
  if (!id) throw new Error('Playlist not found');
  return api.del(`/api/playlists/remote/${encodeURIComponent(id)}?remote=1`);
}

// Pull the linked YouTube Music playlist and merge it into the local copy.
// The server returns `stale: true` when a local write landed during the fetch;
// the renderer also discards the result if a library reload (account change)
// happened while the request was in flight.
export async function syncPlaylist(id) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist || playlist.syncMode === 'off') return null;
  if (playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  const revision = libraryRevision;
  try {
    const result = await api.post(`/api/playlists/${encodeURIComponent(id)}/sync`, {});
    if (revision !== libraryRevision) return { ...result, stale: true };
    // The pull may have been in flight when a drag started. Applying it now
    // would replace the rows under the pointer, so keep the local order and let
    // the caller retry after the reorder queue drains.
    if (isPlaylistEditing(id)) return { ...result, stale: true };
    if (result?.stale) return result;
    if (result?.playlist) Object.assign(playlist, result.playlist);
    if (result?.changed) emit('library:changed');
    return result;
  } catch (error) {
    if (error?.status === 401) {
      loadAccount()
        .then(() => emit('account:expired', state.account))
        .catch(() => {});
    }
    throw error;
  }
}

export async function saveRemotePlaylist(page, saved) {
  const remotePlaylistId = String(page?.remotePlaylistId || '');
  if (!remotePlaylistId) {
    const error = new Error('This playlist does not have a YouTube Music id');
    error.code = 'local';
    throw error;
  }
  const index = state.library.playlists.findIndex((entry) => entry.remotePlaylistId === remotePlaylistId);
  const existing = index >= 0 ? state.library.playlists[index] : null;
  const previousOwned = existing ? Boolean(existing.remoteOwned) : false;
  const previousSaved = existing ? Boolean(existing.remoteSaved) : false;
  const baseline = {
    confirmedPresent: Boolean(existing),
    confirmedEntry: existing,
    confirmedIndex: Math.max(0, index),
    confirmedOwned: previousOwned,
    confirmedRemoteSaved: previousSaved,
    revision: libraryRevision,
  };
  // An owned page can be mirrored locally without calling YouTube's save
  // endpoint (which rejects playlists the account already owns). Upgrade an
  // older read-only mirror so its edit actions become available.
  if (saved && existing && isOwnedPlaylistPage(page) && !existing.remoteOwned) {
    existing.remoteOwned = true;
    existing.remoteSaved = true;
  }
  let created = null;
  if (saved && !existing) {
    const now = Date.now();
    const tracks = Array.isArray(page.tracks) ? page.tracks.slice() : [];
    created = {
      id: makeLocalPlaylistId(),
      name: page.title || 'Playlist',
      description: page.description || '',
      thumb: page.thumb || '',
      tracks,
      syncMode: 'remote',
      origin: 'youtube',
      remoteAccountId: state.account.email || '',
      remotePlaylistId,
      remoteOwned: isOwnedPlaylistPage(page),
      remoteSaved: true,
      syncedTrackIds: tracks.filter((track) => isTrackId(track?.id)).map((track) => track.id),
      lastSyncedAt: 0,
      createdAt: now,
      updatedAt: now,
    };
    state.library.playlists.unshift(created);
  } else if (!saved && existing) {
    state.library.playlists.splice(index, 1);
  }
  const mirror = saved ? existing || created : null;
  emit('library:changed');
  return queueItemWrite(`saved-playlist:${remotePlaylistId}`, () => baseline, async (item, generation) => {
    try {
      const result = await api.post('/api/saved/playlist', {
        localId: mirror?.id || '',
        remotePlaylistId,
        saved: Boolean(saved),
        playlist: {
          name: page.title || 'Playlist',
          description: page.description || '',
          thumb: page.thumb || '',
          tracks: Array.isArray(page.tracks) ? page.tracks : [],
          remoteOwned: isOwnedPlaylistPage(page),
        },
      });
      const serverSaved = Boolean(result?.saved ?? saved);
      const savedPlaylist = result?.playlist || null;
      if (serverSaved && mirror) Object.assign(mirror, savedPlaylist || {});
      const currentIndex = state.library.playlists.findIndex(
        (entry) => entry.remotePlaylistId === remotePlaylistId
      );
      const current = currentIndex >= 0 ? state.library.playlists[currentIndex] : null;
      const confirmed = current || (serverSaved ? mirror : null);
      item.confirmedPresent = Boolean(serverSaved && confirmed);
      item.confirmedEntry = confirmed || null;
      if (currentIndex >= 0) item.confirmedIndex = currentIndex;
      item.confirmedOwned = Boolean(confirmed?.remoteOwned);
      item.confirmedRemoteSaved = Boolean(confirmed?.remoteSaved);
      return { saved: serverSaved, playlist: serverSaved ? confirmed : null };
    } catch (error) {
      // Undo only the latest save/unsave, restoring the last confirmed mirror.
      if (generation === item.generation && item.revision === libraryRevision) {
        const currentIndex = state.library.playlists.findIndex(
          (entry) => entry.remotePlaylistId === remotePlaylistId
        );
        if (item.confirmedPresent) {
          const restored = item.confirmedEntry;
          if (restored) {
            restored.remoteOwned = item.confirmedOwned;
            restored.remoteSaved = item.confirmedRemoteSaved;
            if (currentIndex < 0) {
              const at = Math.min(item.confirmedIndex || 0, state.library.playlists.length);
              state.library.playlists.splice(at, 0, restored);
            } else if (state.library.playlists[currentIndex] !== restored) {
              // A later optimistic save created a fresh mirror. Put the
              // server-confirmed mirror back so its local id and position do
              // not drift from library.json.
              state.library.playlists.splice(currentIndex, 1, restored);
            }
          }
        } else if (currentIndex >= 0) {
          state.library.playlists.splice(currentIndex, 1);
        }
        emit('library:changed');
      }
      rethrowWrite(error);
    }
  });
}

export function toggleSavedAlbum(card) {
  const beforeIndex = state.library.savedAlbums.findIndex((entry) => entry.id === card.id);
  const beforeEntry = beforeIndex >= 0 ? state.library.savedAlbums[beforeIndex] : null;
  const saved = !state.savedAlbumIds.has(card.id);
  const created = saved ? { ...card, savedAt: Date.now() } : null;
  const baseline = {
    confirmedSaved: beforeIndex >= 0,
    confirmedEntry: beforeEntry,
    confirmedIndex: Math.max(0, beforeIndex),
    revision: libraryRevision,
  };
  if (saved) {
    state.savedAlbumIds.add(card.id);
    state.library.savedAlbums.unshift(created);
  } else {
    state.savedAlbumIds.delete(card.id);
    state.library.savedAlbums = state.library.savedAlbums.filter((entry) => entry.id !== card.id);
  }
  emit('library:changed');
  return queueItemWrite(`album:${card.id}`, () => baseline, async (item, generation) => {
    try {
      const result = await api.post('/api/saved/album', { album: card, saved });
      item.confirmedSaved = Boolean(result?.saved ?? saved);
      item.confirmedEntry = item.confirmedSaved ? created || beforeEntry : null;
      item.confirmedIndex = 0;
      return item.confirmedSaved;
    } catch (error) {
      // Undo only the latest click, back to the last confirmed save state; a
      // different album saved meanwhile is left alone.
      if (generation === item.generation && item.revision === libraryRevision) {
        if (item.confirmedSaved) {
          state.savedAlbumIds.add(card.id);
          const current = state.library.savedAlbums.findIndex((entry) => entry.id === card.id);
          const restored = item.confirmedEntry || { ...card, savedAt: Date.now() };
          if (current < 0) {
            const at = Math.min(item.confirmedIndex || 0, state.library.savedAlbums.length);
            state.library.savedAlbums.splice(at, 0, restored);
          } else if (state.library.savedAlbums[current] !== restored) {
            state.library.savedAlbums.splice(current, 1, restored);
          }
        } else {
          state.savedAlbumIds.delete(card.id);
          state.library.savedAlbums = state.library.savedAlbums.filter((entry) => entry.id !== card.id);
        }
        emit('library:changed');
      }
      rethrowWrite(error);
    }
  });
}

export function toggleSavedArtist(card) {
  const beforeIndex = state.library.savedArtists.findIndex((entry) => entry.id === card.id);
  const beforeEntry = beforeIndex >= 0 ? state.library.savedArtists[beforeIndex] : null;
  const saved = !state.savedArtistIds.has(card.id);
  const created = saved ? { ...card, savedAt: Date.now() } : null;
  const baseline = {
    confirmedSaved: beforeIndex >= 0,
    confirmedEntry: beforeEntry,
    confirmedIndex: Math.max(0, beforeIndex),
    revision: libraryRevision,
  };
  if (saved) {
    state.savedArtistIds.add(card.id);
    state.library.savedArtists.unshift(created);
  } else {
    state.savedArtistIds.delete(card.id);
    state.library.savedArtists = state.library.savedArtists.filter((entry) => entry.id !== card.id);
  }
  emit('library:changed');
  return queueItemWrite(`artist:${card.id}`, () => baseline, async (item, generation) => {
    try {
      const result = await api.post('/api/saved/artist', { artist: card, saved });
      item.confirmedSaved = Boolean(result?.saved ?? saved);
      item.confirmedEntry = item.confirmedSaved ? created || beforeEntry : null;
      item.confirmedIndex = 0;
      return item.confirmedSaved;
    } catch (error) {
      // Undo only the latest click, back to the last confirmed follow state.
      if (generation === item.generation && item.revision === libraryRevision) {
        if (item.confirmedSaved) {
          state.savedArtistIds.add(card.id);
          const current = state.library.savedArtists.findIndex((entry) => entry.id === card.id);
          const restored = item.confirmedEntry || { ...card, savedAt: Date.now() };
          if (current < 0) {
            const at = Math.min(item.confirmedIndex || 0, state.library.savedArtists.length);
            state.library.savedArtists.splice(at, 0, restored);
          } else if (state.library.savedArtists[current] !== restored) {
            state.library.savedArtists.splice(current, 1, restored);
          }
        } else {
          state.savedArtistIds.delete(card.id);
          state.library.savedArtists = state.library.savedArtists.filter((entry) => entry.id !== card.id);
        }
        emit('library:changed');
      }
      rethrowWrite(error);
    }
  });
}

export async function queuePlaylistDownloads(tracks, options = {}) {
  const remotePlaylistId = normalizeRemotePlaylistId(options.remotePlaylistId);
  const revision = libraryRevision;
  let created = null;
  let playlist = options.playlistId
    ? state.library.playlists.find((entry) => entry.id === options.playlistId) || null
    : null;
  if (!playlist && remotePlaylistId) {
    playlist = state.library.playlists.find(
      (entry) => normalizeRemotePlaylistId(entry.remotePlaylistId) === remotePlaylistId
    ) || null;
  }
  if (!playlist && options.page) {
    playlist = addDownloadMirror(options.page);
    created = playlist;
    if (created) emit('library:changed');
  }
  if (playlist && playlistAccountMismatch(playlist)) throw lockedPlaylistError(playlist);
  try {
    const result = await api.post('/api/downloads/batch', {
      tracks: Array.isArray(tracks) ? tracks : [],
      playlistId: options.playlistId || playlist?.id || '',
      playlistTitle: options.playlistTitle || playlist?.name || '',
      batchId: options.batchId || playlist?.id || '',
      batchTitle: options.batchTitle || playlist?.name || '',
      localId: playlist?.id || '',
      remotePlaylistId,
      playlist: options.page
        ? {
            name: options.page.title || options.page.name || 'Playlist',
            description: options.page.description || '',
            thumb: options.page.thumb || '',
            remoteOwned: isOwnedPlaylistPage(options.page),
          }
        : undefined,
    });
    if (result?.playlist && revision === libraryRevision) {
      const returned = result.playlist;
      if (created && returned.id !== created.id) {
        state.library.playlists = state.library.playlists.filter((entry) => entry.id !== created.id);
      }
      const existing =
        state.library.playlists.find((entry) => entry.id === returned.id) ||
        state.library.playlists.find(
          (entry) =>
            returned.remotePlaylistId &&
            normalizeRemotePlaylistId(entry.remotePlaylistId) ===
              normalizeRemotePlaylistId(returned.remotePlaylistId)
        );
      if (existing) Object.assign(existing, returned);
      else state.library.playlists.unshift(returned);
      emit('library:changed');
    }
    await refreshDownloads();
    return result;
  } catch (error) {
    if (created && revision === libraryRevision) {
      state.library.playlists = state.library.playlists.filter((entry) => entry.id !== created.id);
      emit('library:changed');
    }
    throw error;
  }
}

export async function cancelAllDownloads() {
  const result = await api.del('/api/downloads/batch');
  await refreshDownloads();
  return result;
}

export async function deleteDownload(id) {
  const result = await api.del(`/api/downloads/${encodeURIComponent(id)}`);
  await refreshDownloads();
  return result;
}

export async function deleteDownloads(ids) {
  const list = (Array.isArray(ids) ? ids : []).map((id) => String(id || '')).filter(Boolean);
  if (!list.length) return { deleted: 0, cancelled: 0 };
  const result = await api.post('/api/downloads/remove', { ids: list });
  await refreshDownloads();
  return result;
}

function downloadsSignature(list) {
  return (list || [])
    .map((entry) =>
      [
        entry.id,
        entry.status,
        Math.round(entry.progress || 0),
        entry.size || 0,
        entry.exists ? 1 : 0,
        entry.active ? 1 : 0,
        entry.queued ? 1 : 0,
        entry.position || 0,
        entry.error || '',
        entry.cover || '',
      ].join(':')
    )
    .join('|');
}

const previousDownloadStatus = new Map();
let downloadsRequest = null;

export async function refreshDownloads() {
  if (downloadsRequest) return downloadsRequest;
  downloadsRequest = (async () => {
    try {
      let list = await api.get('/api/downloads');
      const needsRetry = list.some(
        (entry) =>
          entry.status === 'completed' &&
          entry.exists === false &&
          (previousDownloadStatus.get(entry.id) === 'downloading' ||
            previousDownloadStatus.get(entry.id) === 'queued')
      );
      if (needsRetry) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        list = await api.get('/api/downloads');
      }
      const changed = downloadsSignature(list) !== downloadsSignature(state.downloads);
      state.downloads = list;
      state.library.downloads = list;
      previousDownloadStatus.clear();
      for (const entry of list) previousDownloadStatus.set(entry.id, entry.status);
      if (changed) emit('downloads:changed', list);
      return list;
    } catch {
      return state.downloads;
    } finally {
      downloadsRequest = null;
    }
  })();
  return downloadsRequest;
}

export function addSearchHistory(query) {
  const value = String(query || '').trim();
  if (!value) return;
  const history = [value, ...state.search.history.filter((entry) => entry.toLowerCase() !== value.toLowerCase())].slice(0, 8);
  state.search.history = history;
  localStorage.setItem('jb.searchHistory', JSON.stringify(history));
}

export function removeSearchHistory(query) {
  state.search.history = state.search.history.filter((entry) => entry !== query);
  localStorage.setItem('jb.searchHistory', JSON.stringify(state.search.history));
}

function reorderRouteKey(route) {
  if (route?.name === 'local-playlist') return `local:${route.params?.id || ''}`;
  if (route?.name === 'playlist') {
    return `page:${String(route.params?.id || '').replace(/^VL/, '')}`;
  }
  return '';
}

function applyRoute(route) {
  const previous = reorderRouteKey(state.route);
  const next = reorderRouteKey(route);
  state.route = route;
  if (previous !== next) clearPlaylistReorderUnlocked();
}

export function setRoute(route, { push = true, replace = false } = {}) {
  applyRoute(route);
  if (push) {
    state.navStack = state.navStack.slice(0, state.navIndex + 1);
    state.navStack.push(route);
    state.navIndex = state.navStack.length - 1;
  } else if (replace) {
    state.navStack = state.navStack.slice(0, state.navIndex + 1);
    state.navStack[state.navIndex] = route;
  }
  emit('route:changed', route);
}

export function goBack() {
  if (state.navIndex <= 0) return false;
  state.navIndex -= 1;
  applyRoute(state.navStack[state.navIndex]);
  emit('route:changed', state.route);
  return true;
}

export function goForward() {
  if (state.navIndex >= state.navStack.length - 1) return false;
  state.navIndex += 1;
  applyRoute(state.navStack[state.navIndex]);
  emit('route:changed', state.route);
  return true;
}

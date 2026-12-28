'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const HISTORY_ENTRY_ID = /^[A-Za-z0-9_-]{6,64}$/;
const HISTORY_LIMIT = 5000;
const MAX_LISTENED_SECONDS = 604800;
const HISTORY_SOURCES = Object.freeze([
  'on_this_pc',
  'offline_downloads',
  'cached_streams',
  'unknown',
]);
const MIN_PLAYED_AT = Date.UTC(2000, 0, 1);
const MAX_PLAYED_AT = Date.UTC(2100, 0, 1);

function isVideoId(value) {
  return VIDEO_ID.test(String(value || ''));
}

function playableTracks(list) {
  return Array.isArray(list) ? list.filter((entry) => isVideoId(entry?.id)) : [];
}

function makeHistoryEntryId(used = new Set()) {
  let id = '';
  do {
    id = `h_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  } while (used.has(id));
  return id;
}

function normalizePlayedAt(value) {
  let date = null;
  if (typeof value === 'string' && value.trim()) date = new Date(value);
  else if (typeof value === 'number' && Number.isFinite(value) && value > 0) date = new Date(value);
  if (!date) return '';
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms < MIN_PLAYED_AT || ms > MAX_PLAYED_AT) return '';
  return date.toISOString();
}

function normalizeListenedSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.floor(value), MAX_LISTENED_SECONDS);
}

const HISTORY_TEXT_LIMIT = 300;
const HISTORY_ID_LIMIT = 128;
const HISTORY_THUMB_LIMIT = 2048;
const HISTORY_ARTIST_LIMIT = 8;
const HISTORY_DURATION_MAX = 86400;

function sanitizeTrackText(value, limit = HISTORY_TEXT_LIMIT) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) : text;
}

// Only plain http(s) URLs or same-origin /api paths are stored; anything else
// (data:, javascript:, local file paths) could bloat library.json or be unsafe.
function sanitizeTrackThumb(value) {
  const text = sanitizeTrackText(value, HISTORY_THUMB_LIMIT);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/api\//.test(text)) return text;
  return '';
}

function sanitizeTrackArtists(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (out.length >= HISTORY_ARTIST_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const name = sanitizeTrackText(raw.name);
    const id = sanitizeTrackText(raw.id, HISTORY_ID_LIMIT);
    const thumb = sanitizeTrackThumb(raw.thumb);
    if (!name && !id) continue;
    const artist = { name };
    if (id) artist.id = id;
    if (thumb) artist.thumb = thumb;
    out.push(artist);
  }
  return out;
}

function sanitizeTrackAlbum(value) {
  if (typeof value === 'string') {
    const name = sanitizeTrackText(value);
    return name ? { id: '', name } : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = sanitizeTrackText(value.id, HISTORY_ID_LIMIT);
  const name = sanitizeTrackText(value.name);
  const thumb = sanitizeTrackThumb(value.thumb);
  const artist = sanitizeTrackText(value.artist);
  if (!id && !name && !thumb && !artist) return null;
  const album = { id, name };
  if (thumb) album.thumb = thumb;
  if (artist) album.artist = artist;
  return album;
}

function sanitizeTrackDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.round(value), HISTORY_DURATION_MAX);
}

// Normalizes the known track metadata present on a history entry while
// leaving unknown/legacy keys on the entry untouched. Missing keys stay
// missing so old libraries are not rewritten with invented metadata.
function sanitizeTrackMetadata(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  const out = {};
  if (has('title')) out.title = sanitizeTrackText(raw.title);
  if (has('artist')) out.artist = sanitizeTrackText(raw.artist);
  if (has('artists')) out.artists = sanitizeTrackArtists(raw.artists);
  if (has('album')) out.album = sanitizeTrackAlbum(raw.album);
  if (has('thumb')) out.thumb = sanitizeTrackThumb(raw.thumb);
  if (has('duration')) out.duration = sanitizeTrackDuration(raw.duration);
  if (has('explicit')) out.explicit = raw.explicit === true;
  return out;
}

function sanitizeNewHistoryTrack(track) {
  return {
    title: sanitizeTrackText(track?.title),
    artist: sanitizeTrackText(track?.artist),
    artists: sanitizeTrackArtists(track?.artists),
    album: sanitizeTrackAlbum(track?.album),
    thumb: sanitizeTrackThumb(track?.thumb),
    duration: sanitizeTrackDuration(track?.duration),
    explicit: track?.explicit === true,
  };
}

// History comes from library.json and hand-editable backups. Every entry gets
// a unique id; dates are canonical ISO strings (legacy numeric timestamps are
// real play dates and are converted); missing dates stay undated instead of
// being invented; missing timing stays absent instead of being averaged.
function sanitizeHistory(list) {
  if (!Array.isArray(list)) return [];
  const used = new Set();
  const out = [];
  for (const raw of list) {
    if (out.length >= HISTORY_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isVideoId(raw.id)) continue;
    const entry = { ...raw, ...sanitizeTrackMetadata(raw) };
    let entryId = typeof raw.entryId === 'string' && HISTORY_ENTRY_ID.test(raw.entryId) ? raw.entryId : '';
    if (!entryId || used.has(entryId)) entryId = makeHistoryEntryId(used);
    used.add(entryId);
    entry.entryId = entryId;
    const playedAt = normalizePlayedAt(raw.playedAt);
    if (playedAt) entry.playedAt = playedAt;
    else delete entry.playedAt;
    entry.source = HISTORY_SOURCES.includes(raw.source) ? raw.source : 'unknown';
    const listenedSeconds = normalizeListenedSeconds(raw.listenedSeconds);
    if (listenedSeconds !== null) entry.listenedSeconds = listenedSeconds;
    else delete entry.listenedSeconds;
    out.push(entry);
  }
  return out;
}

function sanitizeStats(input) {
  const base = { plays: 0, seconds: 0 };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  return {
    plays:
      typeof input.plays === 'number' && Number.isFinite(input.plays) && input.plays >= 0
        ? input.plays
        : base.plays,
    seconds:
      typeof input.seconds === 'number' && Number.isFinite(input.seconds) && input.seconds >= 0
        ? input.seconds
        : base.seconds,
  };
}

function normalizeRemotePlaylistId(value) {
  const id = String(value || '').trim();
  return id.startsWith('VL') ? id.slice(2) : id;
}

const SYNC_MODES = new Set(['off', 'on', 'remote']);

// Existing libraries predate syncMode. Infer it from the old remote flags so
// Phase 3 owned playlists keep pushing and saved playlists stay read-only.
function normalizeSyncMode(value, { remotePlaylistId = '', remoteOwned = false } = {}) {
  const mode = String(value || '').toLowerCase();
  if (SYNC_MODES.has(mode)) return mode;
  if (remotePlaylistId) return remoteOwned ? 'on' : 'remote';
  return 'off';
}

function syncedTrackIds(list) {
  const ids = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const id = String(entry?.id || entry || '');
    if (isVideoId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const DEFAULT_SETTINGS = {
  accent: 'dynamic',
  customAccent: '#f2c46d',
  quality: 'high',
  downloadDir: '',
  volume: 0.8,
  muted: false,
  normalize: false,
  playbackRate: 1,
  eq: {
    enabled: false,
    preset: 'Flat',
    preamp: 0,
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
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
};

const DISCORD_PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'streaming'];

// Older libraries could store "invisible", which the Gateway presence no longer
// offers. Map anything unknown back to Online so the Settings select always has
// a matching option.
function normalizeDiscordPresenceStatus(value) {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.discordPresenceStatus;
  const status = value.trim().toLowerCase();
  return DISCORD_PRESENCE_STATUSES.includes(status)
    ? status
    : DEFAULT_SETTINGS.discordPresenceStatus;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const EQ_PRESET_NAMES = [
  'Flat',
  'Bass boost',
  'Vocal',
  'Rock',
  'Pop',
  'Jazz',
  'Classical',
  'Electronic',
  'Custom',
];
const DISCORD_CHOICES = {
  discordDetailsSource: ['song', 'artist', 'album'],
  discordStateSource: ['artist', 'song', 'album'],
  discordLargeTextSource: ['album', 'song', 'artist'],
  discordLargeImage: ['album', 'app'],
  discordSmallImage: ['playpause', 'artist'],
};

function settingNumber(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return fallback;
  return number;
}

function settingInteger(value, min, max, fallback) {
  const number = settingNumber(value, min, max, fallback);
  return Math.round(number);
}

function settingNullableNumber(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

function settingBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function settingChoice(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim().toLowerCase();
  return allowed.find((choice) => choice.toLowerCase() === text) || fallback;
}

function settingActivityType(value, fallback) {
  let type = NaN;
  if (typeof value === 'number') type = value;
  else if (typeof value === 'string' && value.trim() !== '') type = Number(value);
  return [0, 2, 3, 5].includes(type) ? type : fallback;
}

// Backups are user-editable files. Rebuild settings from the known keys so an
// unknown key, wrong type or out-of-range value can never reach the player or
// the caches. Invalid entries fall back to the shipped default.
function sanitizeSettings(input) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const eq = input.eq && typeof input.eq === 'object' && !Array.isArray(input.eq) ? input.eq : {};
  const gains =
    Array.isArray(eq.gains) && eq.gains.length === 10
      ? eq.gains.map((value, index) => settingNumber(value, -12, 12, base.eq.gains[index]))
      : base.eq.gains;
  const accentText = typeof input.accent === 'string' ? input.accent.trim().toLowerCase() : '';
  const customAccentText =
    typeof input.customAccent === 'string' ? input.customAccent.trim().toLowerCase() : '';
  return {
    accent: ['dynamic', 'custom'].includes(accentText) ? accentText : base.accent,
    customAccent: HEX_COLOR.test(customAccentText) ? customAccentText : base.customAccent,
    quality: settingChoice(input.quality, ['high', 'normal', 'saver'], base.quality),
    downloadDir:
      typeof input.downloadDir === 'string' && !input.downloadDir.includes('\0')
        ? input.downloadDir.slice(0, 4096)
        : base.downloadDir,
    volume: settingNumber(input.volume, 0, 1, base.volume),
    muted: settingBoolean(input.muted, base.muted),
    normalize: settingBoolean(input.normalize, base.normalize),
    playbackRate: settingNumber(input.playbackRate, 0.5, 3, base.playbackRate),
    eq: {
      enabled: settingBoolean(eq.enabled, base.eq.enabled),
      preset: settingChoice(eq.preset, EQ_PRESET_NAMES, base.eq.preset),
      preamp: settingNumber(eq.preamp, -12, 12, base.eq.preamp),
      gains,
    },
    animations: settingBoolean(input.animations, base.animations),
    lyricsPanel: settingBoolean(input.lyricsPanel, base.lyricsPanel),
    imageCacheLimit: settingInteger(input.imageCacheLimit, 0, 102400, base.imageCacheLimit),
    songCacheLimit: settingInteger(input.songCacheLimit, -1, 1024000, base.songCacheLimit),
    useLoginForBrowse: settingBoolean(input.useLoginForBrowse, base.useLoginForBrowse),
    songsOnly: settingBoolean(input.songsOnly, base.songsOnly),
    allowAgeRestricted: settingBoolean(input.allowAgeRestricted, base.allowAgeRestricted),
    discordRpcEnabled: settingBoolean(input.discordRpcEnabled, base.discordRpcEnabled),
    discordShowPaused: settingBoolean(input.discordShowPaused, base.discordShowPaused),
    discordActivityType: settingActivityType(
      input.discordActivityType,
      base.discordActivityType
    ),
    discordPresenceStatus: normalizeDiscordPresenceStatus(input.discordPresenceStatus),
    discordDetailsSource: settingChoice(
      input.discordDetailsSource,
      DISCORD_CHOICES.discordDetailsSource,
      base.discordDetailsSource
    ),
    discordStateSource: settingChoice(
      input.discordStateSource,
      DISCORD_CHOICES.discordStateSource,
      base.discordStateSource
    ),
    discordLargeTextSource: settingChoice(
      input.discordLargeTextSource,
      DISCORD_CHOICES.discordLargeTextSource,
      base.discordLargeTextSource
    ),
    discordLargeImage: settingChoice(
      input.discordLargeImage,
      DISCORD_CHOICES.discordLargeImage,
      base.discordLargeImage
    ),
    discordSmallImage: settingChoice(
      input.discordSmallImage,
      DISCORD_CHOICES.discordSmallImage,
      base.discordSmallImage
    ),
    kawarpReactive: settingBoolean(input.kawarpReactive, base.kawarpReactive),
    kawarpAnimationSpeed: settingNumber(
      input.kawarpAnimationSpeed,
      0.2,
      2,
      base.kawarpAnimationSpeed
    ),
    kawarpBlurPasses: settingInteger(input.kawarpBlurPasses, 4, 14, base.kawarpBlurPasses),
    kawarpWarpIntensity: settingNumber(
      input.kawarpWarpIntensity,
      0,
      1.2,
      base.kawarpWarpIntensity
    ),
    kawarpAudioReactivity: settingNumber(
      input.kawarpAudioReactivity,
      0,
      1,
      base.kawarpAudioReactivity
    ),
    kawarpSaturation: settingNumber(input.kawarpSaturation, 1, 2, base.kawarpSaturation),
    lyricsAutoFollow: settingBoolean(input.lyricsAutoFollow, base.lyricsAutoFollow),
    lyricsFontSize: settingChoice(input.lyricsFontSize, ['small', 'medium', 'large'], base.lyricsFontSize),
    lyricsFontSizeCustom: settingNullableNumber(input.lyricsFontSizeCustom, 12, 28),
    lyricsLineSpacing: settingChoice(
      input.lyricsLineSpacing,
      ['compact', 'normal', 'relaxed'],
      base.lyricsLineSpacing
    ),
    lyricsLineSpacingCustom: settingNullableNumber(input.lyricsLineSpacingCustom, 1, 2.2),
    sleepDefaultFadeSeconds: settingInteger(
      input.sleepDefaultFadeSeconds,
      5,
      20,
      base.sleepDefaultFadeSeconds
    ),
    sleepDefaultAction: settingChoice(
      input.sleepDefaultAction,
      ['pause', 'sleep', 'shutdown'],
      base.sleepDefaultAction
    ),
    sleepDefaultWaitTrackEnd: settingBoolean(
      input.sleepDefaultWaitTrackEnd,
      base.sleepDefaultWaitTrackEnd
    ),
    sleepDefaultCountSkipped: settingBoolean(
      input.sleepDefaultCountSkipped,
      base.sleepDefaultCountSkipped
    ),
    motionSpeed: settingNumber(input.motionSpeed, 0.5, 2, base.motionSpeed),
    downloadMaxConcurrent: settingInteger(
      input.downloadMaxConcurrent,
      1,
      10,
      base.downloadMaxConcurrent
    ),
    sidebarWidth: settingChoice(
      input.sidebarWidth,
      ['slim', 'normal', 'wide'],
      base.sidebarWidth
    ),
    showExplicitBadge: settingBoolean(input.showExplicitBadge, base.showExplicitBadge),
    showTrackNumbers: settingBoolean(input.showTrackNumbers, base.showTrackNumbers),
  };
}

const DEFAULT_ACCOUNT = {
  name: '',
  email: '',
  channelHandle: '',
  savedAt: 0,
};

function defaults() {
  return {
    liked: [],
    playlists: [],
    savedAlbums: [],
    savedArtists: [],
    history: [],
    downloads: [],
    settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    account: { ...DEFAULT_ACCOUNT },
    stats: { plays: 0, seconds: 0 },
    createdAt: Date.now(),
  };
}

function mergeDefaults(data) {
  const base = defaults();
  if (!data || typeof data !== 'object') return base;
  return {
    ...base,
    ...data,
    settings: sanitizeSettings(data.settings),
    stats: sanitizeStats(data.stats),
    account: { ...base.account, ...(data.account || {}) },
    liked: playableTracks(data.liked),
    playlists: (Array.isArray(data.playlists) ? data.playlists : [])
      .filter((playlist) => playlist && typeof playlist === 'object')
      .map((playlist) => {
        const remotePlaylistId = normalizeRemotePlaylistId(playlist.remotePlaylistId);
        const remoteOwned = Boolean(playlist.remoteOwned);
        const syncMode = normalizeSyncMode(playlist.syncMode, { remotePlaylistId, remoteOwned });
        return {
          ...playlist,
          tracks: playableTracks(playlist.tracks),
          remotePlaylistId: syncMode === 'off' ? '' : remotePlaylistId,
          remoteOwned: syncMode === 'off' ? false : remoteOwned,
          remoteSaved: syncMode === 'off' ? false : Boolean(playlist.remoteSaved),
          syncMode,
          origin: playlist.origin === 'youtube' || syncMode === 'remote' ? 'youtube' : 'user',
          remoteAccountId: typeof playlist.remoteAccountId === 'string' ? playlist.remoteAccountId : '',
          syncedTrackIds: syncedTrackIds(
            Array.isArray(playlist.syncedTrackIds)
              ? playlist.syncedTrackIds
              : syncMode === 'off'
                ? []
                : playlist.tracks
          ),
          lastSyncedAt: Number(playlist.lastSyncedAt) || 0,
        };
      }),
    savedAlbums: Array.isArray(data.savedAlbums) ? data.savedAlbums : [],
    savedArtists: Array.isArray(data.savedArtists) ? data.savedArtists : [],
    history: sanitizeHistory(data.history),
    downloads: Array.isArray(data.downloads) ? data.downloads : [],
  };
}

class Store {
  constructor(file) {
    this.file = file;
    this.timer = null;
    this.data = this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      return mergeDefaults(JSON.parse(raw));
    } catch {
      return defaults();
    }
  }

  // Re-read the file after an external overwrite (backup import). Clearing the
  // pending timer is essential: an older debounced save would otherwise write
  // the pre-import snapshot over the restored file a moment later.
  reload() {
    clearTimeout(this.timer);
    this.timer = null;
    this.data = this.load();
    return this.data;
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[store] save failed:', error.message);
    }
  }

  update(mutator) {
    mutator(this.data);
    this.save();
    return this.data;
  }

  setLiked(track, liked) {
    if (!isVideoId(track?.id)) return false;
    const exists = this.data.liked.some((entry) => entry.id === track.id);
    const next = Boolean(liked);
    if (next && !exists) {
      this.data.liked.unshift({ ...track, likedAt: Date.now() });
    } else if (!next && exists) {
      this.data.liked = this.data.liked.filter((entry) => entry.id !== track.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleLike(track) {
    return this.setLiked(track, !this.isLiked(track?.id));
  }

  isLiked(id) {
    return this.data.liked.some((entry) => entry.id === id);
  }

  addHistory(track, meta = {}) {
    if (!isVideoId(track?.id)) return null;
    const used = new Set(this.data.history.map((entry) => entry.entryId));
    const requestedId =
      typeof meta?.entryId === 'string' && HISTORY_ENTRY_ID.test(meta.entryId) ? meta.entryId : '';
    const entryId = requestedId && !used.has(requestedId) ? requestedId : makeHistoryEntryId(used);
    const source = HISTORY_SOURCES.includes(meta?.source) ? meta.source : 'unknown';
    const entry = {
      ...track,
      ...sanitizeNewHistoryTrack(track),
      entryId,
      playedAt: new Date().toISOString(),
      source,
      listenedSeconds: 0,
    };
    this.data.history = [entry, ...this.data.history].slice(0, HISTORY_LIMIT);
    this.data.stats.plays = (Number(this.data.stats.plays) || 0) + 1;
    this.save();
    return entry;
  }

  updateHistoryEntry(entryId, patch = {}) {
    const entry = this.data.history.find((item) => item.entryId === entryId);
    if (!entry) return null;
    const listenedSeconds = normalizeListenedSeconds(patch?.listenedSeconds);
    if (listenedSeconds === null) return null;
    const previous =
      typeof entry.listenedSeconds === 'number' &&
      Number.isFinite(entry.listenedSeconds) &&
      entry.listenedSeconds >= 0
        ? entry.listenedSeconds
        : 0;
    const next = Math.max(previous, listenedSeconds);
    if (next !== entry.listenedSeconds) {
      entry.listenedSeconds = next;
      this.save();
    }
    return entry;
  }

  addSeconds(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.data.stats.seconds = (this.data.stats.seconds || 0) + Math.min(seconds, 120);
    this.save();
  }

  createPlaylist(name, description = '', options = {}) {
    const requested = String(options.id || '');
    const id =
      /^local_[A-Za-z0-9_]+$/.test(requested) && !this.getPlaylist(requested)
        ? requested
        : `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tracks = playableTracks(options.tracks);
    const requestedMode = String(options.syncMode || '').toLowerCase();
    const syncMode = SYNC_MODES.has(requestedMode)
      ? requestedMode
      : normalizeSyncMode('', {
          remotePlaylistId: options.remotePlaylistId,
          remoteOwned: options.remoteOwned,
        });
    const remotePlaylistId = syncMode === 'off' ? '' : normalizeRemotePlaylistId(options.remotePlaylistId);
    const remoteOwned = syncMode === 'off' ? false : Boolean(options.remoteOwned);
    const remoteSaved = syncMode === 'off' ? false : Boolean(options.remoteSaved);
    const playlist = {
      id,
      name: name || 'New playlist',
      description,
      thumb: options.thumb || '',
      tracks,
      syncMode,
      origin: options.origin === 'youtube' || syncMode === 'remote' ? 'youtube' : 'user',
      remoteAccountId: typeof options.remoteAccountId === 'string' ? options.remoteAccountId : '',
      remotePlaylistId,
      remoteOwned,
      remoteSaved,
      syncedTrackIds: Array.isArray(options.syncedTrackIds)
        ? syncedTrackIds(options.syncedTrackIds)
        : syncMode === 'off'
          ? []
          : syncedTrackIds(tracks),
      lastSyncedAt: Number(options.lastSyncedAt) || 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (!playlist.thumb && playlist.tracks.length) playlist.thumb = playlist.tracks[0].thumb || '';
    this.data.playlists.unshift(playlist);
    this.save();
    return playlist;
  }

  getPlaylist(id) {
    return this.data.playlists.find((entry) => entry.id === id) || null;
  }

  findPlaylistByRemoteId(remotePlaylistId) {
    const id = String(remotePlaylistId || '');
    if (!id) return null;
    return this.data.playlists.find((entry) => entry.remotePlaylistId === id) || null;
  }

  markRemotePlaylist(
    id,
    { remotePlaylistId, remoteOwned, remoteSaved, remoteAccountId, syncedTrackIds: synced, lastSyncedAt } = {}
  ) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof remotePlaylistId === 'string') {
      playlist.remotePlaylistId = normalizeRemotePlaylistId(remotePlaylistId);
    }
    if (typeof remoteOwned === 'boolean') playlist.remoteOwned = remoteOwned;
    if (typeof remoteSaved === 'boolean') playlist.remoteSaved = remoteSaved;
    if (typeof remoteAccountId === 'string') playlist.remoteAccountId = remoteAccountId;
    if (Array.isArray(synced)) playlist.syncedTrackIds = syncedTrackIds(synced);
    if (lastSyncedAt !== undefined) playlist.lastSyncedAt = Number(lastSyncedAt) || 0;
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  markPlaylistSynced(id, { remoteAccountId, remoteTrackIds, lastSyncedAt } = {}) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof remoteAccountId === 'string' && remoteAccountId) {
      playlist.remoteAccountId = remoteAccountId;
    }
    if (Array.isArray(remoteTrackIds)) playlist.syncedTrackIds = syncedTrackIds(remoteTrackIds);
    playlist.lastSyncedAt = Number(lastSyncedAt) || Date.now();
    this.save();
    return playlist;
  }

  addSyncedTrack(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist || !isVideoId(trackId)) return null;
    if (!Array.isArray(playlist.syncedTrackIds)) playlist.syncedTrackIds = [];
    if (!playlist.syncedTrackIds.includes(trackId)) {
      playlist.syncedTrackIds.push(trackId);
      this.save();
    }
    return playlist;
  }

  removeSyncedTrack(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist || !Array.isArray(playlist.syncedTrackIds)) return playlist;
    const next = playlist.syncedTrackIds.filter((value) => value !== trackId);
    if (next.length !== playlist.syncedTrackIds.length) {
      playlist.syncedTrackIds = next;
      this.save();
    }
    return playlist;
  }

  updatePlaylist(id, changes) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof changes.name === 'string') playlist.name = changes.name.trim() || playlist.name;
    if (typeof changes.description === 'string') playlist.description = changes.description;
    if (typeof changes.thumb === 'string') playlist.thumb = changes.thumb;
    if (Array.isArray(changes.tracks)) playlist.tracks = playableTracks(changes.tracks);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  deletePlaylist(id) {
    const before = this.data.playlists.length;
    this.data.playlists = this.data.playlists.filter((entry) => entry.id !== id);
    this.save();
    return this.data.playlists.length !== before;
  }

  addToPlaylist(id, track, position = -1) {
    if (!isVideoId(track?.id)) return null;
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    const exists = playlist.tracks.some((entry) => entry.id === track.id);
    if (!exists) {
      if (position >= 0 && position <= playlist.tracks.length) {
        playlist.tracks.splice(position, 0, track);
      } else {
        playlist.tracks.push(track);
      }
      if (!playlist.thumb) playlist.thumb = track.thumb || '';
      playlist.updatedAt = Date.now();
      this.save();
    }
    return playlist;
  }

  removeFromPlaylist(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    playlist.tracks = playlist.tracks.filter((entry) => entry.id !== trackId);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  // Move one playlist entry after `predecessorId` (null means the top). The
  // optional setVideoId values identify a single entry when the same video
  // appears more than once. A same-position move leaves `updatedAt` untouched
  // so a pull sync can tell that nothing changed.
  movePlaylistTrack(
    id,
    trackId,
    predecessorId,
    { trackSetVideoId = '', predecessorSetVideoId = '' } = {}
  ) {
    if (!isVideoId(trackId)) return null;
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    const findIndex = (videoId, setVideoId) => {
      const exact = setVideoId
        ? playlist.tracks.findIndex(
            (entry) => entry.id === videoId && entry.setVideoId === setVideoId
          )
        : -1;
      return exact >= 0 ? exact : playlist.tracks.findIndex((entry) => entry.id === videoId);
    };
    const from = findIndex(trackId, String(trackSetVideoId || ''));
    if (from < 0) return null;
    const moved = playlist.tracks[from];
    playlist.tracks.splice(from, 1);
    let insertAt = 0;
    if (predecessorId) {
      const at = findIndex(predecessorId, String(predecessorSetVideoId || ''));
      if (at < 0) {
        playlist.tracks.splice(from, 0, moved);
        return null;
      }
      insertAt = at + 1;
    }
    if (insertAt === from) {
      playlist.tracks.splice(from, 0, moved);
      return playlist;
    }
    playlist.tracks.splice(insertAt, 0, moved);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  setSavedAlbum(card, saved) {
    const exists = this.data.savedAlbums.some((entry) => entry.id === card.id);
    const next = Boolean(saved);
    if (next && !exists) {
      this.data.savedAlbums.unshift({ ...card, savedAt: Date.now() });
    } else if (!next && exists) {
      this.data.savedAlbums = this.data.savedAlbums.filter((entry) => entry.id !== card.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleSavedAlbum(card) {
    return this.setSavedAlbum(card, !this.data.savedAlbums.some((entry) => entry.id === card.id));
  }

  setSavedArtist(card, saved) {
    const exists = this.data.savedArtists.some((entry) => entry.id === card.id);
    const next = Boolean(saved);
    if (next && !exists) {
      this.data.savedArtists.unshift({ ...card, savedAt: Date.now() });
    } else if (!next && exists) {
      this.data.savedArtists = this.data.savedArtists.filter((entry) => entry.id !== card.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleSavedArtist(card) {
    return this.setSavedArtist(card, !this.data.savedArtists.some((entry) => entry.id === card.id));
  }

  // API/import callers share one contract: only known settings keys are kept,
  // malformed nested EQ shapes cannot overwrite the stored object, and the
  // result is passed through the same sanitizer as load and backup import so a
  // direct caller can never persist an out-of-range or unknown value.
  patchSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return this.data.settings;
    const next = {};
    let hasKnown = false;
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key === 'eq') continue;
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      next[key] = patch[key];
      hasKnown = true;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'eq')) {
      const eq = patch.eq;
      if (eq && typeof eq === 'object' && !Array.isArray(eq)) {
        const eqNext = { ...(this.data.settings.eq || {}) };
        let hasEq = false;
        for (const key of ['enabled', 'preset', 'preamp', 'gains']) {
          if (!Object.prototype.hasOwnProperty.call(eq, key)) continue;
          eqNext[key] = eq[key];
          hasEq = true;
        }
        if (hasEq) {
          next.eq = eqNext;
          hasKnown = true;
        }
      }
    }
    if (!hasKnown) return this.data.settings;
    const sanitized = sanitizeSettings({ ...this.data.settings, ...next });
    const current = this.data.settings;
    for (const key of Object.keys(current)) {
      if (!Object.prototype.hasOwnProperty.call(sanitized, key)) delete current[key];
    }
    Object.assign(current, sanitized);
    this.save();
    return current;
  }

  addDownload(entry) {
    const existing = this.data.downloads.find((item) => item.id === entry.id);
    if (existing) Object.assign(existing, entry);
    else this.data.downloads.unshift(entry);
    this.save();
    return existing || entry;
  }

  getDownload(id) {
    return this.data.downloads.find((entry) => entry.id === id) || null;
  }

  removeDownload(id) {
    this.data.downloads = this.data.downloads.filter((entry) => entry.id !== id);
    this.save();
  }

  markInterrupted() {
    let changed = false;
    for (const entry of this.data.downloads) {
      if (entry.status === 'downloading' || entry.status === 'queued') {
        entry.status = 'error';
        entry.progress = 0;
        entry.error = 'Interrupted by restart';
        entry.retryAt = 0;
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

module.exports = {
  Store,
  DEFAULT_SETTINGS,
  DEFAULT_ACCOUNT,
  HISTORY_LIMIT,
  HISTORY_SOURCES,
  MAX_LISTENED_SECONDS,
  EQ_PRESET_NAMES,
  normalizeSyncMode,
  sanitizeSettings,
  sanitizeHistory,
  sanitizeTrackMetadata,
  sanitizeStats,
  normalizeListenedSeconds,
};

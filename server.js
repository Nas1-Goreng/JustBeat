'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { PassThrough, Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const music = require('./lib/ytmusic');
const quickpicks = require('./lib/quickpicks');
const lyrics = require('./lib/lyrics');
const ytdlp = require('./lib/ytdlp');
const account = require('./lib/account');
const { ImageCache } = require('./lib/imagecache');
const { AudioCache } = require('./lib/audiocache');
const { isAllowedImageUrl } = require('./lib/imagefetch');
const { guardBodyStream } = require('./lib/bodyguard');
const covers = require('./lib/covers');
const {
  DEFAULT_SETTINGS,
  EQ_PRESET_NAMES,
  normalizeListenedSeconds,
  sanitizeTrackMetadata,
} = require('./lib/store');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function memo(ttlMs) {
  const cache = new Map();
  const write = (key, value) => {
    cache.set(key, { value, at: Date.now() });
    if (cache.size > 300) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    return value;
  };
  const read = async (key, factory) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await factory();
    return write(key, value);
  };
  read.clear = () => cache.clear();
  read.delete = (key) => cache.delete(key);
  read.set = write;
  return read;
}

// Home's browse payload is cached per local calendar day (the route keys it by
// dayKey) so Quick picks refresh every morning without refetching during the day.
const homeCache = memo(24 * 60 * 60 * 1000);
const searchCache = memo(5 * 60 * 1000);
const pageCache = memo(30 * 60 * 1000);
const releaseTracksCache = memo(30 * 60 * 1000);
const artistReleasesCache = memo(30 * 60 * 1000);
const lyricsCache = memo(24 * 60 * 60 * 1000);
const radioCache = memo(60 * 60 * 1000);
const quickPickRadioCache = memo(24 * 60 * 60 * 1000);
const trackCache = memo(24 * 60 * 60 * 1000);
const accountPlaylistCache = memo(5 * 60 * 1000);
const accountHistoryCache = memo(60 * 1000);
const accountLikedCache = memo(5 * 60 * 1000);
const accountLibraryCache = memo(5 * 60 * 1000);

// googlevideo often 403s the first few requests to a fresh URL, then serves it.
// Keep the same URL long enough to warm up instead of resolving a new one.
const STREAM_RETRY_DELAYS = [0, 150, 300, 600];
const STREAM_RESOLVE_ROUNDS = 2;
const MAX_PREFETCH_REPLAY_BYTES = 24 * 1024 * 1024;
const PREFETCH_ATTACH_WAIT_MS = 12000;
const MAX_WARM_RESOLVES = 2;
const VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;
const HISTORY_ENTRY_ID = /^[A-Za-z0-9_-]{6,64}$/;
const isVideoId = (value) => VIDEO_ID.test(String(value || ''));
const SIDEBAR_SYSTEM_PLAYLISTS = new Set(['LM', 'SE', 'WL']);
const streamFailures = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "Hide music videos" covers discovery surfaces only: Home, Explore and Search.
// Playlist pages are intentionally left alone so a video that belongs to a
// user or public playlist keeps playing there.
function hideVideoItems(home) {
  const keep = (items) => (items || []).filter((item) => item?.type !== 'video');
  return {
    ...home,
    quickPicks: keep(home.quickPicks),
    shelves: (home.shelves || [])
      .map((shelf) => ({ ...shelf, items: keep(shelf.items) }))
      .filter((shelf) => shelf.items.length > 0),
  };
}

// Mood categories and charts are Explore surfaces, so "Hide music videos"
// applies to them exactly like Home and Search.
function hideVideoShelves(page) {
  return {
    ...page,
    shelves: (page.shelves || [])
      .map((shelf) => ({ ...shelf, items: (shelf.items || []).filter((item) => item?.type !== 'video') }))
      .filter((shelf) => shelf.items.length > 0),
  };
}

function logError(...args) {
  try {
    console.error(...args);
  } catch {
    // A closed stdout pipe must not take down the app or block the request.
  }
}

function patchNumber(value, min, max, fallback, integer = false) {
  let number;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value);
  else return fallback;
  if (!Number.isFinite(number)) return fallback;
  const clamped = Math.min(max, Math.max(min, number));
  return integer ? Math.round(clamped) : clamped;
}

function patchNullableNumber(value, min, max) {
  let number;
  if (typeof value === 'number') number = value;
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value);
  else return null;
  if (!Number.isFinite(number)) return null;
  return Math.min(max, Math.max(min, number));
}

function patchChoice(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim().toLowerCase();
  return allowed.includes(text) ? text : fallback;
}

// EQ preset names are displayed with their shipped casing ("Bass boost"), so
// choices that are not all lower-case need a case-insensitive canonical match.
function patchCanonicalChoice(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim().toLowerCase();
  return allowed.find((choice) => choice.toLowerCase() === text) || fallback;
}

// Strict coercion for the expanded settings: accept real booleans (and 0/1 or
// "true"/"false" from hand-built clients) but treat null, empty strings and
// arbitrary text as invalid so they fall back to the shipped default.
function patchBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
  }
  return fallback;
}

const SETTINGS_HEX_COLOR = /^#[0-9a-f]{6}$/i;
const SETTINGS_BOOLEAN_KEYS = [
  'useLoginForBrowse',
  'songsOnly',
  'allowAgeRestricted',
  'discordRpcEnabled',
  'discordShowPaused',
  'kawarpReactive',
  'lyricsAutoFollow',
  'sleepDefaultWaitTrackEnd',
  'sleepDefaultCountSkipped',
  'showExplicitBadge',
  'showTrackNumbers',
];
const DISCORD_SETTING_CHOICES = {
  discordPresenceStatus: ['online', 'idle', 'dnd', 'streaming'],
  discordDetailsSource: ['song', 'artist', 'album'],
  discordStateSource: ['artist', 'song', 'album'],
  discordLargeTextSource: ['album', 'song', 'artist'],
  discordLargeImage: ['album', 'app'],
  discordSmallImage: ['playpause', 'artist'],
};

// PATCH /api/settings accepts partial updates. Only shipped settings keys are
// copied (unknown and prototype keys are dropped) and every value is coerced
// with the same fallback/clamp rules as the settings UI, so an invalid request
// can never write arbitrary data to library.json or feed a malformed value to
// the live caches, player or EQ.
function sanitizeSettingsPatch(input) {
  const patch = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return patch;
  const has = (key, target = input) => Object.prototype.hasOwnProperty.call(target, key);
  const defaults = DEFAULT_SETTINGS;

  if (has('accent')) patch.accent = patchChoice(input.accent, ['dynamic', 'custom'], defaults.accent);
  if (has('customAccent')) {
    const value = typeof input.customAccent === 'string' ? input.customAccent.trim().toLowerCase() : '';
    patch.customAccent = SETTINGS_HEX_COLOR.test(value) ? value : defaults.customAccent;
  }
  if (has('quality')) {
    patch.quality = patchChoice(input.quality, ['high', 'normal', 'saver'], defaults.quality);
  }
  if (has('downloadDir')) {
    patch.downloadDir =
      typeof input.downloadDir === 'string' && !input.downloadDir.includes('\0')
        ? input.downloadDir.slice(0, 4096)
        : defaults.downloadDir;
  }
  if (has('volume')) patch.volume = patchNumber(input.volume, 0, 1, defaults.volume);
  if (has('muted')) patch.muted = patchBoolean(input.muted, defaults.muted);
  if (has('normalize')) patch.normalize = patchBoolean(input.normalize, defaults.normalize);
  if (has('playbackRate')) {
    patch.playbackRate = patchNumber(input.playbackRate, 0.5, 3, defaults.playbackRate);
  }
  if (has('eq')) {
    const eq = input.eq;
    if (eq && typeof eq === 'object' && !Array.isArray(eq)) {
      const eqPatch = {};
      if (has('enabled', eq)) eqPatch.enabled = patchBoolean(eq.enabled, defaults.eq.enabled);
      if (has('preset', eq)) {
        eqPatch.preset = patchCanonicalChoice(eq.preset, EQ_PRESET_NAMES, defaults.eq.preset);
      }
      if (has('preamp', eq)) eqPatch.preamp = patchNumber(eq.preamp, -12, 12, defaults.eq.preamp);
      if (has('gains', eq)) {
        eqPatch.gains =
          Array.isArray(eq.gains) && eq.gains.length === 10
            ? eq.gains.map((value, index) => patchNumber(value, -12, 12, defaults.eq.gains[index]))
            : defaults.eq.gains.slice();
      }
      if (Object.keys(eqPatch).length > 0) patch.eq = eqPatch;
    }
  }
  if (has('animations')) patch.animations = patchBoolean(input.animations, defaults.animations);
  if (has('lyricsPanel')) patch.lyricsPanel = patchBoolean(input.lyricsPanel, defaults.lyricsPanel);
  if (has('imageCacheLimit')) {
    patch.imageCacheLimit = patchNumber(
      input.imageCacheLimit,
      0,
      102400,
      defaults.imageCacheLimit,
      true
    );
  }
  if (has('songCacheLimit')) {
    patch.songCacheLimit = patchNumber(
      input.songCacheLimit,
      -1,
      1024000,
      defaults.songCacheLimit,
      true
    );
  }
  for (const key of SETTINGS_BOOLEAN_KEYS) {
    if (has(key)) patch[key] = patchBoolean(input[key], defaults[key]);
  }
  if (has('discordActivityType')) {
    const raw = input.discordActivityType;
    const type =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : NaN;
    patch.discordActivityType = [0, 2, 3, 5].includes(type) ? type : defaults.discordActivityType;
  }
  for (const [key, allowed] of Object.entries(DISCORD_SETTING_CHOICES)) {
    if (has(key)) patch[key] = patchChoice(input[key], allowed, defaults[key]);
  }
  if (has('kawarpAnimationSpeed')) {
    patch.kawarpAnimationSpeed = patchNumber(
      input.kawarpAnimationSpeed,
      0.2,
      2,
      defaults.kawarpAnimationSpeed
    );
  }
  if (has('kawarpBlurPasses')) {
    patch.kawarpBlurPasses = patchNumber(
      input.kawarpBlurPasses,
      4,
      14,
      defaults.kawarpBlurPasses,
      true
    );
  }
  if (has('kawarpWarpIntensity')) {
    patch.kawarpWarpIntensity = patchNumber(
      input.kawarpWarpIntensity,
      0,
      1.2,
      defaults.kawarpWarpIntensity
    );
  }
  if (has('kawarpAudioReactivity')) {
    patch.kawarpAudioReactivity = patchNumber(
      input.kawarpAudioReactivity,
      0,
      1,
      defaults.kawarpAudioReactivity
    );
  }
  if (has('kawarpSaturation')) {
    patch.kawarpSaturation = patchNumber(
      input.kawarpSaturation,
      1,
      2,
      defaults.kawarpSaturation
    );
  }
  if (has('lyricsFontSize')) {
    patch.lyricsFontSize = patchChoice(
      input.lyricsFontSize,
      ['small', 'medium', 'large'],
      defaults.lyricsFontSize
    );
  }
  if (has('lyricsFontSizeCustom')) {
    patch.lyricsFontSizeCustom = patchNullableNumber(input.lyricsFontSizeCustom, 12, 28);
  }
  if (has('lyricsLineSpacing')) {
    patch.lyricsLineSpacing = patchChoice(
      input.lyricsLineSpacing,
      ['compact', 'normal', 'relaxed'],
      defaults.lyricsLineSpacing
    );
  }
  if (has('lyricsLineSpacingCustom')) {
    patch.lyricsLineSpacingCustom = patchNullableNumber(input.lyricsLineSpacingCustom, 1, 2.2);
  }
  if (has('sleepDefaultFadeSeconds')) {
    patch.sleepDefaultFadeSeconds = patchNumber(
      input.sleepDefaultFadeSeconds,
      5,
      20,
      defaults.sleepDefaultFadeSeconds,
      true
    );
  }
  if (has('sleepDefaultAction')) {
    patch.sleepDefaultAction = patchChoice(
      input.sleepDefaultAction,
      ['pause', 'sleep', 'shutdown'],
      defaults.sleepDefaultAction
    );
  }
  if (has('motionSpeed')) {
    patch.motionSpeed = patchNumber(input.motionSpeed, 0.5, 2, defaults.motionSpeed);
  }
  if (has('downloadMaxConcurrent')) {
    patch.downloadMaxConcurrent = patchNumber(
      input.downloadMaxConcurrent,
      1,
      10,
      defaults.downloadMaxConcurrent,
      true
    );
  }
  if (has('sidebarWidth')) {
    patch.sidebarWidth = patchChoice(
      input.sidebarWidth,
      ['slim', 'normal', 'wide'],
      defaults.sidebarWidth
    );
  }
  return patch;
}

// The API server runs inside Electron, but the browser preview (and probes)
// start it under plain Node where require('electron') is not the app module.
function appVersion() {
  try {
    const electron = require('electron');
    if (electron && typeof electron === 'object' && electron.app?.getVersion) {
      return electron.app.getVersion();
    }
  } catch {
    // Fall through to package.json.
  }
  try {
    return String(require('./package.json').version || 'unknown');
  } catch {
    return 'unknown';
  }
}

// Reject DNS-rebinding attempts. The server binds loopback only, but a public
// page whose hostname resolves to 127.0.0.1 could still read the library from a
// browser unless the Host header names this exact server. A missing port means
// the default HTTP port, which this random-port server never uses.
function isLoopbackHost(header, expectedPort) {
  const raw = String(header || '').trim().toLowerCase();
  const match = /^(localhost|127\.0\.0\.1)(?::(\d{1,5}))?$/.exec(raw);
  if (!match) return false;
  const requestPort = match[2] ? Number(match[2]) : 80;
  return expectedPort > 0 && requestPort === expectedPort;
}

function isJsonParseError(error) {
  return error?.type === 'entity.parse.failed';
}

function streamError(message, extra = {}) {
  const error = new Error(message);
  Object.assign(error, extra);
  return error;
}

function isRetryableStreamStatus(status) {
  return status === 403 || status === 408 || status === 410 || status === 425 || status === 429 || status >= 500;
}

function rememberStreamFailure(id, info) {
  streamFailures.set(String(id), { id: String(id), ...info, at: new Date().toISOString() });
  if (streamFailures.size > 40) {
    const oldest = [...streamFailures.keys()][0];
    if (oldest) streamFailures.delete(oldest);
  }
}

function route(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function contentTypeFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.webm') return 'audio/webm';
  if (ext === '.opus' || ext === '.ogg') return 'audio/ogg';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'application/octet-stream';
}

function parseRangeHeader(header, total) {
  const value = String(header || '').trim();
  if (!/^bytes=/i.test(value)) return { invalid: true };
  // Browsers send a single range for media. If a client asks for several,
  // serving the first one is enough and avoids multipart responses.
  const segment = value.slice(6).split(',')[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(segment);
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      return { invalid: true };
    }
    end = Math.min(end, total - 1);
  }
  return { start, end };
}

function serveFile(req, res, file, { type = '', headers = {}, onClose = null } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.status(404).json({ error: 'File not found' });
    return;
  }
  const total = stat.size;
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', type || contentTypeFor(file));
  res.setHeader('Cache-Control', 'no-store');
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (typeof onClose === 'function') res.once('close', onClose);
  if (!range) {
    res.setHeader('Content-Length', total);
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    req.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }
  const parsed = parseRangeHeader(range, total);
  if (parsed.invalid) {
    res.status(416).setHeader('Content-Range', `bytes */${total}`);
    res.end();
    return;
  }
  const { start, end } = parsed;
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', end - start + 1);
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

function fullFileLength(upstream) {
  const headerLength = Number(upstream.headers.get('content-length') || 0);
  if (upstream.status === 200) return headerLength;
  if (upstream.status !== 206) return 0;
  const contentRange = String(upstream.headers.get('content-range') || '').trim();
  const match = /^bytes\s+0-(\d+)\/(\d+)$/i.exec(contentRange);
  if (!match) return 0;
  const last = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(last) || !Number.isFinite(total) || total <= 0) return 0;
  if (last !== total - 1) return 0;
  if (headerLength && headerLength !== total) return 0;
  return total;
}

function isFullFileRequest(range) {
  if (!range) return true;
  return /^bytes\s*=\s*0\s*-\s*$/i.test(String(range));
}

// A skip starts at byte 0. Seeking into a track is left to the normal range
// path because the prefetch may not have reached that offset yet.
function canAttachToPrefetch(range) {
  if (!range) return true;
  return /^bytes\s*=\s*0\s*-\s*\d*\s*$/i.test(String(range));
}

function startServer({ store, downloads, port = 0, cacheDir = '', coversDir = '', audioCacheDir = '', accountPlaylistsCachePath = '' }) {
  const app = express();
  app.disable('x-powered-by');
  let boundPort = Number(port) || 0;
  app.use((req, res, next) => {
    if (isLoopbackHost(req.headers.host, boundPort)) return next();
    res.status(403).json({ error: 'Forbidden' });
  });
  app.use(express.json({ limit: '4mb' }));
  // Local renderer assets are revalidated on every load. A one-hour max-age
  // kept stale ES modules in the browser after UI edits (and would survive a
  // fixed-port preview); the ETag still makes the recheck a cheap 304.
  app.use(express.static(path.join(__dirname, 'renderer'), { maxAge: 0, index: 'index.html' }));
  // The renderer loads @kawarp/core as native ESM from the package's dist
  // folder. There is no bundler, so the files are served next to the renderer
  // assets instead of copied into renderer/.
  app.use(
    '/vendor/kawarp',
    express.static(path.join(__dirname, 'node_modules', '@kawarp', 'core', 'dist'), { maxAge: 0 })
  );

  // A disposable disk copy of the account playlist list so the sidebar can
  // paint before the network answers. It contains display metadata only.
  const accountPlaylistsCacheFile =
    accountPlaylistsCachePath || path.join(path.dirname(store.file), 'account-playlists-cache.json');
  let accountPlaylistsCacheEpoch = 0;
  let accountPlaylistsCacheQueue = Promise.resolve();

  const imageCache = new ImageCache(
    cacheDir || path.join(os.tmpdir(), 'justbeat-image-cache'),
    { limitMb: store.data.settings.imageCacheLimit }
  );
  const audioCache = new AudioCache(
    audioCacheDir || path.join(os.tmpdir(), 'justbeat-audio-cache'),
    { limitMb: store.data.settings.songCacheLimit }
  );
  const coverDir = coversDir || '';
  if (typeof downloads.ensureCovers === 'function') downloads.ensureCovers();

  // Identifies the account generation. Every account change (sign-in, sign-out,
  // switch, expiry) bumps it. An in-flight write captures the value before its
  // optimistic local mutation and skips its rollback if the generation moved:
  // restoring a snapshot from the previous session would otherwise put a song
  // the user just deleted back into the freshly reloaded library.
  let accountEpoch = 0;
  let authKey = '';

  function currentAuthKey() {
    const session = music.getAuth();
    return session ? `${session.accountEmail}|${session.savedAt}` : '';
  }

  function noteAuthChange() {
    const nextKey = currentAuthKey();
    if (nextKey !== authKey) {
      authKey = nextKey;
      accountEpoch += 1;
    }
  }

  function syncMusicAuth() {
    const session =
      store.data.settings.useLoginForBrowse !== false ? account.loadSession() : null;
    music.setAuth(session);
    noteAuthChange();
    return session;
  }

  function rollbackWrite(epoch, restore) {
    if (epoch !== accountEpoch) return;
    restore();
    store.save();
  }

  // An ON playlist exists locally before its YouTube copy has an id. Writes
  // that land in that window wait here for the link instead of falling back to
  // the local-only path, and a delete waits so the new remote playlist cannot
  // be orphaned. The promise never rejects; the entry records the outcome.
  const pendingRemoteCreates = new Map();

  async function waitRemoteCreate(playlist) {
    const pending = playlist ? pendingRemoteCreates.get(playlist.id) : null;
    if (!pending) return null;
    await pending.promise;
    return pending;
  }

  function browseKey(prefix) {
    const current = music.getAuth();
    return `${prefix}:${current?.accountEmail || 'anon'}`;
  }

  function clearBrowseCaches() {
    // main.js applies the account change before clearing caches, so this also
    // catches sign-out and switch paths that bypass the server's own
    // syncMusicAuth().
    noteAuthChange();
    homeCache.clear();
    searchCache.clear();
    pageCache.clear();
    releaseTracksCache.clear();
    artistReleasesCache.clear();
    radioCache.clear();
    quickPickRadioCache.clear();
    accountPlaylistCache.clear();
    accountHistoryCache.clear();
    accountLikedCache.clear();
    accountLibraryCache.clear();
  }

  function readAccountPlaylistsCache() {
    try {
      const raw = fs.readFileSync(accountPlaylistsCacheFile, 'utf8');
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.playlists)) return null;
      return data;
    } catch {
      return null;
    }
  }

  function cachedPlaylistCards(entries) {
    return (Array.isArray(entries) ? entries : [])
      .map((entry) => {
        const id = String(entry?.id || '');
        if (!id) return null;
        const trackCount = Math.max(0, Number(entry.trackCount) || 0);
        return {
          id,
          title: String(entry.title || 'Playlist'),
          subtitle: trackCount ? `${trackCount} song${trackCount === 1 ? '' : 's'}` : '',
          thumb: String(entry.thumbnail || ''),
          type: 'playlist',
          trackCount,
        };
      })
      .filter(Boolean);
  }

  function writeAccountPlaylistsCache(email, playlists) {
    const epoch = accountPlaylistsCacheEpoch;
    const payload = {
      accountEmail: String(email || ''),
      lastUpdated: new Date().toISOString(),
      playlists: (Array.isArray(playlists) ? playlists : [])
        .filter((card) => card && card.type === 'playlist' && card.id)
        .map((card) => ({
          id: String(card.id),
          title: String(card.title || 'Playlist'),
          thumbnail: String(card.thumb || ''),
          trackCount: Math.max(0, Number(card.trackCount) || 0),
        })),
    };
    // The response is not blocked on this write. The queue serializes writes so
    // two rapid refreshes cannot interleave temp files, and the epoch stops a
    // write that was queued before sign-out from recreating the deleted cache.
    accountPlaylistsCacheQueue = accountPlaylistsCacheQueue.then(async () => {
      if (epoch !== accountPlaylistsCacheEpoch) return;
      const tmp = `${accountPlaylistsCacheFile}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(accountPlaylistsCacheFile), { recursive: true });
        await fs.promises.writeFile(tmp, JSON.stringify(payload), 'utf8');
        if (epoch !== accountPlaylistsCacheEpoch) {
          await fs.promises.rm(tmp, { force: true });
          return;
        }
        await fs.promises.rename(tmp, accountPlaylistsCacheFile);
      } catch (error) {
        console.warn('[account] Could not write the playlist cache:', error.message);
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
    });
  }

  function clearAccountPlaylistCache() {
    accountPlaylistsCacheEpoch += 1;
    try {
      fs.rmSync(accountPlaylistsCacheFile, { force: true });
      fs.rmSync(`${accountPlaylistsCacheFile}.tmp`, { force: true });
    } catch {
      // The cache is disposable; a failed delete only leaves stale display data.
    }
  }

  // A remote playlist delete or unsave changes the account library. Drop the
  // memo entries and the disk snapshot so the next sidebar fetch cannot return
  // the deleted playlist, and so an offline boot does not paint a ghost row.
  function invalidateAccountPlaylistCaches() {
    const session = account.loadSession();
    if (!session) return;
    const key = `${session.accountEmail}:${session.savedAt}`;
    accountPlaylistCache.delete(key);
    accountLibraryCache.delete(`${key}:playlists`);
    clearAccountPlaylistCache();
  }

  function isAuthFailure(error) {
    return /Page contents not found|You must be signed in|\b401\b/i.test(String(error?.message || ''));
  }

  function expireAccount() {
    account.clearSession();
    store.update((data) => {
      data.account = { name: '', email: '', channelHandle: '', savedAt: 0 };
    });
    syncMusicAuth();
    clearBrowseCaches();
    clearAccountPlaylistCache();
  }

  function canPushWrite() {
    return store.data.settings.useLoginForBrowse !== false && music.isAuthenticated();
  }

  function currentAccountId() {
    return String(music.getAuth()?.accountEmail || '');
  }

  // The public account metadata is a fallback when the live client is not
  // initialised yet. A signed-out store has its metadata cleared, so this does
  // not lock anything after sign-out.
  function activeAccountId() {
    return String(currentAccountId() || store.data.account?.email || '');
  }

  // Owner emails are display metadata. Keep the first five local characters
  // and the domain, and obscure the rest before an email reaches the UI.
  function maskEmail(value) {
    const email = String(value || '').trim();
    const at = email.lastIndexOf('@');
    if (at <= 0 || at === email.length - 1) return email;
    const local = email.slice(0, at);
    const domain = email.slice(at + 1);
    if (local.length <= 5) return `${local}@${domain}`;
    return `${local.slice(0, 5)}•••@${domain}`;
  }

  // Account identity is stored as display metadata only (the public email).
  // An empty owner means the playlist predates Phase 4; the first successful
  // sync fills it in. A playlist linked to a different account is locked: it
  // can still be played and removed locally, but it cannot sync, download or
  // be edited until that account signs in again.
  function playlistAccountMismatch(playlist) {
    // A local-only playlist has no account link, even if an old library kept a
    // stale owner email. Only a playlist that is still linked to YouTube can be
    // owned by the previous account.
    if (
      !playlist ||
      (!playlist.remotePlaylistId && (!playlist.syncMode || playlist.syncMode === 'off'))
    ) {
      return false;
    }
    const email = activeAccountId().toLowerCase();
    const owner = String(playlist?.remoteAccountId || '').toLowerCase();
    return Boolean(email && owner && email !== owner);
  }

  function accountLockedResponse(res, playlist) {
    return res.status(409).json({
      error: 'This playlist is locked to another account',
      code: 'account-mismatch',
      account: maskEmail(playlist?.remoteAccountId),
    });
  }

  // Write routes mutate the local store first (optimistic on the server side),
  // then push to YouTube. A failed push restores the snapshot supplied by the
  // caller and this helper maps the failure to the exact user-facing contract.
  function writeFailure(error, res) {
    const normalized = music.classifyWriteError(error);
    if (normalized.code === 'auth' || isAuthFailure(error)) {
      expireAccount();
      res.status(401).json({ error: 'Session expired. Please sign in again.', code: 'auth' });
      return;
    }
    if (normalized.code === 'forbidden') {
      res.status(403).json({
        error: 'YouTube rejected this action. You may need to sign in again or wait a moment.',
        code: 'forbidden',
      });
      return;
    }
    if (normalized.code === 'network') {
      res.status(502).json({ error: 'Network error, please try again.', code: 'network' });
      return;
    }
    if (normalized.code === 'invalid') {
      res.status(400).json({ error: normalized.message || 'Invalid request', code: 'invalid' });
      return;
    }
    logError('[write]', error?.message || error);
    res.status(502).json({
      error: normalized.message || 'YouTube could not complete this action. Please try again.',
      code: normalized.code || 'upstream',
    });
  }

  function playlistWriteResult(playlist, pushed, extra = {}) {
    return {
      playlist,
      pushed: Boolean(pushed),
      localOnly: !pushed,
      ...extra,
    };
  }

  // setVideoId identifies one playlist entry, so include it in the order key.
  // Two copies of the same video are only a real move when their entry ids
  // differ; without one, the video id is the best identity available.
  function playlistOrderKey(playlist) {
    return (playlist?.tracks || [])
      .map((track) => `${track.id}:${track.setVideoId || ''}`)
      .join('|');
  }

  function playlistEntryIndex(playlist, trackId, setVideoId = '') {
    const tracks = playlist?.tracks || [];
    if (setVideoId) {
      const exact = tracks.findIndex(
        (entry) => entry.id === trackId && entry.setVideoId === setVideoId
      );
      if (exact >= 0) return exact;
    }
    return tracks.findIndex((entry) => entry.id === trackId);
  }

  // A track added to an ON playlist is known to exist remotely (it is in
  // syncedTrackIds) but the add response does not carry its setVideoId. Pull
  // once before a move so the push can target the real playlist entry. Tracks
  // that are genuinely local-only are absent from syncedTrackIds and never
  // trigger this.
  async function hydratePlaylistSetVideoIds(playlist) {
    const pulled = await music.pullPlaylist(playlist.remotePlaylistId);
    const remote = new Map();
    for (const entry of pulled?.tracks || []) {
      if (!entry?.setVideoId) continue;
      if (!remote.has(entry.id)) remote.set(entry.id, []);
      remote.get(entry.id).push(entry.setVideoId);
    }
    const synced = new Set(Array.isArray(playlist.syncedTrackIds) ? playlist.syncedTrackIds : []);
    // Never give a remote entry id to a track that was added locally: it has no
    // YouTube entry, and reusing an id would make a later move target the wrong
    // song. Existing entry ids stay reserved so duplicate videos hydrate in
    // remote order.
    const used = new Set(playlist.tracks.map((entry) => entry.setVideoId).filter(Boolean));
    let changed = false;
    for (const entry of playlist.tracks) {
      if (entry.setVideoId || !synced.has(entry.id)) continue;
      const candidate = (remote.get(entry.id) || []).find((value) => !used.has(value));
      if (!candidate) continue;
      entry.setVideoId = candidate;
      used.add(candidate);
      changed = true;
    }
    if (changed) store.save();
    return changed;
  }

  // A saved YouTube mirror is read-only unless the signed-in account owns the
  // playlist. An owned mirror keeps syncMode 'remote' (it stays a library
  // mirror) but track and rename edits are pushed exactly like an ON playlist.
  function isReadOnlyMirror(playlist) {
    return Boolean(playlist && playlist.syncMode === 'remote' && !playlist.remoteOwned);
  }

  function localPlaylistId(value) {
    const id = String(value || '');
    return /^local_[A-Za-z0-9_]+$/.test(id) ? id : '';
  }

  function normalizeRemotePlaylistId(value) {
    const id = String(value || '').trim();
    return id.startsWith('VL') ? id.slice(2) : id;
  }

  function remotePlaylistKey(value) {
    const id = normalizeRemotePlaylistId(value);
    if (!id || id.startsWith('local_')) return '';
    return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : '';
  }

  // Two writes for the same unsaved playlist can arrive together (for example,
  // a page removal right after an add). Share one pull + mirror creation so the
  // library never ends up with two mirrors of the same YouTube playlist.
  const pendingMirrorCreates = new Map();

  // A remote page can be edited before it has a local mirror (for example, an
  // owned playlist opened from the account library). Resolve the local entry by
  // local id or YouTube id; when neither exists, read the playlist with the
  // saved session, verify ownership, and create the mirror silently.
  async function resolveWritablePlaylist(value) {
    const direct = store.getPlaylist(String(value || ''));
    if (direct) return { playlist: direct, created: false };
    const remoteId = remotePlaylistKey(value);
    if (!remoteId) return null;
    const linked = store.findPlaylistByRemoteId(remoteId);
    if (linked) return { playlist: linked, created: false };
    if (!canPushWrite()) {
      throw new music.MusicWriteError('Sign in to YouTube Music to edit this playlist', {
        code: 'auth',
        status: 401,
      });
    }
    let pending = pendingMirrorCreates.get(remoteId);
    if (!pending) {
      pending = (async () => {
        const page = await music.pullPlaylist(remoteId);
        if (!(page?.remoteOwned || page?.owned)) {
          throw new music.MusicWriteError('You can only edit playlists you own.', {
            code: 'invalid',
            status: 400,
          });
        }
        // A concurrent write (or a pull that landed while this one loaded) may
        // have created the mirror already.
        const existing = store.findPlaylistByRemoteId(remoteId);
        if (existing) return { playlist: existing, created: false, baseIds: null };
        const baseTracks = Array.isArray(page.tracks) ? page.tracks : [];
        const playlist = store.createPlaylist(page.title || 'Playlist', page.description || '', {
          thumb: page.thumb || '',
          tracks: baseTracks,
          syncMode: 'remote',
          origin: 'youtube',
          remotePlaylistId: remoteId,
          remoteOwned: true,
          remoteSaved: true,
          remoteAccountId: currentAccountId(),
          syncedTrackIds: baseTracks.map((track) => track.id),
        });
        return { playlist, created: true, baseIds: new Set(baseTracks.map((track) => track.id)) };
      })();
      pendingMirrorCreates.set(remoteId, pending);
      pending
        .catch(() => {})
        .finally(() => {
          if (pendingMirrorCreates.get(remoteId) === pending) pendingMirrorCreates.delete(remoteId);
        });
    }
    return pending;
  }

  // Smart remove: a downloaded track can leave a playlist without deleting its
  // file when another playlist (or another download context) still references
  // it. The renderer uses this read-only check to choose between keeping the
  // file and deleting it with the track; there is no prompt. Downloads are keyed
  // by video id, so one entry can serve every playlist with the same track.
  function trackRemovalInfo({ playlistId = '', remotePlaylistId = '', trackId = '' } = {}) {
    const id = String(trackId || '');
    const localId = String(playlistId || '');
    const remoteId = normalizeRemotePlaylistId(remotePlaylistId);
    const entry = downloads.list().find((item) => item.id === id) || null;
    const downloaded = Boolean(entry && downloads.localPath(id));
    // Ignore the playlist being edited. A remote page and its local mirror are
    // the same playlist, so compare both ids when they are available.
    const otherPlaylist = store.data.playlists.some((playlist) => {
      if (localId && playlist.id === localId) return false;
      if (
        remoteId &&
        normalizeRemotePlaylistId(playlist.remotePlaylistId) === remoteId
      ) {
        return false;
      }
      return (
        Array.isArray(playlist.tracks) &&
        playlist.tracks.some((track) => track?.id === id)
      );
    });
    const standalone = Boolean(entry && !entry.playlistId && !entry.batchId);
    const linkedElsewhere = Boolean(
      entry &&
        ((entry.playlistId && entry.playlistId !== localId) ||
          (entry.batchId && entry.batchId !== localId))
    );
    return {
      trackId: id,
      downloaded,
      status: entry?.status || '',
      // A standalone entry is the file itself, not a second use, so removing it
      // deletes the file. Only another playlist or another download context
      // (for example an album batch) keeps the file silently.
      isShared: Boolean(downloaded && (otherPlaylist || linkedElsewhere)),
      otherPlaylist,
      standalone,
      linkedElsewhere,
    };
  }

  // Deleting a playlist from YouTube also removes the downloads it queued.
  // Downloads are keyed by video id, so an entry linked to another playlist (or
  // downloaded on its own) is never touched.
  function removePlaylistDownloads(playlistId) {
    const id = String(playlistId || '');
    if (!id) return 0;
    let removed = 0;
    for (const entry of [...downloads.list()]) {
      if (entry.playlistId !== id && entry.batchId !== id) continue;
      // A file shared with another download entry stays; only the record is
      // dropped. Downloads are normally one entry per video id, but keeping
      // this check makes a manual/legacy duplicate safe.
      const sharedFile = Boolean(
        entry.file && downloads.list().some((other) => other !== entry && other.file === entry.file)
      );
      if (sharedFile) {
        store.removeDownload(entry.id);
        removed += 1;
        continue;
      }
      if (downloads.remove(entry.id)) removed += 1;
    }
    return removed;
  }

  syncMusicAuth();

  const prefetchJobs = new Map();

  // A skip that lands right after a cached transition leaves no time for a
  // cold yt-dlp resolve. Warm the URLs of the next few queue tracks so the
  // byte prefetch can start immediately when they become next. Warming only
  // resolves URLs; it never downloads audio and never writes to the cache.
  const warmQueue = [];
  const warmActive = new Set();
  let warmRunning = 0;

  function pumpWarmQueue() {
    while (warmRunning < MAX_WARM_RESOLVES && warmQueue.length) {
      const job = warmQueue.shift();
      if (warmActive.has(job.key)) continue;
      warmActive.add(job.key);
      warmRunning += 1;
      ytdlp
        .resolveStream(job.id, job.quality, false, {
          useCookies: ytdlp.authCookiesEnabled(store.data.settings),
        })
        .catch(() => {})
        .finally(() => {
          warmRunning -= 1;
          warmActive.delete(job.key);
          pumpWarmQueue();
        });
    }
  }

  function queueWarm(id, quality) {
    const key = `${id}:${quality}`;
    if (warmActive.has(key) || warmQueue.some((job) => job.key === key)) return;
    warmQueue.push({ id, quality, key });
    pumpWarmQueue();
  }

  function settlePrefetchJob(job, hub) {
    if (job.hubSettled) return;
    job.hubSettled = true;
    job.resolveHub(hub);
  }

  // Wait for the prefetch to produce its byte stream, not just for a short
  // grace period. A cold yt-dlp resolve can take seconds; falling back early
  // would start a second body download for the same track. The job's done
  // promise ends the wait when the prefetch fails or cannot cache.
  function waitForPrefetchHub(job) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), PREFETCH_ATTACH_WAIT_MS);
      timer.unref?.();
    });
    return Promise.race([job.hubReady, job.done.then(() => null), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function makePrefetchJob(id, quality) {
    let resolveHub = () => {};
    let resolveDone = () => {};
    const job = {
      id,
      quality,
      key: `${id}:${quality}`,
      hub: null,
      hubSettled: false,
      cancelled: false,
      source: null,
      writer: null,
      waiters: 0,
      hubReady: new Promise((resolve) => {
        resolveHub = resolve;
      }),
      done: new Promise((resolve) => {
        resolveDone = resolve;
      }),
      resolveHub,
      resolveDone,
      cancel() {
        if (job.cancelled) return;
        job.cancelled = true;
        if (prefetchJobs.get(job.key) === job) prefetchJobs.delete(job.key);
        try {
          job.source?.destroy(new Error('Prefetch cancelled'));
        } catch {
          // Already closed.
        }
        if (job.writer) audioCache.abort(job.writer).catch(() => {});
        if (job.hub) failPrefetchHub(job.hub, new Error('Prefetch cancelled'));
        settlePrefetchJob(job, null);
        job.resolveDone();
      },
    };
    return job;
  }

  function makePrefetchHub(job, writer, size, type) {
    return {
      key: job.key,
      id: job.id,
      quality: job.quality,
      size,
      type,
      writer,
      chunks: [],
      bufferedBytes: 0,
      replayable: true,
      ended: false,
      error: null,
      subscribers: new Set(),
    };
  }

  function failPrefetchHub(hub, error) {
    if (hub.error) return;
    hub.error = error;
    hub.ended = true;
    for (const sub of [...hub.subscribers]) {
      hub.subscribers.delete(sub);
      try {
        sub.stream.destroy(error);
      } catch {
        // Already closed.
      }
    }
  }

  function endPrefetchHub(hub) {
    if (hub.ended) return;
    hub.ended = true;
    for (const sub of [...hub.subscribers]) {
      hub.subscribers.delete(sub);
      try {
        sub.stream.end();
      } catch {
        // Already closed.
      }
    }
  }

  function pushPrefetchChunk(hub, chunk) {
    if (hub.ended || hub.error) return;
    if (hub.replayable) {
      if (hub.bufferedBytes + chunk.length <= MAX_PREFETCH_REPLAY_BYTES) {
        hub.chunks.push(chunk);
        hub.bufferedBytes += chunk.length;
      } else {
        // A very fast connection can outrun the skip window. Stop holding
        // bytes rather than let one prefetch grow the main process without
        // bound; a late attach falls back to the normal range download.
        hub.replayable = false;
        hub.chunks.length = 0;
        hub.bufferedBytes = 0;
      }
    }
    for (const sub of [...hub.subscribers]) {
      if (sub.stream.destroyed) {
        hub.subscribers.delete(sub);
        continue;
      }
      if (sub.remaining <= 0) {
        hub.subscribers.delete(sub);
        sub.stream.end();
        continue;
      }
      const piece = chunk.length > sub.remaining ? chunk.subarray(0, sub.remaining) : chunk;
      sub.remaining -= piece.length;
      sub.stream.write(piece);
      if (sub.remaining <= 0) {
        hub.subscribers.delete(sub);
        sub.stream.end();
      }
    }
  }

  function attachPrefetch(req, res, job, range) {
    const hub = job.hub;
    if (!hub || hub.error || !hub.replayable) return false;
    const total = hub.size;
    let start = 0;
    let end = total - 1;
    if (range) {
      const parsed = parseRangeHeader(range, total);
      if (parsed.invalid) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`);
        res.end();
        return true;
      }
      start = parsed.start;
      end = parsed.end;
    }
    if (start !== 0) return false;
    if (hub.ended && hub.bufferedBytes < end - start + 1) return false;

    res.status(range ? 206 : 200);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', hub.type || 'audio/mp4');
    res.setHeader('Content-Length', end - start + 1);
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('X-Audio-Cache', 'miss');
    res.setHeader('Cache-Control', 'no-store');

    const subStream = new PassThrough();
    const sub = { stream: subStream, remaining: end - start + 1 };
    const cleanup = () => {
      hub.subscribers.delete(sub);
      try {
        subStream.destroy();
      } catch {
        // Already closed.
      }
    };
    res.on('close', cleanup);
    subStream.on('error', () => {
      try {
        res.destroy();
      } catch {
        // Already closed.
      }
    });

    for (const chunk of hub.chunks) {
      if (sub.remaining <= 0) break;
      const piece = chunk.length > sub.remaining ? chunk.subarray(0, sub.remaining) : chunk;
      sub.remaining -= piece.length;
      subStream.write(piece);
    }
    if (sub.remaining <= 0) {
      subStream.end();
    } else if (hub.ended) {
      subStream.destroy(new Error('Prefetch ended before the requested range'));
    } else {
      hub.subscribers.add(sub);
    }
    subStream.pipe(res);
    return true;
  }

  // Every upstream chunk passes through the idle watchdog so a stalled
  // googlevideo body fails the prefetch job instead of waiting forever.
  async function pumpPrefetch(job, upstream, hub) {
    const source = guardBodyStream(upstream.body);
    job.source = source;
    const tap = new Transform({
      transform(chunk, _encoding, callback) {
        pushPrefetchChunk(hub, chunk);
        callback(null, chunk);
      },
    });
    source.once('end', () => endPrefetchHub(hub));
    try {
      await pipeline(source, tap, job.writer.stream);
      await audioCache.commit(job.writer);
    } catch (error) {
      await audioCache.abort(job.writer).catch(() => {});
      failPrefetchHub(hub, error);
      throw error;
    } finally {
      job.source = null;
    }
  }

  async function prefetchTrack(job) {
    const { id, quality } = job;
    try {
      let upstream = null;
      for (let round = 0; round < 2 && !upstream; round += 1) {
        if (job.cancelled) return;
        let url = '';
        try {
          url = await ytdlp.resolveStream(id, quality, round > 0, {
            useCookies: ytdlp.authCookiesEnabled(store.data.settings),
          });
        } catch {
          ytdlp.invalidateStream(id);
          continue;
        }
        for (let attempt = 0; attempt < STREAM_RETRY_DELAYS.length && !upstream; attempt += 1) {
          if (job.cancelled) return;
          if (STREAM_RETRY_DELAYS[attempt]) await sleep(STREAM_RETRY_DELAYS[attempt]);
          try {
            const response = await fetchUpstream(url, 'bytes=0-');
            if (isRetryableStreamStatus(response.status)) {
              await response.body?.cancel().catch(() => {});
              continue;
            }
            upstream = response;
          } catch {
            // The next attempt reuses the same URL.
          }
        }
        if (!upstream) ytdlp.invalidateStream(id);
      }
      if (!upstream) return;
      if (job.cancelled) {
        await upstream.body?.cancel().catch(() => {});
        return;
      }
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        return;
      }
      const length = fullFileLength(upstream);
      const type = upstream.headers.get('content-type') || 'audio/mp4';
      if (!length || !upstream.body) {
        await upstream.body?.cancel().catch(() => {});
        return;
      }
      const writer = await audioCache.beginWrite(id, quality, type, length);
      if (!writer) {
        await upstream.body?.cancel().catch(() => {});
        return;
      }
      if (job.cancelled) {
        audioCache.abort(writer).catch(() => {});
        await upstream.body?.cancel().catch(() => {});
        return;
      }
      const hub = makePrefetchHub(job, writer, length, type);
      job.writer = writer;
      job.hub = hub;
      settlePrefetchJob(job, hub);
      await pumpPrefetch(job, upstream, hub);
    } catch {
      // Prefetch is best-effort; normal playback resolves the stream itself.
    } finally {
      if (!job.hub) settlePrefetchJob(job, null);
      if (job.hub) {
        job.hub.chunks.length = 0;
        job.hub.bufferedBytes = 0;
      }
      if (prefetchJobs.get(job.key) === job) prefetchJobs.delete(job.key);
      job.resolveDone();
    }
  }

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, version: appVersion(), ytdlp: ytdlp.toolPath() });
  });

  app.get('/api/account', (req, res) => {
    res.json({
      ...account.getAccountInfo(),
      useLoginForBrowse: store.data.settings.useLoginForBrowse !== false,
      encryption: account.encryptionStatus(),
    });
  });

  app.get(
    '/api/account/playlists',
    route(async (req, res) => {
      const session = account.loadSession();
      if (!session) {
        clearAccountPlaylistCache();
        return res.status(401).json({ error: 'Sign in to YouTube Music first' });
      }
      if (req.query.cached === 'true' || req.query.cached === '1') {
        const disk = readAccountPlaylistsCache();
        const sameAccount =
          disk &&
          String(disk.accountEmail || '').toLowerCase() ===
            String(session.accountEmail || '').toLowerCase();
        const playlists = sameAccount ? cachedPlaylistCards(disk.playlists) : [];
        return res.json({
          playlists,
          empty: playlists.length === 0,
          cached: true,
          lastUpdated: sameAccount ? disk.lastUpdated || '' : '',
        });
      }
      const key = `${session.accountEmail}:${session.savedAt}`;
      const force = req.query.force === 'true' || req.query.force === '1';
      try {
        // A manual Library refresh must see playlists created after the memo
        // entry. Bypass this key only; other accounts keep their cache.
        if (force) accountPlaylistCache.delete(key);
        const data = await accountPlaylistCache(key, async () => {
          const yt = await music.createClient(session);
          return music.safeGetLibrary(yt);
        });
        writeAccountPlaylistsCache(session.accountEmail, data?.playlists || []);
        res.json(data);
      } catch (error) {
        if (isAuthFailure(error)) {
          expireAccount();
          return res.status(401).json({ error: 'Your YouTube Music session has expired. Sign in again.' });
        }
        throw error;
      }
    })
  );

  app.get(
    '/api/account/history',
    route(async (req, res) => {
      const session = account.loadSession();
      if (!session) return res.status(401).json({ error: 'Sign in to YouTube Music first' });
      const key = `${session.accountEmail}:${session.savedAt}`;
      try {
        const data = await accountHistoryCache(key, async () => {
          const yt = await music.createClient(session);
          return music.safeGetHistory(yt);
        });
        res.json(data);
      } catch (error) {
        if (isAuthFailure(error)) {
          expireAccount();
          return res.status(401).json({ error: 'Your YouTube Music session has expired. Sign in again.' });
        }
        throw error;
      }
    })
  );

  app.get(
    '/api/account/liked',
    route(async (req, res) => {
      const session = account.loadSession();
      if (!session) return res.status(401).json({ error: 'Sign in to YouTube Music first' });
      const key = `${session.accountEmail}:${session.savedAt}`;
      try {
        const data = await accountLikedCache(key, async () => {
          const yt = await music.createClient(session);
          return music.safeGetLikedSongs(yt);
        });
        res.json(data);
      } catch (error) {
        if (isAuthFailure(error)) {
          expireAccount();
          return res.status(401).json({ error: 'Your YouTube Music session has expired. Sign in again.' });
        }
        throw error;
      }
    })
  );

  app.get(
    '/api/account/library',
    route(async (req, res) => {
      const type = String(req.query.type || 'playlists').toLowerCase();
      if (!music.ACCOUNT_LIBRARY_TYPES.has(type)) {
        return res.status(400).json({ error: 'Unknown library type' });
      }
      const session = account.loadSession();
      if (!session) return res.status(401).json({ error: 'Sign in to YouTube Music first' });
      const key = `${session.accountEmail}:${session.savedAt}:${type}`;
      const force = req.query.force === 'true' || req.query.force === '1';
      try {
        if (force) {
          accountLibraryCache.delete(key);
          // The Library Playlists tab and the sidebar read two different
          // routes. Refreshing the tab must not leave the sidebar memo stale.
          if (type === 'playlists') {
            accountPlaylistCache.delete(`${session.accountEmail}:${session.savedAt}`);
          }
        }
        const data = await accountLibraryCache(key, async () => {
          const yt = await music.createClient(session);
          return music.safeGetAccountLibrary(yt, type);
        });
        res.json(data);
      } catch (error) {
        if (isAuthFailure(error)) {
          expireAccount();
          return res.status(401).json({ error: 'Your YouTube Music session has expired. Sign in again.' });
        }
        throw error;
      }
    })
  );

  app.get(
    '/api/home',
    route(async (req, res) => {
      const now = new Date();
      const day = quickpicks.dayKey(now);
      const songsOnly = store.data.settings.songsOnly === true;
      const history = Array.isArray(store.data.history) ? store.data.history : [];
      const seeds = quickpicks.selectRadioSeeds(history, day, quickpicks.RADIO_SEED_LIMIT, {
        now,
        songsOnly,
      });
      const [base, radioResults] = await Promise.all([
        homeCache(`${browseKey('home')}:${day}`, () => music.home([])),
        Promise.all(
          seeds.map(async (seed) => {
            try {
              const tracks = await quickPickRadioCache(`${day}:${seed.id}`, () => music.radio(seed.id));
              return { seed, tracks: Array.isArray(tracks) ? tracks : [] };
            } catch (error) {
              logError('[home] Quick picks radio unavailable:', error?.message || error);
              return { seed, tracks: [] };
            }
          })
        ),
      ]);
      const quick = quickpicks.buildDailyQuickPicks({
        day,
        history,
        home: base,
        radioResults,
        songsOnly,
        now,
      });
      const home = songsOnly ? hideVideoItems(base) : base;
      // History is newest-first. Keep the latest play of each song (so a replay
      // moves that song back to the left) and never repeat a song in Jump back in.
      const seenJumpBackIds = new Set();
      const jumpBack = history
        .filter((track) => isVideoId(track?.id) && (!songsOnly || track.type !== 'video'))
        .filter((track) => {
          if (seenJumpBackIds.has(track.id)) return false;
          seenJumpBackIds.add(track.id);
          return true;
        })
        .slice(0, 10)
        .map((track) => ({
          ...track,
          type: 'song',
          subtitle: track.artist,
        }));
      res.json({
        ...home,
        greeting: music.greetingForHour(now),
        quickPicks: quick.picks,
        quickPicksDay: quick.day,
        quickPicksPersonalized: quick.personalized,
        jumpBack,
      });
    })
  );

  app.get(
    '/api/moods',
    route(async (req, res) => {
      const data = await pageCache(browseKey('moods'), () => music.moodCategories());
      res.json(data);
    })
  );

  app.get(
    '/api/mood',
    route(async (req, res) => {
      const params = String(req.query.params || '').trim();
      if (!params) return res.status(400).json({ error: 'Missing mood category' });
      const data = await pageCache(browseKey(`mood:${params}`), () => music.mood(params));
      res.json(store.data.settings.songsOnly === true ? hideVideoShelves(data) : data);
    })
  );

  app.get(
    '/api/charts',
    route(async (req, res) => {
      const country = String(req.query.country || '').trim().toUpperCase();
      const data = await pageCache(browseKey(`charts:${country || 'local'}`), () =>
        music.charts(country)
      );
      res.json(store.data.settings.songsOnly === true ? hideVideoShelves(data) : data);
    })
  );

  app.get(
    '/api/search',
    route(async (req, res) => {
      const query = String(req.query.q || '').trim();
      if (!query) return res.json({ query: '', top: null, songs: [], albums: [], artists: [], playlists: [], videos: [], all: [] });
      const songsOnly = store.data.settings.songsOnly === true;
      const cacheKey = `${browseKey(query.toLowerCase())}${songsOnly ? ':songs' : ''}`;
      const data = await searchCache(cacheKey, () => music.search(query, { songsOnly }));
      // A degraded merge (general search failed) can still be missing the rows
      // that only the general request returns. Never let it stick in the memo:
      // the next search retries and can succeed after signing in again.
      if (data && data.__degraded) searchCache.delete(cacheKey);
      res.json(data);
    })
  );

  app.get(
    '/api/suggestions',
    route(async (req, res) => {
      const query = String(req.query.q || '').trim();
      res.json(await music.suggestions(query));
    })
  );

  app.get(
    '/api/album/:id',
    route(async (req, res) => {
      const data = await pageCache(browseKey(`album:${req.params.id}`), () => music.album(req.params.id));
      res.json(data);
    })
  );

  app.get(
    '/api/release/:id/tracks',
    route(async (req, res) => {
      const data = await releaseTracksCache(req.params.id, () => music.releaseTracks(req.params.id));
      res.json(data);
    })
  );

  app.get(
    '/api/playlist/:id',
    route(async (req, res) => {
      const data = await pageCache(browseKey(`playlist:${req.params.id}`), () => music.playlist(req.params.id));
      // `remoteOwned` is the renderer-facing ownership flag. Keep the older
      // `owned` field for callers that still read it.
      if (data) data.remoteOwned = Boolean(data.remoteOwned || data.owned);
      res.json(data);
    })
  );

  app.get(
    '/api/artist/:id',
    route(async (req, res) => {
      const data = await pageCache(browseKey(`artist:${req.params.id}`), () => music.artist(req.params.id));
      res.json(data);
    })
  );

  // Release lists span the artist page plus each "See all" page and its
  // continuations. The 30-minute memo holds the page state so `retry=failed`
  // can refetch only the pages that failed and replace the cached result.
  app.get(
    '/api/artist/:id/releases',
    route(async (req, res) => {
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ error: 'Invalid artist id' });
      const key = id;
      const retryFailed = String(req.query.retry || '').toLowerCase() === 'failed';
      let entry = await artistReleasesCache(key, async () => {
        const data = await music.artistReleases(id);
        return { data, state: data?.__state || null };
      });
      if (
        retryFailed &&
        entry &&
        Array.isArray(entry.data?.failedPages) &&
        entry.data.failedPages.length
      ) {
        const data = await music.artistReleases(id, { retry: 'failed', state: entry.state });
        entry = artistReleasesCache.set(key, { data, state: data?.__state || null });
      }
      res.json(entry.data);
    })
  );

  app.get(
    '/api/radio/:id',
    route(async (req, res) => {
      const data = await radioCache(req.params.id, () => music.radio(req.params.id));
      res.json(data);
    })
  );

  app.get(
    '/api/lyrics',
    route(async (req, res) => {
      const id = String(req.query.id || '');
      const key = [
        id,
        req.query.title,
        req.query.artist,
        req.query.album,
        Math.round(Number(req.query.duration) || 0),
      ].join('|');
      const data = await lyricsCache(key, () =>
        lyrics.getLyrics({
          id,
          title: req.query.title,
          artist: req.query.artist,
          album: req.query.album,
          duration: Number(req.query.duration) || 0,
        })
      );
      res.json(data);
    })
  );

  app.get('/api/track/:id',
    route(async (req, res) => {
      const data = await trackCache(req.params.id, () => music.trackMeta(req.params.id));
      res.json(data);
    })
  );

  app.get(
    '/api/image',
    route(async (req, res) => {
      const url = String(req.query.url || '');
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        res.status(400).json({ error: 'Invalid image URL' });
        return;
      }
      if (parsed.protocol !== 'https:' || !isAllowedImageUrl(parsed.href)) {
        res.status(400).json({ error: 'Image host not allowed' });
        return;
      }
      const image = await imageCache.resolve(parsed.href);
      if (!image) {
        res.status(502).json({ error: 'Image unavailable' });
        return;
      }
      res.setHeader('Content-Type', image.type || 'image/jpeg');
      res.setHeader('Content-Length', image.size);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Image-Cache', image.cached ? 'hit' : 'miss');
      if (image.file) {
        const stream = fs.createReadStream(image.file);
        stream.on('error', () => res.destroy());
        req.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }
      res.end(image.buffer);
    })
  );

  app.get('/api/cover/:id', (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
      res.status(404).json({ error: 'Cover not found' });
      return;
    }
    const file = coverDir ? covers.findCover(coverDir, id) : null;
    if (!file) {
      res.status(404).json({ error: 'Cover not found' });
      return;
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      res.status(404).json({ error: 'Cover not found' });
      return;
    }
    res.setHeader('Content-Type', contentTypeFor(file));
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  });

  app.get(
    '/api/cache',
    route(async (req, res) => {
      res.json({
        image: await imageCache.stats(),
        audio: await audioCache.stats(),
        covers: await covers.stats(coverDir),
      });
    })
  );

  app.delete(
    '/api/cache',
    route(async (req, res) => {
      res.json({
        image: await imageCache.clear(),
        audio: await audioCache.stats(),
        covers: await covers.stats(coverDir),
      });
    })
  );

  app.delete(
    '/api/cache/audio',
    route(async (req, res) => {
      res.json({ audio: await audioCache.clear() });
    })
  );

  app.post(
    '/api/cache/audio/prefetch',
    route(async (req, res) => {
      const id = String(req.body?.id || '');
      if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
        res.status(400).json({ error: 'Invalid video id' });
        return;
      }
      const requested = String(req.body?.quality || '');
      const quality = ['high', 'normal', 'saver'].includes(requested)
        ? requested
        : store.data.settings.quality || 'high';
      if (!audioCache.enabled) {
        res.json({ queued: false, skipped: 'disabled' });
        return;
      }
      if (downloads.localPath(id)) {
        res.json({ queued: false, skipped: 'downloaded' });
        return;
      }
      if (await audioCache.has(id, quality)) {
        res.json({ queued: false, cached: true });
        return;
      }
      if (audioCache.isWriting(id, quality)) {
        res.json({ queued: false, writing: true });
        return;
      }
      const key = `${id}:${quality}`;
      if (prefetchJobs.has(key)) {
        res.json({ queued: false, active: true });
        return;
      }
      const job = makePrefetchJob(id, quality);
      prefetchJobs.set(key, job);
      prefetchTrack(job).catch(() => {});
      res.json({ queued: true, id, quality });
    })
  );

  app.post(
    '/api/cache/audio/warm',
    route(async (req, res) => {
      if (!audioCache.enabled) {
        res.json({ warming: 0, skipped: 'disabled' });
        return;
      }
      const requested = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const requestedQuality = String(req.body?.quality || '');
      const quality = ['high', 'normal', 'saver'].includes(requestedQuality)
        ? requestedQuality
        : store.data.settings.quality || 'high';
      const candidates = [...new Set(requested.map((value) => String(value || '')))]
        .filter((id) => /^[a-zA-Z0-9_-]{11}$/.test(id))
        .slice(0, 4);
      const ids = [];
      for (const id of candidates) {
        if (downloads.localPath(id)) continue;
        if (await audioCache.has(id, quality)) continue;
        ids.push(id);
      }
      for (const id of ids) queueWarm(id, quality);
      res.json({ warming: ids.length });
    })
  );

  app.post(
    '/api/cache/audio/prefetch/cancel',
    route(async (req, res) => {
      const keepIds = new Set(
        [req.body?.keepId, ...(Array.isArray(req.body?.keepIds) ? req.body.keepIds : [])]
          .map((value) => String(value || ''))
          .filter(Boolean)
      );
      let cancelled = 0;
      for (const job of [...prefetchJobs.values()]) {
        if (keepIds.has(job.id)) continue;
        if (job.waiters > 0) continue;
        if (job.hub && job.hub.subscribers.size) continue;
        job.cancel();
        cancelled += 1;
      }
      res.json({ cancelled });
    })
  );

  app.get(
    '/api/stream/:id',
    route(async (req, res) => {
      const id = String(req.params.id || '');
      if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
        res.status(400).json({ error: 'Invalid video id' });
        return;
      }
      // Prefetch and warm already accept an explicit quality; the stream route
      // must honor the same values so a caller can ask for a specific stream
      // instead of silently getting the global setting.
      const requestedQuality = String(req.query.quality || '');
      const quality = ['high', 'normal', 'saver'].includes(requestedQuality)
        ? requestedQuality
        : store.data.settings.quality || 'high';
      const range = req.headers.range;
      const cached = await audioCache.acquire(id, quality);
      if (cached) {
        streamFailures.delete(id);
        serveFile(req, res, cached.file, {
          type: cached.type,
          headers: { 'X-Audio-Cache': 'hit' },
          onClose: () => audioCache.unpin(cached.key),
        });
        return;
      }
      if (canAttachToPrefetch(range)) {
        const job = prefetchJobs.get(`${id}:${quality}`);
        if (job) {
          job.waiters += 1;
          let attached = false;
          try {
            await waitForPrefetchHub(job);
            if (job.hub && !job.cancelled && !req.destroyed && !res.destroyed) {
              attached = attachPrefetch(req, res, job, range);
            }
          } finally {
            job.waiters = Math.max(0, job.waiters - 1);
          }
          if (attached) return;
          if (req.destroyed || res.destroyed || res.writableEnded) return;
          // The prefetch can finish and commit during the wait. Re-check the
          // completed cache before falling back to a normal download.
          const late = await audioCache.acquire(id, quality);
          if (late) {
            streamFailures.delete(id);
            serveFile(req, res, late.file, {
              type: late.type,
              headers: { 'X-Audio-Cache': 'hit' },
              onClose: () => audioCache.unpin(late.key),
            });
            return;
          }
        }
      }
      let upstream = null;
      let lastError = null;
      let resolvedUrl = null;
      let attempts = 0;
      let resolves = 0;
      const useCookies = ytdlp.authCookiesEnabled(store.data.settings);

      for (let round = 0; round < STREAM_RESOLVE_ROUNDS && !upstream; round += 1) {
        try {
          resolves += 1;
          resolvedUrl = await ytdlp.resolveStream(id, quality, round > 0, { useCookies });
        } catch (error) {
          lastError = streamError(error.message, { code: error.code || 'RESOLVE_FAILED' });
          ytdlp.invalidateStream(id);
          continue;
        }

        const host = (() => {
          try {
            return new URL(resolvedUrl).host;
          } catch {
            return '';
          }
        })();

        for (let attempt = 0; attempt < STREAM_RETRY_DELAYS.length && !upstream; attempt += 1) {
          if (STREAM_RETRY_DELAYS[attempt]) await sleep(STREAM_RETRY_DELAYS[attempt]);
          attempts += 1;
          try {
            const response = await fetchUpstream(resolvedUrl, range);
            if (isRetryableStreamStatus(response.status)) {
              lastError = streamError(`Upstream error ${response.status}`, {
                code: `UPSTREAM_${response.status}`,
                status: response.status,
                host,
              });
              try {
                await response.body?.cancel();
              } catch {
                // The failed body is already closed.
              }
              continue;
            }
            upstream = response;
            break;
          } catch (error) {
            lastError = streamError(error.name === 'AbortError' ? 'Upstream request timed out' : error.message, {
              code: error.code || (error.name === 'AbortError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_FETCH_FAILED'),
              host,
            });
          }
        }

        if (!upstream) {
          ytdlp.invalidateStream(id);
          await sleep(250);
        }
      }

      if (!upstream) {
        const code =
          lastError?.code || (lastError?.status ? `UPSTREAM_${lastError.status}` : 'STREAM_UNAVAILABLE');
        let message = lastError?.message || 'Stream unavailable';
        if (code === 'AGE_RESTRICTED') {
          if (!account.isLoggedIn()) {
            message =
              'This track is age-restricted (18+). Sign in to YouTube Music and turn on “Allow age-restricted content (18+)” in Settings → Playback.';
          } else if (store.data.settings.allowAgeRestricted === false) {
            message =
              'This track is age-restricted (18+). Turn on “Allow age-restricted content (18+)” in Settings → Playback to play it.';
          } else {
            message =
              'YouTube blocked this age-restricted track. Check your sign-in or try again later.';
          }
        } else if (code === 'AUTH_REQUIRED') {
          message = account.isLoggedIn()
            ? 'Playback failed. Your YouTube session might be expired, or YouTube is blocking the request.'
            : 'This track requires a YouTube sign-in. Sign in to YouTube Music to play it.';
        }
        const failure = {
          ok: false,
          id,
          code,
          message,
          upstreamStatus: lastError?.status ?? null,
          upstreamHost: lastError?.host || '',
          quality,
          range: range || '',
          attempts,
          resolves,
          at: new Date().toISOString(),
        };
        rememberStreamFailure(id, failure);
        logError(
          `[stream] ${id} failed after ${attempts} attempts / ${resolves} resolves: ${failure.message}`
        );
        res.status(502).json(failure);
        return;
      }

      streamFailures.delete(id);
      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status).json({ error: `Upstream error ${upstream.status}` });
        return;
      }
      res.status(upstream.status === 206 ? 206 : 200);
      const contentLength = fullFileLength(upstream);
      const contentType = upstream.headers.get('content-type') || 'audio/mp4';
      let writer = null;
      if (req.method === 'GET' && isFullFileRequest(range) && contentLength > 0) {
        writer = await audioCache.beginWrite(id, quality, contentType, contentLength);
      }
      res.setHeader('X-Audio-Cache', !audioCache.enabled ? 'bypass' : writer ? 'stored' : 'miss');
      const headers = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
      for (const header of headers) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.setHeader('Cache-Control', 'no-store');
      if (!upstream.body) {
        audioCache.abort(writer);
        res.end();
        return;
      }
      const stream = guardBodyStream(upstream.body);
      if (writer) {
        stream.pipe(writer.stream);
        writer.stream.on('finish', () => {
          audioCache.commit(writer).catch(() => {});
        });
      }
      stream.on('error', () => {
        audioCache.abort(writer);
        try {
          res.destroy();
        } catch {
          // Already closed.
        }
      });
      res.on('close', () => {
        if (res.writableFinished) return;
        // A seek or skip only ends the client response. Keep filling the
        // cache from the same upstream body instead of downloading twice.
        if (writer && !writer.done) {
          try {
            stream.unpipe(res);
          } catch {
            // Already unplugged.
          }
          return;
        }
        try {
          stream.destroy();
        } catch {
          // Already closed.
        }
        audioCache.abort(writer);
      });
      stream.pipe(res);
    })
  );

  app.get('/api/stream-status/:id', (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      res.status(400).json({ error: 'Invalid video id' });
      return;
    }
    const failure = streamFailures.get(id);
    res.setHeader('Cache-Control', 'no-store');
    res.json(failure || { ok: true, id });
  });

  async function fetchUpstream(url, range) {
    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      // A rotated VPN/proxy or a dead pooled socket leaves the old connection
      // bound to the previous egress IP, which makes googlevideo return 403.
      Connection: 'close',
    };
    if (range) headers.Range = range;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { headers, redirect: 'follow', signal: controller.signal });
      clearTimeout(timer);
      return response;
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  }

  app.get('/api/local/:id', (req, res) => {
    const file = downloads.localPath(req.params.id);
    if (!file) {
      res.status(404).json({ error: 'Not downloaded' });
      return;
    }
    serveFile(req, res, file);
  });

  app.get('/api/library', (req, res) => {
    res.json({
      ...store.data,
      account: account.getAccountInfo(),
      downloads: downloads.list(),
    });
  });

  app.post(
    '/api/like',
    route(async (req, res) => {
      const track = req.body?.track;
      if (!isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
      const beforeIndex = store.data.liked.findIndex((entry) => entry.id === track.id);
      const beforeEntry = beforeIndex >= 0 ? store.data.liked[beforeIndex] : null;
      const epoch = accountEpoch;
      const before = beforeEntry !== null;
      const desired = typeof req.body?.liked === 'boolean' ? req.body.liked : !before;
      store.setLiked(track, desired);
      if (desired === before) {
        return res.json({ liked: desired, pushed: false, localOnly: true });
      }
      if (!canPushWrite()) {
        return res.json({ liked: desired, pushed: false, localOnly: true });
      }
      try {
        await music.likeSong(track.id, desired);
        res.json({ liked: desired, pushed: true, localOnly: false });
      } catch (error) {
        // Undo only this like. A whole-array snapshot would drop a different
        // like that landed while YouTube was handling this one.
        rollbackWrite(epoch, () => {
          if (desired) {
            store.data.liked = store.data.liked.filter((entry) => entry.id !== track.id);
          } else if (beforeEntry && !store.isLiked(track.id)) {
            const index = Math.min(Math.max(0, beforeIndex), store.data.liked.length);
            store.data.liked.splice(index, 0, beforeEntry);
          }
        });
        writeFailure(error, res);
      }
    })
  );

  // Source is decided on the server from the same checks /api/local and the
  // audio cache use. A stream that becomes fully cached during playback, or a
  // partial stream, is honestly counted as on_this_pc: the complete file did
  // not exist when the play started.
  async function detectHistorySource(id) {
    try {
      if (downloads.localPath(id)) return 'offline_downloads';
      const quality = store.data.settings.quality || 'high';
      if (await audioCache.has(id, quality)) return 'cached_streams';
    } catch {
      return 'on_this_pc';
    }
    return 'on_this_pc';
  }

  app.post(
    '/api/history',
    route(async (req, res) => {
      const track = req.body?.track;
      if (!isVideoId(track?.id)) {
        res.status(400).json({ error: 'Invalid track' });
        return;
      }
      const source = await detectHistorySource(track.id);
      const entry = store.addHistory(track, { entryId: req.body?.entryId, source });
      if (req.body?.seconds) store.addSeconds(Number(req.body.seconds));
      res.json({
        ok: true,
        entryId: entry.entryId,
        playedAt: entry.playedAt,
        source: entry.source,
        metadata: sanitizeTrackMetadata(entry),
      });
    })
  );

  app.patch('/api/history/:entryId', (req, res) => {
    const entryId = String(req.params.entryId || '');
    if (!HISTORY_ENTRY_ID.test(entryId)) {
      res.status(404).json({ error: 'History entry not found' });
      return;
    }
    const existing = store.data.history.find((entry) => entry.entryId === entryId);
    if (!existing) {
      res.status(404).json({ error: 'History entry not found' });
      return;
    }
    const listenedSeconds = normalizeListenedSeconds(req.body?.listenedSeconds);
    if (listenedSeconds === null) {
      res.status(400).json({ error: 'Invalid listenedSeconds' });
      return;
    }
    const entry = store.updateHistoryEntry(entryId, { listenedSeconds });
    res.json({ ok: true, entryId, listenedSeconds: entry.listenedSeconds, source: entry.source });
  });

  app.post('/api/stats', (req, res) => {
    store.addSeconds(Number(req.body?.seconds) || 0);
    res.json(store.data.stats);
  });

  app.delete('/api/history', (req, res) => {
    store.update((data) => {
      data.history = [];
    });
    res.json({ cleared: true });
  });

  app.post('/api/playlists', (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Playlist name is required' });
    const requestedMode = String(req.body?.syncMode || '').toLowerCase();
    if (requestedMode && requestedMode !== 'off') {
      return res
        .status(400)
        .json({ error: 'Synced playlists must be created through /api/playlists/remote', code: 'invalid-sync-mode' });
    }
    const track = req.body?.track;
    if (track && !isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
    const playlist = store.createPlaylist(name, String(req.body?.description || ''), {
      id: localPlaylistId(req.body?.id),
      syncMode: 'off',
      origin: 'user',
      tracks: track ? [track] : [],
      thumb: track?.thumb || '',
    });
    res.json(playlist);
  });

  // Create a playlist locally and, when account writes are enabled, on YouTube
  // Music as a private playlist. The local id is supplied by the renderer so
  // the optimistic list entry can be reconciled without a second render.
  // `syncMode: 'on'` is the Phase 4 contract: it requires a live account and
  // fails instead of silently creating a local-only playlist. Omitting the
  // field keeps the Phase 3 behavior for older clients.
  app.post(
    '/api/playlists/remote',
    route(async (req, res) => {
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Playlist name is required' });
      const description = String(req.body?.description || '');
      const track = req.body?.track;
      if (track && !isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
      const requestedMode = String(req.body?.syncMode || '').toLowerCase();
      if (requestedMode && !['on', 'off'].includes(requestedMode)) {
        return res.status(400).json({ error: 'Invalid sync mode', code: 'invalid-sync-mode' });
      }
      const push = canPushWrite();
      if (requestedMode === 'on' && !push) {
        return res.status(401).json({ error: 'Sign in to create a synced playlist', code: 'auth' });
      }
      const syncMode = requestedMode === 'off' ? 'off' : push ? 'on' : 'off';
      const accountId = syncMode === 'on' ? currentAccountId() : '';
      const playlist = store.createPlaylist(name, description, {
        id: localPlaylistId(req.body?.id),
        tracks: track ? [track] : [],
        thumb: track?.thumb || '',
        syncMode,
        origin: 'user',
        remoteAccountId: accountId,
      });
      if (syncMode === 'off') {
        return res.json(playlistWriteResult(playlist, false));
      }
      // Register the pending link before the first await so a rename, track
      // edit or delete that arrives while YouTube is creating the playlist can
      // wait for the remote id instead of silently staying local.
      let settlePending = () => {};
      const pending = {
        promise: new Promise((resolve) => {
          settlePending = resolve;
        }),
        remoteId: '',
        remoteDeleted: false,
      };
      pendingRemoteCreates.set(playlist.id, pending);
      try {
        const remoteId = await music.createPlaylist(name, description, track ? [track.id] : []);
        pending.remoteId = remoteId;
        const linked =
          store.getPlaylist(playlist.id) === playlist
            ? store.markRemotePlaylist(playlist.id, {
                remotePlaylistId: remoteId,
                remoteOwned: true,
                remoteSaved: true,
                remoteAccountId: accountId,
                syncedTrackIds: track ? [track.id] : [],
                lastSyncedAt: Date.now(),
              })
            : null;
        if (!linked) {
          // The local entry disappeared while YouTube was creating it. A
          // delete that asked to keep the YouTube copy records that choice;
          // any other delete is treated as an orphan cleanup.
          if (!pending.keepRemote) {
            pending.remoteDeleted = true;
            try {
              await music.deletePlaylist(remoteId);
            } catch {
              pending.remoteDeleted = false;
              logError('[write] could not remove an orphaned playlist');
            }
          }
          return res.json({
            deleted: true,
            remoteDeleted: pending.remoteDeleted,
            localOnly: !pending.remoteDeleted,
          });
        }
        res.json(playlistWriteResult(store.getPlaylist(playlist.id), true));
      } catch (error) {
        // An ON playlist without a remote id is invalid. Remove only this
        // entry, even when the account changed mid-flight, so a failed create
        // cannot leave a phantom synced playlist or drop a playlist created
        // while this request was in flight.
        if (store.getPlaylist(playlist.id) === playlist) store.deletePlaylist(playlist.id);
        writeFailure(error, res);
      } finally {
        settlePending();
        pendingRemoteCreates.delete(playlist.id);
      }
    })
  );

  // Save or unsave an existing YouTube Music playlist. The local mirror keeps
  // the remote id so unsaving can be offered from the playlist page later.
  app.post(
    '/api/saved/playlist',
    route(async (req, res) => {
      const remoteId = normalizeRemotePlaylistId(req.body?.remotePlaylistId);
      if (!remoteId) return res.status(400).json({ error: 'Missing remote playlist id' });
      const info = req.body?.playlist || {};
      const epoch = accountEpoch;
      const existing = store.findPlaylistByRemoteId(remoteId);
      // Owned playlists cannot be saved or unsaved on YouTube: they are already
      // in the account library and /like/like rejects them. The mirror is still
      // created (or removed) locally and marked owned so edits can push. Fall
      // back to the stored flag when the caller omits the page metadata (for
      // example, removing an existing mirror). System lists (Liked Music,
      // Library, Watch Later) never take this path.
      const owned =
        Boolean(info.remoteOwned || existing?.remoteOwned) &&
        !SIDEBAR_SYSTEM_PLAYLISTS.has(remoteId);
      const existingIndex = existing
        ? store.data.playlists.findIndex((entry) => entry.id === existing.id)
        : -1;
      const desired = typeof req.body?.saved === 'boolean' ? req.body.saved : !existing;
      if (existing && playlistAccountMismatch(existing)) {
        // Saving an old account's mirror under the new account would relink it.
        // Unsaving only removes the local copy and never calls YouTube.
        if (desired) return accountLockedResponse(res, existing);
        store.deletePlaylist(existing.id);
        return res.json({ saved: false, playlist: null, pushed: false, localOnly: true });
      }
      let playlist = existing;
      if (desired && !existing) {
        playlist = store.createPlaylist(String(info.name || info.title || 'Playlist'), String(info.description || ''), {
          id: localPlaylistId(req.body?.localId),
          thumb: String(info.thumb || ''),
          tracks: Array.isArray(info.tracks) ? info.tracks : [],
          syncMode: 'remote',
          origin: 'youtube',
          remotePlaylistId: remoteId,
          remoteOwned: owned,
          remoteSaved: true,
          remoteAccountId: currentAccountId(),
          syncedTrackIds: Array.isArray(info.tracks) ? info.tracks : [],
        });
      } else if (!desired && existing) {
        store.deletePlaylist(existing.id);
        playlist = null;
      } else if (desired && existing && owned && !existing.remoteOwned) {
        // An older mirror created before ownership was tracked becomes
        // editable the next time its page is saved again.
        playlist = store.markRemotePlaylist(existing.id, { remoteOwned: true, remoteSaved: true });
      }
      const created = desired && !existing ? playlist : null;
      if (!canPushWrite() || owned) {
        return res.json({ saved: desired, playlist, pushed: false, localOnly: true });
      }
      try {
        await music.savePlaylist(remoteId, desired);
        res.json({ saved: desired, playlist, pushed: true, localOnly: false });
      } catch (error) {
        // Undo only this mirror. A different playlist saved or removed while
        // YouTube was handling the request must survive.
        rollbackWrite(epoch, () => {
          if (created) {
            store.data.playlists = store.data.playlists.filter((entry) => entry.id !== created.id);
          } else if (!desired && existing && !store.getPlaylist(existing.id)) {
            const at = Math.min(Math.max(0, existingIndex), store.data.playlists.length);
            store.data.playlists.splice(at, 0, existing);
          }
        });
        writeFailure(error, res);
      }
    })
  );

  app.patch('/api/playlists/:id', (req, res) => {
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'syncMode')) {
      return res
        .status(400)
        .json({ error: 'Playlist sync mode cannot be changed', code: 'sync-mode-immutable' });
    }
    const existing = store.getPlaylist(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Playlist not found' });
    if (existing.syncMode === 'remote') {
      return res.status(400).json({ error: 'This playlist is read-only in your library' });
    }
    if (playlistAccountMismatch(existing)) return accountLockedResponse(res, existing);
    const playlist = store.updatePlaylist(req.params.id, req.body || {});
    res.json(playlist);
  });

  app.delete('/api/playlists/:id', (req, res) => {
    res.json({ deleted: store.deletePlaylist(req.params.id) });
  });

  app.post('/api/playlists/:id/tracks', (req, res) => {
    const track = req.body?.track;
    if (!isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
    const existing = store.getPlaylist(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Playlist not found' });
    if (existing.syncMode === 'remote') {
      return res.status(400).json({ error: 'This playlist is read-only in your library' });
    }
    if (playlistAccountMismatch(existing)) return accountLockedResponse(res, existing);
    const playlist = store.addToPlaylist(req.params.id, track, Number(req.body?.position ?? -1));
    res.json(playlist);
  });

  // Pre-check for smart remove. The renderer deletes an unshared file after the
  // track removal; this route never mutates the playlist or the download. A
  // remote page can pass its YouTube id without having a local mirror yet.
  app.get('/api/track-removal', (req, res) => {
    const trackId = String(req.query.trackId || '');
    if (!isVideoId(trackId)) return res.status(400).json({ error: 'Invalid track' });
    const playlistId = String(req.query.playlistId || '');
    if (playlistId && !store.getPlaylist(playlistId)) {
      return res.status(404).json({ error: 'Playlist not found' });
    }
    res.json(
      trackRemovalInfo({
        playlistId,
        remotePlaylistId: String(req.query.remotePlaylistId || ''),
        trackId,
      })
    );
  });

  app.delete('/api/playlists/:id/tracks/:trackId', (req, res) => {
    const existing = store.getPlaylist(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Playlist not found' });
    if (existing.syncMode === 'remote') {
      return res.status(400).json({ error: 'This playlist is read-only in your library' });
    }
    if (playlistAccountMismatch(existing)) return accountLockedResponse(res, existing);
    const playlist = store.removeFromPlaylist(req.params.id, req.params.trackId);
    res.json(playlist);
  });

  // Reorder one playlist entry. OFF playlists only change the local file. ON
  // playlists and owned mirrors push the new position once; a track that only
  // exists locally (no YouTube setVideoId) keeps the local order without a push.
  // A live owned page arrives as a YouTube id with no local playlist: resolve it
  // like the remote track routes (pull, verify ownership, silently create the
  // mirror), then push. Read-only mirrors reject the route even if a stale
  // client sends it.
  app.patch(
    '/api/playlists/:id/reorder',
    route(async (req, res) => {
      const trackId = String(req.body?.trackId || '');
      const rawPredecessor = req.body?.predecessorId;
      const predecessorId =
        rawPredecessor === null || rawPredecessor === undefined || rawPredecessor === ''
          ? null
          : String(rawPredecessor);
      if (!isVideoId(trackId)) return res.status(400).json({ error: 'Invalid track' });
      if (predecessorId !== null && !isVideoId(predecessorId)) {
        return res.status(400).json({ error: 'Invalid predecessor' });
      }
      const trackSetVideoId = String(req.body?.trackSetVideoId || '');
      const predecessorSetVideoId = String(req.body?.predecessorSetVideoId || '');
      let resolved;
      try {
        resolved = await resolveWritablePlaylist(req.params.id);
      } catch (error) {
        writeFailure(error, res);
        return;
      }
      if (!resolved) return res.status(404).json({ error: 'Playlist not found' });
      const { playlist, created, baseIds } = resolved;
      if (isReadOnlyMirror(playlist)) {
        return res.status(400).json({
          error: 'This playlist is read-only in your library',
          code: 'read-only-playlist',
        });
      }
      if (playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
      const mirrorExtra = created ? { mirrorCreated: true } : {};
      const before = playlist.tracks.slice();
      const beforeKey = playlistOrderKey(playlist);
      const moved = store.movePlaylistTrack(playlist.id, trackId, predecessorId, {
        trackSetVideoId,
        predecessorSetVideoId,
      });
      if (!moved) {
        // A mirror created for this request must not linger when the requested
        // entry is not in the pulled playlist.
        if (created) store.deletePlaylist(playlist.id);
        return res.status(400).json({
          error: 'Track or predecessor not found in this playlist',
          code: 'invalid',
        });
      }
      if (playlistOrderKey(moved) === beforeKey) {
        return res.json(playlistWriteResult(moved, false, { changed: false, ...mirrorExtra }));
      }
      const movedAt = moved.updatedAt;
      const epoch = accountEpoch;
      // An ON playlist may still be waiting for its YouTube id.
      await waitRemoteCreate(moved);
      if (store.getPlaylist(moved.id) !== moved) {
        return res.status(404).json({ error: 'Playlist not found' });
      }
      const accountMismatch = playlistAccountMismatch(moved);
      if (
        moved.syncMode === 'off' ||
        !moved.remotePlaylistId ||
        !canPushWrite() ||
        accountMismatch
      ) {
        return res.json(
          playlistWriteResult(moved, false, {
            changed: true,
            ...(accountMismatch ? { accountMismatch: true } : {}),
            ...mirrorExtra,
          })
        );
      }
      const index = playlistEntryIndex(moved, trackId, trackSetVideoId);
      const entry = index >= 0 ? moved.tracks[index] : null;
      // A track added while signed in is in syncedTrackIds but the add response
      // does not carry its setVideoId. Pull once so the push can target the real
      // playlist entry (and any other unlinked remote entry) instead of treating
      // it as local-only. Tracks that are genuinely local-only are absent from
      // syncedTrackIds and never trigger this.
      const needsHydration = moved.tracks.some(
        (candidate) =>
          !candidate.setVideoId &&
          Array.isArray(moved.syncedTrackIds) &&
          moved.syncedTrackIds.includes(candidate.id)
      );
      if (needsHydration) {
        try {
          await hydratePlaylistSetVideoIds(moved);
        } catch (error) {
          rollbackWrite(epoch, () => {
            if (store.getPlaylist(moved.id) !== moved) return;
            if (moved.updatedAt !== movedAt) return;
            moved.tracks = before;
            moved.updatedAt = Date.now();
            if (created && moved.tracks.every((candidate) => baseIds?.has(candidate.id))) {
              store.deletePlaylist(moved.id);
            }
          });
          writeFailure(error, res);
          return;
        }
      }
      // A local-only track has no remote position. Keep the local order; the
      // next pull preserves it because local-only ids are not removed.
      if (!entry?.setVideoId) {
        return res.json(playlistWriteResult(moved, false, { changed: true, ...mirrorExtra }));
      }
      // Find the nearest remote entry before the moved one. A local-only
      // predecessor cannot be sent to YouTube, so skip over it. At the top,
      // use the first remote entry after the moved one as the successor.
      let predecessor = null;
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = moved.tracks[i];
        if (candidate.id === entry.id && candidate.setVideoId === entry.setVideoId) continue;
        if (candidate.setVideoId) {
          predecessor = candidate;
          break;
        }
      }
      let successor = null;
      if (!predecessor) {
        for (let i = index + 1; i < moved.tracks.length; i += 1) {
          if (moved.tracks[i].setVideoId) {
            successor = moved.tracks[i];
            break;
          }
        }
      }
      if (!predecessor && !successor) {
        return res.json(playlistWriteResult(moved, false, { changed: true, ...mirrorExtra }));
      }
      try {
        await music.movePlaylistVideo(moved.remotePlaylistId, {
          setVideoId: entry.setVideoId,
          predecessorSetVideoId: predecessor?.setVideoId || '',
          successorSetVideoId: successor?.setVideoId || '',
        });
        res.json(playlistWriteResult(moved, true, { changed: true, ...mirrorExtra }));
      } catch (error) {
        // Restore only this reorder. A different write that landed while
        // YouTube was busy keeps its own change. A mirror created for this
        // request is dropped unless another write has already changed its
        // track set.
        rollbackWrite(epoch, () => {
          if (store.getPlaylist(moved.id) !== moved) return;
          if (moved.updatedAt !== movedAt) return;
          moved.tracks = before;
          moved.updatedAt = Date.now();
          if (created && moved.tracks.every((candidate) => baseIds?.has(candidate.id))) {
            store.deletePlaylist(moved.id);
          }
        });
        writeFailure(error, res);
      }
    })
  );

  app.patch(
    '/api/playlists/remote/:id',
    route(async (req, res) => {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'syncMode')) {
        return res
          .status(400)
          .json({ error: 'Playlist sync mode cannot be changed', code: 'sync-mode-immutable' });
      }
      const playlist = store.getPlaylist(req.params.id);
      if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
      if (isReadOnlyMirror(playlist)) {
        return res.status(400).json({ error: 'This playlist is read-only in your library' });
      }
      if (playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (req.body?.name !== undefined && !name) {
        return res.status(400).json({ error: 'Playlist name is required' });
      }
      const previous = { name: playlist.name, description: playlist.description };
      const epoch = accountEpoch;
      const changes = {};
      if (req.body?.name !== undefined) changes.name = name;
      if (typeof req.body?.description === 'string') changes.description = req.body.description;
      store.updatePlaylist(playlist.id, changes);
      // An ON playlist may still be waiting for its YouTube id.
      await waitRemoteCreate(playlist);
      if (store.getPlaylist(playlist.id) !== playlist) {
        return res.status(404).json({ error: 'Playlist not found' });
      }
      const renamed = changes.name !== undefined && changes.name !== previous.name;
      const accountMismatch = playlistAccountMismatch(playlist);
      if (!playlist.remotePlaylistId || !renamed || !canPushWrite() || accountMismatch) {
        return res.json(playlistWriteResult(playlist, false, accountMismatch ? { accountMismatch: true } : {}));
      }
      try {
        await music.renamePlaylist(playlist.remotePlaylistId, name);
        res.json(playlistWriteResult(playlist, true));
      } catch (error) {
        // Undo only the fields this request changed, and only if they still
        // hold the value it wrote. A concurrent edit to the other field or to
        // another playlist survives.
        rollbackWrite(epoch, () => {
          if (changes.name !== undefined && playlist.name === changes.name) {
            playlist.name = previous.name;
          }
          if (changes.description !== undefined && playlist.description === changes.description) {
            playlist.description = previous.description;
          }
          playlist.updatedAt = Date.now();
        });
        writeFailure(error, res);
      }
    })
  );

  app.delete(
    '/api/playlists/remote/:id',
    route(async (req, res) => {
      const requestedRemote = String(req.query.remote || '') === '1';
      let playlist = store.getPlaylist(req.params.id);
      if (!playlist) {
        const remoteId = remotePlaylistKey(req.params.id);
        if (!remoteId) return res.status(404).json({ error: 'Playlist not found' });
        playlist = store.findPlaylistByRemoteId(remoteId);
        if (!playlist) {
          // An owned playlist opened from the account library may have no local
          // mirror. Deleting it still needs the server to verify ownership.
          if (!requestedRemote) return res.status(404).json({ error: 'Playlist not found' });
          if (!canPushWrite()) {
            return res.status(401).json({ error: 'Sign in to YouTube Music first', code: 'auth' });
          }
          try {
            const page = await music.pullPlaylist(remoteId);
            if (!(page?.remoteOwned || page?.owned)) {
              return res.status(400).json({ error: 'You can only delete playlists you own.' });
            }
            await music.deletePlaylist(remoteId);
            invalidateAccountPlaylistCaches();
            res.json({
              deleted: true,
              remoteDeleted: true,
              localOnly: false,
              // Legacy entries may still carry the YouTube id instead of a
              // local mirror id; clean those up too.
              filesDeleted: removePlaylistDownloads(remoteId),
            });
          } catch (error) {
            writeFailure(error, res);
          }
          return;
        }
      }
      const index = store.data.playlists.findIndex((entry) => entry.id === playlist.id);
      const epoch = accountEpoch;
      const pending = pendingRemoteCreates.get(playlist.id) || null;
      const ownsRemote = Boolean(playlist.remoteOwned || pending);
      store.deletePlaylist(playlist.id);
      // A local-only delete means the user chose to keep the YouTube copy; the
      // create cleanup must not remove it when the link arrives.
      if (pending && !requestedRemote) pending.keepRemote = true;
      // A playlist created moments ago may still be waiting for its YouTube
      // id. Wait for the link before deciding whether a remote delete is due.
      if (pending) await pending.promise;
      const remoteId = playlist.remotePlaylistId || pending?.remoteId || '';
      // Re-check the owner after the wait: an account switch may have landed.
      const accountMismatch = playlistAccountMismatch(playlist);
      const wantsRemote =
        requestedRemote && Boolean(remoteId) && playlist.syncMode !== 'off' && !accountMismatch;
      if (!wantsRemote || !canPushWrite()) {
        const filesDeleted = pending?.remoteDeleted ? removePlaylistDownloads(playlist.id) : 0;
        return res.json({
          deleted: true,
          remoteDeleted: Boolean(pending?.remoteDeleted),
          localOnly: !pending?.remoteDeleted,
          filesDeleted,
          ...(accountMismatch ? { accountMismatch: true } : {}),
        });
      }
      if (pending?.remoteDeleted) {
        invalidateAccountPlaylistCaches();
        return res.json({
          deleted: true,
          remoteDeleted: true,
          localOnly: false,
          filesDeleted: removePlaylistDownloads(playlist.id),
        });
      }
      try {
        // A mirror saved before ownership tracking may still say it is not
        // owned. Verify against the live page before choosing delete vs unsave.
        let deleteOnYouTube = ownsRemote;
        if (!deleteOnYouTube) {
          try {
            const page = await music.pullPlaylist(remoteId);
            if (page?.remoteOwned || page?.owned) {
              deleteOnYouTube = true;
              playlist.remoteOwned = true;
              playlist.remoteSaved = true;
            }
          } catch {
            // Keep the unsave path when the page cannot be read.
          }
        }
        if (deleteOnYouTube) {
          await music.deletePlaylist(remoteId);
        } else {
          await music.savePlaylist(remoteId, false);
        }
        invalidateAccountPlaylistCaches();
        res.json({
          deleted: true,
          remoteDeleted: true,
          localOnly: false,
          filesDeleted: removePlaylistDownloads(playlist.id),
        });
      } catch (error) {
        // Restore only this playlist, at its old position. A playlist created
        // or deleted while YouTube was busy stays as it is. If the link arrived
        // while the delete was in flight, keep it on the restored entry.
        rollbackWrite(epoch, () => {
          if (store.getPlaylist(playlist.id)) return;
          if (remoteId && !playlist.remotePlaylistId) {
            playlist.remotePlaylistId = remoteId;
            playlist.remoteOwned = true;
            playlist.remoteSaved = true;
          }
          const at = Math.min(Math.max(0, index), store.data.playlists.length);
          store.data.playlists.splice(at, 0, playlist);
        });
        writeFailure(error, res);
      }
    })
  );

  app.post(
    '/api/playlists/remote/:id/tracks',
    route(async (req, res) => {
      const track = req.body?.track;
      if (!isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
      let resolved;
      try {
        resolved = await resolveWritablePlaylist(req.params.id);
      } catch (error) {
        writeFailure(error, res);
        return;
      }
      if (!resolved) return res.status(404).json({ error: 'Playlist not found' });
      const { playlist, created, baseIds } = resolved;
      if (isReadOnlyMirror(playlist)) {
        return res.status(400).json({ error: 'This playlist is read-only in your library' });
      }
      if (playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
      const epoch = accountEpoch;
      if (playlist.tracks.some((entry) => entry.id === track.id)) {
        return res.json(playlistWriteResult(playlist, false));
      }
      const previousThumb = playlist.thumb;
      store.addToPlaylist(playlist.id, track, Number(req.body?.position ?? -1));
      // An ON playlist may still be waiting for its YouTube id.
      await waitRemoteCreate(playlist);
      if (store.getPlaylist(playlist.id) !== playlist) {
        return res.status(404).json({ error: 'Playlist not found' });
      }
      const accountMismatch = playlistAccountMismatch(playlist);
      if (!playlist.remotePlaylistId || !canPushWrite() || accountMismatch) {
        return res.json(playlistWriteResult(playlist, false, accountMismatch ? { accountMismatch: true } : {}));
      }
      try {
        await music.addToPlaylist(playlist.remotePlaylistId, track.id);
        store.addSyncedTrack(playlist.id, track.id);
        res.json(playlistWriteResult(playlist, true));
      } catch (error) {
        // Remove only the track this request added. A different track added
        // while YouTube was handling the push stays. A mirror created for this
        // request is dropped so a failed write leaves no trace, unless another
        // write has already put its own track in it.
        rollbackWrite(epoch, () => {
          if (store.getPlaylist(playlist.id) !== playlist) return;
          const at = playlist.tracks.findIndex((entry) => entry.id === track.id);
          if (at >= 0) playlist.tracks.splice(at, 1);
          if (created && playlist.tracks.every((entry) => baseIds?.has(entry.id))) {
            store.deletePlaylist(playlist.id);
            return;
          }
          if (!previousThumb && playlist.thumb === (track.thumb || '')) playlist.thumb = '';
          playlist.updatedAt = Date.now();
        });
        writeFailure(error, res);
      }
    })
  );

  app.delete(
    '/api/playlists/remote/:id/tracks/:trackId',
    route(async (req, res) => {
      let resolved;
      try {
        resolved = await resolveWritablePlaylist(req.params.id);
      } catch (error) {
        writeFailure(error, res);
        return;
      }
      if (!resolved) return res.status(404).json({ error: 'Playlist not found' });
      const { playlist, created, baseIds } = resolved;
      if (isReadOnlyMirror(playlist)) {
        return res.status(400).json({ error: 'This playlist is read-only in your library' });
      }
      if (playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
      const epoch = accountEpoch;
      const trackId = String(req.params.trackId || '');
      // The live playlist page is the source of truth for a removal started
      // there: the local mirror may be stale and missing the track, so the push
      // must not be skipped just because `syncedTrackIds` does not list it.
      const fromPage = String(req.query.from || '') === 'page';
      const removedIndex = playlist.tracks.findIndex((entry) => entry.id === trackId);
      const removedTrack = removedIndex >= 0 ? playlist.tracks[removedIndex] : null;
      // A track added while signed out (or with "More content" off) is local
      // only: it was never pushed, so removing it must not call YouTube.
      const wasSynced =
        Array.isArray(playlist.syncedTrackIds) && playlist.syncedTrackIds.includes(trackId);
      store.removeFromPlaylist(playlist.id, trackId);
      // An ON playlist may still be waiting for its YouTube id.
      await waitRemoteCreate(playlist);
      if (store.getPlaylist(playlist.id) !== playlist) {
        return res.status(404).json({ error: 'Playlist not found' });
      }
      const accountMismatch = playlistAccountMismatch(playlist);
      const shouldPush = fromPage || Boolean(removedTrack && wasSynced);
      if (!shouldPush || !playlist.remotePlaylistId || !canPushWrite() || accountMismatch) {
        return res.json(playlistWriteResult(playlist, false, accountMismatch ? { accountMismatch: true } : {}));
      }
      try {
        await music.removeFromPlaylist(playlist.remotePlaylistId, trackId);
        store.removeSyncedTrack(playlist.id, trackId);
        res.json(playlistWriteResult(playlist, true));
      } catch (error) {
        // Put back only the track this request removed, at its old position.
        // A different add or remove that landed meanwhile stays. A mirror
        // created for this request is dropped so a failed write leaves no
        // trace, unless another write has already put its own track in it.
        rollbackWrite(epoch, () => {
          if (store.getPlaylist(playlist.id) !== playlist) return;
          if (removedTrack && !playlist.tracks.some((entry) => entry.id === trackId)) {
            const at = Math.min(Math.max(0, removedIndex), playlist.tracks.length);
            playlist.tracks.splice(at, 0, removedTrack);
          }
          if (created && playlist.tracks.every((entry) => baseIds?.has(entry.id))) {
            store.deletePlaylist(playlist.id);
            return;
          }
          playlist.updatedAt = Date.now();
        });
        writeFailure(error, res);
      }
    })
  );

  // Pull sync: fetch the linked remote playlist and merge it into the local
  // copy. ON playlists and saved YouTube mirrors share this route. Only a track
  // that was previously synced and is now gone from the remote list is removed;
  // local-only additions and pending removals survive, so a failed push or a
  // signed-out edit never wipes local data.
  app.post(
    '/api/playlists/:id/sync',
    route(async (req, res) => {
      const playlist = store.getPlaylist(req.params.id);
      if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
      if (playlist.syncMode === 'off') {
        return res.status(400).json({ error: 'This playlist is local only', code: 'local-only' });
      }
      // A freshly created ON playlist may still be waiting for its YouTube id.
      await waitRemoteCreate(playlist);
      if (store.getPlaylist(playlist.id) !== playlist) {
        return res.status(404).json({ error: 'Playlist not found' });
      }
      if (!playlist.remotePlaylistId) {
        return res.status(409).json({ error: 'This playlist is not linked to YouTube Music', code: 'not-linked' });
      }
      if (!canPushWrite()) {
        return res.status(401).json({ error: 'Sign in to sync this playlist', code: 'auth' });
      }
      if (playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
      const beforeUpdatedAt = playlist.updatedAt;
      let remote;
      try {
        remote = await music.pullPlaylist(playlist.remotePlaylistId);
      } catch (error) {
        const normalized = music.classifyWriteError(error);
        if (normalized.code === 'not-found') {
          return res
            .status(404)
            .json({ error: 'This playlist is no longer available on YouTube Music', code: 'not-found' });
        }
        writeFailure(error, res);
        return;
      }
      const current = store.getPlaylist(playlist.id);
      if (!current) return res.status(404).json({ error: 'Playlist not found' });
      // A local write landed while the remote page was loading. Discard the
      // whole pull instead of restoring old tracks over the user's edit.
      if (current.updatedAt !== beforeUpdatedAt) {
        return res.json({ synced: false, stale: true, playlist: current });
      }
      if (remote?.complete === false) {
        return res
          .status(502)
          .json({ error: 'YouTube Music returned an incomplete playlist. Try again.', code: 'incomplete' });
      }
      const remoteTracks = (Array.isArray(remote?.tracks) ? remote.tracks : []).filter(
        (track) => isVideoId(track?.id)
      );
      if (!remoteTracks.length && Number(remote?.total) > 0) {
        return res
          .status(502)
          .json({ error: 'YouTube Music returned an incomplete playlist. Try again.', code: 'incomplete' });
      }
      const synced = new Set(Array.isArray(current.syncedTrackIds) ? current.syncedTrackIds : []);
      // Match local entries to remote entries by setVideoId first, then by
      // video id occurrence. YouTube's order is authoritative for synced
      // entries, so a reorder made on YouTube Music reaches the desktop on the
      // next pull. Local-only tracks (not in syncedTrackIds) are appended and
      // never removed.
      const localMatches = new Set();
      const remoteMatches = new Map();
      const entryKey = (track) => `${track.id}:${track.setVideoId || ''}`;
      const localByEntry = new Map();
      current.tracks.forEach((track, index) => {
        if (track?.setVideoId) localByEntry.set(entryKey(track), index);
      });
      remoteTracks.forEach((track, index) => {
        if (!track.setVideoId) return;
        const localIndex = localByEntry.get(entryKey(track));
        if (localIndex === undefined || localMatches.has(localIndex)) return;
        remoteMatches.set(index, localIndex);
        localMatches.add(localIndex);
      });
      const localById = new Map();
      current.tracks.forEach((track, index) => {
        if (!track?.id || localMatches.has(index)) return;
        if (!localById.has(track.id)) localById.set(track.id, []);
        localById.get(track.id).push(index);
      });
      remoteTracks.forEach((track, index) => {
        if (remoteMatches.has(index)) return;
        const candidates = localById.get(track.id);
        if (!candidates?.length) return;
        const localIndex = candidates.shift();
        remoteMatches.set(index, localIndex);
        localMatches.add(localIndex);
      });
      const additions = [];
      const nextTracks = remoteTracks.map((track, index) => {
        const localIndex = remoteMatches.get(index);
        if (localIndex === undefined) {
          additions.push(track);
          return track;
        }
        const localTrack = current.tracks[localIndex];
        // Refresh metadata and the playlist entry id from YouTube while keeping
        // any local-only fields on the track object.
        return {
          ...localTrack,
          ...track,
          setVideoId: track.setVideoId || localTrack.setVideoId || '',
        };
      });
      nextTracks.push(
        ...current.tracks.filter(
          (track, index) => !localMatches.has(index) && !synced.has(track.id)
        )
      );
      const removedIds = current.tracks
        .filter((track, index) => !localMatches.has(index) && synced.has(track.id))
        .map((track) => track.id);
      const addedIds = additions.map((track) => track.id);
      const sameEntry = (track, before) =>
        Boolean(track && before) &&
        track.id === before.id &&
        (track.setVideoId || '') === (before.setVideoId || '') &&
        (track.title || '') === (before.title || '') &&
        (track.artist || '') === (before.artist || '') &&
        (track.duration || 0) === (before.duration || 0) &&
        (track.thumb || '') === (before.thumb || '') &&
        (track.album?.id || '') === (before.album?.id || '') &&
        (track.album?.name || '') === (before.album?.name || '');
      const tracksChanged =
        nextTracks.length !== current.tracks.length ||
        nextTracks.some((track, index) => !sameEntry(track, current.tracks[index]));
      const metaChanges = {};
      if (current.syncMode === 'remote') {
        if (remote?.title && remote.title !== current.name) metaChanges.name = remote.title;
        if (typeof remote?.description === 'string' && remote.description !== current.description) {
          metaChanges.description = remote.description;
        }
        if (remote?.thumb && remote.thumb !== current.thumb) metaChanges.thumb = remote.thumb;
      } else if (!current.thumb && remote?.thumb) {
        metaChanges.thumb = remote.thumb;
      }
      const metaChanged = Object.keys(metaChanges).length > 0;
      if (tracksChanged || metaChanged) {
        store.updatePlaylist(current.id, {
          ...(tracksChanged ? { tracks: nextTracks } : {}),
          ...metaChanges,
        });
      }
      store.markPlaylistSynced(current.id, {
        remoteAccountId: currentAccountId(),
        remoteTrackIds: remoteTracks.map((track) => track.id),
        lastSyncedAt: Date.now(),
      });
      res.json({
        synced: true,
        changed: tracksChanged || metaChanged,
        added: addedIds.length,
        removed: removedIds.length,
        removedIds,
        playlist: store.getPlaylist(current.id),
      });
    })
  );

  app.post(
    '/api/saved/album',
    route(async (req, res) => {
      const card = req.body?.album;
      if (!card?.id) return res.status(400).json({ error: 'Missing album' });
      const beforeIndex = store.data.savedAlbums.findIndex((entry) => entry.id === card.id);
      const beforeEntry = beforeIndex >= 0 ? store.data.savedAlbums[beforeIndex] : null;
      const epoch = accountEpoch;
      const before = beforeEntry !== null;
      const desired = typeof req.body?.saved === 'boolean' ? req.body.saved : !before;
      store.setSavedAlbum(card, desired);
      if (desired === before || !canPushWrite()) {
        return res.json({ saved: desired, pushed: false, localOnly: true });
      }
      try {
        let playlistId = String(card.playlistId || '');
        if (!playlistId) {
          const albumPage = await music.album(card.id);
          playlistId = String(albumPage?.playlistId || '');
        }
        if (!playlistId) throw new Error('Album is missing its YouTube Music id');
        await music.saveAlbum(playlistId, desired);
        res.json({ saved: desired, pushed: true, localOnly: false });
      } catch (error) {
        // Undo only this album; another save that landed meanwhile survives.
        rollbackWrite(epoch, () => {
          if (desired) {
            store.data.savedAlbums = store.data.savedAlbums.filter((entry) => entry.id !== card.id);
          } else if (
            beforeEntry &&
            !store.data.savedAlbums.some((entry) => entry.id === card.id)
          ) {
            const index = Math.min(Math.max(0, beforeIndex), store.data.savedAlbums.length);
            store.data.savedAlbums.splice(index, 0, beforeEntry);
          }
        });
        writeFailure(error, res);
      }
    })
  );

  app.post(
    '/api/saved/artist',
    route(async (req, res) => {
      const card = req.body?.artist;
      if (!card?.id) return res.status(400).json({ error: 'Missing artist' });
      const beforeIndex = store.data.savedArtists.findIndex((entry) => entry.id === card.id);
      const beforeEntry = beforeIndex >= 0 ? store.data.savedArtists[beforeIndex] : null;
      const epoch = accountEpoch;
      const before = beforeEntry !== null;
      const desired = typeof req.body?.saved === 'boolean' ? req.body.saved : !before;
      store.setSavedArtist(card, desired);
      if (desired === before || !canPushWrite()) {
        return res.json({ saved: desired, pushed: false, localOnly: true });
      }
      try {
        let channelId = String(card.channelId || '');
        if (!channelId) {
          const artistPage = await music.artist(card.id);
          channelId = String(artistPage?.channelId || '');
        }
        if (!channelId) throw new Error('Artist is missing its YouTube Music channel id');
        await music.subscribeArtist(channelId, desired);
        res.json({ saved: desired, pushed: true, localOnly: false });
      } catch (error) {
        // Undo only this follow; another follow that landed meanwhile survives.
        rollbackWrite(epoch, () => {
          if (desired) {
            store.data.savedArtists = store.data.savedArtists.filter((entry) => entry.id !== card.id);
          } else if (
            beforeEntry &&
            !store.data.savedArtists.some((entry) => entry.id === card.id)
          ) {
            const index = Math.min(Math.max(0, beforeIndex), store.data.savedArtists.length);
            store.data.savedArtists.splice(index, 0, beforeEntry);
          }
        });
        writeFailure(error, res);
      }
    })
  );

  app.patch(
    '/api/settings',
    route(async (req, res) => {
      const patch = sanitizeSettingsPatch(req.body);
      const settings = store.patchSettings(patch);
      if (
        Object.prototype.hasOwnProperty.call(patch, 'downloadMaxConcurrent') &&
        typeof downloads.setMaxConcurrent === 'function'
      ) {
        downloads.setMaxConcurrent(settings.downloadMaxConcurrent);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'imageCacheLimit')) {
        await imageCache.setLimit(settings.imageCacheLimit);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'songCacheLimit')) {
        await audioCache.setLimit(settings.songCacheLimit);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'useLoginForBrowse')) {
        syncMusicAuth();
        clearBrowseCaches();
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'songsOnly')) {
        searchCache.clear();
      }
      res.json(settings);
    })
  );

  app.get(
    '/api/downloads',
    route(async (req, res) => {
      res.json(
        downloads.list().map((entry) => ({
          ...entry,
          progress: Math.max(0, Math.min(100, Number(entry.progress) || 0)),
          exists: Boolean(downloads.localPath(entry.id)),
          active: downloads.isActive(entry.id),
          queued: downloads.isQueued(entry.id),
          position: downloads.queuePosition(entry.id),
          cover: downloads.coverUrl(entry.id) || '',
        }))
      );
    })
  );

  app.post('/api/downloads/batch', (req, res) => {
    const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks : null;
    if (!tracks) return res.status(400).json({ error: 'Expected a tracks array' });
    const requestedPlaylistId = String(req.body?.playlistId || '');
    const remotePlaylistId = normalizeRemotePlaylistId(req.body?.remotePlaylistId);
    const info = req.body?.playlist || {};
    // A download from an owned account playlist leaves an editable mirror;
    // a saved playlist owned by someone else stays read-only.
    const owned = Boolean(info.remoteOwned);
    let playlist = requestedPlaylistId
      ? store.data.playlists.find((entry) => entry.id === requestedPlaylistId) || null
      : null;
    if (playlist && playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
    let createdMirror = null;
    // A download from an account-only page must leave a local mirror behind so
    // the sidebar can show cloudDownload and the row can own the progress bar.
    // System lists (Liked Music, Library, Watch Later) stay out of the sidebar.
    if (remotePlaylistId && !SIDEBAR_SYSTEM_PLAYLISTS.has(remotePlaylistId)) {
      const linked = store.findPlaylistByRemoteId(remotePlaylistId);
      if (linked) {
        playlist = linked;
        if (owned && !linked.remoteOwned) {
          playlist = store.markRemotePlaylist(linked.id, { remoteOwned: true, remoteSaved: true });
        }
      } else if (!playlist) {
        playlist = store.createPlaylist(
          String(info.name || info.title || 'Playlist'),
          String(info.description || ''),
          {
            id: localPlaylistId(req.body?.localId),
            thumb: String(info.thumb || ''),
            tracks,
            syncMode: 'remote',
            origin: 'youtube',
            remotePlaylistId,
            remoteOwned: owned,
            remoteSaved: true,
            remoteAccountId: currentAccountId(),
          }
        );
        createdMirror = playlist;
      }
    }
    // A playlist linked to another account is locked for downloads too. This
    // is a hard stop, not an informational flag: the renderer never starts the
    // batch, and a stale client cannot fill the local disk from the old
    // account's playlist either.
    if (playlist && playlistAccountMismatch(playlist)) return accountLockedResponse(res, playlist);
    try {
      const result = downloads.queueBatch(tracks, {
        playlistId: playlist?.id || requestedPlaylistId,
        playlistTitle: playlist?.name || String(req.body?.playlistTitle || ''),
        batchId: String(req.body?.batchId || playlist?.id || requestedPlaylistId || ''),
        batchTitle: String(
          req.body?.batchTitle || playlist?.name || req.body?.playlistTitle || ''
        ),
      });
      res.json({
        queued: result.queued,
        skipped: result.skipped,
        accountMismatch: false,
        ...(playlist && remotePlaylistId ? { playlist } : {}),
      });
    } catch (error) {
      if (createdMirror && store.getPlaylist(createdMirror.id) === createdMirror) {
        store.deletePlaylist(createdMirror.id);
      }
      logError('[download] Could not queue batch:', error?.message || error);
      res.status(500).json({ error: 'Failed to queue downloads' });
    }
  });

  // Must stay before /api/downloads/:id so "batch" is not treated as an id.
  app.delete('/api/downloads/batch', (req, res) => {
    res.json({ cancelled: downloads.cancelAll() });
  });

  // Remove a set of download entries and their files in one request. The
  // renderer scopes the ids to the Downloads page, a playlist or an album.
  app.post('/api/downloads/remove', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    if (!ids) return res.status(400).json({ error: 'Expected an ids array' });
    res.json(downloads.removeMany(ids));
  });

  app.post('/api/downloads', (req, res) => {
    const track = req.body?.track;
    if (!isVideoId(track?.id)) return res.status(400).json({ error: 'Invalid track' });
    try {
      res.json(downloads.start(track));
    } catch (error) {
      // A yt-dlp spawn error can contain command lines and local paths. Keep
      // the detail in the main-process console and show a stable message.
      logError('[download] Could not start:', error?.message || error);
      res.status(500).json({ error: 'Failed to start download' });
    }
  });

  app.post('/api/downloads/:id/cancel', (req, res) => {
    res.json({ cancelled: downloads.cancel(req.params.id) });
  });

  app.delete('/api/downloads/:id', (req, res) => {
    res.json({ deleted: downloads.remove(req.params.id) });
  });

  app.post(
    '/api/resolve',
    route(async (req, res) => {
      const id = music.parseVideoId(req.body?.url || req.body?.id);
      if (!id) return res.status(400).json({ error: 'That does not look like a YouTube link' });
      const track = await trackCache(id, () => music.trackMeta(id));
      res.json(track);
    })
  );

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (isJsonParseError(error)) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    logError('[api]', req.method, req.path, error?.stack || error?.message || error);
    // Deliberate HTTP errors from a route keep their message. Anything else is
    // an unexpected 500: never return internals such as a stack or disk path.
    const status = Number(error?.status || error?.statusCode);
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      return res.status(status).json({ error: error?.message || 'Request failed' });
    }
    res.status(500).json({ error: 'Internal Server Error' });
  });

  // Backup import swaps the whole store; re-align every runtime side effect
  // with the restored settings (download concurrency, cache limits, auth and
  // memoized browse/search caches) instead of waiting for the next PATCH.
  async function syncSettingsFromStore() {
    const settings = store.data.settings;
    if (typeof downloads.setMaxConcurrent === 'function') {
      downloads.setMaxConcurrent(settings.downloadMaxConcurrent);
    }
    if (typeof imageCache?.setLimit === 'function') {
      await imageCache.setLimit(settings.imageCacheLimit);
    }
    if (typeof audioCache?.setLimit === 'function') {
      await audioCache.setLimit(settings.songCacheLimit);
    }
    syncMusicAuth();
    clearBrowseCaches();
    searchCache.clear();
    return settings;
  }

  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const address = server.address();
      boundPort = address.port;
      resolve({
        server,
        app,
        port: address.port,
        imageCache,
        audioCache,
        clearBrowseCaches,
        clearAccountPlaylistCache,
        syncMusicAuth,
        syncSettingsFromStore,
      });
    });
    server.on('error', reject);
  });
}

module.exports = { startServer };

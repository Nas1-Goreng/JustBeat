'use strict';

const { Innertube, Constants, Parser, YTMusic } = require('youtubei.js');

let auth = null;
let clientPromise = null;
let authClientPromise = null;
let versionPromise = null;

const MUSIC_ORIGIN = 'https://music.youtube.com/';
const CLIENT_VERSION_VALUE = /"INNERTUBE_CLIENT_VERSION":"([^"]+)"/;
const CLIENT_VERSION_SHAPE = /^\d+\.\d{8}\.\d{2}\.\d{2}$/;

// Electron's main-process `fetch` can be answered by a small consent or
// interstitial page that has no INNERTUBE_CLIENT_VERSION. `net.fetch` uses the
// Chromium network stack and returns the real music.youtube.com document. Keep
// the plain fetch fallback for Node probe scripts.
function pageFetch(url, options) {
  if (process.versions.electron) {
    try {
      const { net } = require('electron');
      if (net && typeof net.fetch === 'function') return net.fetch(url, options);
    } catch {
      // Fall through to the runtime fetch.
    }
  }
  return fetch(url, options);
}

// youtubei.js ships a WEB_REMIX client version that can be months old. YouTube
// rejects YTMUSIC writes made with a stale version (400 or 403) even when the
// body is correct, so refresh the shared constant from the live page. A failed
// refresh is not cached: the next write retries instead of keeping the bundled
// version for the whole process.
function refreshMusicClientVersion() {
  if (versionPromise) return versionPromise;
  versionPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let applied = false;
    try {
      const response = await pageFetch(MUSIC_ORIGIN, {
        headers: {
          'accept-language': 'en-US,en;q=0.9',
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      });
      if (!response.ok) return;
      const html = await response.text();
      const match = html.match(CLIENT_VERSION_VALUE);
      if (match && CLIENT_VERSION_SHAPE.test(match[1])) {
        Constants.CLIENTS.YTMUSIC.VERSION = match[1];
        applied = true;
        console.log('[ytmusic] WEB_REMIX client version:', match[1]);
      } else {
        console.warn('[ytmusic] WEB_REMIX version missing from music.youtube.com page');
      }
    } catch (error) {
      // Offline or blocked; the bundled version remains in place for this try.
      console.warn('[ytmusic] WEB_REMIX version refresh failed:', error?.message || error);
    } finally {
      clearTimeout(timer);
      if (!applied) versionPromise = null;
    }
  })();
  return versionPromise;
}

async function createClient(session = null) {
  if (session) await refreshMusicClientVersion();
  const options = {
    lang: 'en',
    location: 'US',
    retrieve_player: false,
  };
  if (session) {
    options.cookie = session.cookie;
    options.visitor_data = session.visitorData;
    options.user_agent = session.userAgent;
  }
  return Innertube.create(options);
}

// The account session is held in the main process only. `dataSyncId` is kept
// for the Phase 3 playback work; it is not passed as `on_behalf_of_user`
// because the personal-account value is rejected by YouTube's browse API.
function setAuth(session) {
  const next = session
    ? {
        cookie: String(session.cookie || ''),
        visitorData: String(session.visitorData || ''),
        dataSyncId: String(session.dataSyncId || ''),
        userAgent: String(session.userAgent || ''),
        accountName: String(session.accountName || ''),
        accountEmail: String(session.accountEmail || ''),
        accountChannelHandle: String(session.accountChannelHandle || ''),
        savedAt: Number(session.savedAt) || 0,
      }
    : null;
  const changed = JSON.stringify(next) !== JSON.stringify(auth);
  auth = next;
  if (changed) {
    clientPromise = null;
    authClientPromise = null;
  }
}

function getAuth() {
  return auth;
}

function isAuthenticated() {
  return Boolean(auth);
}

function client() {
  if (!clientPromise) {
    clientPromise = createClient(auth).catch(async (err) => {
      if (auth) {
        console.warn(
          '[ytmusic] Authenticated client failed; falling back to anonymous browse:',
          err.message
        );
        return createClient(null);
      }
      throw err;
    }).catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

// Write errors carry a stable code so the Express layer can map them to the
// user-facing messages without inspecting youtubei.js internals.
class MusicWriteError extends Error {
  constructor(message, { code = 'upstream', status = 0, cause = null } = {}) {
    super(message);
    this.name = 'MusicWriteError';
    this.code = code;
    this.status = status;
    if (cause) this.cause = cause;
  }
}

const AUTH_ERROR = /status code 401|\b401\b|you must be signed in|sign in to|page contents not found|unauthorized/i;
const FORBIDDEN_ERROR = /status code 403|\b403\b|forbidden/i;
const NETWORK_ERROR = /fetch failed|network|timed out|timeout|ENOTFOUND|ECONN|EAI_AGAIN|ETIMEDOUT|socket hang up|aborted/i;

function classifyWriteError(error) {
  if (error instanceof MusicWriteError) return error;
  const message = String(error?.message || error || 'YouTube request failed');
  const statusMatch = message.match(/status code (\d{3})/i);
  const status = Number(error?.status || error?.status_code || (statusMatch ? statusMatch[1] : 0));
  if (status === 401 || AUTH_ERROR.test(message)) {
    return new MusicWriteError('Session expired', { code: 'auth', status: 401, cause: error });
  }
  if (status === 403 || FORBIDDEN_ERROR.test(message)) {
    return new MusicWriteError('YouTube rejected the action', { code: 'forbidden', status: 403, cause: error });
  }
  if (!status || NETWORK_ERROR.test(message)) {
    return new MusicWriteError('Network error', { code: 'network', status: 0, cause: error });
  }
  return new MusicWriteError(message, { code: 'upstream', status, cause: error });
}

// Unlike browse, a write must never fall back to the anonymous client. Build a
// separate cookie client and fail clearly when the saved session is no longer
// usable.
function authedClient() {
  if (!auth) {
    return Promise.reject(new MusicWriteError('Not signed in', { code: 'auth', status: 401 }));
  }
  if (!authClientPromise) {
    authClientPromise = createClient(auth).catch((error) => {
      authClientPromise = null;
      throw classifyWriteError(error);
    });
  }
  return authClientPromise.then((yt) => {
    if (yt?.session && yt.session.logged_in === false) {
      authClientPromise = null;
      throw new MusicWriteError('Session expired', { code: 'auth', status: 401 });
    }
    return yt;
  });
}

// Upstream error bodies are useful, but a body should never be able to echo a
// cookie header or a bearer-sized token into the log. Redact cookie pairs,
// session fields and long opaque values before truncating.
function sanitizeUpstream(value) {
  if (!value) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = '';
    }
  }
  return text
    .replace(/((?:SAPISID|APISID|HSID|SSID|SID|__Secure-[A-Za-z0-9-]+)=)[^;\s]+/gi, '$1[redacted]')
    .replace(
      /((?:cookie|authorization|set-cookie|visitorData|visitor_data|dataSyncId|userAgent|user_agent)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
      '$1[redacted]'
    )
    .replace(/[A-Za-z0-9_-]{160,}/g, '[redacted]')
    .trim()
    .slice(0, 1800);
}

// A 400/403 from a YTMUSIC write usually means a stale WEB_REMIX version or a
// cached client, not a bad body. Log the exact upstream response (redacted) so
// the next failure is diagnosable without devtools on the request.
function logRejectedWrite(label, error, attempt) {
  const status = Number(error?.status) || 0;
  if (status !== 400 && status !== 403) return;
  const cause = error?.cause || null;
  const causeMessage = String(cause?.message || '').trim();
  const detail = sanitizeUpstream(cause?.info || cause?.response?.data || '');
  const suffix = detail ? ` body=${detail}` : '';
  const original = causeMessage && causeMessage !== error.message ? ` cause=${causeMessage}` : '';
  console.warn(`[write] ${label} rejected on attempt ${attempt} (status ${status})${original}${suffix}`);
}

async function runWrite(label, fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const yt = await authedClient();
      return await timeout(fn(yt), 30000, label);
    } catch (error) {
      const normalized = classifyWriteError(error);
      logRejectedWrite(label, normalized, attempt);
      if (attempt === 1 && (normalized.code === 'forbidden' || normalized.status === 400)) {
        // Rejected actions are safe to retry once. Drop the cached client and
        // force a fresh WEB_REMIX version before rebuilding it.
        authClientPromise = null;
        versionPromise = null;
        continue;
      }
      throw normalized;
    }
  }
}

function normalizePlaylistId(id) {
  const value = String(id || '').trim();
  return value.startsWith('VL') ? value.slice(2) : value;
}

async function likeTarget(yt, target, liked) {
  // YouTube Music's rating endpoints require an object target:
  // `{ videoId }` for songs and `{ playlistId }` for albums/playlists. A bare
  // string is rejected with HTTP 400. youtubei.js's `InteractionManager.like()`
  // still sends the bare id (and the TV client), so call the action directly.
  const response = await yt.actions.execute(liked ? '/like/like' : '/like/removelike', {
    target,
    client: 'YTMUSIC',
  });
  if (response?.success === false) {
    throw new Error(`YouTube rejected the request (status code ${response.status_code || 400})`);
  }
  return response;
}

async function editPlaylist(yt, playlistId, actions) {
  const response = await yt.actions.execute('/browse/edit_playlist', {
    playlistId,
    actions,
    client: 'YTMUSIC',
  });
  if (response?.success === false || (response?.data?.status && response.data.status !== 'STATUS_SUCCEEDED')) {
    throw new Error(`YouTube rejected the playlist edit (status code ${response.status_code || 400})`);
  }
  return response;
}

async function likeSong(videoId, liked) {
  if (!isVideoId(videoId)) {
    throw new MusicWriteError('Invalid track', { code: 'invalid', status: 400 });
  }
  return runWrite('Like', (yt) => likeTarget(yt, { videoId }, liked));
}

async function subscribeArtist(channelId, subscribed) {
  const value = String(channelId || '').trim();
  if (!/^UC[A-Za-z0-9_-]{10,}$/.test(value)) {
    throw new MusicWriteError('Invalid artist channel', { code: 'invalid', status: 400 });
  }
  return runWrite('Follow artist', (yt) =>
    subscribed ? yt.interact.subscribe(value) : yt.interact.unsubscribe(value)
  );
}

async function saveAlbum(albumPlaylistId, saved) {
  const value = String(albumPlaylistId || '').trim();
  if (!value) {
    throw new MusicWriteError('Invalid album', { code: 'invalid', status: 400 });
  }
  // Album library state is a like on the album's OLAK5uy audio playlist. The
  // like endpoint expects an object target for playlists, not a bare string.
  return runWrite('Save album', (yt) => likeTarget(yt, { playlistId: value }, saved));
}

// Saving your own playlist or a system list (Liked Music, Library, Watch
// Later) is rejected with 403/404. The playlist page no longer offers the
// button, but a stale page or an older mirror can still ask. Report it as a
// non-retryable local answer instead of a session/version problem.
function mapSavePlaylistError(error, saved) {
  if (saved && (error?.status === 403 || error?.status === 404)) {
    return new MusicWriteError("This playlist can't be saved to your library.", {
      code: 'invalid',
      status: 400,
      cause: error,
    });
  }
  return error;
}

async function savePlaylist(playlistId, saved) {
  const value = normalizePlaylistId(playlistId);
  if (!value) {
    throw new MusicWriteError('Invalid playlist', { code: 'invalid', status: 400 });
  }
  try {
    return await runWrite('Save playlist', (yt) => likeTarget(yt, { playlistId: value }, saved));
  } catch (error) {
    throw mapSavePlaylistError(error, saved);
  }
}

async function createPlaylist(name, description = '', videoIds = []) {
  const title = String(name || '').trim();
  if (!title) {
    throw new MusicWriteError('Playlist name is required', { code: 'invalid', status: 400 });
  }
  const ids = (Array.isArray(videoIds) ? videoIds : []).filter(isVideoId);
  const remoteId = await runWrite('Create playlist', async (yt) => {
    // youtubei.js's PlaylistManager.create() posts through the default WEB
    // session and omits the YTMUSIC client override. Send the same action the
    // music.youtube.com create dialog uses: WEB_REMIX context, audio-only flag,
    // and a PRIVATE playlist.
    const response = await yt.actions.execute('/playlist/create', {
      title,
      description: String(description || ''),
      privacyStatus: 'PRIVATE',
      videoIds: ids,
      client: 'YTMUSIC',
    });
    const id = String(response?.data?.playlistId || response?.data?.playlist_id || '');
    if (!id) {
      throw new Error(`YouTube rejected the playlist create (status code ${response?.status_code || 502})`);
    }
    return normalizePlaylistId(id);
  });
  if (!remoteId) {
    throw new MusicWriteError('YouTube did not return a playlist id', { code: 'upstream', status: 502 });
  }
  return remoteId;
}

async function addToPlaylist(playlistId, videoId) {
  const id = normalizePlaylistId(playlistId);
  if (!id || !isVideoId(videoId)) {
    throw new MusicWriteError('Invalid playlist or track', { code: 'invalid', status: 400 });
  }
  return runWrite('Add to playlist', (yt) =>
    editPlaylist(yt, id, [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }])
  );
}

async function removeFromPlaylist(playlistId, videoId) {
  const id = normalizePlaylistId(playlistId);
  if (!id || !isVideoId(videoId)) {
    throw new MusicWriteError('Invalid playlist or track', { code: 'invalid', status: 400 });
  }
  return runWrite('Remove from playlist', (yt) =>
    editPlaylist(yt, id, [{ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: videoId }])
  );
}

// YouTube's move action is relative to another playlist entry. A normal drop
// uses the predecessor; a drop at the top has no predecessor and uses
// ACTION_MOVE_VIDEO_BEFORE with the first entry as the successor. setVideoId
// identifies the playlist entry, so duplicate video ids stay unambiguous.
async function movePlaylistVideo(
  playlistId,
  { setVideoId, predecessorSetVideoId = '', successorSetVideoId = '' } = {}
) {
  const id = normalizePlaylistId(playlistId);
  const moved = String(setVideoId || '').trim();
  const predecessor = String(predecessorSetVideoId || '').trim();
  const successor = String(successorSetVideoId || '').trim();
  if (!id || !moved) {
    throw new MusicWriteError('Invalid playlist move', { code: 'invalid', status: 400 });
  }
  let action;
  if (predecessor) {
    action = {
      action: 'ACTION_MOVE_VIDEO_AFTER',
      setVideoId: moved,
      movedSetVideoIdPredecessor: predecessor,
    };
  } else if (successor) {
    action = {
      action: 'ACTION_MOVE_VIDEO_BEFORE',
      setVideoId: moved,
      movedSetVideoIdSuccessor: successor,
    };
  } else {
    throw new MusicWriteError('YouTube did not return a move target for this playlist', {
      code: 'invalid',
      status: 400,
    });
  }
  return runWrite('Reorder playlist', (yt) => editPlaylist(yt, id, [action]));
}

async function renamePlaylist(playlistId, name) {
  const id = normalizePlaylistId(playlistId);
  const title = String(name || '').trim();
  if (!id || !title) {
    throw new MusicWriteError('Invalid playlist or name', { code: 'invalid', status: 400 });
  }
  return runWrite('Rename playlist', (yt) =>
    editPlaylist(yt, id, [{ action: 'ACTION_SET_PLAYLIST_NAME', playlistName: title }])
  );
}

async function deletePlaylist(playlistId) {
  const id = normalizePlaylistId(playlistId);
  if (!id) {
    throw new MusicWriteError('Invalid playlist', { code: 'invalid', status: 400 });
  }
  return runWrite('Delete playlist', async (yt) => {
    const response = await yt.actions.execute('/playlist/delete', {
      playlistId: id,
      client: 'YTMUSIC',
    });
    if (response?.success === false) {
      throw new Error(`YouTube rejected the delete (status code ${response.status_code || 400})`);
    }
    return response;
  });
}

function albumPlaylistId(header) {
  for (const button of header?.buttons || []) {
    const candidate = button?.endpoint?.payload?.playlistId;
    if (typeof candidate === 'string' && candidate.startsWith('OLAK5uy_')) return candidate;
  }
  return '';
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYABLE_TYPES = new Set(['song', 'video', 'non_music_track', 'episode']);

function isVideoId(value) {
  return VIDEO_ID.test(String(value || ''));
}

function timeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label || 'Request'} timed out`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function txt(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    const out = value.toString();
    if (!out || out === '[object Object]') return '';
    return out;
  } catch {
    return '';
  }
}

// YouTube Music exposes explicit as a `MusicInlineBadge` with the
// `MUSIC_EXPLICIT_BADGE` icon (or an "Explicit" accessibility label). It can
// sit on a list item, a card shelf, or a wrapped `music_item`; normalize all of
// them to one boolean for the renderer.
function badgeNodes(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    if (typeof value.array === 'function' && value.is_array) return value.array();
    if (typeof value.item === 'function' && value.is_node) return [value.item()];
  } catch {
    // Fall through to the plain shapes below.
  }
  if (Array.isArray(value.contents)) return value.contents;
  if (Array.isArray(value.items)) return value.items;
  return [value];
}

function explicitBadgeNode(node) {
  if (!node) return false;
  // Raw browse data wraps the badge in a renderer; mapped nodes expose the
  // fields directly. Unwrap so both shapes share one check.
  const badge =
    node.musicInlineBadgeRenderer ||
    node.musicBadgeRenderer ||
    node.badgeRenderer ||
    node;
  const icon = String(
    badge.icon_type ||
      badge.iconType ||
      badge.icon?.icon_type ||
      badge.icon?.iconType ||
      ''
  ).toUpperCase();
  if (icon.includes('EXPLICIT')) return true;
  const labels = [
    badge.label,
    badge.text,
    badge.title,
    badge.accessibility?.label,
    badge.accessibility?.accessibility_data?.label,
    badge.accessibilityData?.accessibilityData?.label,
    badge.accessibility_data?.label,
    node.accessibility?.label,
    node.accessibility?.accessibility_data?.label,
    node.accessibilityData?.accessibilityData?.label,
    node.accessibility_data?.label,
  ]
    .map((value) => txt(value))
    .filter(Boolean);
  return labels.some((label) => /\bexplicit\b/i.test(label));
}

function isExplicitItem(item) {
  if (!item) return false;
  if (item.is_explicit === true || item.explicit === true) return true;
  const sources = [
    item.badges,
    item.subtitle_badges,
    item.music_item?.badges,
    item.music_item?.subtitle_badges,
    item.music_item?.is_explicit,
  ];
  for (const source of sources) {
    if (source === true) return true;
    if (badgeNodes(source).some(explicitBadgeNode)) return true;
  }
  return false;
}

function bestThumb(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value.url) return value.url;
  const list = value.contents || value.thumbnails || (Array.isArray(value) ? value : []);
  if (!Array.isArray(list)) return '';
  const valid = list.filter((entry) => entry && entry.url);
  if (!valid.length) return '';
  valid.sort((a, b) => (b.width || 0) - (a.width || 0));
  return valid[0].url || '';
}

function videoThumb(id) {
  return id ? `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg` : '';
}

function thumbOf(obj, fallbackId) {
  if (!obj) return videoThumb(fallbackId);
  return (
    bestThumb(obj.thumbnail) ||
    bestThumb(obj.thumbnails) ||
    bestThumb(obj.thumbnail?.contents) ||
    videoThumb(fallbackId || obj.id)
  );
}

function durationSeconds(value) {
  if (!value) return 0;
  if (typeof value === 'number') return Math.round(value);
  const seconds = value.seconds ?? value.total_seconds ?? value.approx_duration_ms / 1000;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return Math.round(seconds);
  const text = txt(value);
  if (!text) return 0;
  const parts = text.split(':').map((part) => Number(part.replace(/[^\d.]/g, '')));
  if (parts.some((part) => Number.isNaN(part))) return 0;
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  return 0;
}

function artistsOf(item) {
  const list = item?.artists || item?.authors || [];
  if (!Array.isArray(list)) return [];
  return list
    .map((artist) => ({
      name: txt(artist?.name) || txt(artist),
      id: artist?.channel_id || artist?.id || '',
    }))
    .filter((artist) => artist.name);
}

function itemTypeOf(item) {
  const raw = (item?.item_type || '').toLowerCase();
  if (raw) return raw;
  if (item?.type === 'MusicTwoRowItem') {
    const id = String(item.id || item.playlist_id || '');
    if (item.playlist_id || id.startsWith('VL')) return 'playlist';
    if (id.startsWith('MPRE')) return 'album';
    if (id.startsWith('UC')) return 'artist';
    return 'album';
  }
  if (item?.type === 'MusicResponsiveListItem') return 'song';
  return 'song';
}

function cleanSubtitle(value) {
  return txt(value).replace(/\s*•\s*/g, ' • ').trim();
}

// Playlist cards carry the item count as a separate field ("25 songs") on
// MusicTwoRowItem, while older shapes only expose it in the subtitle. Keep the
// number for the sidebar so it does not have to parse display text.
function trackCountOf(item, subtitle) {
  for (const value of [txt(item?.item_count), subtitle]) {
    const match = String(value || '').match(/(\d[\d.,]*)\s*(?:songs?|tracks?|videos?)\b/i);
    if (!match) continue;
    const count = Number(match[1].replace(/[^\d]/g, ''));
    if (Number.isFinite(count) && count > 0) return count;
  }
  return 0;
}

// Track bylines come in several shapes: "Song • Artist", "Video • Artist •
// 400M views • 5:07", or just "Artist". Strip the type, duration, play count
// and year parts so a row never shows "Song • 3:54" as the artist name.
function artistFromSubtitle(subtitle) {
  const parts = String(subtitle || '')
    .split('•')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  if (/^(song|video|episode|single|album|playlist|artist)$/i.test(parts[0])) parts.shift();
  const rest = parts.filter(
    (part) =>
      !/^\d+:\d{2}$/.test(part) &&
      !/^\d[\d.,]*\s*[KMB]?\s*(?:plays|views|listeners)$/i.test(part) &&
      !/^\d{4}$/.test(part) &&
      !/^\d{1,2}\s+[A-Za-z]{3,9},?\s+\d{4}$/.test(part) &&
      !/^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}$/.test(part)
  );
  return rest.join(', ');
}

function playsOf(item) {
  const columns = Array.isArray(item?.flex_columns) ? item.flex_columns : [];
  for (let index = columns.length - 1; index > 0; index -= 1) {
    const text = txt(columns[index]?.title);
    if (!/\b(?:plays|views|listeners)\b/i.test(text)) continue;
    const match = text.match(/([\d.,]+\s*[KMB]?\s*(?:plays|views|listeners))\s*$/i);
    return match ? match[1] : text;
  }
  return txt(item?.views);
}

// Responsive search rows keep the useful byline in flex columns instead of
// `subtitle` (albums: "Album • Ice Cube • 2001"). Use it when the parser did not
// expose a subtitle so cards keep their artist and local ranking can match it.
function subtitleFromColumns(item) {
  const columns = Array.isArray(item?.flex_columns) ? item.flex_columns : [];
  for (let index = 1; index < columns.length; index += 1) {
    const text = cleanSubtitle(columns[index]?.title);
    if (!text) continue;
    if (/^\d[\d.,]*\s*[KMB]?\s*(?:plays|views|listeners)$/i.test(text)) continue;
    return text;
  }
  return '';
}

function mapCard(item) {
  if (!item) return null;
  const id = item.id || item.video_id || item.playlist_id || '';
  if (!id) return null;
  const type = itemTypeOf(item);
  const artists = artistsOf(item);
  let title = txt(item.title) || txt(item.name);
  let subtitle = cleanSubtitle(item.subtitle) || subtitleFromColumns(item);

  if (!title && type === 'artist') {
    title = txt(item.name) || subtitle.replace(/^Artist\s*•?\s*/i, '');
  }
  if (!title && item.title?.runs) {
    title = item.title.runs.map((run) => txt(run.text)).join('');
  }
  if (!title) title = 'Unknown';

  if (!subtitle) {
    if (artists.length) subtitle = artists.map((artist) => artist.name).join(', ');
    else if (item.album) subtitle = txt(item.album.name);
    else if (item.views) subtitle = txt(item.views);
    else if (item.subscribers) subtitle = txt(item.subscribers);
  }

  if (type === 'artist' && subtitle === 'Artist') subtitle = 'Artist';

  const artistNames = artists.map((artist) => artist.name).join(', ');
  const isTrack = ['song', 'video', 'non_music_track', 'episode'].includes(type);
  // Album/single cards only expose the artist inside the byline. Keep it so
  // the renderer can link the name; a channel id is resolved on click.
  const bylineArtist = ['album', 'single', 'ep'].includes(type);

  return {
    id,
    title,
    subtitle,
    artist: artistNames || (isTrack || bylineArtist ? artistFromSubtitle(subtitle) : ''),
    thumb: thumbOf(item, id.length === 11 ? id : undefined),
    type,
    trackCount: type === 'playlist' ? trackCountOf(item, subtitle) : 0,
    duration: durationSeconds(item.duration),
    plays: playsOf(item),
    album: item.album ? { id: item.album.id || '', name: txt(item.album.name) } : null,
    artists,
    explicit: isExplicitItem(item),
  };
}

function mapTrack(item, fallback = {}) {
  if (!item) return null;
  const itemType = String(item.item_type || '').toLowerCase();
  if (itemType && !PLAYABLE_TYPES.has(itemType)) return null;
  const id = item.id || item.video_id || fallback.id || '';
  // Album, playlist and artist browse ids (MPREb_, VL..., UC...) are not
  // playable streams. Drop them instead of queuing a track that can only 400.
  if (!isVideoId(id)) return null;
  const artists = artistsOf(item);
  const artist =
    artists.map((entry) => entry.name).join(', ') ||
    txt(item.author?.name) ||
    fallback.artist ||
    '';
  const album = item.album
    ? { id: item.album.id || '', name: txt(item.album.name) }
    : fallback.album || null;
  // YouTube identifies a playlist entry, not just a video, with setVideoId.
  // It is required to move or remove one copy of a repeated video, so keep it
  // on playlist tracks. Other surfaces simply omit it.
  const setVideoId =
    String(item.set_video_id || item.setVideoId || fallback.setVideoId || '').trim() || '';
  return {
    id,
    title: txt(item.title) || txt(item.name) || fallback.title || 'Unknown',
    artist,
    artists: artists.length ? artists : fallback.artists || [],
    album,
    duration: durationSeconds(item.duration) || fallback.duration || 0,
    thumb: thumbOf(item, id.length === 11 ? id : undefined) || fallback.thumb || '',
    type: 'song',
    explicit: isExplicitItem(item) || Boolean(fallback.explicit),
    ...(setVideoId ? { setVideoId } : {}),
  };
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item) return false;
    const key = `${item.type}:${item.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function shelfTitle(section, index, fallbackList) {
  return (
    txt(section?.header?.title) ||
    txt(section?.title) ||
    fallbackList?.[index] ||
    'Made for you'
  );
}

function shelfItems(section) {
  const list = section?.contents || section?.items || [];
  return Array.isArray(list) ? list : [];
}

function mapShelf(section, index, fallbackTitle) {
  const items = dedupe(shelfItems(section).map(mapCard).filter(Boolean));
  if (!items.length) return null;
  return {
    title: shelfTitle(section, index, fallbackTitle ? [fallbackTitle] : []),
    items: items.slice(0, 20),
  };
}

async function home(history = []) {
  const yt = await client();
  const results = await Promise.allSettled([
    timeout(yt.music.getHomeFeed(), 25000, 'Home feed'),
    timeout(yt.music.getExplore(), 25000, 'Explore'),
    timeout(yt.music.search('trending songs'), 25000, 'Trending'),
  ]);

  const homeFeed = results[0].status === 'fulfilled' ? results[0].value : null;
  const explore = results[1].status === 'fulfilled' ? results[1].value : null;
  const trending = results[2].status === 'fulfilled' ? results[2].value : null;

  const shelves = [];
  const fallbackTitles = ['Trending now', 'Charts', 'Moods & genres', 'New releases', 'For you'];

  if (homeFeed?.sections) {
    homeFeed.sections.forEach((section, index) => {
      const shelf = mapShelf(section, index, fallbackTitles[index]);
      if (shelf) shelves.push(shelf);
    });
  }
  if (explore?.sections) {
    explore.sections.forEach((section, index) => {
      const shelf = mapShelf(section, index, ['Trending now', 'Moods & genres', 'New releases', 'Charts'][index]);
      if (shelf) shelves.push(shelf);
    });
  }

  let quickPicks = [];
  if (trending?.contents) {
    quickPicks = trending.contents
      .flatMap((section) => section.contents || [])
      .map(mapCard)
      .filter((card) => card && ['song', 'video', 'album', 'playlist'].includes(card.type));
  }
  if (quickPicks.length < 5) {
    quickPicks = shelves.flatMap((shelf) => shelf.items).filter((item) => item.type === 'song');
  }
  quickPicks = dedupe(quickPicks).slice(0, 10);

  const uniqueShelves = [];
  const seenTitles = new Set();
  for (const shelf of shelves) {
    const key = shelf.title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    uniqueShelves.push(shelf);
  }

  const jumpBack = dedupe(
    (history || [])
      .map((track) => ({ ...track, type: 'song', subtitle: track.artist, thumb: track.thumb }))
      .filter(Boolean)
  ).slice(0, 10);

  return {
    greeting: greetingForHour(),
    quickPicks,
    jumpBack,
    shelves: uniqueShelves.slice(0, 12),
  };
}

function greetingForHour() {
  const hour = new Date().getHours();
  if (hour < 5) return 'Still up?';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

// youtubei.js v18 wraps no moods or charts page, so both are plain browse calls
// (same approach as safeGetHistory). They are read-only and map onto the shared
// card/shelf shapes, which keeps Explore and Home visually consistent.
const MOODS_BROWSE_ID = 'FEmusic_moods_and_genres';
const MOOD_CATEGORY_BROWSE_ID = 'FEmusic_moods_and_genres_category';
const CHARTS_BROWSE_ID = 'FEmusic_charts';
const COUNTRY_KEY = /_country_menu_\d+([A-Z]{2})\s/;

async function browseParsed(body, label) {
  const yt = await client();
  return timeout(
    yt.actions.execute('/browse', { client: 'YTMUSIC', parse: true, ...body }),
    30000,
    label
  );
}

// A parsed browse response wraps the page in SingleColumnBrowseResults → Tab →
// SectionList, and the memo is the only stable way to reach that section list.
function responseSections(response) {
  const lists = response?.contents_memo?.getType?.({ type: 'SectionList' }) || [];
  for (const list of lists) {
    if (Array.isArray(list?.contents) && list.contents.length) return list.contents;
  }
  const contents = response?.contents;
  if (Array.isArray(contents)) return contents;
  const node = typeof contents?.item === 'function' && contents.is_node ? contents.item() : null;
  const tab = Array.from(node?.tabs || [])[0];
  const sections = tab?.content?.contents;
  return Array.isArray(sections) ? sections : [];
}

async function moodCategories() {
  const response = await browseParsed({ browseId: MOODS_BROWSE_ID }, 'Moods');
  const grids = response?.contents_memo?.getType({ type: 'Grid' }) || [];
  const sections = [];
  for (const grid of grids) {
    const items = (grid.items || [])
      .map((item) => {
        const params = String(item?.endpoint?.payload?.params || '');
        const title = txt(item?.button_text);
        return params && title ? { title, params } : null;
      })
      .filter(Boolean);
    if (items.length) sections.push({ title: txt(grid.header?.title) || 'Browse', items });
  }
  return sections;
}

async function mood(params) {
  const value = String(params || '').trim();
  if (!value) throw new Error('Missing mood category');
  const response = await browseParsed(
    { browseId: MOOD_CATEGORY_BROWSE_ID, params: value },
    'Mood'
  );
  const shelves = [];
  for (const [index, section] of responseSections(response).entries()) {
    if (!['MusicCarouselShelf', 'MusicShelf'].includes(section?.type)) continue;
    const shelf = mapShelf(section, index);
    if (shelf) shelves.push(shelf);
  }
  const header = (response?.header_memo?.getType?.({ type: 'MusicHeader' }) || [])[0];
  return { title: txt(header?.title) || txt(response?.header?.title), shelves };
}

// The chart country menu exposes a form entity key instead of the ISO code, but
// the key is base64 of `..._country_menu_<id><CC> ...`. A missing code only
// drops that option from the picker, never the charts themselves.
function countryCodeOf(option) {
  const key = String(option?.form_item_entity_key || '');
  if (!key) return '';
  try {
    const decoded = Buffer.from(key.replace(/%3D/gi, '='), 'base64').toString('latin1');
    const match = decoded.match(COUNTRY_KEY);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

async function charts(country = '') {
  const code = String(country || '').trim().toUpperCase();
  const body = { browseId: CHARTS_BROWSE_ID };
  if (/^[A-Z]{2}$/.test(code)) body.formData = { selectedValues: [code] };
  const response = await browseParsed(body, 'Charts');

  const shelves = [];
  for (const [index, section] of responseSections(response).entries()) {
    if (section?.type !== 'MusicCarouselShelf') continue;
    const shelf = mapShelf(section, index);
    if (!shelf) continue;
    // Podcast shows have no page in this app, so a chart of them would only
    // produce dead cards. Drop them (and any shelf left empty).
    const items = shelf.items.filter((item) => item.type !== 'podcast_show');
    if (!items.length) continue;
    const ranked = items[0].type === 'artist';
    shelves.push({
      ...shelf,
      items: ranked ? items.map((item, position) => ({ ...item, rank: position + 1 })) : items,
    });
  }

  const button = (response?.contents_memo?.getType({ type: 'MusicSortFilterButton' }) || [])[0];
  const countries = (button?.menu?.options || [])
    .map((option) => ({ title: txt(option.title), code: countryCodeOf(option) }))
    .filter((entry) => entry.title && entry.code);

  return { selected: txt(button?.title), countries, shelves };
}

const SEARCH_TYPE_BOOST = {
  artist: 30,
  album: 15,
  playlist: 10,
  song: 5,
  video: 3,
};

// Query and result text share one normalized form: case, accents, punctuation
// and spacing do not affect matching. `\p{L}` keeps non-Latin searches intact.
function normalizeSearchText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function searchTextScore(value, query, compactQuery) {
  const text = normalizeSearchText(value);
  if (!text) return 0;
  if (text === query) return 120;
  const compact = text.replace(/\s+/g, '');
  if (compactQuery && compact === compactQuery) return 110;
  if (text.startsWith(`${query} `)) return 80;
  if (compactQuery && compact.startsWith(compactQuery)) return 70;
  const tokens = query.split(' ').filter(Boolean);
  if (!tokens.length) return 0;
  const textTokens = text.split(' ');
  if (tokens.every((token) => textTokens.includes(token))) return 60;
  if (tokens.every((token) => textTokens.some((entry) => entry.startsWith(token)))) return 50;
  if (tokens.every((token) => text.includes(token))) return 35;
  return 0;
}

function isProfileArtist(item) {
  return item?.type === 'artist' && /^profile\b/i.test(String(item.subtitle || ''));
}

// Big channels are the entity users mean; a tiny channel with an identical
// name is not. The audience line is the only popularity signal in the row.
function artistAudience(item) {
  const match = String(item?.subtitle || '').match(
    /([\d.,]+)\s*([KMB])?\s*(?:monthly audience|subscribers)/i
  );
  if (!match) return 0;
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[String(match[2] || '').toUpperCase()] || 1;
  const value = Number(match[1].replace(/,/g, '')) * scale;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function artistAudienceBoost(item) {
  const value = artistAudience(item);
  return value ? Math.min(25, Math.round(Math.log10(value + 1) * 5)) : 0;
}

const SIGNIFICANT_ARTIST_AUDIENCE = 100000;

// The card shelf is YouTube's own top result, so trust it. Without one, a tiny
// channel that happens to share the query should not beat an exact album,
// playlist or song (for example, searching "greatest hits").
function pickTopResult(ranked, cardTop, query) {
  if (cardTop && !isProfileArtist(cardTop)) return cardTop;
  const eligible = ranked.filter((entry) => entry.score > 0 && !isProfileArtist(entry.item));
  const pool = eligible.length ? eligible : ranked;
  const best = pool[0]?.item || null;
  if (!best || best.type !== 'artist' || artistAudience(best) >= SIGNIFICANT_ARTIST_AUDIENCE) {
    return best;
  }
  const normalized = normalizeSearchText(query);
  const alternative = pool.find(
    (entry) =>
      ['album', 'playlist', 'song', 'video', 'episode'].includes(entry.item.type) &&
      normalizeSearchText(entry.item.title || entry.item.name) === normalized
  );
  return alternative?.item || best;
}

// Title matches dominate, then the artist byline, then the subtitle. Type and
// official-channel boosts only apply to a real match so an unrelated album
// cannot win just because it is an album.
function searchScore(item, query, compactQuery) {
  if (!item) return 0;
  const titleScore = searchTextScore(item.title || item.name, query, compactQuery);
  const artistScore = searchTextScore(
    [item.artist, ...(item.artists || []).map((artist) => artist.name)].filter(Boolean).join(' '),
    query,
    compactQuery
  );
  const subtitleScore = searchTextScore(item.subtitle, query, compactQuery);
  let score = titleScore;
  if (artistScore) score = Math.max(score, Math.round(artistScore * 0.75));
  if (subtitleScore) score = Math.max(score, Math.round(subtitleScore * 0.2));
  if (score <= 0) return 0;
  score += SEARCH_TYPE_BOOST[item.type] || 0;
  if (item.type === 'artist') {
    if (/^artist\b/i.test(String(item.subtitle || ''))) score += 20;
    score += artistAudienceBoost(item);
    if (isProfileArtist(item)) score -= 35;
  }
  return score;
}

// YouTube's card shelf is its strongest relevance signal. Give that exact
// result a bonus so it stays on top unless another result is clearly better.
const SEARCH_CARD_TOP_BONUS = 80;

function rankSearchResults(items, query, topKey = '') {
  const normalized = normalizeSearchText(query);
  const compact = normalized.replace(/\s+/g, '');
  return items
    .map((item, index) => {
      let score = searchScore(item, normalized, compact);
      if (topKey && `${item.type}:${item.id}` === topKey) score += SEARCH_CARD_TOP_BONUS;
      return { item, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

function subtitleArtist(subtitle) {
  const parts = String(subtitle || '')
    .split('•')
    .map((part) => part.trim());
  return parts.length > 1 ? parts[1] : '';
}

// The first MusicCardShelf is YouTube Music's "top result" card. Its own
// title/subtitle/on_tap carry the real result; the items under `contents` are
// just previews (artist top songs, album tracks, or unrelated radio picks).
function cardFromCardShelf(section) {
  if (!section || section.type !== 'MusicCardShelf') return null;
  const subtitle = cleanSubtitle(section.subtitle);
  const prefix = (subtitle.split('•')[0] || '').trim().toLowerCase();
  const titlePrefix = (txt(section.title).split('•')[0] || '').trim().toLowerCase();
  // A radio card is generated from the query, not a real entity; it has no
  // stable title or id worth showing as the top result. Its title starts with
  // "Radio" and its subtitle is a list of artists, not a type byline.
  if (prefix === 'radio' || titlePrefix === 'radio') return null;
  const onTap = section.on_tap?.payload || {};
  const playButton = (section.buttons || []).find((button) => /^play$/i.test(txt(button?.text)));
  const videoId = onTap.videoId || playButton?.endpoint?.payload?.videoId || '';
  const browseId = onTap.browseId || '';
  let type = '';
  if (videoId) {
    type = prefix === 'song' ? 'song' : 'video';
  } else if (prefix === 'artist') {
    type = 'artist';
  } else if (prefix === 'album') {
    type = 'album';
  } else if (prefix === 'playlist') {
    type = 'playlist';
  } else if (prefix === 'episode') {
    type = 'episode';
  } else if (prefix === 'podcast') {
    type = 'podcast_show';
  } else if (browseId.startsWith('MPRE')) {
    type = 'album';
  } else if (browseId.startsWith('UC')) {
    type = 'artist';
  } else if (browseId.startsWith('VL') || browseId.startsWith('RD')) {
    type = 'playlist';
  }
  const id = videoId || browseId;
  if (!type || !id) return null;
  const isTrack = ['song', 'video', 'episode'].includes(type);
  // Album and single headers keep the artist in the byline, not as a field.
  // Link it by name; the renderer resolves the channel through search.
  const bylineArtist = ['album', 'single', 'ep'].includes(type);
  const artist = isTrack || bylineArtist ? subtitleArtist(subtitle) : '';
  const durationText =
    subtitle
      .split('•')
      .map((part) => part.trim())
      .reverse()
      .find((part) => /^\d+:\d{2}$/.test(part)) || '';
  const playsMatch = subtitle.match(/([\d.,]+\s*[KMB]?\s*(?:plays|views|listeners))/i);
  return {
    id,
    title: txt(section.title) || 'Unknown',
    subtitle,
    artist,
    thumb: bestThumb(section.thumbnail) || (videoId ? videoThumb(videoId) : ''),
    type,
    duration: durationSeconds(durationText),
    plays: playsMatch ? playsMatch[1] : '',
    album: null,
    artists: artist ? [{ name: artist, id: '' }] : [],
    explicit: isExplicitItem(section),
  };
}

function cardsFromSearch(result) {
  const cards = [];
  for (const section of result?.contents || []) {
    if (!section) continue;
    if (section.type === 'MusicCardShelf') {
      const top = cardFromCardShelf(section);
      if (top) cards.push(top);
      // Artist top cards preview their top songs; album/playlist cards preview
      // their tracks. Song/video/radio cards preview unrelated uploads, so skip
      // those instead of pushing covers and radio filler into the song list.
      const radioCard =
        /^radio\b/i.test(cleanSubtitle(section.title)) ||
        /^radio\b/i.test(cleanSubtitle(section.subtitle));
      const includePreviews =
        !radioCard && (!top || ['artist', 'album', 'playlist', 'podcast_show'].includes(top.type));
      if (includePreviews) {
        for (const item of section.contents || []) {
          const card = mapCard(item);
          if (!card) continue;
          // Artist top-song previews inherit the artist from the card header
          // because those rows carry only the type and duration.
          if (top?.type === 'artist' && !card.artist) {
            card.artist = top.title;
            card.artists = [{ name: top.title, id: top.id }];
          }
          cards.push(card);
        }
      }
      continue;
    }
    for (const item of section.contents || section.items || []) {
      const card = mapCard(item);
      if (card) cards.push(card);
    }
  }
  return cards;
}

async function search(query, options = {}) {
  const songsOnly = Boolean(options.songsOnly);
  const q = String(query || '').replace(/\s+/g, ' ').trim();
  if (!q) {
    return { query: '', top: null, songs: [], albums: [], artists: [], playlists: [], videos: [], all: [] };
  }
  const yt = await client();
  const typed = q.length > 1;
  // General search ranks songs well but often returns related artists and user
  // profiles instead of the exact artist. Typed searches run in parallel and
  // cost about the same wall time as the general search alone.
  const [generalResult, artistResult, albumResult, playlistResult] = await Promise.all([
    timeout(yt.music.search(q), 30000, 'Search'),
    typed ? timeout(yt.music.search(q, { type: 'artist' }), 20000, 'Artist search').catch(() => null) : null,
    typed ? timeout(yt.music.search(q, { type: 'album' }), 20000, 'Album search').catch(() => null) : null,
    typed ? timeout(yt.music.search(q, { type: 'playlist' }), 20000, 'Playlist search').catch(() => null) : null,
  ]);

  const typedArtists = cardsFromSearch(artistResult).filter((item) => item.type === 'artist');
  const typedAlbums = cardsFromSearch(albumResult).filter((item) => item.type === 'album');
  const typedPlaylists = cardsFromSearch(playlistResult).filter((item) =>
    ['playlist', 'podcast_show'].includes(item.type)
  );
  const general = cardsFromSearch(generalResult);
  const cardShelf = (generalResult?.contents || []).find((section) => section?.type === 'MusicCardShelf');
  const cardTop = cardShelf ? cardFromCardShelf(cardShelf) : null;
  // Typed results come first so their richer bylines win the dedupe against the
  // general search's profile/album rows. Songs-only drops music video uploads
  // before ranking so the top result cannot be a video either.
  const unique = dedupe([...typedArtists, ...typedAlbums, ...typedPlaylists, ...general]).filter(
    (item) => !songsOnly || item.type !== 'video'
  );
  await Promise.all([enrichMissingDurations(unique, 16), enrichMissingArtists(unique)]);

  // YouTube's own top card keeps its place through the bonus, while an exact
  // artist match (for example, searching "Ice Cube") can still outrank a weak
  // card. Albums, playlists and songs otherwise keep their source order so an
  // obscure exact-title upload cannot jump above relevant results.
  const usableCardTop = songsOnly && cardTop?.type === 'video' ? null : cardTop;
  const topKey = usableCardTop ? `${usableCardTop.type}:${usableCardTop.id}` : '';
  const ranked = rankSearchResults(unique, q, topKey);
  const top = pickTopResult(ranked, usableCardTop, q);

  const songs = unique
    .filter((item) => ['song', 'video', 'non_music_track', 'episode'].includes(item.type))
    .slice(0, 20);
  const albums = unique.filter((item) => item.type === 'album').slice(0, 12);
  const rankedArtists = ranked.map((entry) => entry.item).filter((item) => item.type === 'artist');
  const officialArtists = rankedArtists.filter((item) => !isProfileArtist(item));
  // Profiles named after the query are noise when the real channel is present.
  const artists = (officialArtists.length ? officialArtists : rankedArtists).slice(0, 12);
  const playlists = unique
    .filter((item) => item.type === 'playlist' || item.type === 'podcast_show')
    .slice(0, 12);
  const videos = songsOnly ? [] : unique.filter((item) => item.type === 'video').slice(0, 12);
  const all = dedupe([...(top ? [top] : []), ...songs, ...albums, ...artists, ...playlists]);

  return {
    query: q,
    top,
    songs,
    albums,
    artists,
    playlists,
    videos,
    all,
  };
}

async function suggestions(query) {
  if (!query || !query.trim()) return [];
  const yt = await client();
  const sections = await timeout(yt.music.getSearchSuggestions(query.trim()), 12000, 'Suggestions');
  const out = [];
  for (const section of sections || []) {
    for (const entry of section.contents || []) {
      const value = txt(entry.suggestion);
      if (value) out.push(value);
    }
  }
  return [...new Set(out)].slice(0, 10);
}

async function album(id) {
  const yt = await client();
  const data = await timeout(yt.music.getAlbum(id), 30000, 'Album');
  const header = data?.header;
  const title = txt(header?.title) || 'Album';
  const artistName = txt(header?.strapline_text_one);
  const artistId = header?.strapline_text_one?.endpoint?.payload?.browseId || '';
  const thumb = thumbOf(header, '');
  const tracks = (data?.contents || [])
    .map((item) =>
      mapTrack(item, {
        artist: artistName,
        artists: artistName ? [{ name: artistName, id: artistId }] : [],
        album: { id, name: title },
        thumb,
      })
    )
    .filter(Boolean);

  await enrichMissingDurations(tracks);

  const shelves = (data?.sections || [])
    .map((section, index) => mapShelf(section, index))
    .filter(Boolean);

  return {
    kind: 'album',
    id,
    playlistId: albumPlaylistId(header),
    title,
    subtitle: cleanSubtitle(header?.subtitle),
    description: txt(header?.description),
    artist: artistName,
    artistId: header?.strapline_text_one?.endpoint?.payload?.browseId || '',
    thumb,
    meta: cleanSubtitle(header?.second_subtitle),
    tracks,
    shelves,
  };
}

function normalizeOwnerName(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// The playlist parser returns the inner MusicResponsiveHeader before the
// MusicEditablePlaylistDetailHeader wrapper, so `data.header` alone cannot tell
// an owned playlist apart. Check the header actions as well: an owned playlist
// has an Edit button and a Delete playlist menu item; a public playlist does
// not. The author fallback covers pages whose buttons are localized or missing.
function playlistHeaderOwned(header) {
  if (!header) return false;
  const buttons = Array.isArray(header.buttons) ? header.buttons : [];
  for (const button of buttons) {
    if (!button) continue;
    if (button.type === 'MusicEditablePlaylistDetailHeader') return true;
    const labels = [button.text, button.label, button.tooltip]
      .map((value) => txt(value))
      .filter(Boolean);
    if (labels.some((label) => /(^|\b)edit(\s+playlist)?(\b|$)/i.test(label))) return true;
    if (button.icon_type && /^EDIT/i.test(String(button.icon_type))) return true;
    const menuItems = [
      ...(Array.isArray(button.items) ? button.items : []),
      ...(Array.isArray(button.flexible_items) ? button.flexible_items : []),
    ];
    for (const item of menuItems) {
      const text = [item?.text, item?.title, item?.label]
        .map((value) => txt(value))
        .filter(Boolean)
        .join(' ');
      if (/(^|\b)(delete|remove)\s+playlist(\b|$)/i.test(text)) return true;
      if (/(^|\b)edit(\s+playlist)?(\b|$)/i.test(text)) return true;
    }
  }
  const author = normalizeOwnerName(
    txt(header.strapline_text_one) || txt(header.author?.name) || txt(header.author)
  );
  const account = normalizeOwnerName(auth?.accountName);
  const handle = normalizeOwnerName(auth?.accountChannelHandle);
  return Boolean(
    author &&
      author !== 'n/a' &&
      author !== 'various artists' &&
      (author === account || author === handle)
  );
}

function mapPlaylistPage(data, id, options = {}) {
  // Owned playlists wrap the responsive header in an editable header. The
  // wrapper carries the ownership signal; the inner header carries the title,
  // subtitle, thumbnail and buttons used by the UI. `options.owned` comes from
  // the raw browse memo because youtubei.js exposes the inner header first.
  const rawHeader = data?.header;
  const wrapper = rawHeader?.type === 'MusicEditablePlaylistDetailHeader' ? rawHeader : null;
  const header = wrapper?.header || rawHeader;
  const owned = Boolean(
    options.owned || wrapper || rawHeader?.edit_header || playlistHeaderOwned(header)
  );
  const title = txt(header?.title) || 'Playlist';
  const thumb = thumbOf(header, '');
  const total = Number(String(data?.info?.total_items ?? '').replace(/[^\d]/g, '')) || 0;
  // Only a playlist that can be saved to the account library renders the
  // bookmark toggle. Your own playlists and system lists (Liked Music, Library)
  // have no toggle; calling /like/like on them returns 403/404 upstream.
  const buttons = Array.isArray(header?.buttons) ? header.buttons : [];
  const savable = !owned && buttons.some((button) => button?.type === 'ToggleButton');
  return {
    kind: 'playlist',
    id,
    remotePlaylistId: normalizePlaylistId(id),
    owned,
    remoteOwned: owned,
    savable,
    title,
    subtitle: cleanSubtitle(header?.subtitle),
    description: txt(header?.description),
    thumb,
    meta: cleanSubtitle(header?.second_subtitle),
    total,
    complete: true,
    tracks: [],
    shelves: [],
  };
}

function playlistShelfOf(data) {
  let found = null;
  const visit = (node) => {
    if (found || !node || typeof node !== 'object') return;
    if (node.musicPlaylistShelfRenderer?.contents) {
      found = node.musicPlaylistShelfRenderer;
      return;
    }
    if (node.musicPlaylistShelfContinuation?.contents) {
      found = node.musicPlaylistShelfContinuation;
      return;
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(data);
  return found;
}

// YouTube returns playlist entry ids as playlistSetVideoId inside each item's
// playlistItemData. youtubei.js maps the video but not that field, so pull the
// raw renderer data as well: setVideoId is what makes a move target one entry
// and what keeps duplicate songs distinguishable.
function playlistPageEntries(data) {
  const entries = [];
  let continuation = '';
  const collect = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      const renderer = item?.musicResponsiveListItemRenderer;
      const playlistItem = renderer?.playlistItemData;
      if (playlistItem?.videoId) {
        entries.push({
          videoId: String(playlistItem.videoId),
          setVideoId: String(
            playlistItem.playlistSetVideoId || playlistItem.setVideoId || ''
          ).trim(),
          // youtubei.js drops the MusicInlineBadge when it maps the row, so the
          // explicit flag has to come from the raw renderer.
          explicit: isExplicitItem(renderer),
        });
      }
      const cont = item?.continuationItemRenderer;
      const token =
        cont?.continuationEndpoint?.continuationCommand?.token ||
        cont?.button?.buttonRenderer?.command?.continuationCommand?.token ||
        '';
      if (token) continuation = token;
    }
  };
  const shelf = playlistShelfOf(data);
  const actions = Array.isArray(data?.onResponseReceivedActions)
    ? data.onResponseReceivedActions
    : [];
  const action = actions.find(
    (entry) => entry?.appendContinuationItemsAction || entry?.reloadContinuationItemsCommand
  );
  const actionItems =
    action?.appendContinuationItemsAction?.continuationItems ||
    action?.reloadContinuationItemsCommand?.continuationItems;
  if (Array.isArray(actionItems) && actionItems.length) {
    collect(actionItems);
  } else if (shelf?.contents) {
    collect(shelf.contents);
  } else if (data?.continuationContents?.musicPlaylistShelfContinuation?.contents) {
    collect(data.continuationContents.musicPlaylistShelfContinuation.contents);
  }
  return { entries, continuation };
}

function applyPlaylistSetVideoIds(tracks, entries) {
  if (!entries.length) return tracks;
  // Explicit is a property of the video, not of one playlist entry, so mark
  // every matching row even when duplicates carry different entry ids.
  const explicitIds = new Set(
    entries.filter((entry) => entry.explicit).map((entry) => entry.videoId)
  );
  for (const track of tracks) {
    if (explicitIds.has(track.id)) track.explicit = true;
  }
  const byVideoId = new Map();
  for (const entry of entries) {
    if (!entry.videoId || !entry.setVideoId) continue;
    if (!byVideoId.has(entry.videoId)) byVideoId.set(entry.videoId, []);
    byVideoId.get(entry.videoId).push(entry.setVideoId);
  }
  const used = new Map();
  for (const track of tracks) {
    const candidates = byVideoId.get(track.id);
    if (!candidates?.length) continue;
    const index = used.get(track.id) || 0;
    if (index < candidates.length) track.setVideoId = candidates[index];
    used.set(track.id, index + 1);
  }
  return tracks;
}

function playlistTracksOf(page, thumb, entries = []) {
  const tracks = (page?.contents || page?.items || [])
    .map((item) =>
      mapTrack(item, {
        album: null,
        thumb,
      })
    )
    .filter(Boolean);
  return applyPlaylistSetVideoIds(tracks, entries);
}

// Two copies of the same video are distinct playlist entries when their
// setVideoIds differ. Keep both; only collapse an exact repeat that carries
// the same entry id.
function dedupePlaylistTracks(tracks) {
  const seen = new Set();
  return tracks.filter((track) => {
    if (!track) return false;
    if (!track.setVideoId) return true;
    const key = `${track.id}:${track.setVideoId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Read the first page from the raw browse response so the editable-header
// wrapper is visible in the memo. youtubei.js's Playlist.header exposes the
// inner MusicResponsiveHeader first, which does not carry the ownership type.
async function fetchPlaylistFirstPage(yt, id) {
  const browseId = String(id || '').startsWith('VL') ? String(id) : `VL${id}`;
  const response = await yt.actions.execute('/browse', {
    client: 'YTMUSIC',
    browseId,
  });
  if (!response?.data) {
    const page = await yt.music.getPlaylist(id);
    return { page, owned: false, raw: null };
  }
  let owned = false;
  try {
    const parsed = Parser.parseResponse(response.data);
    owned = Boolean(parsed.contents_memo?.has('MusicEditablePlaylistDetailHeader'));
  } catch {
    // Fall through to the header-action check in mapPlaylistPage.
  }
  return { page: new YTMusic.Playlist(response, yt.actions), owned, raw: response.data };
}

async function fetchPlaylistContinuation(yt, token) {
  return yt.actions.execute('/browse', {
    client: 'YTMUSIC',
    continuation: token,
  });
}

async function fetchPlaylistPages(yt, id) {
  const first = await timeout(fetchPlaylistFirstPage(yt, id), 30000, 'Playlist');
  const firstInfo = first.raw
    ? playlistPageEntries(first.raw)
    : { entries: [], continuation: '' };
  const pages = [{ page: first.page, entries: firstInfo.entries }];
  let token = firstInfo.continuation;
  let lastPage = first.page;
  let complete = true;
  // A long playlist arrives in pages. Pull sync must see every page before it
  // removes local tracks, otherwise a partial fetch would look like a remote
  // deletion. Stop at 20 pages (~2000 tracks) and mark the result incomplete.
  // Fetch the continuation from the raw response so the playlistSetVideoIds of
  // later pages are available too.
  for (let index = 0; index < 20 && token; index += 1) {
    let response;
    try {
      response = await timeout(
        fetchPlaylistContinuation(yt, token),
        30000,
        'Playlist page'
      );
    } catch {
      complete = false;
      break;
    }
    const raw = response?.data;
    if (!raw) {
      complete = false;
      break;
    }
    let page;
    try {
      page = new YTMusic.Playlist(response, yt.actions);
    } catch {
      complete = false;
      break;
    }
    const info = playlistPageEntries(raw);
    pages.push({ page, entries: info.entries });
    lastPage = page;
    token = info.continuation;
  }
  // A page that still reports a continuation but exposed no token means the
  // raw shape changed. Treat the pull as incomplete so sync never deletes
  // tracks that simply were not fetched.
  if (token || lastPage?.has_continuation) complete = false;
  const mapped = mapPlaylistPage(first.page, id, { owned: first.owned });
  mapped.complete = complete;
  mapped.tracks = dedupePlaylistTracks(
    pages.flatMap((entry) => playlistTracksOf(entry.page, mapped.thumb, entry.entries))
  );
  await enrichMissingDurations(mapped.tracks);
  return mapped;
}

async function playlist(id) {
  const yt = await client();
  return fetchPlaylistPages(yt, id);
}

// Pull sync must use the saved account session, never the anonymous fallback:
// a private playlist fetched anonymously would look empty or missing. A missing
// playlist page is reported as not-found rather than an expired session when a
// session is still loaded.
async function pullPlaylist(id) {
  const value = normalizePlaylistId(id);
  if (!value) {
    throw new MusicWriteError('Invalid playlist', { code: 'invalid', status: 400 });
  }
  try {
    const yt = await authedClient();
    return await fetchPlaylistPages(yt, value);
  } catch (error) {
    const normalized = classifyWriteError(error);
    if (
      normalized.code === 'auth' &&
      auth &&
      /Page contents not found/i.test(String(error?.message || error))
    ) {
      throw new MusicWriteError('Playlist not found', { code: 'not-found', status: 404, cause: error });
    }
    throw normalized;
  }
}

async function artist(id) {
  const yt = await client();
  const data = await timeout(yt.music.getArtist(id), 30000, 'Artist');
  const header = data?.header;
  const name = txt(header?.title) || 'Artist';
  const description = txt(header?.description);
  const shelves = [];
  let topSongs = [];

  for (const [index, section] of (data?.sections || []).entries()) {
    if (section?.type === 'MusicShelf') {
      const mapped = (section.contents || [])
        .map((item) => mapTrack(item, { artist: name }))
        .filter(Boolean);
      topSongs.push(...mapped);
    } else {
      const shelf = mapShelf(section, index);
      if (shelf) shelves.push(shelf);
    }
  }

  if (topSongs.length < 6) {
    try {
      const found = await timeout(yt.music.search(name), 20000, 'Artist songs');
      const extra = (found?.contents || [])
        .flatMap((section) => section.contents || [])
        .map((item) => mapTrack(item, { artist: name }))
        .filter((track) => {
          if (!track) return false;
          const haystack = `${track.artist} ${track.title}`.toLowerCase();
          return haystack.includes(name.toLowerCase());
        });
      topSongs = dedupe([...topSongs, ...extra]).slice(0, 12);
    } catch {
      // Keep whatever the artist page gave us.
    }
  }

  const thumb =
    thumbOf(header, '') ||
    topSongs[0]?.thumb ||
    shelves.flatMap((shelf) => shelf.items)[0]?.thumb ||
    '';

  const subscription = header?.subscription_button;
  const channelId =
    subscription?.channel_id ||
    subscription?.service_endpoints?.[0]?.payload?.channelIds?.[0] ||
    (/^UC[A-Za-z0-9_-]{10,}$/.test(id) ? id : '');

  const tracks = dedupe(topSongs).slice(0, 15);
  await enrichMissingDurations(tracks, 15);

  return {
    kind: 'artist',
    id,
    channelId,
    subscribed: Boolean(subscription?.subscribed),
    title: name,
    subtitle: cleanSubtitle(header?.subtitle) || 'Artist',
    description,
    thumb,
    meta: cleanSubtitle(header?.second_subtitle),
    tracks,
    shelves,
  };
}

async function radio(videoId) {
  const yt = await client();
  const data = await timeout(yt.music.getUpNext(videoId, true), 25000, 'Radio');
  const tracks = (data?.contents || [])
    .map((item) => mapTrack(item))
    .filter((track) => track && track.id !== videoId);
  const result = dedupe(tracks).slice(0, 40);
  await enrichMissingDurations(result);
  return result;
}

async function lyricsFromYouTube(videoId) {
  try {
    const yt = await client();
    const data = await timeout(yt.music.getLyrics(videoId), 20000, 'Lyrics');
    const text = txt(data?.description);
    if (!text) return null;
    return { source: 'YouTube Music', plain: text, synced: [] };
  } catch {
    return null;
  }
}

const metaCache = new Map();

function cleanArtistName(value) {
  return String(value || '')
    .replace(/\s*-\s*Topic$/i, '')
    .trim();
}

async function trackMeta(videoId) {
  if (!isVideoId(videoId)) throw new Error('Invalid video id');
  if (metaCache.has(videoId)) return metaCache.get(videoId);
  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&format=json`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'JustBeat-Desktop/1.0' },
  });
  if (!response.ok) throw new Error('Track not found');
  const data = await response.json();
  const artist = cleanArtistName(data.author_name);
  const value = {
    id: videoId,
    title: data.title || 'Unknown',
    artist,
    artists: artist ? [{ name: artist, id: '' }] : [],
    album: null,
    duration: 0,
    thumb: data.thumbnail_url || videoThumb(videoId),
    type: 'song',
  };
  metaCache.set(videoId, value);
  if (metaCache.size > 1000) {
    const oldest = metaCache.keys().next().value;
    if (oldest) metaCache.delete(oldest);
  }
  return value;
}

const durationCache = new Map();

async function videoDuration(videoId) {
  if (!isVideoId(videoId)) return 0;
  if (durationCache.has(videoId)) return durationCache.get(videoId);
  const yt = await client();
  const info = await timeout(yt.getBasicInfo(videoId), 8000, 'Video metadata');
  const duration = Math.round(Number(info?.basic_info?.duration) || 0);
  durationCache.set(videoId, duration);
  if (durationCache.size > 1000) {
    const oldest = durationCache.keys().next().value;
    if (oldest) durationCache.delete(oldest);
  }
  return duration;
}

// Album tracks in YouTube Music search often arrive without a length column.
// Resolve those few from the player response so the row can show mm:ss instead
// of a dash. Results are cached and capped so a search never fans out widely.
async function enrichMissingDurations(items, limit = 8) {
  const targets = items.filter((item) => !item.duration && isVideoId(item.id)).slice(0, limit);
  if (!targets.length) return;
  await Promise.allSettled(
    targets.map(async (item) => {
      try {
        const duration = await videoDuration(item.id);
        if (duration > 0) item.duration = duration;
      } catch {
        // Keep the row's fallback when the player metadata is unavailable.
      }
    })
  );
}

async function enrichMissingArtists(items) {
  const targets = items
    .filter((item) => !item.artist && /^[A-Za-z0-9_-]{11}$/.test(item.id))
    .slice(0, 16);
  if (!targets.length) return;
  await Promise.allSettled(
    targets.map(async (item) => {
      try {
        const meta = await timeout(trackMeta(item.id), 5000, 'Track metadata');
        if (!meta.artist) return;
        item.artist = meta.artist;
        item.artists = meta.artists;
        if (!item.thumb) item.thumb = meta.thumb;
      } catch {
        // Keep the search item as-is when enrichment is unavailable.
      }
    })
  );
}

async function verifySession(session) {
  const yt = await createClient(session);
  const info = await timeout(yt.account.getInfo(), 20000, 'Account check');
  const section = info?.contents;
  const items = [...(section?.contents || [])];
  const item = items.find((entry) => entry?.type === 'AccountItem') || items[0];
  if (!item) throw new Error('YouTube Music did not return an account');
  const account = {
    name: txt(item.account_name),
    email: txt(item.account_byline),
    channelHandle: txt(item.channel_handle),
  };
  if (!account.name) throw new Error('YouTube Music did not return an account name');
  if (!account.email) throw new Error('YouTube Music did not return an account email');
  if (!account.channelHandle) throw new Error('YouTube Music did not return a channel handle');
  return account;
}

let libraryEmptyLogged = false;

async function safeGetLibrary(ytOverride = null) {
  const yt = ytOverride || (await client());
  try {
    const library = await timeout(yt.music.getLibrary(), 30000, 'Library');
    const cards = [];
    for (const section of library.contents || []) {
      for (const item of section?.contents || section?.items || []) {
        const card = mapCard(item);
        if (card) cards.push(card);
      }
    }
    const playlists = dedupe(cards.filter((card) => card.type === 'playlist'));
    return { playlists, empty: playlists.length === 0 };
  } catch (error) {
    const message = String(error?.message || '');
    if (/Expected node of any type Grid, MusicShelf, got ItemSection/i.test(message)) {
      if (!libraryEmptyLogged) {
        libraryEmptyLogged = true;
        console.warn('[ytmusic] Account library is empty; youtubei.js could not parse the page:', error);
      }
      return { playlists: [], empty: true };
    }
    throw error;
  }
}

let historyUnsupportedLogged = false;

function isHistoryShapeError(error) {
  return /Expected node|Unexpected response|Cannot read propert|is not a function/i.test(
    String(error?.message || '')
  );
}

function historyUnsupported(error) {
  if (!historyUnsupportedLogged) {
    historyUnsupportedLogged = true;
    console.warn('[ytmusic] YouTube Music history is not available:', error?.message || error);
  }
  return { available: false, tracks: [] };
}

// youtubei.js v18 has no `music.getHistory()`. The YT Music history page is a
// regular browse, so ask for it directly and map the responsive track items.
async function safeGetHistory(ytOverride = null) {
  const yt = ytOverride || (await client());
  let response;
  try {
    response = await timeout(
      yt.actions.execute('/browse', { browseId: 'FEmusic_history', client: 'YTMUSIC', parse: true }),
      30000,
      'History'
    );
  } catch (error) {
    if (isHistoryShapeError(error)) return historyUnsupported(error);
    throw error;
  }
  if (!response?.contents_memo) return historyUnsupported('History page did not parse');
  let items = [];
  try {
    items = response.contents_memo.getType({ type: 'MusicResponsiveListItem' }) || [];
  } catch (error) {
    return historyUnsupported(error);
  }
  if (!items.length) {
    // A signed-out/expired cookie gets a browse page with a Message like
    // "Sign in to view your history" instead of a parser error. Treat that as
    // an auth failure so the server can clear the session and return 401.
    let message = '';
    try {
      const messages = response.contents_memo.getType({ type: 'Message' }) || [];
      message = messages.map((entry) => String(entry?.text || '')).join(' ');
    } catch {
      // Keep the empty result when the message shape is unreadable.
    }
    if (/sign in/i.test(message)) {
      throw new Error('You must be signed in to view YouTube Music history');
    }
  }
  const tracks = dedupe(items.map((item) => mapTrack(item)).filter(Boolean)).slice(0, 100);
  await enrichMissingDurations(tracks);
  return { available: true, tracks };
}

// The account Library tabs are plain browse pages. youtubei.js only wraps the
// landing page (music.getLibrary()), so ask each tab for its own browse id and
// follow the continuation token until the list ends. `VLLM` is the Liked Music
// auto-playlist, which keeps the account's liked order.
const ACCOUNT_LIBRARY_BROWSE = {
  playlists: 'FEmusic_liked_playlists',
  songs: 'FEmusic_liked_videos',
  albums: 'FEmusic_liked_albums',
  artists: 'FEmusic_library_corpus_artists',
};
const ACCOUNT_LIBRARY_TYPES = new Set(Object.keys(ACCOUNT_LIBRARY_BROWSE));
const ACCOUNT_LIBRARY_PAGE_LIMIT = 12;
const ACCOUNT_SYSTEM_PLAYLISTS = new Set(['LM', 'SE']);

function libraryListNode(response, type) {
  const memo = response?.contents_memo;
  if (!memo?.getType) return null;
  const grids = memo.getType({ type: 'Grid' }) || [];
  const shelves = memo.getType({ type: 'MusicShelf' }) || [];
  const preferred = type === 'songs' ? [...shelves, ...grids] : [...grids, ...shelves];
  return (
    preferred.find((node) => (node?.items || node?.contents || []).length) || preferred[0] || null
  );
}

function libraryContinuation(response) {
  const node = response?.continuation_contents;
  if (!node) return null;
  return { items: node.items || node.contents || [], continuation: node.continuation || null };
}

async function accountLibraryPage(yt, type) {
  const browseId = ACCOUNT_LIBRARY_BROWSE[type];
  if (!browseId) throw new Error('Unknown library type');
  const first = await timeout(
    yt.actions.execute('/browse', { browseId, client: 'YTMUSIC', parse: true }),
    30000,
    'Library'
  );
  const list = libraryListNode(first, type);
  const raw = [...(list?.items || list?.contents || [])];
  let continuation = list?.continuation || null;
  let complete = true;
  for (let page = 0; page < ACCOUNT_LIBRARY_PAGE_LIMIT && continuation; page += 1) {
    let response;
    try {
      response = await timeout(
        yt.actions.execute('/browse', { continuation, client: 'YTMUSIC', parse: true }),
        30000,
        'Library page'
      );
    } catch {
      complete = false;
      break;
    }
    const next = libraryContinuation(response);
    if (!next) {
      complete = false;
      break;
    }
    raw.push(...next.items);
    continuation = next.continuation;
  }
  if (continuation) complete = false;
  return { raw, complete };
}

function mapAccountLibraryItems(type, raw) {
  if (type === 'songs') {
    return dedupe(raw.map((item) => mapTrack(item)).filter(Boolean));
  }
  const expected = type === 'playlists' ? 'playlist' : type === 'albums' ? 'album' : 'artist';
  return dedupe(
    raw
      .map(mapCard)
      .filter((card) => card && card.type === expected)
      .filter(
        (card) =>
          !(
            type === 'playlists' &&
            ACCOUNT_SYSTEM_PLAYLISTS.has(String(card.id || '').replace(/^VL/, ''))
          )
      )
  );
}

async function safeGetAccountLibrary(ytOverride, type) {
  const value = String(type || '').toLowerCase();
  if (!ACCOUNT_LIBRARY_TYPES.has(value)) throw new Error('Unknown library type');
  const yt = ytOverride || (await client());
  const { raw, complete } = await accountLibraryPage(yt, value);
  const items = mapAccountLibraryItems(value, raw);
  if (value === 'songs') await enrichMissingDurations(items);
  return { type: value, items, complete, empty: items.length === 0 };
}

async function safeGetLikedSongs(ytOverride = null) {
  const yt = ytOverride || (await client());
  const page = await fetchPlaylistPages(yt, 'VLLM');
  return {
    tracks: page.tracks,
    complete: page.complete !== false,
    total: page.total || page.tracks.length,
  };
}

function parseVideoId(input) {
  if (!input) return '';
  const value = String(input).trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;
  const patterns = [
    /[?&]v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /\/shorts\/([a-zA-Z0-9_-]{11})/,
    /\/embed\/([a-zA-Z0-9_-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) return match[1];
  }
  return '';
}

module.exports = {
  client,
  createClient,
  setAuth,
  getAuth,
  isAuthenticated,
  MusicWriteError,
  classifyWriteError,
  likeSong,
  subscribeArtist,
  saveAlbum,
  savePlaylist,
  mapSavePlaylistError,
  createPlaylist,
  addToPlaylist,
  removeFromPlaylist,
  movePlaylistVideo,
  renamePlaylist,
  deletePlaylist,
  normalizePlaylistId,
  verifySession,
  safeGetLibrary,
  safeGetHistory,
  safeGetLikedSongs,
  safeGetAccountLibrary,
  ACCOUNT_LIBRARY_TYPES,
  home,
  moodCategories,
  mood,
  charts,
  search,
  suggestions,
  album,
  playlist,
  pullPlaylist,
  artist,
  radio,
  lyricsFromYouTube,
  trackMeta,
  parseVideoId,
  isVideoId,
  mapTrack,
  mapCard,
  mapPlaylistPage,
  txt,
  thumbOf,
};

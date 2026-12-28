// Pure listening-statistics model. No DOM or app-state imports so probes can
// import this module directly and every number has one documented source.
// All calendar bucketing uses the local timezone; weeks start on Monday.

export const STATS_HISTORY_LIMIT = 5000;
export const STATS_MAX_LISTENED_SECONDS = 604800;
const DAY_MS = 24 * 60 * 60 * 1000;

export const STATS_RANGES = Object.freeze({
  '30d': { key: '30d', label: '30 days', long: 'the last 30 days', eyebrow: 'Last 30 days' },
  '6m': { key: '6m', label: '6 months', long: 'the last 6 months', eyebrow: 'Last 6 months' },
  all: { key: 'all', label: 'All time', long: 'all time', eyebrow: 'All time' },
});

export const STATS_SOURCES = Object.freeze({
  on_this_pc: 'On this PC',
  offline_downloads: 'Offline downloads',
  cached_streams: 'Cached streams',
  unknown: 'Unknown source',
});

export const STATS_SOURCE_KEYS = Object.freeze([
  'on_this_pc',
  'offline_downloads',
  'cached_streams',
  'unknown',
]);

export const CLOCK_HOUR_LABELS = Object.freeze([
  [0, '12a'],
  [6, '6a'],
  [12, '12p'],
  [18, '6p'],
  [23, '11p'],
]);

const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAY_FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_FULL = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function formatListeningDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total <= 0) return '0 min';
  if (total < 60) return '<1 min';
  const minutes = Math.floor(total / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours > 0) return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  return `${minutes} min`;
}

export function formatCompactDuration(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  if (total <= 0) return '0 min';
  if (total < 60) return '<1 min';
  if (total < 3570) return `${Math.round(total / 60)} min`;
  const hours = Math.round((total / 3600) * 10) / 10;
  return `${hours} ${hours === 1 ? 'hr' : 'hrs'}`;
}

export function formatHoursBig(seconds, hasTimed) {
  if (!hasTimed) return { value: '—', unit: '', suffix: 'hours' };
  const total = Math.max(0, Number(seconds) || 0);
  if (total <= 0) return { value: '0', unit: 'minutes', suffix: 'minutes' };
  if (total < 60) return { value: '<1', unit: 'minute', suffix: 'minute' };
  if (total < 3570) {
    const mins = Math.round(total / 60);
    const unit = mins === 1 ? 'minute' : 'minutes';
    return { value: String(mins), unit, suffix: unit };
  }
  const rounded = Math.round((total / 3600) * 10) / 10;
  const hours = rounded >= 10 ? Math.round(rounded) : rounded;
  const unit = hours === 1 ? 'hour' : 'hours';
  return { value: String(hours), unit, suffix: unit };
}

export function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function addMonths(date, months) {
  return new Date(date.getFullYear(), date.getMonth() + months, 1);
}

function startOfWeek(date) {
  const day = startOfDay(date);
  const offset = (day.getDay() + 6) % 7;
  return addDays(day, -offset);
}

function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

export function weekdayMon0(date) {
  return (date.getDay() + 6) % 7;
}

function dayKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function dayNumber(date) {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}

function formatMonthDay(date) {
  return `${MONTH_SHORT[date.getMonth()]} ${date.getDate()}`;
}

function formatShortDate(date, nowDate) {
  const base = formatMonthDay(date);
  return date.getFullYear() === nowDate.getFullYear() ? base : `${base}, ${date.getFullYear()}`;
}

function formatMonthYear(date) {
  return `${MONTH_FULL[date.getMonth()]} ${date.getFullYear()}`;
}

function formatHour12(hour) {
  const h = ((Math.trunc(hour) % 24) + 24) % 24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const display = h % 12 === 0 ? 12 : h % 12;
  return `${display} ${suffix}`;
}

function formatLocalTime(date) {
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const hour = date.getHours();
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const display = hour % 12 === 0 ? 12 : hour % 12;
  return `${display}:${minutes} ${suffix} local time`;
}

export function hueFromName(name) {
  const value = String(name || '');
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) % 360;
  }
  return hash;
}

/* -- Pure colour contrast utilities (DOM-free, deterministic, no new deps) -- */

function relativeLuminance(r, g, b) {
  const toLinear = (c) => {
    const cNorm = c / 255;
    return cNorm <= 0.03928 ? cNorm / 12.92 : Math.pow((cNorm + 0.055) / 1.055, 2.4);
  };
  const rLin = toLinear(r);
  const gLin = toLinear(g);
  const bLin = toLinear(b);
  return 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
}

function contrastRatio(fgR, fgG, fgB, bgR, bgG, bgB) {
  const lf = relativeLuminance(fgR, fgG, fgB);
  const lb = relativeLuminance(bgR, bgG, bgB);
  const light = Math.max(lf, lb);
  const dark = Math.min(lf, lb);
  return (light + 0.05) / (dark + 0.05);
}

function rgbToHsl(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: (h * 60) % 360, s, l };
}

function hslToRgb(h, s, l) {
  let r, g, b;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - c / 2;
  if (h < 0) h += 360;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function hexToRgb(hex) {
  const v = String(hex || '').replace(/^#/, '');
  if (v.length !== 6) return null;
  if (!/^[0-9a-f]{6}$/i.test(v)) return null;
  return { r: parseInt(v.slice(0, 2), 16), g: parseInt(v.slice(2, 4), 16), b: parseInt(v.slice(4, 6), 16) };
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
}

function rgbToString(r, g, b) {
  return `${r}, ${g}, ${b}`;
}

function accentResult(r, g, b, hue) {
  return { 
    hex: '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join(''), 
    rgb: `${r}, ${g}, ${b}`, 
    hue: Math.round(hue) % 360 
  };
}

function parseAccent(accent) {
  if (!accent) return null;
  let h = String(accent.hex || '').trim().replace(/^#/, '');
  if (h.length === 6 && /^[0-9a-f]{6}$/i.test(h)) {
    const rgb = hexToRgb(h);
    if (rgb) return rgb;
  }
  const m = String(accent.rgb || '').match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) {
    const r = parseInt(m[1]), g = parseInt(m[2]), b = parseInt(m[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) &&
        r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255) {
      return { r, g, b };
    }
  }
  return null;
}

function isNeutral(r, g, b) {
  const s = rgbToHsl(r, g, b).s;
  return s < 0.1;
}

/* -- Exported helpers -- */

const CARD_BG = [22, 21, 24];
export const DEFAULT_ACCENT = { hex: '#f2c46d', rgb: '242, 196, 109', hue: 45 };

export { contrastRatio };

/**
 * Given a sampled artwork accent { hex, rgb } or null, return a legible accent
 * meeting >=3:1 WCAG contrast against the dark stats card background (#0b0a0d).
 * Null, unusable, neutral, non-finite or low-contrast input falls back to
 * the default accent matching util.js DEFAULT_ACCENT tokens.
 */
export function safeTrackAccent(accent) {
  if (!accent) return accentResult(242, 196, 109, 45);
  const rgb = parseAccent(accent);
  if (!rgb || Number.isNaN(rgb.r) || Number.isNaN(rgb.g) || Number.isNaN(rgb.b) ||
      rgb.r < 0 || rgb.r > 255 || rgb.g < 0 || rgb.g > 255 || rgb.b < 0 || rgb.b > 255)
    return accentResult(242, 196, 109, 45);
  if (isNeutral(rgb.r, rgb.g, rgb.b)) return accentResult(242, 196, 109, 45);
  // Step lightness upward from source in small steps, cap at 0.98
  let hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
  const step = 0.02;
  const maxL = 0.98;
  let targetL = Math.min(hsl.l, maxL);
  while (targetL <= maxL) {
    const newRgb = hslToRgb(hsl.h, hsl.s, targetL);
    const ratio = contrastRatio(newRgb[0], newRgb[1], newRgb[2], ...CARD_BG);
    if (ratio >= 3) {
      const h = rgbToHsl(newRgb[0], newRgb[1], newRgb[2]).h;
      return accentResult(newRgb[0], newRgb[1], newRgb[2], h);
    }
    targetL += step;
  }
  // No valid colour found by capped lightness, fall back
  return accentResult(242, 196, 109, 45);
}

/**
 * Given a sampled artwork accent { hex, rgb } or null and an artist name,
 * return a legible accent hue (0–359) and rgb/hex for the bar and .stats-avatar.
 * When absent/unusable fall back to the existing name-hash hue from hueFromName(name)
 * with a legible fallback meeting >=3:1 contrast.
 * For valid chromatic inputs preserves hue while enforcing contrast (adjust only
 * lightness/saturation) so sampled dominant hues >=30 degrees apart yield row accent
 * hues >=20 degrees apart; the fallback also meets >=3:1.
 */
export function safeArtistAccent(accent, name) {
  // Helper: search lightness upward from startL in small steps, capped at 0.98
  const searchLightness = (hue, startL, sat = 0.62) => {
    const step = 0.02;
    const maxL = 0.98;
    let targetL = Math.min(startL, maxL);
    while (targetL <= maxL) {
      const newRgb = hslToRgb(hue, sat, targetL);
      const ratio = contrastRatio(newRgb[0], newRgb[1], newRgb[2], ...CARD_BG);
      if (ratio >= 3) return accentResult(newRgb[0], newRgb[1], newRgb[2], hue);
      targetL += step;
    }
    return null; // no valid colour found
  };

  if (!accent) {
    const hue = hueFromName(name || '');
    const result = searchLightness(hue, 0.58);
    return result ?? accentResult(242, 196, 109, 45);
  }
  const rgb = parseAccent(accent);
  if (!rgb || Number.isNaN(rgb.r) || Number.isNaN(rgb.g) || Number.isNaN(rgb.b) ||
      rgb.r < 0 || rgb.r > 255 || rgb.g < 0 || rgb.g > 255 || rgb.b < 0 || rgb.b > 255) {
    const hue = hueFromName(name || '');
    const result = searchLightness(hue, 0.58);
    return result ?? accentResult(242, 196, 109, 45);
  }
  if (isNeutral(rgb.r, rgb.g, rgb.b)) {
    const hue = hueFromName(name || '');
    const result = searchLightness(hue, 0.58);
    return result ?? accentResult(242, 196, 109, 45);
  }
  // Chromatic input: preserve hue, step lightness upward from source
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
  const result = searchLightness(hsl.h, hsl.l, hsl.s);
  if (result) return result;
  // Should never reach here for valid chromatic inputs, but fall back just in case
  const hue = hueFromName(name || '');
  return accentResult(242, 196, 109, 45);
}

export function primaryArtist(track) {
  const direct = String(track?.artist || '').trim();
  if (direct) return direct;
  const first = Array.isArray(track?.artists) ? String(track.artists[0]?.name || '').trim() : '';
  if (first) return first;
  const subtitle = String(track?.subtitle || '').trim();
  return subtitle || 'Unknown artist';
}

const TRACK_TEXT_LIMIT = 300;
const TRACK_ID_LIMIT = 128;
const TRACK_THUMB_LIMIT = 2048;
const TRACK_ARTIST_LIMIT = 8;
const TRACK_DURATION_MAX = 86400;

function cleanTrackText(value, limit = TRACK_TEXT_LIMIT) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  return text.length > limit ? text.slice(0, limit) : text;
}

function cleanTrackId(value) {
  return cleanTrackText(value, TRACK_ID_LIMIT);
}

// History is hand-editable, so only plain http(s) URLs and same-origin /api
// paths are accepted as artwork. Anything else falls back to generated art.
function cleanTrackThumb(value) {
  const text = cleanTrackText(value, TRACK_THUMB_LIMIT);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/api\//.test(text)) return text;
  return '';
}

function cleanTrackDuration(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.round(value), TRACK_DURATION_MAX)
    : 0;
}

function entryArtists(raw) {
  const list = Array.isArray(raw?.artists) ? raw.artists : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= TRACK_ARTIST_LIMIT) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = cleanTrackText(item.name);
    const id = cleanTrackId(item.id);
    const thumb = cleanTrackThumb(item.thumb);
    if (!name && !id) continue;
    const key = `${name.toLowerCase()}::${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, id, thumb });
  }
  if (!out.length) {
    const direct = cleanTrackText(raw?.artist);
    if (direct) out.push({ name: direct, id: '', thumb: '' });
  }
  return out;
}

function primaryArtistEntry(artistName, artists) {
  const key = artistName.toLowerCase();
  return (
    artists.find((artist) => artist.name && artist.name.toLowerCase() === key) ||
    artists.find((artist) => artist.id) ||
    artists[0] ||
    null
  );
}

function albumInfo(track) {
  const album = track?.album;
  let name = '';
  let id = '';
  let artist = '';
  let thumb = '';
  if (album && typeof album === 'object') {
    name = cleanTrackText(album.name);
    id = cleanTrackId(album.id);
    artist = cleanTrackText(album.artist);
    thumb = cleanTrackThumb(album.thumb);
  } else if (typeof album === 'string') {
    name = cleanTrackText(album);
  }
  if (!name) return null;
  const trackArtist = primaryArtist(track);
  const displayArtist = artist || trackArtist;
  const key = id || `${name.toLowerCase()}::${displayArtist.toLowerCase()}`;
  return { key, name, artist: displayArtist, id, thumb };
}

function preferNewer(newValue, oldValue, isNewer) {
  return isNewer ? newValue || oldValue : oldValue || newValue;
}

function mergeAlbumMeta(older, newer) {
  if (!older && !newer) return null;
  if (!newer) return { ...older };
  if (!older) return { ...newer };
  return {
    key: newer.key || older.key,
    name: newer.name || older.name,
    artist: newer.artist || older.artist,
    id: newer.id || older.id,
    thumb: newer.thumb || older.thumb,
  };
}

// Older and newer history entries for the same track/artist can each carry a
// different subset of metadata. Merge by name/id so ids and artwork fill in
// without letting an older entry overwrite newer non-empty values.
function mergeArtistLists(older, newer) {
  const out = [];
  const byName = new Map();
  const byId = new Map();
  const add = (artist, overwrite) => {
    if (!artist) return;
    const nameKey = artist.name ? artist.name.toLowerCase() : '';
    let target = (nameKey && byName.get(nameKey)) || (artist.id && byId.get(artist.id)) || null;
    if (!target) {
      target = { name: '', id: '', thumb: '' };
      out.push(target);
    }
    if (overwrite) {
      if (artist.name) target.name = artist.name;
      if (artist.id) target.id = artist.id;
      if (artist.thumb) target.thumb = artist.thumb;
    } else {
      if (!target.name && artist.name) target.name = artist.name;
      if (!target.id && artist.id) target.id = artist.id;
      if (!target.thumb && artist.thumb) target.thumb = artist.thumb;
    }
    if (target.name) byName.set(target.name.toLowerCase(), target);
    if (target.id) byId.set(target.id, target);
  };
  for (const artist of older || []) add(artist, false);
  for (const artist of newer || []) add(artist, true);
  return out.slice(0, TRACK_ARTIST_LIMIT);
}

function queueTrackFromAccumulator(acc) {
  return {
    id: acc.id,
    title: acc.title,
    artist: acc.artist,
    artists: (acc.artists || []).map((artist) => ({
      name: artist.name,
      id: artist.id,
      thumb: artist.thumb,
    })),
    album: acc.album
      ? {
          id: acc.album.id,
          name: acc.album.name,
          artist: acc.album.artist,
          thumb: acc.album.thumb,
        }
      : null,
    thumb: acc.thumb,
    duration: acc.duration,
    explicit: acc.explicit === true,
    type: 'song',
  };
}

function createTrackAccumulator(entry) {
  return {
    id: entry.id,
    title: entry.title,
    artist: entry.artist,
    plays: 1,
    at: entry.at,
    thumb: entry.thumb,
    artists: entry.artists.map((artist) => ({ ...artist })),
    artistId: entry.artistId,
    artistThumb: entry.artistThumb,
    album: entry.album ? { ...entry.album } : null,
    duration: entry.duration,
    explicit: entry.explicit,
    track: null,
  };
}

function queueTrackForEntry(entry) {
  return queueTrackFromAccumulator(createTrackAccumulator(entry));
}

function accumulateTrack(map, entry) {
  const existing = map.get(entry.id);
  if (!existing) {
    map.set(entry.id, createTrackAccumulator(entry));
    return;
  }
  existing.plays += 1;
  const isNewer = entry.at > existing.at;
  if (isNewer) {
    existing.at = entry.at;
    existing.title = entry.title;
    existing.artist = entry.artist;
  }
  existing.thumb = preferNewer(entry.thumb, existing.thumb, isNewer);
  existing.artists = isNewer
    ? mergeArtistLists(existing.artists, entry.artists)
    : mergeArtistLists(entry.artists, existing.artists);
  existing.artistId = preferNewer(entry.artistId, existing.artistId, isNewer);
  existing.artistThumb = preferNewer(entry.artistThumb, existing.artistThumb, isNewer);
  existing.album = isNewer
    ? mergeAlbumMeta(existing.album, entry.album)
    : mergeAlbumMeta(entry.album, existing.album);
  existing.duration = preferNewer(entry.duration, existing.duration, isNewer);
  existing.explicit = existing.explicit || entry.explicit;
}

function parsePlayedAtMs(value) {
  let date = null;
  if (typeof value === 'string' && value.trim()) date = new Date(value);
  else if (typeof value === 'number' && Number.isFinite(value) && value > 0) date = new Date(value);
  if (!date) return null;
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null;
  return ms;
}

function normalizeEntries(history, nowMs) {
  const entries = [];
  let undatedCount = 0;
  let rawCount = 0;
  const list = Array.isArray(history) ? history : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    rawCount += 1;
    const id = String(raw.id || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) continue;
    const at = parsePlayedAtMs(raw.playedAt);
    if (at === null || at > nowMs + DAY_MS) {
      undatedCount += 1;
      continue;
    }
    const listened =
      typeof raw.listenedSeconds === 'number' &&
      Number.isFinite(raw.listenedSeconds) &&
      raw.listenedSeconds >= 0
        ? Math.min(Math.floor(raw.listenedSeconds), STATS_MAX_LISTENED_SECONDS)
        : null;
    const source = Object.prototype.hasOwnProperty.call(STATS_SOURCES, raw.source)
      ? raw.source
      : 'unknown';
    const artist = primaryArtist(raw);
    const artists = entryArtists(raw);
    const matchedArtist = primaryArtistEntry(artist, artists);
    const album = albumInfo(raw);
    const thumb = cleanTrackThumb(raw.thumb) || cleanTrackThumb(album?.thumb);
    entries.push({
      raw,
      id,
      at,
      title: cleanTrackText(raw.title) || 'Unknown track',
      artist,
      artists,
      artistId: matchedArtist?.id || '',
      artistThumb: matchedArtist?.thumb || '',
      source,
      listened,
      album,
      thumb,
      duration: cleanTrackDuration(raw.duration),
      explicit: raw.explicit === true,
    });
  }
  return { entries, undatedCount, rawCount };
}

function quartileLevel(value, max) {
  if (!(value > 0) || !(max > 0)) return 0;
  const ratio = value / max;
  if (ratio > 0.75) return 4;
  if (ratio > 0.5) return 3;
  if (ratio > 0.25) return 2;
  return 1;
}

function sumListened(entries) {
  let total = 0;
  let timed = 0;
  for (const entry of entries) {
    if (entry.listened === null) continue;
    timed += 1;
    total += entry.listened;
  }
  return { total, timed };
}

function buildArtistPlayMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.artist, (map.get(entry.artist) || 0) + 1);
  }
  return map;
}

function buildEarliestArtistMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    const previous = map.get(entry.artist);
    if (previous === undefined || entry.at < previous) map.set(entry.artist, entry.at);
  }
  return map;
}

function buildPeriodConfig(rangeKey, nowDate, nowMs, allEntries) {
  const today = startOfDay(nowDate);
  if (rangeKey === '30d') {
    const startDate = addDays(today, -29);
    const prevStartDate = addDays(startDate, -30);
    return {
      startDate,
      startMs: startDate.getTime(),
      endMs: nowMs + DAY_MS,
      days: 30,
      prevStartMs: prevStartDate.getTime(),
      prevEndMs: startDate.getTime(),
      hasPrevious: true,
    };
  }
  if (rangeKey === '6m') {
    const weekStart = startOfWeek(nowDate);
    const startDate = addDays(weekStart, -25 * 7);
    const prevStartDate = addDays(startDate, -182);
    return {
      startDate,
      startMs: startDate.getTime(),
      endMs: nowMs + DAY_MS,
      days: 182,
      prevStartMs: prevStartDate.getTime(),
      prevEndMs: startDate.getTime(),
      hasPrevious: true,
    };
  }
  let earliest = null;
  for (const entry of allEntries) {
    if (earliest === null || entry.at < earliest) earliest = entry.at;
  }
  const startDate = earliest === null ? today : startOfDay(new Date(earliest));
  return {
    startDate,
    startMs: startDate.getTime(),
    endMs: nowMs + DAY_MS,
    days: Math.max(1, dayNumber(today) - dayNumber(startDate) + 1),
    prevStartMs: null,
    prevEndMs: null,
    hasPrevious: false,
  };
}

function buildChart(rangeKey, config, nowDate, filtered) {
  const today = startOfDay(nowDate);
  const currentWeekStart = startOfWeek(nowDate);
  const currentWeekEnd = addDays(currentWeekStart, 7);
  const currentMonthStart = startOfMonth(nowDate);
  let grouping = 'day';
  const buckets = [];

  if (rangeKey === '30d') {
    grouping = 'day';
    const startDate = config.startDate;
    for (let index = 0; index < 30; index += 1) {
      const start = addDays(startDate, index);
      const end = addDays(start, 1);
      buckets.push({
        key: dayKey(start),
        startMs: start.getTime(),
        endMs: end.getTime(),
        startDate: start,
        label: formatMonthDay(start),
        tipDate: formatMonthDay(start),
        period: 'day',
      });
    }
  } else if (rangeKey === '6m') {
    grouping = 'week';
    const startDate = config.startDate;
    for (let index = 0; index < 26; index += 1) {
      const start = addDays(startDate, index * 7);
      const end = addDays(start, 7);
      const last = addDays(start, 6);
      const tipDate =
        start.getMonth() === last.getMonth()
          ? `${formatMonthDay(start)}–${last.getDate()}`
          : `${formatMonthDay(start)}–${formatMonthDay(last)}`;
      buckets.push({
        key: `w_${dayKey(start)}`,
        startMs: start.getTime(),
        endMs: end.getTime(),
        startDate: start,
        label: formatMonthDay(start),
        tipDate,
        period: 'week',
      });
    }
  } else {
    const firstDate = config.startDate;
    const spanDays = dayNumber(today) - dayNumber(firstDate) + 1;
    if (spanDays <= 26 * 7) {
      grouping = 'week';
      const startWeek = startOfWeek(firstDate);
      const weeks = Math.max(1, Math.floor((dayNumber(currentWeekStart) - dayNumber(startWeek)) / 7) + 1);
      for (let index = 0; index < weeks; index += 1) {
        const start = addDays(startWeek, index * 7);
        const end = addDays(start, 7);
        const last = addDays(start, 6);
        const tipDate =
          start.getMonth() === last.getMonth()
            ? `${formatMonthDay(start)}–${last.getDate()}`
            : `${formatMonthDay(start)}–${formatMonthDay(last)}`;
        buckets.push({
          key: `w_${dayKey(start)}`,
          startMs: start.getTime(),
          endMs: end.getTime(),
          startDate: start,
          label: formatMonthDay(start),
          tipDate,
          period: 'week',
        });
      }
    } else {
      grouping = 'month';
      const firstMonth = startOfMonth(firstDate);
      const months =
        (today.getFullYear() - firstMonth.getFullYear()) * 12 +
        (today.getMonth() - firstMonth.getMonth()) +
        1;
      for (let index = 0; index < Math.max(1, months); index += 1) {
        const start = addMonths(firstMonth, index);
        const end = addMonths(start, 1);
        buckets.push({
          key: `m_${start.getFullYear()}-${start.getMonth()}`,
          startMs: start.getTime(),
          endMs: end.getTime(),
          startDate: start,
          label:
            start.getFullYear() === today.getFullYear()
              ? MONTH_SHORT[start.getMonth()]
              : `${MONTH_SHORT[start.getMonth()]} ${String(start.getFullYear()).slice(-2)}`,
          tipDate: formatMonthYear(start),
          period: 'month',
        });
      }
    }
  }

  for (const bucket of buckets) {
    bucket.seconds = 0;
    bucket.plays = 0;
    bucket.untimed = 0;
  }

  const firstMs = buckets[0]?.startMs ?? 0;
  for (const entry of filtered) {
    let index = 0;
    if (grouping === 'month') {
      const date = new Date(entry.at);
      const first = new Date(firstMs);
      index = (date.getFullYear() - first.getFullYear()) * 12 + (date.getMonth() - first.getMonth());
    } else {
      const diff = dayNumber(new Date(entry.at)) - dayNumber(new Date(firstMs));
      index = grouping === 'week' ? Math.floor(diff / 7) : diff;
    }
    if (index < 0 || index >= buckets.length) continue;
    const bucket = buckets[index];
    bucket.plays += 1;
    if (entry.listened === null) bucket.untimed += 1;
    else bucket.seconds += entry.listened;
  }

  for (const bucket of buckets) {
    if (grouping === 'month') {
      bucket.current = bucket.startMs === currentMonthStart.getTime();
    } else if (grouping === 'week') {
      bucket.current = bucket.startMs === currentWeekStart.getTime();
    } else {
      bucket.current =
        bucket.startMs >= currentWeekStart.getTime() && bucket.startMs < currentWeekEnd.getTime();
    }
  }

  const maxSeconds = buckets.reduce((highest, bucket) => Math.max(highest, bucket.seconds), 0);
  for (const bucket of buckets) {
    bucket.heightPercent =
      maxSeconds > 0 && bucket.seconds > 0
        ? Math.max(3, Math.round((bucket.seconds / maxSeconds) * 100))
        : 0;
    bucket.tip = `${bucket.tipDate} · ${
      bucket.seconds > 0
        ? formatListeningDuration(bucket.seconds)
        : `0 min · ${pluralize(bucket.plays, 'play')}`
    }${
      bucket.seconds > 0
        ? ` · ${pluralize(bucket.plays, 'play')}${bucket.untimed > 0 ? ` (${bucket.untimed} untimed)` : ''}`
        : ''
    }`;
    bucket.ariaLabel = bucket.tip;
    bucket.tick = '';
  }

  const tickCount = Math.min(6, buckets.length);
  if (tickCount === 1) {
    buckets[0].tick = buckets[0].label;
  } else if (tickCount > 1) {
    const indices = new Set();
    for (let index = 0; index < tickCount; index += 1) {
      indices.add(Math.round((index * (buckets.length - 1)) / (tickCount - 1)));
    }
    for (const index of indices) buckets[index].tick = buckets[index].label;
  }

  const periodLabel = grouping === 'month' ? 'This month' : 'This week';
  return {
    grouping,
    buckets,
    maxSeconds,
    hasTimed: filtered.some((entry) => entry.listened !== null && entry.listened > 0),
    periodLabel,
    ticks: buckets.filter((bucket) => bucket.tick).map((bucket) => ({ label: bucket.tick })),
    maxLabel: maxSeconds > 0 ? formatCompactDuration(maxSeconds).replace(/ hrs?$/, ' h') : '',
  };
}

function buildStreakData(sourceEntries) {
  const daySeconds = new Map();
  for (const entry of sourceEntries) {
    if (entry.listened === null || entry.listened <= 0) continue;
    const date = new Date(entry.at);
    const key = dayKey(date);
    daySeconds.set(key, (daySeconds.get(key) || 0) + entry.listened);
  }
  const positiveDays = new Set();
  for (const [key, seconds] of daySeconds) {
    if (seconds > 0) positiveDays.add(key);
  }
  const dayNumbers = [...positiveDays]
    .map((key) => {
      const [year, month, day] = key.split('-').map(Number);
      return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
    })
    .sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  let previous = null;
  for (const number of dayNumbers) {
    if (previous !== null && number === previous + 1) run += 1;
    else run = 1;
    if (run > best) best = run;
    previous = number;
  }
  return { daySeconds, positiveDays, best };
}

function streakRunEndingAt(positiveDays, endDate) {
  let count = 0;
  let cursor = startOfDay(endDate);
  while (positiveDays.has(dayKey(cursor))) {
    count += 1;
    cursor = addDays(cursor, -1);
  }
  return count;
}

function buildTimeline(sourceEntries, nowDate, streak) {
  const today = startOfDay(nowDate);
  const todayKey = dayKey(today);
  const currentWeekStart = startOfWeek(nowDate);
  const timelineStart = addDays(currentWeekStart, -9 * 7);
  const cells = [];
  let maxSeconds = 0;
  const rawCells = [];
  for (let week = 0; week < 10; week += 1) {
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const date = addDays(timelineStart, week * 7 + weekday);
      const key = dayKey(date);
      const seconds = streak.daySeconds.get(key) || 0;
      if (seconds > maxSeconds) maxSeconds = seconds;
      rawCells.push({ date, key, week, weekday, seconds });
    }
  }
  for (const cell of rawCells) {
    const dateLabel = `${WEEKDAY_SHORT[cell.weekday]}, ${formatMonthDay(cell.date)}`;
    const tip =
      cell.seconds > 0
        ? `${dateLabel} · ${formatListeningDuration(cell.seconds)}`
        : `${dateLabel} · No timed listening`;
    cells.push({
      key: cell.key,
      week: cell.week,
      weekday: cell.weekday,
      seconds: cell.seconds,
      level: quartileLevel(cell.seconds, maxSeconds),
      future: dayNumber(cell.date) > dayNumber(today),
      today: cell.key === todayKey,
      tip,
      ariaLabel: tip,
      dateLabel,
    });
  }
  const current =
    streak.positiveDays.has(dayKey(today))
      ? streakRunEndingAt(streak.positiveDays, today)
      : streak.positiveDays.has(dayKey(addDays(today, -1)))
        ? streakRunEndingAt(streak.positiveDays, addDays(today, -1))
        : 0;
  const best = streak.best;
  const note =
    maxSeconds > 0
      ? current > 0
        ? `${pluralize(current, 'day')} in a row · your best is ${best}`
        : `No active streak · your best is ${best}`
      : 'No timed listening yet';
  return {
    weekStartDate: currentWeekStart,
    cells,
    maxSeconds,
    hasData: maxSeconds > 0,
    current,
    best,
    ringRatio: current > 0 ? Math.min(1, current / Math.max(current, best, 1)) : 0,
    note,
  };
}

function buildClock(filtered) {
  const cells = [];
  for (let weekday = 0; weekday < 7; weekday += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      cells.push({
        weekday,
        hour,
        weight: 0,
        seconds: 0,
        timedPlays: 0,
        untimedPlays: 0,
      });
    }
  }
  let untimedContributors = 0;
  let maxWeight = 0;
  for (const entry of filtered) {
    const date = new Date(entry.at);
    const weekday = weekdayMon0(date);
    const hour = date.getHours();
    const cell = cells[weekday * 24 + hour];
    if (entry.listened !== null) {
      cell.weight += entry.listened;
      cell.seconds += entry.listened;
      cell.timedPlays += 1;
    } else {
      cell.weight += 1;
      cell.untimedPlays += 1;
      untimedContributors += 1;
    }
    if (cell.weight > maxWeight) maxWeight = cell.weight;
  }
  for (const cell of cells) {
    cell.level = quartileLevel(cell.weight, maxWeight);
    const description =
      cell.timedPlays > 0 && cell.seconds > 0
        ? formatListeningDuration(cell.seconds)
        : cell.untimedPlays > 0 && cell.timedPlays === 0
          ? `${pluralize(cell.untimedPlays, 'play')} (untimed)`
          : cell.timedPlays > 0
            ? `${pluralize(cell.timedPlays, 'play')} (0 min)`
            : 'No listening';
    const dayLabel = WEEKDAY_SHORT[cell.weekday];
    const hourLabel = formatHour12(cell.hour);
    cell.tip = `${dayLabel} · ${hourLabel} · ${description}`;
    cell.ariaLabel = cell.tip;
  }
  const hourTotals = Array.from({ length: 24 }, (_, hour) =>
    cells.reduce((sum, cell) => (cell.hour === hour ? sum + cell.weight : sum), 0)
  );
  const weekdayTotals = Array.from({ length: 7 }, (_, weekday) =>
    cells.reduce((sum, cell) => (cell.weekday === weekday ? sum + cell.weight : sum), 0)
  );
  let peakHour = 0;
  let peakWeight = 0;
  for (let hour = 0; hour < 24; hour += 1) {
    if (hourTotals[hour] > peakWeight) {
      peakWeight = hourTotals[hour];
      peakHour = hour;
    }
  }
  const loudest = weekdayTotals
    .map((weight, weekday) => ({ weight, weekday }))
    .filter((row) => row.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.weekday - b.weekday)
    .slice(0, 2);
  let loudestText = 'No loudest days yet.';
  if (loudest.length === 2) {
    const first = WEEKDAY_SHORT[loudest[0].weekday];
    const second = WEEKDAY_SHORT[loudest[1].weekday];
    const names = `${first}${second ? ` & ${second}` : ''}`;
    loudestText = `${names} ${loudest.length === 1 ? 'is' : 'are'} your loudest days.`;
  } else if (loudest.length === 1) {
    loudestText = `${WEEKDAY_FULL[loudest[0].weekday]} is your loudest day.`;
  }
  const hasData = filtered.length > 0 && maxWeight > 0;
  return {
    cells,
    hourTotals,
    weekdayTotals,
    maxWeight,
    hasData,
    usesFallback: untimedContributors > 0,
    untimedContributors,
    untimedNote: untimedContributors
      ? `Includes ${pluralize(untimedContributors, 'play')} without timing data (weighted as one each).`
      : '',
    peakHour: maxWeight > 0 ? peakHour : null,
    peakWeight,
    peakLabel: maxWeight > 0 ? formatHour12(peakHour) : '—',
    loudestDays: loudest,
    loudestText,
    headerNote:
      maxWeight > 0
        ? `You listen most around ${formatHour12(peakHour)}.`
        : 'No listening data in this range yet.',
  };
}

function buildTopLists(filtered) {
  const trackMap = new Map();
  const artistMap = new Map();
  for (const entry of filtered) {
    accumulateTrack(trackMap, entry);
    const existing = artistMap.get(entry.artist) || {
      name: entry.artist,
      plays: 0,
      at: 0,
      artistId: '',
      thumb: '',
      fallbackThumb: '',
    };
    existing.plays += 1;
    const isNewer = entry.at >= existing.at;
    if (isNewer) existing.at = entry.at;
    const matched = primaryArtistEntry(entry.artist, entry.artists);
    existing.artistId = preferNewer(
      entry.artistId || matched?.id || '',
      existing.artistId,
      isNewer
    );
    existing.thumb = preferNewer(
      entry.artistThumb || matched?.thumb || '',
      existing.thumb,
      isNewer
    );
    existing.fallbackThumb = preferNewer(
      entry.thumb || entry.album?.thumb || '',
      existing.fallbackThumb,
      isNewer
    );
    artistMap.set(entry.artist, existing);
  }
  const topTracks = [...trackMap.values()]
    .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
    .slice(0, 5);
  const trackMax = topTracks[0]?.plays || 1;
  for (const track of topTracks) {
    track.barPercent = Math.max(4, Math.round((track.plays / trackMax) * 100));
    track.playsLabel = pluralize(track.plays, 'play');
    track.track = queueTrackFromAccumulator(track);
  }
  const topArtists = [...artistMap.values()]
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name))
    .slice(0, 6);
  const artistMax = topArtists[0]?.plays || 1;
  for (const artist of topArtists) {
    artist.initial = (artist.name.trim()[0] || '?').toUpperCase();
    artist.hue = hueFromName(artist.name);
    artist.barPercent = Math.max(4, Math.round((artist.plays / artistMax) * 100));
    artist.playsLabel = pluralize(artist.plays, 'play');
  }
  return { topTracks, topArtists };
}

function buildMonthHabits(sourceEntries, nowDate, nowMs) {
  const monthStart = startOfMonth(nowDate).getTime();
  const monthEntries = sourceEntries.filter(
    (entry) => entry.at >= monthStart && entry.at <= nowMs + DAY_MS
  );
  const trackMap = new Map();
  const albumMap = new Map();
  for (const entry of monthEntries) {
    accumulateTrack(trackMap, entry);
    if (entry.album) {
      const existingAlbum = albumMap.get(entry.album.key);
      const fallbackThumb = entry.thumb || '';
      if (!existingAlbum) {
        albumMap.set(entry.album.key, {
          key: entry.album.key,
          id: entry.album.id,
          name: entry.album.name,
          artist: entry.album.artist,
          plays: 1,
          at: entry.at,
          thumb: entry.album.thumb || fallbackThumb,
          track: queueTrackForEntry(entry),
        });
      } else {
        existingAlbum.plays += 1;
        const isNewer = entry.at > existingAlbum.at;
        if (isNewer) {
          existingAlbum.at = entry.at;
          existingAlbum.track = queueTrackForEntry(entry);
          existingAlbum.id = entry.album.id || existingAlbum.id;
          existingAlbum.thumb = entry.album.thumb || fallbackThumb || existingAlbum.thumb;
        } else {
          existingAlbum.id = existingAlbum.id || entry.album.id;
          existingAlbum.thumb = existingAlbum.thumb || entry.album.thumb || fallbackThumb;
        }
      }
    }
  }
  const onRepeat = [...trackMap.values()]
    .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
    .slice(0, 4);
  for (const track of onRepeat) {
    track.playsLabel = pluralize(track.plays, 'play');
    track.track = queueTrackFromAccumulator(track);
  }
  const topAlbums = [...albumMap.values()]
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((album, index) => ({
      ...album,
      rank: index + 1,
      playsLabel: pluralize(album.plays, 'play'),
    }));
  return {
    monthStart,
    monthLabel: `${MONTH_FULL[nowDate.getMonth()]} ${nowDate.getFullYear()}`,
    totalPlays: monthEntries.length,
    totalPlaysLabel: `${pluralize(monthEntries.length, 'play')} total`,
    onRepeat,
    topAlbums,
  };
}

function buildSources(rangeEntries, activeSource) {
  const counts = new Map();
  for (const entry of rangeEntries) {
    counts.set(entry.source, (counts.get(entry.source) || 0) + 1);
  }
  const total = rangeEntries.length;
  const items = STATS_SOURCE_KEYS.filter(
    (key) => key !== 'unknown' || (counts.get(key) || 0) > 0
  ).map((key) => {
    const plays = counts.get(key) || 0;
    const exact = total > 0 ? (plays / total) * 100 : 0;
    return {
      key,
      label: STATS_SOURCES[key],
      plays,
      playsLabel: pluralize(plays, 'play'),
      percent: Math.round(exact),
      widthPercent: Math.round(exact * 100) / 100,
      active: activeSource !== 'all' && activeSource === key,
    };
  });
  return { total, items, hasData: total > 0 };
}

function buildDiscoveries(sourceEntries, monthEntries, nowDate) {
  const monthStart = startOfMonth(nowDate).getTime();
  if (monthEntries.length === 0 || sourceEntries.length === 0) {
    return { count: 0, items: [], hasData: false };
  }
  const earliest = buildEarliestArtistMap(sourceEntries);
  const plays = new Map();
  const meta = new Map();
  for (const entry of monthEntries) {
    plays.set(entry.artist, (plays.get(entry.artist) || 0) + 1);
    const existing = meta.get(entry.artist) || { at: 0, artistId: '', thumb: '', fallbackThumb: '' };
    const isNewer = entry.at >= existing.at;
    if (isNewer) existing.at = entry.at;
    const matched = primaryArtistEntry(entry.artist, entry.artists);
    existing.artistId = preferNewer(
      entry.artistId || matched?.id || '',
      existing.artistId,
      isNewer
    );
    existing.thumb = preferNewer(
      entry.artistThumb || matched?.thumb || '',
      existing.thumb,
      isNewer
    );
    existing.fallbackThumb = preferNewer(
      entry.thumb || entry.album?.thumb || '',
      existing.fallbackThumb,
      isNewer
    );
    meta.set(entry.artist, existing);
  }
  const discovered = [];
  for (const [artist, count] of plays) {
    const first = earliest.get(artist);
    if (first === undefined || first < monthStart) continue;
    const info = meta.get(artist) || { artistId: '', thumb: '', fallbackThumb: '' };
    discovered.push({
      name: artist,
      plays: count,
      playsLabel: pluralize(count, 'play'),
      firstPlayedMs: first,
      firstPlayedLabel: `First played ${formatShortDate(new Date(first), nowDate)}`,
      initial: (artist.trim()[0] || '?').toUpperCase(),
      hue: hueFromName(artist),
      artistId: info.artistId,
      thumb: info.thumb,
      fallbackThumb: info.fallbackThumb || '',
    });
  }
  discovered.sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  return {
    count: discovered.length,
    items: discovered.slice(0, 3),
    hasData: discovered.length > 0,
  };
}

function relativeUpdated(nowMs, updatedMs) {
  if (!updatedMs) return '';
  const delta = Math.max(0, nowMs - updatedMs);
  if (delta < 60 * 1000) return 'just now';
  if (delta < 60 * 60 * 1000) return `${Math.floor(delta / (60 * 1000))} min ago`;
  if (delta < 24 * 60 * 60 * 1000) return `${Math.floor(delta / (60 * 60 * 1000))} h ago`;
  return `${Math.floor(delta / DAY_MS)} days ago`;
}

function buildDelta(currentEntries, sourceEntries, config) {
  if (!config.hasPrevious) return null;
  const current = sumListened(currentEntries);
  const previousEntries = sourceEntries.filter(
    (entry) => entry.at >= config.prevStartMs && entry.at < config.prevEndMs
  );
  const previous = sumListened(previousEntries);
  if (current.timed === 0) {
    return { kind: 'none', direction: 'flat', text: 'No timed listening yet', percent: null };
  }
  if (previous.total <= 0) {
    return {
      kind: 'new',
      direction: 'up',
      text: 'New vs last period',
      percent: null,
    };
  }
  const percent = Math.round(((current.total - previous.total) / previous.total) * 100);
  if (percent > 0) {
    return { kind: 'percent', direction: 'up', text: `${percent}% vs last period`, percent };
  }
  if (percent < 0) {
    return {
      kind: 'percent',
      direction: 'down',
      text: `${Math.abs(percent)}% vs last period`,
      percent,
    };
  }
  return { kind: 'percent', direction: 'flat', text: '0% vs last period', percent: 0 };
}

export function listeningStatsModel({
  history = [],
  stats = {},
  range = '30d',
  source = 'all',
  now = Date.now(),
  nowPlaying = null,
} = {}) {
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  const nowDate = new Date(nowMs);
  const rangeKey = Object.prototype.hasOwnProperty.call(STATS_RANGES, range) ? range : '30d';
  const rangeConfig = STATS_RANGES[rangeKey];
  const { entries: allEntries, undatedCount, rawCount } = normalizeEntries(history, nowMs);

  const availableSources = STATS_SOURCE_KEYS.filter(
    (key) => key !== 'unknown' || allEntries.some((entry) => entry.source === 'unknown')
  );
  const activeSource =
    source !== 'all' && availableSources.includes(source) ? source : 'all';
  const sourceLabel = activeSource === 'all' ? 'All sources' : STATS_SOURCES[activeSource];
  const sourceEntries =
    activeSource === 'all'
      ? allEntries
      : allEntries.filter((entry) => entry.source === activeSource);

  const config = buildPeriodConfig(rangeKey, nowDate, nowMs, sourceEntries);
  const filtered = sourceEntries.filter(
    (entry) => entry.at >= config.startMs && entry.at <= config.endMs
  );
  const timedFiltered = filtered.filter((entry) => entry.listened !== null);
  const untimedCount = filtered.length - timedFiltered.length;
  const totalSeconds = timedFiltered.reduce((sum, entry) => sum + entry.listened, 0);
  const hasTimed = timedFiltered.length > 0;

  const artistPlays = buildArtistPlayMap(filtered);
  const earliestArtists = buildEarliestArtistMap(sourceEntries);
  let newArtists = 0;
  for (const artist of artistPlays.keys()) {
    const first = earliestArtists.get(artist);
    if (first !== undefined && first >= config.startMs && first <= config.endMs) newArtists += 1;
  }

  const streakSource = buildStreakData(sourceEntries);
  const timeline = buildTimeline(sourceEntries, nowDate, streakSource);
  const clock = buildClock(filtered);
  const chart = buildChart(rangeKey, config, nowDate, filtered);
  const { topTracks, topArtists } = buildTopLists(filtered);
  const month = buildMonthHabits(sourceEntries, nowDate, nowMs);
  const monthEntries = sourceEntries.filter(
    (entry) => entry.at >= month.monthStart && entry.at <= nowMs + DAY_MS
  );
  // Where you play ignores the source filter, so an active source filter must
  // not shrink the all-time window to that source's own first play.
  const sourcesConfig =
    activeSource === 'all' ? config : buildPeriodConfig(rangeKey, nowDate, nowMs, allEntries);
  const sources = buildSources(
    allEntries.filter(
      (entry) => entry.at >= sourcesConfig.startMs && entry.at <= sourcesConfig.endMs
    ),
    activeSource
  );
  const discoveries = buildDiscoveries(sourceEntries, monthEntries, nowDate);

  let bestDay = null;
  const dayTotals = new Map();
  for (const entry of timedFiltered) {
    const date = new Date(entry.at);
    const key = dayKey(date);
    const current = dayTotals.get(key) || { seconds: 0, ms: date.getTime(), date };
    current.seconds += entry.listened;
    dayTotals.set(key, current);
  }
  for (const value of dayTotals.values()) {
    if (
      !bestDay ||
      value.seconds > bestDay.seconds ||
      (value.seconds === bestDay.seconds && value.ms > bestDay.ms)
    ) {
      bestDay = value;
    }
  }

  const hours = formatHoursBig(totalSeconds, hasTimed);
  const avgSeconds = hasTimed ? totalSeconds / config.days : null;
  const delta = buildDelta(filtered, sourceEntries, config);

  const newestAt = allEntries.reduce((latest, entry) => Math.max(latest, entry.at), 0);
  const relative = relativeUpdated(nowMs, newestAt);

  const notes = [];
  if (hasTimed && untimedCount > 0) {
    notes.push(`Based on ${timedFiltered.length} of ${filtered.length} plays with listening time.`);
  } else if (!hasTimed && filtered.length > 0) {
    notes.push("Listening time wasn't recorded for these plays.");
  }
  if (undatedCount > 0) {
    notes.push(
      `${pluralize(undatedCount, 'undated play')} in stored history ${
        undatedCount === 1 ? 'is' : 'are'
      } excluded from dated charts.`
    );
  }
  if (hasTimed && untimedCount > 0) {
    notes.push(
      `${untimedCount} of ${filtered.length} plays in this range have no listening time and are excluded from time totals.`
    );
  }
  if (Array.isArray(history) && history.length >= STATS_HISTORY_LIMIT) {
    notes.push(`Showing the most recent ${STATS_HISTORY_LIMIT.toLocaleString('en-US')} plays stored on this PC.`);
  }
  const legacyPlays =
    typeof stats.plays === 'number' && Number.isFinite(stats.plays) && stats.plays > 0
      ? stats.plays
      : 0;
  const legacySeconds =
    typeof stats.seconds === 'number' && Number.isFinite(stats.seconds) && stats.seconds > 0
      ? stats.seconds
      : 0;
  const storedTimedSeconds = allEntries.reduce(
    (sum, entry) => sum + (entry.listened !== null ? entry.listened : 0),
    0
  );
  const historyCount = Array.isArray(history) ? history.length : 0;
  let legacyNote = '';
  if (
    rangeKey === 'all' &&
    activeSource === 'all' &&
    (legacyPlays > historyCount || legacySeconds > storedTimedSeconds + 5)
  ) {
    legacyNote = `Earlier all-time counter kept on this PC: ${formatListeningDuration(
      legacySeconds
    )} · ${pluralize(legacyPlays, 'play')} (not split by date or source).`;
  }

  let playing = null;
  if (nowPlaying && typeof nowPlaying === 'object') {
    const title = String(nowPlaying.title || '').trim();
    if (title) {
      playing = {
        title,
        artist: primaryArtist(nowPlaying),
        label: `Now playing · ${title} – ${primaryArtist(nowPlaying)}`,
      };
    }
  }

  return {
    now: nowMs,
    nowDate,
    range: rangeKey,
    rangeLabel: rangeConfig.label,
    rangeLong: rangeConfig.long,
    eyebrow: `${rangeConfig.eyebrow} · You listened`,
    source: activeSource,
    sourceLabel,
    availableSources,
    counts: {
      rawCount,
      historyCount,
      datedEntries: allEntries.length,
      undatedEntries: undatedCount,
      filteredEntries: filtered.length,
      timedEntries: timedFiltered.length,
      untimedEntries: untimedCount,
      newArtists,
      artists: artistPlays.size,
    },
    overview: {
      hasTimed,
      totalSeconds,
      hoursValue: hours.value,
      hoursUnit: hours.unit,
      delta,
      dailyAverageSeconds: avgSeconds,
      dailyAverageDays: config.days,
      dailyAverageLabel:
        avgSeconds === null ? '—' : formatCompactDuration(avgSeconds),
      plays: filtered.length,
      playsLabel: pluralize(filtered.length, 'play'),
      artists: artistPlays.size,
      currentStreak: timeline.current,
      bestStreak: timeline.best,
      newArtists,
      bestDay: bestDay
        ? {
            seconds: bestDay.seconds,
            dateLabel: formatShortDate(bestDay.date, nowDate),
            durationLabel: formatCompactDuration(bestDay.seconds),
          }
        : null,
      nowPlaying: playing,
      notes,
      legacyNote,
    },
    chart,
    timeline,
    clock,
    topTracks,
    topArtists,
    month,
    sources,
    discoveries,
    footer: {
      updatedRelative: relative,
      updatedLabel: newestAt ? `Updated ${relative}` : 'No plays recorded yet',
      localTimeLabel: formatLocalTime(nowDate),
      updatedAtMs: newestAt || null,
    },
    hasAnyHistory: rawCount > 0,
    hasDatedHistory: allEntries.length > 0,
    hasFilteredPlays: filtered.length > 0,
  };
}

export function listeningStatsSummary(model) {
  const sourceLabel = model.source === 'all' ? 'All sources' : model.sourceLabel;
  const rangeLabel = model.rangeLabel;
  const playCount = model.overview.plays;
  const hours = formatHoursBig(model.overview.totalSeconds, model.overview.hasTimed);
  const timeText = model.overview.hasTimed
    ? `${hours.value} ${hours.suffix}${
        model.counts.untimedEntries > 0
          ? ` (based on ${model.counts.timedEntries} of ${model.counts.filteredEntries} plays)`
          : ''
      }`
    : 'not recorded yet';
  const lines = ['Just Beat listening summary', `Range: ${rangeLabel} | Source: ${sourceLabel}`];
  if (playCount === 0) {
    lines.push('No dated plays in this range.');
    return lines.join('\n');
  }
  const topArtist = model.topArtists[0];
  const topTrack = model.topTracks[0];
  lines.push(
    `Listening time: ${timeText}`,
    `Plays: ${playCount}`,
    `Top artist: ${topArtist ? `${topArtist.name} (${pluralize(topArtist.plays, 'play')})` : 'none'}`,
    `Top track: ${topTrack ? `${topTrack.title} (${pluralize(topTrack.plays, 'play')})` : 'none'}`
  );
  return lines.join('\n');
}

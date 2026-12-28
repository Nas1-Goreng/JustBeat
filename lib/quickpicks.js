'use strict';

// Daily, history-driven Quick picks. Pure model (no I/O) so the server route
// and Node probes share one source of truth for the day key, play affinity and
// the deterministic daily rotation.

const TRACK_ID = /^[A-Za-z0-9_-]{11}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

const QUICK_PICKS_LIMIT = 10;
const PLAYED_TARGET = 4;
const RELATED_TARGET = 4;
const FRESH_TARGET = 2;
const RADIO_SEED_LIMIT = 2;
const FRESH_TYPES = new Set(['song', 'video', 'album', 'playlist']);
const FRESH_TRENDING_BONUS = 0.35;

function cleanText(value, max = 240) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function isTrackId(value) {
  return TRACK_ID.test(String(value || ''));
}

function dayKey(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  const safe = Number.isNaN(value.getTime()) ? new Date() : value;
  const month = String(safe.getMonth() + 1).padStart(2, '0');
  const day = String(safe.getDate()).padStart(2, '0');
  return `${safe.getFullYear()}-${month}-${day}`;
}

function startOfDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// FNV-1a keeps the day rotation deterministic across launches without needing
// a random seed or storing the previous day's picks.
function hashString(text) {
  let hash = 0x811c9dc5;
  const value = String(text || '');
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function dailyValue(day, id) {
  return hashString(`${day}|${id}`) / 4294967296;
}

function normalizeArtists(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const name = cleanText(typeof entry === 'string' ? entry : entry?.name);
    if (!name) continue;
    const id = cleanText(typeof entry === 'object' ? entry?.id : '', 200);
    const key = `${id}|${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id ? { name, id } : { name });
  }
  return out;
}

function normalizeAlbum(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const name = cleanText(raw);
    return name ? { id: '', name } : null;
  }
  if (typeof raw !== 'object') return null;
  const id = cleanText(raw.id, 200);
  const name = cleanText(raw.name);
  const thumb = cleanText(raw.thumb, 1024);
  if (!id && !name) return null;
  return {
    ...(id ? { id } : {}),
    name,
    ...(thumb ? { thumb } : {}),
  };
}

function normalizeDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Math.round(number), 604800);
}

function normalizeTrack(raw) {
  const id = cleanText(raw?.id, 64);
  if (!isTrackId(id)) return null;
  const rawType = String(raw?.type || '').toLowerCase();
  const type = rawType === 'video' ? 'video' : rawType === 'album' || rawType === 'playlist' ? rawType : 'song';
  const artists = normalizeArtists(raw?.artists);
  const artist = cleanText(raw?.artist) || artists.map((entry) => entry.name).join(', ');
  return {
    id,
    title: cleanText(raw?.title) || 'Unknown',
    artist,
    artists,
    album: normalizeAlbum(raw?.album),
    duration: normalizeDuration(raw?.duration),
    thumb: cleanText(raw?.thumb, 1024),
    type,
    explicit: raw?.explicit === true,
  };
}

function mergeTrack(base, next) {
  return {
    ...base,
    ...next,
    title: next.title || base.title,
    artist: next.artist || base.artist,
    artists: next.artists.length ? next.artists : base.artists,
    album: next.album || base.album,
    duration: next.duration || base.duration,
    thumb: next.thumb || base.thumb,
    explicit: next.explicit || base.explicit,
  };
}

function primaryArtist(track) {
  const artists = Array.isArray(track?.artists) ? track.artists : [];
  const first = artists.map((entry) => cleanText(entry?.name)).find(Boolean);
  return first || cleanText(track?.artist) || cleanText(track?.title) || 'your music';
}

function aggregatePlays(history, { now = new Date() } = {}) {
  if (!Array.isArray(history)) return [];
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const todayStart = startOfDay(nowDate);
  const byId = new Map();
  for (const raw of history) {
    const track = normalizeTrack(raw);
    if (!track) continue;
    let entry = byId.get(track.id);
    if (!entry) {
      entry = { track, plays: 0, listenedSeconds: 0, lastPlayed: -1, affinity: 0 };
      byId.set(track.id, entry);
    }
    entry.plays += 1;
    const seconds = Number(raw?.listenedSeconds);
    if (Number.isFinite(seconds) && seconds > 0) {
      entry.listenedSeconds += Math.min(seconds, 604800);
    }
    const played = Date.parse(raw?.playedAt);
    const stamp = Number.isFinite(played) ? played : 0;
    if (stamp >= entry.lastPlayed) {
      entry.lastPlayed = stamp;
      entry.track = mergeTrack(entry.track, track);
    }
  }
  const aggregates = [...byId.values()];
  for (const entry of aggregates) {
    let recency = 0;
    if (entry.lastPlayed > 0 && todayStart !== null) {
      const playedDay = startOfDay(entry.lastPlayed);
      const ageDays = Math.max(0, Math.round((todayStart - playedDay) / DAY_MS));
      if (ageDays <= 7) recency = 4;
      else if (ageDays <= 30) recency = 2;
    }
    entry.affinity = entry.plays * 6 + Math.min(entry.listenedSeconds, 3600) / 60 + recency;
  }
  return aggregates;
}

function rankPlayed(aggregates, day) {
  return aggregates
    .map((entry) => ({
      ...entry,
      dailyScore: entry.affinity + dailyValue(day, entry.track.id) * 6,
    }))
    .sort(
      (left, right) =>
        right.dailyScore - left.dailyScore ||
        right.affinity - left.affinity ||
        left.track.id.localeCompare(right.track.id)
    );
}

function selectRadioSeeds(history, day, count = RADIO_SEED_LIMIT, { now = new Date(), songsOnly = false } = {}) {
  const limit = Math.max(0, Math.floor(Number(count) || 0));
  if (!limit) return [];
  const dayValue = DAY_KEY.test(String(day || '')) ? String(day) : dayKey(now);
  const ranked = rankPlayed(aggregatePlays(history, { now }), dayValue).filter(
    (entry) => !songsOnly || entry.track.type !== 'video'
  );
  const seeds = [];
  const usedArtists = new Set();
  for (const entry of ranked) {
    const seedLabel = primaryArtist(entry.track);
    const artistKey = seedLabel.toLowerCase();
    if (usedArtists.has(artistKey)) continue;
    usedArtists.add(artistKey);
    seeds.push({ ...entry.track, seedLabel });
    if (seeds.length >= limit) break;
  }
  return seeds;
}

function relatedPicks(radioResults, day, count, { excludeIds = new Set(), songsOnly = false } = {}) {
  if (!Array.isArray(radioResults) || !radioResults.length) return [];
  const queues = [];
  for (const result of radioResults) {
    const seed = result?.seed || {};
    const seedLabel = cleanText(seed.seedLabel) || primaryArtist(seed);
    const seen = new Set();
    const tracks = [];
    for (const raw of Array.isArray(result?.tracks) ? result.tracks : []) {
      const track = normalizeTrack(raw);
      if (!track) continue;
      if (songsOnly && track.type === 'video') continue;
      if (excludeIds.has(track.id) || seen.has(track.id)) continue;
      seen.add(track.id);
      tracks.push({ ...track, quickKicker: `More like ${seedLabel}` });
    }
    tracks.sort(
      (left, right) =>
        dailyValue(day, right.id) - dailyValue(day, left.id) || left.id.localeCompare(right.id)
    );
    if (tracks.length) queues.push(tracks);
  }
  if (!queues.length) return [];
  const out = [];
  const used = new Set(excludeIds);
  const positions = queues.map(() => 0);
  while (out.length < count) {
    let added = false;
    for (let index = 0; index < queues.length && out.length < count; index += 1) {
      const queue = queues[index];
      while (positions[index] < queue.length) {
        const candidate = queue[positions[index]];
        positions[index] += 1;
        if (used.has(candidate.id)) continue;
        used.add(candidate.id);
        out.push(candidate);
        added = true;
        break;
      }
    }
    if (!added) break;
  }
  return out;
}

function collectFresh(home, { songsOnly = false } = {}) {
  if (!home) return [];
  const seen = new Set();
  const out = [];
  const add = (item, bonus) => {
    const id = cleanText(item?.id, 200);
    const type = String(item?.type || '');
    if (!id || !FRESH_TYPES.has(type)) return;
    if (songsOnly && type === 'video') return;
    const key = `${type}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ item: { ...item }, bonus });
  };
  for (const item of Array.isArray(home.quickPicks) ? home.quickPicks : []) add(item, FRESH_TRENDING_BONUS);
  for (const shelf of Array.isArray(home.shelves) ? home.shelves : []) {
    for (const item of Array.isArray(shelf?.items) ? shelf.items : []) {
      if (item?.type === 'song' || item?.type === 'video') add(item, 0);
    }
  }
  return out;
}

function rankFresh(entries, day) {
  return entries
    .map((entry) => ({
      item: entry.item,
      score: dailyValue(day, String(entry.item.id)) + entry.bonus,
    }))
    .sort(
      (left, right) =>
        right.score - left.score || String(left.item.id).localeCompare(String(right.item.id))
    )
    .map((entry) => entry.item);
}

function buildDailyQuickPicks({
  day = dayKey(),
  history = [],
  home = null,
  radioResults = [],
  songsOnly = false,
  now = new Date(),
  limit = QUICK_PICKS_LIMIT,
} = {}) {
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const dayValue = DAY_KEY.test(String(day || '')) ? String(day) : dayKey(nowDate);
  const max = Math.max(1, Math.floor(Number(limit) || QUICK_PICKS_LIMIT));

  const rankedPlayed = rankPlayed(aggregatePlays(history, { now: nowDate }), dayValue).filter(
    (entry) => !songsOnly || entry.track.type !== 'video'
  );
  const playedIds = new Set(rankedPlayed.map((entry) => entry.track.id));
  const playedAll = rankedPlayed
    .slice(0, max)
    .map((entry) => ({ ...entry.track, quickKicker: 'You play this' }));
  const relatedAll = relatedPicks(radioResults, dayValue, max * 2, {
    excludeIds: playedIds,
    songsOnly,
  });
  const freshAll = rankFresh(collectFresh(home, { songsOnly }), dayValue);

  const seen = new Set();
  const unique = (list) =>
    list.filter((item) => {
      if (!item || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }).slice(0, max);
  const buckets = {
    played: unique(playedAll),
    related: unique(relatedAll),
    fresh: unique(freshAll),
  };

  const personalized = buckets.played.length > 0 || buckets.related.length > 0;
  const take = { played: 0, related: 0, fresh: Math.min(max, buckets.fresh.length) };
  if (personalized) {
    take.played = Math.min(PLAYED_TARGET, buckets.played.length);
    take.related = Math.min(RELATED_TARGET, buckets.related.length);
    take.fresh = Math.min(FRESH_TARGET, buckets.fresh.length);
  }
  let total = take.played + take.related + take.fresh;
  const order = ['played', 'related', 'fresh'];
  while (total < max) {
    let added = false;
    for (const key of order) {
      if (take[key] >= buckets[key].length) continue;
      take[key] += 1;
      total += 1;
      added = true;
      if (total >= max) break;
    }
    if (!added) break;
  }

  const picks = [];
  const positions = { played: 0, related: 0, fresh: 0 };
  while (picks.length < total) {
    let added = false;
    for (const key of order) {
      if (positions[key] >= take[key]) continue;
      picks.push(buckets[key][positions[key]]);
      positions[key] += 1;
      added = true;
      if (picks.length >= total) break;
    }
    if (!added) break;
  }

  return {
    day: dayValue,
    picks,
    personalized,
    counts: { ...take },
  };
}

module.exports = {
  QUICK_PICKS_LIMIT,
  RADIO_SEED_LIMIT,
  dayKey,
  hashString,
  aggregatePlays,
  selectRadioSeeds,
  relatedPicks,
  buildDailyQuickPicks,
};

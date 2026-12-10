'use strict';

const music = require('./ytmusic');

const USER_AGENT = 'JustBeat-Desktop/1.0 (https://github.com/Nas1-Goreng/JustBeat)';

function parseLrc(raw) {
  if (!raw) return [];
  const lines = [];
  for (const line of String(raw).split(/\r?\n/)) {
    const stamps = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const stamp of stamps) {
      const minutes = Number(stamp[1]);
      const seconds = Number(stamp[2]);
      const fraction = stamp[3] ? Number(`0.${stamp[3].padEnd(3, '0')}`) : 0;
      lines.push({ time: minutes * 60 + seconds + fraction, text });
    }
  }
  lines.sort((a, b) => a.time - b.time);
  return lines.filter((line) => line.text);
}

function closest(candidates, duration) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const withSynced = candidates.filter((item) => item.syncedLyrics);
  const pool = withSynced.length ? withSynced : candidates;
  if (!duration) return pool[0];
  let best = pool[0];
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const item of pool) {
    const delta = Math.abs((item.duration || 0) - duration);
    if (delta < bestDelta) {
      best = item;
      bestDelta = delta;
    }
  }
  return best;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function fromLrclib({ title, artist, album, duration }) {
  const params = new URLSearchParams();
  if (title) params.set('track_name', title);
  if (artist) params.set('artist_name', artist);
  if (album) params.set('album_name', album);
  if (duration) params.set('duration', String(Math.round(duration)));

  let data = await fetchJson(`https://lrclib.net/api/get?${params.toString()}`);
  if (!data || (!data.syncedLyrics && !data.plainLyrics)) {
    const results = await fetchJson(`https://lrclib.net/api/search?${params.toString()}`);
    data = closest(results, duration);
  }
  if (!data) return null;
  return {
    source: 'LRCLIB',
    synced: parseLrc(data.syncedLyrics),
    plain: data.plainLyrics || '',
    instrumental: Boolean(data.instrumental),
    title: data.trackName || title,
    artist: data.artistName || artist,
    album: data.albumName || album,
    duration: data.duration || duration,
  };
}

async function getLyrics({ id, title, artist, album, duration }) {
  const cleanTitle = String(title || '')
    .replace(/\s*[([][^)\]]*(official|video|audio|lyrics?|visualizer|remaster(ed)?)[^)\]]*[)\]]/gi, '')
    .replace(/\s*-\s*(official|video|audio|lyrics?|visualizer).*$/gi, '')
    .trim();
  const cleanArtist = String(artist || '')
    .split(',')[0]
    .replace(/\s*-\s*Topic$/i, '')
    .trim();

  if (cleanTitle) {
    const lrclib = await fromLrclib({
      title: cleanTitle,
      artist: cleanArtist,
      album: album || '',
      duration: Number(duration) || 0,
    });
    if (lrclib && (lrclib.synced.length || lrclib.plain)) {
      return { found: true, ...lrclib };
    }
  }

  if (id) {
    const fallback = await music.lyricsFromYouTube(id);
    if (fallback && fallback.plain) {
      return { found: true, ...fallback };
    }
  }

  return { found: false, synced: [], plain: '', source: '' };
}

module.exports = { getLyrics, parseLrc };

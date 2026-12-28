import {
  state,
  emit,
  on,
  recordHistory,
  updateHistoryListened,
  addListeningSeconds,
  patchSettings,
  syncDiscordPresence,
} from './state.js';
import { accentFromImage, animateAccentTo, applyAccent, api, fmtTime, hexToRgb, isTrackId } from './util.js';
import { preloadArt } from './artwork.js';

const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const audio = document.getElementById('audio');

let audioContext = null;
let sourceNode = null;
let compressor = null;
let filters = [];
let preamp = null;
let masterGain = null;
let analyser = null;
let frequencyData = null;
let lastPositionSync = 0;
let statsTimer = null;
let volumeTimer = null;
// Consecutive stream failures across track loads. Reset only after audio
// actually plays, so a dead connection cannot loop through the whole queue.
const MAX_STREAM_FAILURES = 3;
let streamFailures = 0;
let skipTimer = null;
let lastDiscordPresenceSync = 0;
// Extra gate for automatic queue advances (ended, stream-error skip). The sleep
// timer uses it to keep the next song from starting while it is stopping.
let autoAdvanceGuard = null;

// Per-play listening tracker. Wall-clock seconds only accumulate while audio is
// actually playing; flushes send the same whole seconds to the legacy stats
// counter and the history entry's listenedSeconds (one source of truth, no
// separate ended/duration bonus).
let playTracking = null;
const MAX_TRACK_DELTA_SECONDS = 60;

function accumulatePlayTime(now = Date.now()) {
  if (!playTracking) return;
  if (audio.paused || audio.ended || !state.player.current) {
    playTracking.lastAt = now;
    return;
  }
  const delta = Math.min(
    Math.max(0, (now - playTracking.lastAt) / 1000),
    MAX_TRACK_DELTA_SECONDS
  );
  playTracking.lastAt = now;
  if (delta > 0) playTracking.pendingSeconds += delta;
}

function flushPlayTracking({ accumulate = true } = {}) {
  if (!playTracking) return;
  const now = Date.now();
  if (accumulate) accumulatePlayTime(now);
  else playTracking.lastAt = now;
  const whole = Math.floor(playTracking.pendingSeconds);
  if (whole <= 0) return;
  playTracking.pendingSeconds -= whole;
  playTracking.sentSeconds += whole;
  const entryId = playTracking.entry?.entryId || playTracking.entryId;
  addListeningSeconds(whole);
  updateHistoryListened(entryId, playTracking.sentSeconds);
}

function finishPlayTracking() {
  if (!playTracking) return;
  flushPlayTracking({ accumulate: true });
  playTracking = null;
}

function syncDiscordPlayback(force = false) {
  if (!state.discord.loggedIn) return;
  if (!force && Date.now() - lastDiscordPresenceSync < 5000) return;
  lastDiscordPresenceSync = Date.now();
  syncDiscordPresence({ force });
}

function ensureGraph() {
  if (audioContext) {
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    return;
  }
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return;
  audioContext = new Ctor();
  sourceNode = audioContext.createMediaElementSource(audio);
  compressor = audioContext.createDynamicsCompressor();
  filters = EQ_FREQUENCIES.map((frequency) => {
    const filter = audioContext.createBiquadFilter();
    filter.type = 'peaking';
    filter.frequency.value = frequency;
    filter.Q.value = 0.9;
    filter.gain.value = 0;
    return filter;
  });
  preamp = audioContext.createGain();
  masterGain = audioContext.createGain();
  // The analyser sits after the master gain, so the full-player background
  // follows the actual output level and goes quiet when the player is muted.
  analyser = audioContext.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.8;
  frequencyData = new Uint8Array(analyser.frequencyBinCount);
  sourceNode.connect(compressor);
  let node = compressor;
  for (const filter of filters) {
    node.connect(filter);
    node = filter;
  }
  node.connect(preamp);
  preamp.connect(masterGain);
  masterGain.connect(analyser);
  analyser.connect(audioContext.destination);
  // Before the graph existed the element volume was the real output level.
  // Adopt it once, then pin the element to unity so the volume slider and the
  // sleep timer's fade are applied exactly once by the master gain.
  state.player.volume = Math.max(0, Math.min(1, Number(audio.volume)));
  state.player.muted = Boolean(audio.muted);
  audio.volume = 1;
  audio.muted = false;
  applyOutputVolume();
  emit('player:volume', state.player.volume);
  applyEqualizer();
}

function applyEqualizer() {
  if (!audioContext) return;
  const eq = state.settings.eq || {};
  const enabled = Boolean(eq.enabled);
  const gains = Array.isArray(eq.gains) ? eq.gains : [];
  filters.forEach((filter, index) => {
    filter.gain.setTargetAtTime(enabled ? Number(gains[index]) || 0 : 0, audioContext.currentTime, 0.03);
  });
  const preampDb = enabled ? Number(eq.preamp) || 0 : 0;
  preamp.gain.setTargetAtTime(10 ** (preampDb / 20), audioContext.currentTime, 0.03);
  const normalize = Boolean(state.settings.normalize);
  compressor.threshold.setTargetAtTime(normalize ? -22 : 0, audioContext.currentTime, 0.05);
  compressor.knee.setTargetAtTime(normalize ? 18 : 0, audioContext.currentTime, 0.05);
  compressor.ratio.setTargetAtTime(normalize ? 3.5 : 1, audioContext.currentTime, 0.05);
  compressor.attack.setTargetAtTime(0.004, audioContext.currentTime, 0.05);
  compressor.release.setTargetAtTime(0.25, audioContext.currentTime, 0.05);
}

// One output stage for the volume slider and the sleep timer's fade. Before the
// Web Audio graph exists the element's own volume is used; afterwards the master
// gain owns the level and the element stays at unity.
function applyOutputVolume() {
  const effective = state.player.muted ? 0 : state.player.volume;
  if (masterGain && audioContext) {
    masterGain.gain.setTargetAtTime(effective, audioContext.currentTime, 0.01);
    return;
  }
  audio.volume = state.player.volume;
  audio.muted = state.player.muted;
}

// A slider drag or fade emits many unsaved volume changes. Any debounced save
// from an earlier change is stale once a newer programmatic/drag value lands:
// letting it fire would push its old volume through settings:changed and snap
// the slider back.
function cancelPendingVolumeSave() {
  if (!volumeTimer) return;
  clearTimeout(volumeTimer);
  volumeTimer = null;
}

export function setVolume(value, save = true) {
  const volume = Math.max(0, Math.min(1, Number(value)));
  state.player.volume = volume;
  if (volume > 0 && state.player.muted) {
    state.player.muted = false;
  }
  applyOutputVolume();
  emit('player:volume', volume);
  clearTimeout(volumeTimer);
  volumeTimer = null;
  if (save) {
    volumeTimer = setTimeout(() => {
      volumeTimer = null;
      patchSettings({ volume, muted: state.player.muted }).catch(() => {});
    }, 450);
  }
}

// Fade steps move the slider and the graph together, but never unmute a muted
// player and never persist the temporary level to settings.
export function setFadeVolume(value) {
  cancelPendingVolumeSave();
  const volume = Math.max(0, Math.min(1, Number(value)));
  state.player.volume = volume;
  applyOutputVolume();
  emit('player:volume', volume);
}

export function getVolume() {
  if (masterGain && audioContext) return state.player.volume;
  return Number.isFinite(audio.volume) ? audio.volume : state.player.volume;
}

// Normalized output levels for the full-player background. The low band
// (below ~250 Hz) drives most of the motion; RMS keeps quieter mixes alive.
export function getAudioLevels() {
  if (!analyser || !frequencyData || !audioContext || audioContext.state !== 'running' || audio.paused) {
    return { rms: 0, low: 0 };
  }
  analyser.getByteFrequencyData(frequencyData);
  const hzPerBin = audioContext.sampleRate / analyser.fftSize;
  const lowBins = Math.max(1, Math.min(frequencyData.length - 1, Math.round(250 / hzPerBin)));
  let squareSum = 0;
  let lowSum = 0;
  for (let index = 0; index < frequencyData.length; index += 1) {
    const value = frequencyData[index] / 255;
    squareSum += value * value;
    if (index > 0 && index <= lowBins) lowSum += value;
  }
  return {
    rms: Math.min(1, Math.sqrt(squareSum / frequencyData.length) * 2.2),
    low: Math.min(1, (lowSum / lowBins) * 1.35),
  };
}

export function toggleMute() {
  state.player.muted = !state.player.muted;
  applyOutputVolume();
  emit('player:volume', state.player.volume);
  patchSettings({ muted: state.player.muted }).catch(() => {});
}

export function setPlaybackRate(rate) {
  const value = Math.max(0.5, Math.min(2, Number(rate) || 1));
  audio.playbackRate = value;
  audio.preservesPitch = true;
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  try {
    const art = track.displayThumb || track.thumb;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || 'Unknown',
      artist: track.artist || 'Unknown artist',
      album: track.album?.name || '',
      artwork: art
        ? [
            { src: art, sizes: '512x512', type: 'image/jpeg' },
            { src: art, sizes: '256x256', type: 'image/jpeg' },
          ]
        : [],
    });
    const handlers = {
      play: () => resume(),
      pause: () => pause(),
      stop: () => pause(),
      previoustrack: () => previous(),
      nexttrack: () => next(),
      seekbackward: (details) => seek(state.player.time - (details.seekOffset || 10)),
      seekforward: (details) => seek(state.player.time + (details.seekOffset || 10)),
      seekto: (details) => {
        if (Number.isFinite(details.seekTime)) seek(details.seekTime);
      },
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Unsupported action.
      }
    }
  } catch {
    // Media Session is unavailable.
  }
}

function syncPositionState() {
  if (!('mediaSession' in navigator)) return;
  try {
    if (audio.duration && Number.isFinite(audio.duration)) {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(audio.currentTime, audio.duration),
      });
    }
    navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  } catch {
    // Ignore position-state errors.
  }
}

function paintAccent(track, { animate = true } = {}) {
  if (state.settings.accent !== 'dynamic') {
    applyAccent(state.settings.customAccent || '#f2c46d', hexToRgb(state.settings.customAccent));
    return;
  }
  const apply = animate ? animateAccentTo : applyAccent;
  const url = track?.displayThumb || track?.thumb;
  if (!track || !url) {
    state.currentAccent = null;
    apply('#f2c46d', '242, 196, 109');
    return;
  }
  const cached = state.currentAccent;
  if (cached?.hex && cached.trackId === track.id) {
    apply(cached.hex, cached.rgb);
  }
  accentFromImage(url)
    .then((color) => {
      if (state.player.current?.id !== track.id) return;
      if (state.settings.accent !== 'dynamic') return;
      if (color) {
        state.currentAccent = { trackId: track.id, hex: color.hex, rgb: color.rgb };
        apply(color.hex, color.rgb);
      } else {
        state.currentAccent = null;
        apply('#f2c46d', '242, 196, 109');
      }
    })
    .catch(() => {
      if (state.player.current?.id !== track.id) return;
      if (state.settings.accent !== 'dynamic') return;
      state.currentAccent = null;
      apply('#f2c46d', '242, 196, 109');
    });
}

async function loadLyrics(track) {
  if (!track?.id) return;
  state.player.lyrics = null;
  state.player.lyricsFor = track.id;
  state.player.lyricsLoading = true;
  emit('lyrics:update');
  const params = new URLSearchParams({
    id: track.id,
    title: track.title || '',
    artist: track.artist || '',
    album: track.album?.name || '',
    duration: String(track.duration || 0),
  });
  try {
    const data = await api.get(`/api/lyrics?${params.toString()}`);
    if (state.player.current?.id !== track.id) return;
    state.player.lyrics = data;
  } catch (error) {
    if (state.player.current?.id === track.id) state.player.lyrics = { found: false, synced: [], plain: '' };
  } finally {
    if (state.player.current?.id === track.id) {
      state.player.lyricsLoading = false;
      emit('lyrics:update');
    }
  }
}

async function loadRelated(track) {
  if (!track?.id) return;
  state.player.related = [];
  try {
    const tracks = await api.get(`/api/radio/${encodeURIComponent(track.id)}`);
    if (state.player.current?.id !== track.id) return;
    state.player.related = Array.isArray(tracks) ? tracks : [];
    if (state.player.context?.type === 'radio') {
      const known = new Set(state.player.queue.map((entry) => entry.id));
      const additions = state.player.related.filter((entry) => !known.has(entry.id));
      if (additions.length) {
        state.player.queue = [...state.player.queue, ...additions];
        emit('queue:update');
      }
    }
    emit('related:update');
    maybePrefetchAudio();
  } catch {
    if (state.player.current?.id === track.id) {
      state.player.related = [];
      emit('related:update');
    }
  }
}

function loadTrack(index, { autoplay = true, record = true } = {}) {
  const track = state.player.queue[index];
  if (!isTrackId(track?.id)) return;
  finishPlayTracking();
  const previousId = state.player.current?.id || '';
  state.player.index = index;
  state.player.detachedCurrent = false;
  state.player.current = track;
  state.player.time = 0;
  state.player.duration = track.duration || 0;
  state.player.buffered = 0;
  state.player.loading = true;
  state.player.lyrics = null;
  state.player.lyricsFor = '';
  state.player.related = [];
  clearTimeout(skipTimer);
  skipTimer = null;

  ensureGraph();
  const downloaded = state.downloads.some((entry) => entry.id === track.id && entry.status === 'completed');
  audio.dataset.local = downloaded ? '1' : '';
  audio.src = downloaded
    ? `/api/local/${encodeURIComponent(track.id)}?v=${Date.now()}`
    : `/api/stream/${encodeURIComponent(track.id)}?v=${Date.now()}`;
  audio.playbackRate = Number(state.settings.playbackRate) || 1;
  audio.load();
  if (autoplay) {
    audio.play().catch(() => {
      state.player.playing = false;
      state.player.loading = false;
      emit('player:update');
    });
  }

  let historyEntry = null;
  if (record) historyEntry = recordHistory(track);
  playTracking = historyEntry
    ? {
        entry: historyEntry,
        entryId: historyEntry.entryId,
        pendingSeconds: 0,
        sentSeconds: 0,
        lastAt: Date.now(),
      }
    : null;
  updateMediaSession(track);
  paintAccent(track);
  loadLyrics(track);
  loadRelated(track);
  emit('player:track', track);
  emit('player:update');
  syncDiscordPlayback(true);
  if (needsTrackMeta(track)) hydrateTrack(track);
  if (previousId && previousId !== track.id) {
    cancelStaleAudioPrefetches().finally(() => maybePrefetchAudio());
  } else {
    maybePrefetchAudio();
  }
}

const hydrating = new Set();

// Missing artwork or artist/album text is worth one metadata lookup. A track
// that already has artist, thumb and album stays untouched; older queue entries
// (e.g. from history) trigger the same lazy fill.
function needsTrackMeta(track) {
  if (!track?.id) return false;
  const album = track.album;
  const hasAlbum =
    album && typeof album === 'object' ? Boolean(album.id || album.name || album.thumb) : Boolean(album);
  const hasArtist =
    Boolean(track.artist) || (Array.isArray(track.artists) && track.artists.some((entry) => entry?.name));
  return !hasArtist || !track.thumb || !hasAlbum;
}

function trackMetaPatch(track, meta) {
  const patch = {};
  const metaArtists = Array.isArray(meta.artists)
    ? meta.artists.filter((entry) => entry && (entry.name || entry.id))
    : [];
  if (!track.title && meta.title) patch.title = meta.title;
  const existingArtists = Array.isArray(track.artists)
    ? track.artists.filter((entry) => entry && (entry.name || entry.id))
    : [];
  const byName = new Map(
    metaArtists.filter((entry) => entry.name).map((entry) => [String(entry.name).toLowerCase(), entry])
  );
  if (!track.artist && meta.artist) {
    patch.artist = meta.artist;
    if (existingArtists.length) {
      patch.artists = existingArtists.map((entry) => ({
        ...entry,
        id: entry.id || byName.get(String(entry.name || '').toLowerCase())?.id || '',
      }));
    } else {
      patch.artists = metaArtists.length ? metaArtists : [{ name: meta.artist, id: '' }];
    }
  } else if (metaArtists.length || (!track.artist && existingArtists.length === 0)) {
    let changed = false;
    const next = existingArtists.map((entry) => {
      const match = byName.get(String(entry.name || '').toLowerCase());
      if (match?.id && !entry.id) {
        changed = true;
        return { ...entry, id: match.id };
      }
      return entry;
    });
    if (changed) patch.artists = next;
    else if (!existingArtists.length && meta.artist) {
      patch.artists = metaArtists.length ? metaArtists : [{ name: meta.artist, id: '' }];
    }
  }
  if (!track.thumb && meta.thumb) patch.thumb = meta.thumb;
  if (!track.album && meta.album) {
    patch.album = meta.album;
  } else if (track.album && typeof track.album === 'object' && meta.album && typeof meta.album === 'object') {
    const albumPatch = {};
    if (!track.album.id && meta.album.id) albumPatch.id = meta.album.id;
    if (!track.album.name && meta.album.name) albumPatch.name = meta.album.name;
    if (!track.album.thumb && meta.album.thumb) albumPatch.thumb = meta.album.thumb;
    if (Object.keys(albumPatch).length) patch.album = { ...track.album, ...albumPatch };
  }
  if ((!track.duration || track.duration <= 0) && Number(meta.duration) > 0) {
    patch.duration = Number(meta.duration);
  }
  if (track.explicit === undefined && typeof meta.explicit === 'boolean') patch.explicit = meta.explicit;
  return patch;
}

// A successful lookup that could not fill every field (for example an
// oEmbed-only result with album:null) should not be retried on every load.
const metaAttempted = new Set();
function rememberMetaAttempt(id) {
  metaAttempted.add(id);
  while (metaAttempted.size > 1000) {
    const oldest = metaAttempted.values().next().value;
    if (oldest === undefined) break;
    metaAttempted.delete(oldest);
  }
}

async function hydrateTrack(track) {
  if (!track?.id || !needsTrackMeta(track) || hydrating.has(track.id) || metaAttempted.has(track.id)) {
    return;
  }
  hydrating.add(track.id);
  try {
    const meta = await api.get(`/api/track/${encodeURIComponent(track.id)}`);
    if (!meta) return;
    rememberMetaAttempt(track.id);
    const patch = trackMetaPatch(track, meta);
    if (!Object.keys(patch).length) return;
    Object.assign(track, patch);
    const queued = state.player.queue.find((entry) => entry.id === track.id);
    if (queued && queued !== track) Object.assign(queued, patch);
    if (state.player.current?.id === track.id) {
      Object.assign(state.player.current, patch);
      updateMediaSession(state.player.current);
      emit('track:meta', state.player.current);
      syncDiscordPlayback(true);
    }
  } catch {
    // Metadata is optional; playback continues without it.
  } finally {
    hydrating.delete(track.id);
  }
}

let prefetchGeneration = 0;
let prefetchActive = 0;
const prefetchPending = [];
const prefetchedKeys = new Set();

function runPrefetchQueue() {
  while (prefetchActive < 2 && prefetchPending.length) {
    const task = prefetchPending.shift();
    if (task.generation !== prefetchGeneration) {
      prefetchedKeys.delete(task.key);
      continue;
    }
    prefetchActive += 1;
    (async () => {
      try {
        if (needsTrackMeta(task.track)) await hydrateTrack(task.track);
        const url = await preloadArt(task.track, 'player');
        if (!url) prefetchedKeys.delete(task.key);
      } catch {
        prefetchedKeys.delete(task.key);
      } finally {
        prefetchActive -= 1;
        runPrefetchQueue();
      }
    })();
  }
}

export function prefetchUpcoming() {
  prefetchGeneration += 1;
  for (const task of prefetchPending) prefetchedKeys.delete(task.key);
  prefetchPending.length = 0;
  const { queue, index } = state.player;
  const upcoming = [queue[index + 1], queue[index + 2]].filter((track) => track?.id);
  for (const track of upcoming) {
    const key = `${track.id}:player`;
    if (prefetchedKeys.has(key)) continue;
    prefetchedKeys.add(key);
    if (prefetchedKeys.size > 400) {
      const oldest = prefetchedKeys.values().next().value;
      if (oldest) prefetchedKeys.delete(oldest);
    }
    prefetchPending.push({ generation: prefetchGeneration, track, key });
  }
  runPrefetchQueue();
}

let audioPrefetchKey = '';
let audioPrefetchFailedAt = 0;

function queueTracksAfterCurrent(limit = 1) {
  const { queue, index, repeat, related, current } = state.player;
  const seen = new Set(current?.id ? [current.id] : []);
  const out = [];
  const add = (track) => {
    if (out.length >= limit) return;
    if (!track?.id || seen.has(track.id)) return;
    seen.add(track.id);
    out.push(track);
  };
  for (let i = index + 1; i < queue.length; i += 1) add(queue[i]);
  if (repeat === 'all') {
    for (let i = 0; i < index; i += 1) add(queue[i]);
  }
  if (out.length < limit) {
    for (const track of related || []) {
      if (queue.some((entry) => entry.id === track?.id)) continue;
      add(track);
    }
  }
  return out;
}

function upcomingAudioTracks(limit = 1) {
  const { shuffle, repeat } = state.player;
  // Shuffle rolls a random queue position on every Next, so there is no
  // deterministic target to download ahead of time.
  if (shuffle || repeat === 'one') return [];
  return queueTracksAfterCurrent(limit);
}

function upcomingAudioTrack() {
  return upcomingAudioTracks(1)[0] || null;
}

function cancelStaleAudioPrefetches() {
  const next = upcomingAudioTrack();
  const keepIds = [state.player.current?.id, next?.id].filter(Boolean);
  return api.post('/api/cache/audio/prefetch/cancel', { keepIds }).catch(() => {});
}

function maybePrefetchAudio() {
  if (Number(state.settings.songCacheLimit) === 0) return;
  const { current, shuffle, repeat } = state.player;
  if (!current?.id) return;
  if (audioPrefetchFailedAt && Date.now() - audioPrefetchFailedAt < 15000) return;
  const isDownloaded = (track) =>
    state.downloads.some((entry) => entry.id === track.id && entry.status === 'completed');

  // Shuffle is random-pick per Next, so bytes cannot be downloaded ahead of
  // time. Warm a few likely picks instead; the track that is actually picked
  // starts its own download at click time. Warming resolves URLs only.
  if (shuffle) {
    const candidates = queueTracksAfterCurrent(3).filter((track) => !isDownloaded(track));
    const key = `shuffle>${current.id}>${candidates.map((track) => track.id).join(',')}`;
    if (audioPrefetchKey === key) return;
    audioPrefetchKey = key;
    if (candidates.length) {
      api.post('/api/cache/audio/warm', { ids: candidates.map((track) => track.id) }).catch(() => {});
    }
    return;
  }

  const upcoming = queueTracksAfterCurrent(5);
  // Repeat-one replays the current track, so warm that entry instead of the
  // queue successor. Wait for playback to advance first: the stream is usually
  // already writing the cache by then, so the server can answer { writing }
  // instead of racing a second upstream download.
  if (repeat === 'one' && state.player.time < 1) return;
  const next = repeat === 'one' ? current : upcoming[0];
  if (!next?.id) return;
  const warmTracks = (repeat === 'one' ? upcoming : upcoming.slice(1)).filter(
    (track) => !isDownloaded(track)
  );
  const key = `${current.id}>${next.id}>${warmTracks.map((track) => track.id).join(',')}`;
  if (audioPrefetchKey === key) return;
  audioPrefetchKey = key;
  if (!isDownloaded(next)) {
    api
      .post('/api/cache/audio/prefetch', { id: next.id })
      .then((result) => {
        if (!result) return;
        audioPrefetchFailedAt = 0;
      })
      .catch(() => {
        if (audioPrefetchKey === key) audioPrefetchKey = '';
        audioPrefetchFailedAt = Date.now();
      });
  }
  // A cold yt-dlp resolve takes seconds. Warm the URLs of the tracks after
  // the immediate next (or after the current track in repeat-one) so a skip
  // that follows a cached transition can start its byte prefetch without
  // waiting for a resolve.
  const warmIds = warmTracks.slice(0, 4).map((track) => track.id);
  if (warmIds.length) api.post('/api/cache/audio/warm', { ids: warmIds }).catch(() => {});
}

export function playQueue(tracks, startIndex = 0, context = null) {
  const all = tracks || [];
  const picked = all[startIndex];
  const queue = all.filter((track) => isTrackId(track?.id));
  if (!queue.length) return;
  let index = picked ? queue.findIndex((track) => track.id === picked.id) : -1;
  if (index < 0) index = Math.max(0, Math.min(startIndex, queue.length - 1));
  state.player.queue = queue;
  state.player.context = context;
  state.player.shuffle = state.player.shuffle;
  state.player.detachedCurrent = false;
  loadTrack(index);
  if (state.player.shuffle) {
    // Shuffle keeps the clicked track first, then randomizes the rest.
    const rest = queue.filter((_, position) => position !== index).sort(() => Math.random() - 0.5);
    state.player.queue = [queue[index], ...rest];
    state.player.index = 0;
  }
  emit('queue:update');
}

export function playTrack(track, contextTracks = null) {
  if (!track?.id) return;
  if (contextTracks && contextTracks.length) {
    const index = contextTracks.findIndex((entry) => entry.id === track.id);
    playQueue(contextTracks, index >= 0 ? index : 0, { type: 'list' });
  } else {
    playQueue([track], 0, { type: 'single' });
  }
}

export function resume() {
  if (!state.player.current) {
    if (state.player.queue.length) loadTrack(Math.max(0, state.player.index));
    return;
  }
  ensureGraph();
  audio.play().catch((error) => {
    emit('toast', { message: error.message || 'Playback failed', kind: 'error' });
  });
}

export function pause() {
  audio.pause();
}

export function toggle() {
  if (audio.paused) resume();
  else pause();
}

export function next(auto = false) {
  if (auto && autoAdvanceGuard) {
    let blocked = false;
    try {
      blocked = autoAdvanceGuard() === true;
    } catch (error) {
      console.warn('[player] Auto-advance guard failed:', error.message);
    }
    if (blocked) {
      pause();
      return;
    }
  }
  const { queue, index, repeat, shuffle } = state.player;
  if (!queue.length) return;
  if (auto && repeat === 'one') {
    seek(0);
    resume();
    return;
  }
  // When the current track was removed from the playlist while playing, it is
  // no longer in the queue. `index` already points at its successor (or at
  // queue.length when it was last), so Next must not add one again.
  const detached = state.player.detachedCurrent;
  let target = detached ? index : index + 1;
  if (shuffle && queue.length > 1) {
    const pool = queue
      .map((_, position) => position)
      .filter((position) => detached || position !== index);
    target = pool[Math.floor(Math.random() * pool.length)];
  }
  if (target >= queue.length) {
    if (repeat === 'all') target = 0;
    else if (state.player.related.length) {
      const additions = state.player.related.filter(
        (track) => !state.player.queue.some((entry) => entry.id === track.id)
      );
      if (additions.length) {
        state.player.queue = [...state.player.queue, ...additions];
        target = detached ? index : index + 1;
        emit('queue:update');
      } else {
        pause();
        return;
      }
    } else {
      pause();
      return;
    }
  }
  loadTrack(target);
  emit('queue:update');
}

export function previous() {
  if (!state.player.queue.length) return;
  if (state.player.time > 4) {
    seek(0);
    return;
  }
  let target = state.player.index - 1;
  if (target < 0) target = state.player.repeat === 'all' ? state.player.queue.length - 1 : 0;
  loadTrack(target);
  emit('queue:update');
}

// Remove a track from the live queue without interrupting playback. If the
// removed track is the current one, the audio element keeps playing it to the
// end; `detachedCurrent` makes Next start at the successor position instead of
// skipping it.
export function removeTrackFromQueue(trackId) {
  const { queue, index } = state.player;
  const removedBefore = queue.slice(0, Math.max(0, index)).filter((track) => track.id === trackId).length;
  const nextQueue = queue.filter((track) => track.id !== trackId);
  if (nextQueue.length === queue.length) return false;
  const currentRemoved = state.player.current?.id === trackId;
  state.player.queue = nextQueue;
  if (currentRemoved) {
    state.player.detachedCurrent = true;
    state.player.index = Math.max(0, index - removedBefore);
  } else if (index >= 0) {
    state.player.index = Math.max(0, index - removedBefore);
  }
  emit('queue:update');
  return true;
}

export function seek(time) {
  const target = Math.max(0, Math.min(Number(time) || 0, audio.duration || state.player.duration || 0));
  if (Number.isFinite(target)) {
    audio.currentTime = target;
    state.player.time = target;
    emitTime();
  }
}

export function toggleShuffle() {
  state.player.shuffle = !state.player.shuffle;
  if (state.player.shuffle && state.player.queue.length > 1) {
    // A detached current track is no longer part of the playlist queue; do not
    // splice it back in when shuffle is toggled.
    const current = state.player.detachedCurrent ? null : state.player.current;
    const rest = state.player.queue.filter((track) => track.id !== current?.id).sort(() => Math.random() - 0.5);
    state.player.queue = current ? [current, ...rest] : rest;
    state.player.index = 0;
    emit('queue:update');
  }
  emit('player:update');
}

export function cycleRepeat() {
  const order = ['off', 'all', 'one'];
  const current = order.indexOf(state.player.repeat);
  state.player.repeat = order[(current + 1) % order.length];
  emit('player:update');
}

export function playNext(track) {
  if (!isTrackId(track?.id)) return;
  // A detached current track is no longer in the queue and `index` already
  // points at its successor, so the new track belongs at `index`. Inserting
  // after it would let Next play the old successor first.
  const insertAt = state.player.detachedCurrent
    ? state.player.index
    : state.player.index + 1;
  const at = Math.max(0, Math.min(insertAt, state.player.queue.length));
  state.player.queue.splice(at, 0, track);
  emit('queue:update');
  emit('toast', { message: `Playing next: ${track.title}`, kind: 'success' });
}

export function addToQueue(track) {
  if (!isTrackId(track?.id)) return;
  state.player.queue.push(track);
  emit('queue:update');
  emit('toast', { message: `Added to queue: ${track.title}`, kind: 'success' });
}

export function removeFromQueue(index) {
  if (index < 0 || index >= state.player.queue.length) return;
  state.player.queue.splice(index, 1);
  if (index < state.player.index) state.player.index -= 1;
  else if (index === state.player.index) {
    state.player.index = Math.min(state.player.index, state.player.queue.length - 1);
    if (state.player.index >= 0) loadTrack(state.player.index, { record: false });
    else {
      finishPlayTracking();
      state.player.current = null;
      audio.pause();
      audio.removeAttribute('src');
    }
  }
  emit('queue:update');
  emit('player:update');
}

export function clearQueue() {
  finishPlayTracking();
  state.player.queue = [];
  state.player.index = -1;
  state.player.current = null;
  state.player.detachedCurrent = false;
  audio.pause();
  audio.removeAttribute('src');
  emit('queue:update');
  emit('player:update');
}

export function jumpToQueueIndex(index) {
  if (index >= 0 && index < state.player.queue.length) {
    loadTrack(index);
    emit('queue:update');
  }
}

export function playRelated(track) {
  const rest = state.player.related.filter((entry) => entry.id !== track.id);
  playQueue([track, ...rest], 0, { type: 'radio' });
}

// Start an artist/song radio immediately, then let loadRelated append the
// recommendations once they arrive so the queue grows into a radio.
export function startRadio(track) {
  if (!track?.id) return;
  playQueue([track], 0, { type: 'radio', id: track.id });
}

export function getCurrent() {
  return state.player.current;
}

// Track-end guards run before auto-advance. Returning true means the guard
// consumed the event, so the queue must not move on (the sleep timer uses this).
const trackEndGuards = new Set();

export function addTrackEndGuard(guard) {
  if (typeof guard !== 'function') return () => {};
  trackEndGuards.add(guard);
  return () => trackEndGuards.delete(guard);
}

export function setAutoAdvanceGuard(guard) {
  autoAdvanceGuard = typeof guard === 'function' ? guard : null;
}

// The furthest buffered byte end for the buffered track segment. Some upstream
// responses expose several disjoint ranges; the overlay only needs the frontier.
function readBufferedEnd() {
  const duration = Number.isFinite(audio.duration) ? audio.duration : state.player.duration || 0;
  let end = 0;
  const ranges = audio.buffered;
  if (ranges && ranges.length) {
    for (let index = 0; index < ranges.length; index += 1) {
      const value = ranges.end(index);
      if (Number.isFinite(value)) end = Math.max(end, value);
    }
  }
  if (duration > 0) end = Math.min(end, duration);
  state.player.buffered = Math.max(0, end);
  return state.player.buffered;
}

function emitTime() {
  readBufferedEnd();
  emit('player:time', {
    time: state.player.time,
    duration: state.player.duration,
    buffered: state.player.buffered,
  });
}

audio.addEventListener('timeupdate', () => {
  state.player.time = audio.currentTime;
  state.player.duration = Number.isFinite(audio.duration) ? audio.duration : state.player.duration;
  accumulatePlayTime();
  emitTime();
  syncDiscordPlayback();
  maybePrefetchAudio();
  const now = Date.now();
  if (now - lastPositionSync > 1000) {
    lastPositionSync = now;
    syncPositionState();
  }
});

audio.addEventListener('progress', () => {
  if (!state.player.current) return;
  emitTime();
});

audio.addEventListener('durationchange', () => {
  if (!state.player.current) return;
  state.player.duration = Number.isFinite(audio.duration) ? audio.duration : state.player.duration;
  emitTime();
});

audio.addEventListener('emptied', () => {
  if (state.player.buffered === 0) return;
  state.player.buffered = 0;
  emitTime();
});

audio.addEventListener('seeked', () => {
  maybePrefetchAudio();
  syncDiscordPlayback(true);
});

audio.addEventListener('loadedmetadata', () => {
  state.player.duration = Number.isFinite(audio.duration) ? audio.duration : state.player.duration;
  state.player.loading = false;
  emit('player:update');
  emitTime();
  maybePrefetchAudio();
});

audio.addEventListener('play', () => {
  state.player.playing = true;
  state.player.loading = false;
  if (playTracking) playTracking.lastAt = Date.now();
  ensureGraph();
  syncPositionState();
  emit('player:update');
  syncDiscordPlayback(true);
  maybePrefetchAudio();
});

audio.addEventListener('pause', () => {
  state.player.playing = false;
  flushPlayTracking();
  emit('player:update');
  syncDiscordPlayback(true);
  syncPositionState();
});

audio.addEventListener('waiting', () => {
  state.player.loading = true;
  emit('player:update');
});

audio.addEventListener('playing', () => {
  state.player.loading = false;
  state.player.playing = true;
  streamFailures = 0;
  clearTimeout(skipTimer);
  skipTimer = null;
  emit('player:update');
});

audio.addEventListener('ended', () => {
  flushPlayTracking();
  let handled = false;
  for (const guard of [...trackEndGuards]) {
    try {
      if (guard() === true) handled = true;
    } catch (error) {
      console.warn('[player] Track end guard failed:', error.message);
    }
  }
  if (!handled) next(true);
});

audio.addEventListener('error', () => {
  if (!state.player.current) return;
  if (audio.dataset.local === '1') {
    audio.dataset.local = '';
    audio.src = `/api/stream/${encodeURIComponent(state.player.current.id)}?v=${Date.now()}`;
    audio.load();
    audio.play().catch(() => {});
    return;
  }
  state.player.loading = false;
  state.player.playing = false;
  streamFailures += 1;
  emit('player:update');
  const failedTrack = state.player.current;
  const mediaError = audio.error
    ? { code: audio.error.code, message: audio.error.message || '' }
    : null;
  const detail = {
    streamId: failedTrack.id,
    title: failedTrack.title,
    artist: failedTrack.artist || '',
    mediaError,
    at: new Date().toISOString(),
  };
  // The audio element never sees the API error body. Ask the local server for
  // the last failure so an 18+ or expired-session rejection can explain itself
  // instead of repeating "Could not stream".
  let reported = false;
  const report = (streamFailure) => {
    if (reported) return;
    reported = true;
    clearTimeout(statusGuard);
    if (streamFailure && streamFailure.ok === false) detail.streamFailure = streamFailure;
    const specific =
      streamFailure &&
      streamFailure.ok === false &&
      (streamFailure.code === 'AGE_RESTRICTED' || streamFailure.code === 'AUTH_REQUIRED')
        ? String(streamFailure.message || '')
        : '';
    if (streamFailures < MAX_STREAM_FAILURES) {
      emit('toast', {
        message: specific || `Could not stream "${failedTrack.title}". Trying the next track…`,
        kind: 'error',
        detail,
      });
      clearTimeout(skipTimer);
      skipTimer = setTimeout(() => {
        skipTimer = null;
        if (state.player.current?.id === failedTrack.id) next(true);
      }, specific ? 4200 : 2200);
    } else {
      // The counter is not reset by a track load, so three consecutive failures
      // mean the connection is down. Stop instead of cycling the queue forever.
      clearTimeout(skipTimer);
      skipTimer = null;
      emit('toast', {
        message: specific || 'Streaming is unavailable right now. Check your connection.',
        kind: 'error',
        detail,
      });
    }
  };
  // A status lookup is local and fast; this guard keeps a busy event loop from
  // hiding the normal failure toast forever.
  const statusGuard = setTimeout(() => report(null), 1200);
  api
    .get(`/api/stream-status/${encodeURIComponent(failedTrack.id)}`)
    .then((status) => report(status))
    .catch(() => report(null));
});

audio.addEventListener('volumechange', () => {
  // Once the Web Audio graph is active the element stays at unity and
  // state.player is the single source of truth for level and mute.
  if (masterGain) return;
  state.player.muted = audio.muted;
  state.player.volume = audio.volume;
  emit('player:volume', audio.volume);
});

on('settings:changed', (patch) => {
  if ('eq' in patch || 'normalize' in patch) applyEqualizer();
  if ('playbackRate' in patch) setPlaybackRate(state.settings.playbackRate);
  if ('volume' in patch) setVolume(state.settings.volume, false);
  if ('muted' in patch) {
    // A failed mute PATCH rolls state.settings back; keep the real output and
    // the player-bar/Full Player icons on the confirmed value too.
    const muted = Boolean(state.settings.muted);
    if (state.player.muted !== muted) {
      state.player.muted = muted;
      applyOutputVolume();
      emit('player:volume', state.player.volume);
    }
  }
  if ('accent' in patch || 'customAccent' in patch) paintAccent(state.player.current, { animate: false });
});

statsTimer = setInterval(() => {
  if (!audio.paused && !audio.ended && state.player.current) {
    flushPlayTracking({ accumulate: true });
  } else {
    accumulatePlayTime();
  }
}, 15000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    flushPlayTracking({ accumulate: true });
  } else if (playTracking) {
    playTracking.lastAt = Date.now();
  }
});

export function initPlayer() {
  applyOutputVolume();
  setPlaybackRate(state.settings.playbackRate);
  if (state.player.current) {
    updateMediaSession(state.player.current);
    paintAccent(state.player.current);
  }
}

export function setPanelOpen(open) {
  state.player.panelOpen = open;
  emit('panel:update');
}

export function setPanelTab(tab) {
  state.player.panelTab = tab;
  emit('panel:update');
}

export function toggleFullPlayer(open) {
  const next = typeof open === 'boolean' ? open : !state.player.fullOpen;
  if (next && !state.player.current) return;
  state.player.fullOpen = next;
  emit('fullplayer:update');
}

export { audio, fmtTime };

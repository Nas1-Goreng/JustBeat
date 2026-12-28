'use strict';

const fs = require('fs');
const covers = require('./covers');
const ytdlp = require('./ytdlp');

const MAX_CONCURRENT_DOWNLOADS = 2;
const MIN_CONCURRENT_DOWNLOADS = 1;
const MAX_CONCURRENT_DOWNLOAD_LIMIT = 10;
const DOWNLOAD_START_STAGGER_MS = 250;
const MAX_DOWNLOAD_RETRIES = 3;
const RETRY_DELAYS_MS = [2000, 5000, 10000];
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function clampDownloadConcurrency(value, fallback = MAX_CONCURRENT_DOWNLOADS) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(
    MIN_CONCURRENT_DOWNLOADS,
    Math.min(MAX_CONCURRENT_DOWNLOAD_LIMIT, Math.round(number))
  );
}

function isVideoId(value) {
  return VIDEO_ID_RE.test(String(value || ''));
}

// yt-dlp reports throttling and expired media URLs through stderr. Only these
// two statuses are worth retrying; a 404 or a missing binary is permanent.
function isRetryableDownloadError(error) {
  const message = String(error?.message || error || '');
  return (
    /HTTP Error (?:403|429)\b/i.test(message) ||
    /\bHTTP (?:403|429)\b/i.test(message) ||
    /\b(?:403|429)\s*(?:Forbidden|Too Many Requests)\b/i.test(message)
  );
}

// yt-dlp writes `[download]  45.0% of ...` lines. Chunks can split a line, so
// buffer stdout and emit only complete lines. The percentage is clamped and
// passed to the entry, which is what /api/downloads exposes to the ring.
function createProgressParser(onProgress) {
  let buffer = '';
  const emit = (line) => {
    const matches = [...String(line).matchAll(/\[download\]\s+(\d+(?:\.\d+)?)%/g)];
    if (!matches.length) return;
    const percent = Number(matches[matches.length - 1][1]);
    if (!Number.isFinite(percent)) return;
    onProgress(Math.max(0, Math.min(100, percent)));
  };
  return {
    push(chunk) {
      buffer += String(chunk || '');
      const lines = buffer.split(/\r?\n|\r/);
      buffer = lines.pop() || '';
      for (const line of lines) emit(line);
      if (buffer.length > 8192) buffer = buffer.slice(-8192);
    },
    flush() {
      if (!buffer) return;
      emit(buffer);
      buffer = '';
    },
  };
}

class DownloadManager {
  constructor(store, directoryProvider, coversProvider, options = {}) {
    this.store = store;
    this.directoryProvider = directoryProvider;
    this.coversProvider = coversProvider || (() => '');
    this.coverTried = new Set();
    this.maxConcurrent = clampDownloadConcurrency(
      options.maxConcurrent !== undefined
        ? options.maxConcurrent
        : store?.data?.settings?.downloadMaxConcurrent,
      MAX_CONCURRENT_DOWNLOADS
    );
    this.startStaggerMs = Number.isFinite(Number(options.startStaggerMs))
      ? Math.max(0, Number(options.startStaggerMs))
      : DOWNLOAD_START_STAGGER_MS;
    this.lastStartAt = 0;
    this.staggerTimer = null;
    this.retryDelays = Array.isArray(options.retryDelays)
      ? options.retryDelays.slice(0, MAX_DOWNLOAD_RETRIES)
      : RETRY_DELAYS_MS.slice();
    this.startDownload =
      typeof options.startDownload === 'function' ? options.startDownload : ytdlp.startDownload;
    this.cancelDownload =
      typeof options.cancelDownload === 'function' ? options.cancelDownload : ytdlp.cancelDownload;
    this.pendingQueue = [];
    this.running = new Map();
    this.cancellingAll = false;
    this.store.markInterrupted();
    this.ensureCovers();
  }

  directory() {
    return this.directoryProvider();
  }

  coversDir() {
    try {
      return this.coversProvider() || '';
    } catch {
      return '';
    }
  }

  coverPath(id) {
    const dir = this.coversDir();
    return dir ? covers.findCover(dir, id) : null;
  }

  coverUrl(id) {
    return this.coverPath(id) ? `/api/cover/${encodeURIComponent(id)}` : '';
  }

  async captureCover(entry) {
    const dir = this.coversDir();
    if (!dir || !entry?.id || !entry.thumb) return;
    const file = await covers.ensureCover(dir, entry.id, entry.thumb);
    if (file && !this.store.getDownload(entry.id)) covers.removeCovers(dir, entry.id);
  }

  async ensureCovers() {
    const dir = this.coversDir();
    if (!dir) return;
    for (const entry of this.list()) {
      if (entry.status !== 'completed' || !entry.thumb || this.coverTried.has(entry.id)) continue;
      this.coverTried.add(entry.id);
      if (covers.findCover(dir, entry.id)) continue;
      await this.captureCover(entry);
    }
  }

  list() {
    return this.store.data.downloads;
  }

  localPath(id) {
    const entry = this.store.getDownload(id);
    if (!entry || entry.status !== 'completed' || !entry.file) return null;
    try {
      return fs.existsSync(entry.file) ? entry.file : null;
    } catch {
      return null;
    }
  }

  isActive(id) {
    return this.running.has(id);
  }

  isQueued(id) {
    const entry = this.store.getDownload(id);
    return Boolean(entry && entry.status === 'queued');
  }

  queuePosition(id) {
    const index = this.pendingQueue.indexOf(id);
    return index >= 0 ? index + 1 : 0;
  }

  activeCount() {
    return this.running.size;
  }

  // Start a single track. A completed file is a no-op; an active track is
  // returned as-is; everything else is appended to the bounded queue.
  start(track) {
    if (!track || !isVideoId(track.id)) throw new Error('Missing track id');
    return this.enqueue(track).entry;
  }

  enqueue(track, meta = {}) {
    const id = String(track?.id || '');
    if (!isVideoId(id)) throw new Error('Missing track id');

    const existing = this.store.getDownload(id);
    if (existing?.status === 'completed' && this.localPath(id)) {
      return { entry: existing, queued: false, skipped: true };
    }
    if (existing && (existing.status === 'queued' || existing.status === 'downloading')) {
      this.attachMeta(existing, meta);
      return { entry: existing, queued: false, skipped: true };
    }

    const entry = this.store.addDownload({
      id,
      title: track.title || existing?.title || 'Unknown',
      artist: track.artist || existing?.artist || '',
      artists: Array.isArray(track.artists) && track.artists.length
        ? track.artists.filter((artist) => artist?.name).map((artist) => ({
            name: artist.name,
            id: artist.id || '',
          }))
        : existing?.artists || [],
      album: track.album?.name || track.album || existing?.album || '',
      thumb: track.thumb || existing?.thumb || '',
      duration: track.duration || existing?.duration || 0,
      explicit: track.explicit === true || existing?.explicit === true,
      status: 'queued',
      progress: 0,
      size: 0,
      file: '',
      error: '',
      attempts: 0,
      retryAt: 0,
      createdAt: existing?.createdAt || Date.now(),
      queuedAt: Date.now(),
      playlistId: meta.playlistId || existing?.playlistId || '',
      playlistTitle: meta.playlistTitle || existing?.playlistTitle || '',
      batchId: meta.batchId || meta.playlistId || existing?.batchId || '',
      batchTitle:
        meta.batchTitle || meta.playlistTitle || existing?.batchTitle || '',
    });

    this.pendingQueue.push(id);
    this.store.save();
    this.pump();
    return { entry, queued: true, skipped: false };
  }

  attachMeta(entry, meta = {}) {
    let changed = false;
    if (meta.playlistId && !entry.playlistId) {
      entry.playlistId = meta.playlistId;
      entry.playlistTitle = meta.playlistTitle || entry.playlistTitle || '';
      changed = true;
    }
    if (meta.batchId && !entry.batchId) {
      entry.batchId = meta.batchId;
      entry.batchTitle = meta.batchTitle || entry.batchTitle || '';
      changed = true;
    }
    if (changed) this.store.save();
  }

  // Deduplicate by video id, skip anything already completed or in flight, and
  // return the counts the batch API reports. Duplicate ids are dropped before
  // counting, so a list with repeats still queues each track once.
  queueBatch(tracks, meta = {}) {
    const seen = new Set();
    let queued = 0;
    let skipped = 0;
    for (const track of Array.isArray(tracks) ? tracks : []) {
      const id = String(track?.id || '');
      if (!isVideoId(id) || seen.has(id)) continue;
      seen.add(id);
      const existing = this.store.getDownload(id);
      // A completed entry whose file disappeared is not really downloaded; let
      // enqueue() restart it instead of counting it as skipped.
      if (existing?.status === 'completed' && this.localPath(id)) {
        skipped += 1;
        continue;
      }
      if (existing && (existing.status === 'queued' || existing.status === 'downloading')) {
        this.attachMeta(existing, meta);
        skipped += 1;
        continue;
      }
      this.enqueue(track, meta);
      queued += 1;
    }
    return { queued, skipped };
  }

  // Live concurrency control. Increasing pumps waiting jobs (staggered); a
  // decrease never cancels active downloads, it only stops new starts until
  // the active count drops below the new limit.
  setMaxConcurrent(value, { pump = true } = {}) {
    const limit = clampDownloadConcurrency(value, this.maxConcurrent);
    const changed = limit !== this.maxConcurrent;
    this.maxConcurrent = limit;
    if (changed && pump) this.pump();
    return limit;
  }

  syncSettings() {
    return this.setMaxConcurrent(this.store?.data?.settings?.downloadMaxConcurrent);
  }

  schedulePump(delay) {
    if (this.staggerTimer) return;
    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = null;
      this.pump();
    }, Math.max(1, Math.ceil(delay)));
    if (typeof this.staggerTimer.unref === 'function') this.staggerTimer.unref();
  }

  pump() {
    if (this.cancellingAll) return;
    const limit = clampDownloadConcurrency(this.maxConcurrent, MAX_CONCURRENT_DOWNLOADS);
    this.maxConcurrent = limit;
    while (this.running.size < limit && this.pendingQueue.length) {
      const id = this.pendingQueue[0];
      const entry = this.store.getDownload(id);
      if (!entry || entry.status !== 'queued') {
        this.pendingQueue.shift();
        continue;
      }
      const now = Date.now();
      if (this.startStaggerMs > 0 && this.lastStartAt && now - this.lastStartAt < this.startStaggerMs) {
        this.schedulePump(this.startStaggerMs - (now - this.lastStartAt));
        return;
      }
      this.pendingQueue.shift();
      this.lastStartAt = now;
      this.run(entry);
    }
  }

  run(entry) {
    const state = {
      entry,
      cancelled: false,
      retries: 0,
      timer: null,
      handle: null,
      // A signed-in download starts with the saved session and falls back to
      // an anonymous attempt once if YouTube rejects the cookies.
      useCookies: ytdlp.authCookiesEnabled(this.store.data.settings),
      cookieFallback: false,
    };
    this.running.set(entry.id, state);
    entry.status = 'downloading';
    entry.progress = 0;
    entry.error = '';
    entry.attempts = 0;
    entry.retryAt = 0;
    this.store.save();
    this.attempt(state);
  }

  attempt(state) {
    const entry = state.entry;
    let handle;
    try {
      const dir = this.directory();
      fs.mkdirSync(dir, { recursive: true });
      const applyProgress = (progress) => {
        if (state.cancelled) return;
        const percent = Math.max(0, Math.min(100, Number(progress) || 0));
        entry.progress = Math.max(entry.progress || 0, percent);
        entry.status = 'downloading';
        this.store.save();
      };
      const parser = createProgressParser(applyProgress);
      handle = this.startDownload({
        id: entry.id,
        dir,
        useCookies: state.useCookies && !state.cookieFallback,
        onOutput: (text) => parser.push(text),
        onProgress: applyProgress,
      });
      state.parser = parser;
    } catch (error) {
      this.handleFailure(state, error);
      return;
    }

    state.handle = handle;
    handle.promise
      .then(({ file, size }) => {
        state.parser?.flush();
        if (state.cancelled) return;
        this.finish(state);
        entry.status = 'completed';
        entry.progress = 100;
        entry.file = file;
        entry.size = size;
        entry.error = '';
        entry.attempts = state.retries;
        entry.retryAt = 0;
        this.store.save();
        this.captureCover(entry).catch(() => {});
        this.pump();
      })
      .catch((error) => {
        state.parser?.flush();
        this.handleFailure(state, error);
      });
  }

  handleFailure(state, error) {
    if (state.cancelled) return;
    const entry = state.entry;
    // Age gates and expired cookies can fail before a single byte arrives.
    // Retry anonymously once so a bad cookie copy does not block a download
    // that works without the account.
    const playbackCode = ytdlp.classifyPlaybackError(error);
    if (state.useCookies && !state.cookieFallback && playbackCode) {
      state.cookieFallback = true;
      entry.progress = 0;
      entry.error = '';
      this.store.save();
      this.attempt(state);
      return;
    }
    if (state.retries < this.retryDelays.length && isRetryableDownloadError(error)) {
      const delay = Math.max(0, Number(this.retryDelays[state.retries]) || 0);
      state.retries += 1;
      entry.status = 'queued';
      entry.progress = 0;
      entry.error = '';
      entry.attempts = state.retries;
      entry.retryAt = Date.now() + delay;
      this.store.save();
      state.timer = setTimeout(() => {
        state.timer = null;
        if (state.cancelled) return;
        entry.status = 'downloading';
        entry.retryAt = 0;
        this.store.save();
        this.attempt(state);
      }, delay);
      return;
    }

    this.finish(state);
    entry.status = 'error';
    entry.error = ytdlp.playbackErrorMessage(error, {
      authenticated: state.useCookies,
    });
    entry.attempts = state.retries;
    entry.retryAt = 0;
    this.store.save();
    this.pump();
  }

  finish(state) {
    if (this.running.get(state.entry.id) === state) this.running.delete(state.entry.id);
  }

  cancel(id) {
    const entry = this.store.getDownload(id);
    if (!entry) return false;

    const running = this.running.get(id);
    if (running) {
      running.cancelled = true;
      if (running.timer) clearTimeout(running.timer);
      this.running.delete(id);
      this.cancelDownload(id);
      entry.status = 'cancelled';
      entry.progress = 0;
      entry.error = '';
      entry.retryAt = 0;
      this.store.save();
      if (!this.cancellingAll) this.pump();
      return true;
    }

    const index = this.pendingQueue.indexOf(id);
    if (index >= 0) this.pendingQueue.splice(index, 1);
    if (entry.status !== 'queued') return false;
    entry.status = 'cancelled';
    entry.progress = 0;
    entry.error = '';
    entry.retryAt = 0;
    this.store.save();
    return true;
  }

  cancelAll() {
    const ids = this.list()
      .filter((entry) => entry.status === 'queued' || entry.status === 'downloading')
      .map((entry) => entry.id);
    this.cancellingAll = true;
    for (const id of ids) this.cancel(id);
    this.cancellingAll = false;
    this.pump();
    return ids.length;
  }

  remove(id) {
    const entry = this.store.getDownload(id);
    if (!entry) return false;
    if (entry.status === 'queued' || entry.status === 'downloading') this.cancel(id);
    if (entry.file) {
      try {
        fs.unlinkSync(entry.file);
      } catch {
        // File may already be gone.
      }
    }
    this.store.removeDownload(id);
    covers.removeCovers(this.coversDir(), id);
    this.coverTried.delete(id);
    return true;
  }

  removeMany(ids) {
    const list = Array.isArray(ids) ? ids : [];
    let deleted = 0;
    let cancelled = 0;
    // Suppress the per-entry pump so cancelling a batch cannot briefly start
    // the next queued download that is also being removed.
    this.cancellingAll = true;
    try {
      for (const id of new Set(list.map((value) => String(value || '')).filter(Boolean))) {
        const entry = this.store.getDownload(id);
        if (!entry) continue;
        if (entry.status === 'queued' || entry.status === 'downloading') cancelled += 1;
        if (this.remove(id)) deleted += 1;
      }
    } finally {
      this.cancellingAll = false;
      this.pump();
    }
    return { deleted, cancelled };
  }
}

module.exports = {
  DownloadManager,
  MAX_CONCURRENT_DOWNLOADS,
  MIN_CONCURRENT_DOWNLOADS,
  MAX_CONCURRENT_DOWNLOAD_LIMIT,
  DOWNLOAD_START_STAGGER_MS,
  clampDownloadConcurrency,
  MAX_DOWNLOAD_RETRIES,
  RETRY_DELAYS_MS,
  isRetryableDownloadError,
  createProgressParser,
};

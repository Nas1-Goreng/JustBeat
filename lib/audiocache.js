'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_LIMIT_MB = 1024;
// A single track rarely passes 20 MB, but long mixes do. Skip anything that
// would let one stream eat a large slice of the whole cache.
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ACTIVE_WRITES = 2;
const AUDIO_EXT_RE = /\.(m4a|mp4|webm|mp3|ogg|opus|flac|wav)$/i;

function limitBytesFor(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_LIMIT_MB * 1024 * 1024;
  if (number < 0) return Infinity;
  return number * 1024 * 1024;
}

function extensionForType(type) {
  const base = String(type || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (base === 'audio/webm' || base === 'video/webm') return '.webm';
  if (base === 'audio/ogg' || base === 'application/ogg' || base === 'audio/opus') return '.ogg';
  if (base === 'audio/mpeg' || base === 'audio/mp3') return '.mp3';
  if (base === 'audio/flac' || base === 'audio/x-flac') return '.flac';
  if (base === 'audio/wav' || base === 'audio/x-wav' || base === 'audio/wave') return '.wav';
  return '.m4a';
}

function typeForFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.webm') return 'audio/webm';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.wav') return 'audio/wav';
  return 'audio/mp4';
}

function typeLimitFor(limitBytes) {
  return limitBytes === Infinity ? -1 : limitBytes;
}

class AudioCache {
  constructor(dir, { limitMb = DEFAULT_LIMIT_MB } = {}) {
    this.dir = dir;
    this.limitBytes = limitBytesFor(limitMb);
    this.entries = new Map();
    this.writes = new Map();
    this.pinned = new Map();
    this.total = 0;
    this.generation = 0;
    this.ready = this.load();
  }

  get enabled() {
    return this.limitBytes > 0;
  }

  keyFor(id, quality) {
    return `${id}_${quality || 'high'}`;
  }

  async load() {
    await fs.promises.mkdir(this.dir, { recursive: true }).catch(() => {});
    const names = await fs.promises.readdir(this.dir).catch(() => []);
    for (const name of names) {
      const file = path.join(this.dir, name);
      if (name.endsWith('.part') || name.endsWith('.tmp')) {
        await fs.promises.unlink(file).catch(() => {});
        continue;
      }
      if (!AUDIO_EXT_RE.test(name)) continue;
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat || !stat.size) {
        await fs.promises.unlink(file).catch(() => {});
        continue;
      }
      const key = name.replace(AUDIO_EXT_RE, '');
      const existing = this.entries.get(key);
      if (existing) {
        if (existing.used >= stat.mtimeMs) {
          await fs.promises.unlink(file).catch(() => {});
          continue;
        }
        this.total -= existing.size;
        await fs.promises.unlink(existing.file).catch(() => {});
      }
      this.entries.set(key, {
        file,
        size: stat.size,
        type: typeForFile(name),
        used: stat.mtimeMs,
        pending: false,
      });
      this.total += stat.size;
    }
    await this.enforce();
  }

  // Returns a pinned entry. The caller must call unpin(key) when the read ends,
  // so Windows does not refuse to delete a file that is still open.
  async acquire(id, quality) {
    await this.ready;
    if (!this.enabled) return null;
    const key = this.keyFor(id, quality);
    const entry = this.entries.get(key);
    if (!entry || entry.pending) return null;
    this.pin(key);
    try {
      const stat = await fs.promises.stat(entry.file);
      if (!stat.size) throw new Error('Empty cached track');
      entry.size = stat.size;
      entry.used = Date.now();
      fs.promises.utimes(entry.file, new Date(), new Date()).catch(() => {});
      return { key, file: entry.file, size: entry.size, type: entry.type };
    } catch {
      this.entries.delete(key);
      this.total -= entry.size || 0;
      await fs.promises.unlink(entry.file).catch(() => {});
      this.unpin(key);
      return null;
    }
  }

  async has(id, quality) {
    await this.ready;
    if (!this.enabled) return false;
    const entry = this.entries.get(this.keyFor(id, quality));
    if (!entry || entry.pending) return false;
    const stat = await fs.promises.stat(entry.file).catch(() => null);
    return Boolean(stat && stat.size === entry.size);
  }

  // True while a complete stream is already being written for this key. Used by
  // the prefetch route so a repeat-one re-warm cannot start a second download.
  isWriting(id, quality) {
    return this.writes.has(this.keyFor(id, quality));
  }

  async beginWrite(id, quality, type, size) {
    await this.ready;
    if (!this.enabled) return null;
    if (!Number.isFinite(size) || size <= 0 || size > MAX_ENTRY_BYTES) return null;
    if (this.writes.size >= MAX_ACTIVE_WRITES) return null;
    const key = this.keyFor(id, quality);
    if (this.writes.has(key)) return null;
    const file = path.join(this.dir, `${key}${extensionForType(type)}`);
    const tmp = `${file}.${process.pid}.${Date.now()}.part`;
    const stream = fs.createWriteStream(tmp);
    const writer = {
      key,
      file,
      tmp,
      type: typeForFile(file),
      size,
      stream,
      done: false,
      generation: this.generation,
    };
    this.writes.set(key, writer);
    stream.on('error', () => {
      // The response can keep playing; only the cache copy is affected.
      this.abort(writer).catch(() => {});
    });
    return writer;
  }

  async commit(writer) {
    if (!writer || writer.done) return false;
    writer.done = true;
    this.writes.delete(writer.key);
    try {
      if (!writer.stream.closed) {
        await new Promise((resolve, reject) => {
          writer.stream.once('close', resolve);
          writer.stream.once('error', reject);
        });
      }
      if (writer.generation !== this.generation) throw new Error('Cache cleared');
      if (!this.enabled) throw new Error('Cache disabled');
      const stat = await fs.promises.stat(writer.tmp);
      if (stat.size !== writer.size) throw new Error('Cached file size changed');
      try {
        const handle = await fs.promises.open(writer.tmp, 'r+');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch {
        // A valid file without fsync beats dropping the entry.
      }
      const previous = this.entries.get(writer.key);
      if (previous) {
        this.total -= previous.size || 0;
        this.entries.delete(writer.key);
        if (previous.file !== writer.file) {
          await fs.promises.unlink(previous.file).catch(() => {});
        }
      }
      if (writer.generation !== this.generation) throw new Error('Cache cleared');
      await fs.promises.rename(writer.tmp, writer.file);
      if (writer.generation !== this.generation) {
        await fs.promises.unlink(writer.file).catch(() => {});
        return false;
      }
      this.entries.set(writer.key, {
        file: writer.file,
        size: stat.size,
        type: writer.type,
        used: Date.now(),
        pending: false,
      });
      this.total += stat.size;
      await this.enforce();
      return true;
    } catch {
      await fs.promises.unlink(writer.tmp).catch(() => {});
      return false;
    }
  }

  async abort(writer) {
    if (!writer) return;
    const wasDone = writer.done;
    writer.done = true;
    if (this.writes.get(writer.key) === writer) this.writes.delete(writer.key);
    if (!wasDone) {
      if (!writer.stream.closed) {
        await new Promise((resolve) => {
          writer.stream.once('close', resolve);
          writer.stream.once('error', resolve);
          try {
            writer.stream.destroy();
          } catch {
            resolve();
          }
        });
      }
      await fs.promises.unlink(writer.tmp).catch(() => {});
    }
  }

  pin(key) {
    if (!key) return;
    this.pinned.set(key, (this.pinned.get(key) || 0) + 1);
  }

  unpin(key) {
    if (!key) return;
    const count = (this.pinned.get(key) || 0) - 1;
    if (count > 0) this.pinned.set(key, count);
    else this.pinned.delete(key);
    if (!this.pinned.has(key)) this.enforce().catch(() => {});
  }

  async enforce() {
    const candidates = [...this.entries.entries()].filter(([key]) => !this.pinned.has(key));
    candidates.sort((a, b) => {
      const pending = Number(Boolean(b[1].pending)) - Number(Boolean(a[1].pending));
      return pending || a[1].used - b[1].used;
    });
    const removals = [];
    for (const [key, entry] of candidates) {
      if (!entry.pending && this.total <= this.limitBytes) continue;
      this.entries.delete(key);
      this.total -= entry.size || 0;
      removals.push(entry);
    }
    await Promise.all(removals.map((entry) => fs.promises.unlink(entry.file).catch(() => {})));
  }

  async setLimit(limitMb) {
    this.limitBytes = limitBytesFor(limitMb);
    await this.ready;
    if (!this.enabled) {
      await this.clear();
      return this.stats();
    }
    await this.enforce();
    return this.stats();
  }

  async clear() {
    await this.ready;
    this.generation += 1;
    for (const writer of [...this.writes.values()]) {
      await this.abort(writer);
    }
    for (const [key, entry] of this.entries) {
      if (this.pinned.has(key)) {
        entry.pending = true;
        continue;
      }
      this.entries.delete(key);
      this.total -= entry.size || 0;
      await fs.promises.unlink(entry.file).catch(() => {});
    }
    const names = await fs.promises.readdir(this.dir).catch(() => []);
    await Promise.all(
      names
        .filter((name) => name.endsWith('.part') || name.endsWith('.tmp'))
        .map((name) => fs.promises.unlink(path.join(this.dir, name)).catch(() => {}))
    );
    return this.stats();
  }

  async stats() {
    await this.ready;
    return {
      size: this.total,
      limit: typeLimitFor(this.limitBytes),
      count: this.entries.size,
      dir: this.dir,
      enabled: this.enabled,
    };
  }
}

module.exports = { AudioCache, DEFAULT_LIMIT_MB, MAX_ENTRY_BYTES, MAX_ACTIVE_WRITES };

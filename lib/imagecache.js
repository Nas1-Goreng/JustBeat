'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchImage, extensionForType, normalizeType, typeFromUrl } = require('./imagefetch');

const DEFAULT_LIMIT_MB = 200;
const MAX_ENTRY_BYTES = 15 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif)$/i;

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function typeForFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

function limitBytesFor(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return DEFAULT_LIMIT_MB * 1024 * 1024;
  return number * 1024 * 1024;
}

class ImageCache {
  constructor(dir, { limitMb = DEFAULT_LIMIT_MB } = {}) {
    this.dir = dir;
    this.limitBytes = limitBytesFor(limitMb);
    this.entries = new Map();
    this.inflight = new Map();
    this.total = 0;
    this.generation = 0;
    this.ready = this.load();
  }

  keyFor(url) {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return sha1(String(url)).slice(0, 24);
    }
    const youtube = /^\/(?:vi|vi_webp)\/([A-Za-z0-9_-]{11})\/([A-Za-z0-9_-]+)\.(?:jpg|jpeg|png|webp|gif)$/i.exec(
      parsed.pathname
    );
    if (youtube) return `${youtube[1]}_${youtube[2]}`;

    const equals = parsed.pathname.lastIndexOf('=');
    const suffix = equals >= 0 ? parsed.pathname.slice(equals + 1) : '';
    const size = (/^(s\d+|w\d+(?:-h\d+)?)/.exec(suffix) || [])[0] || 'original';
    const base = equals >= 0 ? parsed.pathname.slice(0, equals) : parsed.pathname;
    return `${sha1(parsed.hostname + base).slice(0, 20)}_${size}`;
  }

  async load() {
    fs.mkdirSync(this.dir, { recursive: true });
    const names = await fs.promises.readdir(this.dir).catch(() => []);
    for (const name of names) {
      if (name.endsWith('.tmp')) {
        await fs.promises.unlink(path.join(this.dir, name)).catch(() => {});
        continue;
      }
      if (!IMAGE_EXT_RE.test(name)) continue;
      const file = path.join(this.dir, name);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat || !stat.size) continue;
      const key = name.replace(IMAGE_EXT_RE, '');
      const existing = this.entries.get(key);
      if (existing) {
        if (existing.used >= stat.mtimeMs) {
          await fs.promises.unlink(file).catch(() => {});
          continue;
        }
        this.total -= existing.size;
        await fs.promises.unlink(existing.file).catch(() => {});
      }
      this.entries.set(key, { file, size: stat.size, type: typeForFile(name), used: stat.mtimeMs });
      this.total += stat.size;
    }
    await this.enforce();
  }

  async get(url) {
    await this.ready;
    const key = this.keyFor(url);
    const entry = this.entries.get(key);
    if (!entry) return null;
    try {
      const stat = await fs.promises.stat(entry.file);
      if (!stat.size) throw new Error('Empty cached image');
      entry.size = stat.size;
      entry.used = Date.now();
      fs.promises.utimes(entry.file, new Date(), new Date()).catch(() => {});
      return { file: entry.file, type: entry.type, size: entry.size };
    } catch {
      this.entries.delete(key);
      this.total -= entry.size || 0;
      await fs.promises.unlink(entry.file).catch(() => {});
      return null;
    }
  }

  async put(url, buffer, type) {
    await this.ready;
    if (!buffer?.length || buffer.length > MAX_ENTRY_BYTES || this.limitBytes <= 0) return null;
    const key = this.keyFor(url);
    const normalized = normalizeType(type) || typeFromUrl(url) || 'image/jpeg';
    const file = path.join(this.dir, `${key}${extensionForType(normalized)}`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.promises.writeFile(tmp, buffer);
      await fs.promises.rename(tmp, file);
    } catch {
      await fs.promises.unlink(tmp).catch(() => {});
      return null;
    }
    const previous = this.entries.get(key);
    if (previous) {
      this.total -= previous.size || 0;
      if (previous.file !== file) await fs.promises.unlink(previous.file).catch(() => {});
    }
    this.entries.set(key, { file, size: buffer.length, type: normalized, used: Date.now() });
    this.total += buffer.length;
    await this.enforce();
    const current = this.entries.get(key);
    if (!current) {
      return { buffer, type: normalized, size: buffer.length, cached: false };
    }
    return { file: current.file, type: current.type, size: current.size, cached: false };
  }

  async resolve(url) {
    const hit = await this.get(url);
    if (hit) return { ...hit, cached: true };
    const key = this.keyFor(url);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const generation = this.generation;
    const promise = (async () => {
      const image = await fetchImage(url);
      if (!image) return null;
      if (generation !== this.generation) {
        return { buffer: image.buffer, type: image.type, size: image.buffer.length, cached: false };
      }
      const stored = await this.put(url, image.buffer, image.type);
      return stored
        ? { ...stored, cached: false }
        : { buffer: image.buffer, type: image.type, size: image.buffer.length, cached: false };
    })().finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  async enforce() {
    if (this.total <= this.limitBytes) return;
    const oldest = [...this.entries.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [key, entry] of oldest) {
      if (this.total <= this.limitBytes) break;
      this.entries.delete(key);
      this.total -= entry.size || 0;
      await fs.promises.unlink(entry.file).catch(() => {});
    }
  }

  async setLimit(limitMb) {
    this.limitBytes = limitBytesFor(limitMb);
    await this.ready;
    await this.enforce();
    return this.stats();
  }

  async clear() {
    await this.ready;
    this.generation += 1;
    this.entries.clear();
    this.total = 0;
    const names = await fs.promises.readdir(this.dir).catch(() => []);
    await Promise.all(names.map((name) => fs.promises.unlink(path.join(this.dir, name)).catch(() => {})));
    return this.stats();
  }

  async stats() {
    await this.ready;
    return { size: this.total, limit: this.limitBytes, count: this.entries.size, dir: this.dir };
  }
}

module.exports = { ImageCache, DEFAULT_LIMIT_MB };

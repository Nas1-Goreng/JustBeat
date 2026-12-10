'use strict';

// Throwaway probe for lib/audiocache.js. Not part of the app or packaged build.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AudioCache } = require('../lib/audiocache');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justbeat-audio-cache-'));

async function put(cache, id, quality, type, bytes) {
  const writer = await cache.beginWrite(id, quality, type, bytes);
  assert(writer, `expected a writer for ${id}`);
  writer.stream.end(Buffer.alloc(bytes, 7));
  await new Promise((resolve, reject) => {
    writer.stream.once('close', resolve);
    writer.stream.once('error', reject);
  });
  assert(await cache.commit(writer), `commit failed for ${id}`);
}

async function main() {
  const cache = new AudioCache(dir, { limitMb: 1 });
  await cache.ready;

  await put(cache, 'aaaaaaaaaaa', 'high', 'audio/mp4', 1000);
  await put(cache, 'bbbbbbbbbbb', 'high', 'audio/webm', 2000);
  assert(await cache.has('aaaaaaaaaaa', 'high'), 'has a');
  assert(await cache.has('bbbbbbbbbbb', 'high'), 'has b');
  assert(!(await cache.has('ccccccccccc', 'high')), 'miss c');

  const hit = await cache.acquire('aaaaaaaaaaa', 'high');
  assert(hit && hit.size === 1000 && hit.type === 'audio/mp4', 'acquire a');
  cache.unpin(hit.key);

  let stats = await cache.stats();
  assert.strictEqual(stats.count, 2, 'two entries');
  assert.strictEqual(stats.size, 3000, 'total size');

  // Clear while pinned: the file must survive until the read ends.
  const pinned = await cache.acquire('bbbbbbbbbbb', 'high');
  assert(pinned, 'acquire pinned');
  await cache.clear();
  assert(!(await cache.has('bbbbbbbbbbb', 'high')), 'pending entry is hidden');
  assert(!(await cache.has('aaaaaaaaaaa', 'high')), 'unpinned entry removed');
  cache.unpin(pinned.key);
  await new Promise((resolve) => setTimeout(resolve, 50));
  stats = await cache.stats();
  assert.strictEqual(stats.count, 0, 'pinned entry removed after unpin');
  assert.strictEqual(stats.size, 0, 'total cleared');

  // Startup removes stale .part files.
  fs.writeFileSync(path.join(dir, 'deadbeefdeadbeef_part.part'), 'partial');
  const reloaded = new AudioCache(dir, { limitMb: 1 });
  await reloaded.ready;
  assert.strictEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.part')).length,
    0,
    'stale .part removed'
  );

  // LRU eviction: 3 x 400 KB with a 1 MB cap keeps only two.
  const evicting = new AudioCache(dir, { limitMb: 1 });
  await put(evicting, 'ddddddddddd', 'high', 'audio/mp4', 400 * 1024);
  await put(evicting, 'eeeeeeeeeee', 'high', 'audio/mp4', 400 * 1024);
  await put(evicting, 'fffffffffff', 'high', 'audio/mp4', 400 * 1024);
  stats = await evicting.stats();
  assert.strictEqual(stats.count, 2, 'evicted down to two');
  assert(stats.size <= 1024 * 1024, 'under limit');

  // Abort leaves no file behind.
  const aborted = await evicting.beginWrite('ggggggggggg', 'high', 'audio/mp4', 1000);
  aborted.stream.write(Buffer.alloc(10));
  await evicting.abort(aborted);
  assert(!fs.readdirSync(dir).some((name) => name.includes('ggggggggggg')), 'aborted file removed');

  // Limit 0 clears and disables writes.
  await evicting.setLimit(0);
  stats = await evicting.stats();
  assert.strictEqual(stats.size, 0, 'limit 0 clears');
  assert.strictEqual(await evicting.beginWrite('hhhhhhhhhhh', 'high', 'audio/mp4', 1000), null, 'disabled');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('audio cache probe: all checks passed');
}

main().catch((error) => {
  console.error('audio cache probe failed:', error);
  process.exitCode = 1;
});

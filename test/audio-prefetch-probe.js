'use strict';

// Throwaway probe: prefetch must fill the cache before it is played.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const FIRST = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const SECOND = process.env.PROBE_VIDEO_ID_2 || 'TfOsGnWy8qA';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-audio-prefetch-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCount(base, count) {
  let stats = null;
  for (let i = 0; i < 200; i += 1) {
    stats = await (await fetch(`${base}/api/cache`)).json();
    if (stats.audio.count >= count) return stats;
    await sleep(150);
  }
  return stats;
}

async function postPrefetch(base, id) {
  const response = await fetch(`${base}/api/cache/audio/prefetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  assert.strictEqual(response.status, 200, `prefetch status ${response.status}`);
  return response.json();
}

async function main() {
  const store = new Store(path.join(root, 'library.json'));
  const downloads = new DownloadManager(
    store,
    () => path.join(root, 'downloads'),
    () => path.join(root, 'covers')
  );
  const handle = await startServer({
    store,
    downloads,
    cacheDir: path.join(root, 'image-cache'),
    coversDir: path.join(root, 'covers'),
    audioCacheDir: path.join(root, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const first = await postPrefetch(base, FIRST);
    console.log('prefetch first:', JSON.stringify(first));
    assert.strictEqual(first.queued, true, 'first prefetch queued');

    const stats = await waitForCount(base, 1);
    console.log('cache after prefetch:', JSON.stringify(stats.audio));
    assert.strictEqual(stats.audio.count, 1, 'prefetch stored one track');
    assert(stats.audio.size > 100000, 'prefetched size is audio');

    const files = fs.readdirSync(path.join(root, 'audio-cache'));
    assert(files.some((name) => name.startsWith(`${FIRST}_high`)), 'high cache file');
    assert(!files.some((name) => name.endsWith('.part')), 'no .part left after prefetch');

    const replay = await fetch(`${base}/api/stream/${FIRST}?probe=prefetched`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.strictEqual(replay.status, 206, 'prefetched playback status');
    assert.strictEqual(replay.headers.get('x-audio-cache'), 'hit', 'prefetched playback is a hit');
    const body = Buffer.from(await replay.arrayBuffer());
    assert.strictEqual(body.length, stats.audio.size, 'prefetched bytes match');

    const again = await postPrefetch(base, FIRST);
    assert.strictEqual(again.cached, true, 'second prefetch reports cached');

    await postPrefetch(base, SECOND);
    await postPrefetch(base, SECOND);
    const deduped = await waitForCount(base, 2);
    assert.strictEqual(deduped.audio.count, 2, 'second track prefetched once');

    const patch = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songCacheLimit: 0 }),
    });
    assert.strictEqual(patch.status, 200, 'disable cache');
    const disabled = await postPrefetch(base, FIRST);
    assert.strictEqual(disabled.skipped, 'disabled', 'disabled prefetch skipped');

    console.log('audio prefetch probe: all checks passed');
  } finally {
    handle.server.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('audio prefetch probe failed:', error);
  process.exitCode = 1;
});

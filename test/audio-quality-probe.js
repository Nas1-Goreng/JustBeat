'use strict';

// Throwaway probe: a quality switch must create a second cache entry.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const VIDEO_ID = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-audio-quality-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchFull(base, quality) {
  const response = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=${quality}`, {
    headers: { Range: 'bytes=0-' },
  });
  assert.strictEqual(response.status, 206, `${quality} status ${response.status}`);
  const mode = response.headers.get('x-audio-cache');
  const body = Buffer.from(await response.arrayBuffer());
  assert(body.length > 100000, `${quality} body is audio`);
  return { mode, size: body.length };
}

async function waitForCount(base, count) {
  let stats = null;
  for (let i = 0; i < 100; i += 1) {
    stats = await (await fetch(`${base}/api/cache`)).json();
    if (stats.audio.count >= count) return stats;
    await sleep(100);
  }
  return stats;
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
    const high = await fetchFull(base, 'high');
    assert(high.mode === 'stored' || high.mode === 'miss', `high cache header ${high.mode}`);
    if (high.mode === 'stored') {
      const stats = await waitForCount(base, 1);
      assert.strictEqual(stats.audio.count, 1, 'high entry stored');
      assert.strictEqual(stats.audio.size, high.size, 'high size matches');
    }

    const patch = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quality: 'saver' }),
    });
    assert.strictEqual(patch.status, 200, 'settings patch');
    const settings = await patch.json();
    assert.strictEqual(settings.quality, 'saver', 'quality saved');

    const saver = await fetchFull(base, 'saver');
    assert(saver.mode === 'stored' || saver.mode === 'miss', `saver cache header ${saver.mode}`);
    if (high.mode === 'stored' && saver.mode === 'stored') {
      const stats = await waitForCount(base, 2);
      assert.strictEqual(stats.audio.count, 2, 'two quality entries');
      const names = fs.readdirSync(path.join(root, 'audio-cache')).sort();
      assert(names.some((name) => name.startsWith(`${VIDEO_ID}_high`)), 'high file');
      assert(names.some((name) => name.startsWith(`${VIDEO_ID}_saver`)), 'saver file');
      console.log('quality files:', names.join(', '));
    } else {
      console.log('skipping entry checks: an upstream response was not cacheable');
    }

    const replaySaver = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=replay`, {
      headers: { Range: 'bytes=0-' },
    });
    const replayMode = replaySaver.headers.get('x-audio-cache');
    await replaySaver.arrayBuffer();
    assert.strictEqual(replayMode, 'hit', 'saver replay is a hit');

    console.log('audio quality probe: all checks passed');
  } finally {
    handle.server.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('audio quality probe failed:', error);
  process.exitCode = 1;
});

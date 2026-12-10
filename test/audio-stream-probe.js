'use strict';

// Throwaway end-to-end probe for the stream cache. Needs network + yt-dlp.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const VIDEO_ID = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-audio-server-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    const health = await (await fetch(`${base}/api/health`)).json();
    assert(health.ok, 'health');

    const before = await (await fetch(`${base}/api/cache`)).json();
    assert(before.audio && before.audio.limit === 1024 * 1024 * 1024, 'audio stats present');

    const first = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=1`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.strictEqual(first.status, 206, `first status ${first.status}`);
    const firstMode = first.headers.get('x-audio-cache');
    assert(firstMode === 'stored' || firstMode === 'miss', `first cache header ${firstMode}`);
    const firstBody = Buffer.from(await first.arrayBuffer());
    assert(firstBody.length > 100000, 'first body is audio');
    console.log(`first response: ${firstBody.length} bytes, X-Audio-Cache=${firstMode}`);

    if (firstMode === 'stored') {
      let stats = null;
      for (let i = 0; i < 100; i += 1) {
        stats = await (await fetch(`${base}/api/cache`)).json();
        if (stats.audio.count === 1) break;
        await sleep(100);
      }
      assert.strictEqual(stats.audio.count, 1, 'one cached track');
      assert.strictEqual(stats.audio.size, firstBody.length, 'cached size matches');

      const second = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=2`, {
        headers: { Range: 'bytes=0-' },
      });
      assert.strictEqual(second.status, 206, 'hit status');
      assert.strictEqual(second.headers.get('x-audio-cache'), 'hit', 'hit header');
      const secondBody = Buffer.from(await second.arrayBuffer());
      assert.strictEqual(secondBody.length, firstBody.length, 'hit size');
      assert(secondBody.equals(firstBody), 'hit bytes match');

      const suffix = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=3`, {
        headers: { Range: 'bytes=-1000' },
      });
      assert.strictEqual(suffix.status, 206, 'suffix status');
      assert.strictEqual(suffix.headers.get('content-range'), `bytes ${firstBody.length - 1000}-${firstBody.length - 1}/${firstBody.length}`);
      const suffixBody = Buffer.from(await suffix.arrayBuffer());
      assert.strictEqual(suffixBody.length, 1000, 'suffix length');
      assert(suffixBody.equals(firstBody.subarray(firstBody.length - 1000)), 'suffix bytes');

      const invalid = await fetch(`${base}/api/stream/${VIDEO_ID}?probe=4`, {
        headers: { Range: `bytes=${firstBody.length + 10}-` },
      });
      assert.strictEqual(invalid.status, 416, 'invalid range');

      const cleared = await (await fetch(`${base}/api/cache/audio`, { method: 'DELETE' })).json();
      assert.strictEqual(cleared.audio.count, 0, 'cleared count');
      assert.strictEqual(cleared.audio.size, 0, 'cleared size');
    } else {
      console.log('skipping hit checks: the upstream did not return a full file');
    }

    console.log('audio stream probe: all checks passed');
  } finally {
    handle.server.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('audio stream probe failed:', error);
  process.exitCode = 1;
});

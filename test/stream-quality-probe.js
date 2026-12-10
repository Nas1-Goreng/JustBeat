'use strict';

// Throwaway probe for `GET /api/stream/:id?quality=`. A fake yt-dlp resolve
// points at a local upstream, so the test never touches YouTube. The route must
// honor high/normal/saver, fall back to the setting for anything else, and key
// the song cache by the requested quality.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ytdlp = require('../lib/ytdlp');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const ID = 'probeQual01';
const BODY = Buffer.alloc(8192, 7);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-stream-quality-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': BODY.length,
      'Accept-Ranges': 'bytes',
    });
    res.end(BODY);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/audio`;
  const resolves = [];
  ytdlp.resolveStream = async (id, quality) => {
    resolves.push({ id, quality });
    return upstreamUrl;
  };

  const store = new Store(path.join(root, 'library.json'));
  store.data.settings.quality = 'high';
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

  const fetchStream = async (query = '') => {
    const response = await fetch(`${base}/api/stream/${ID}${query}`);
    const body = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      mode: response.headers.get('x-audio-cache'),
      size: body.length,
    };
  };

  const waitForCache = async (count) => {
    for (let i = 0; i < 60; i += 1) {
      const stats = await (await fetch(`${base}/api/cache`)).json();
      if (stats.audio.count >= count) return stats;
      await sleep(50);
    }
    return null;
  };

  try {
    // Explicit saver while the setting is high.
    const saver = await fetchStream('?quality=saver');
    assert.strictEqual(saver.status, 200, `saver status ${saver.status}`);
    assert.strictEqual(saver.size, BODY.length, 'saver body length');
    assert.strictEqual(saver.mode, 'stored', `saver cache header ${saver.mode}`);
    assert.strictEqual(resolves.length, 1, 'saver resolve count');
    assert.strictEqual(resolves[0].quality, 'saver', 'saver quality was not forwarded');
    await waitForCache(1);
    const saverFiles = fs.readdirSync(path.join(root, 'audio-cache'));
    assert(
      saverFiles.some((name) => name.startsWith(`${ID}_saver`)),
      `saver cache file missing: ${saverFiles.join(', ')}`
    );
    console.log('explicit saver: resolved as saver, cached under saver');

    // The same request is a cache hit and must not resolve again.
    const replay = await fetchStream('?quality=saver');
    assert.strictEqual(replay.mode, 'hit', `saver replay header ${replay.mode}`);
    assert.strictEqual(resolves.length, 1, 'saver replay resolved again');
    console.log('saver replay: cache hit, no resolve');

    // An unknown value falls back to the global setting.
    store.data.settings.quality = 'normal';
    const fallback = await fetchStream('?quality=ultra');
    assert.strictEqual(fallback.mode, 'stored', `fallback cache header ${fallback.mode}`);
    assert.strictEqual(resolves.length, 2, 'fallback resolve count');
    assert.strictEqual(resolves[1].quality, 'normal', 'fallback did not use the setting');
    await waitForCache(2);
    const normalFiles = fs.readdirSync(path.join(root, 'audio-cache'));
    assert(
      normalFiles.some((name) => name.startsWith(`${ID}_normal`)),
      `normal cache file missing: ${normalFiles.join(', ')}`
    );
    console.log('unknown quality: fell back to the setting (normal)');

    // No query also uses the setting.
    const implicit = await fetchStream();
    assert.strictEqual(implicit.mode, 'hit', `implicit header ${implicit.mode}`);
    assert.strictEqual(resolves.length, 2, 'implicit quality resolved again');
    console.log('no query: used the setting');

    // high is a distinct cache entry.
    const high = await fetchStream('?quality=high');
    assert.strictEqual(high.mode, 'stored', `high cache header ${high.mode}`);
    assert.strictEqual(resolves.length, 3, 'high resolve count');
    assert.strictEqual(resolves[2].quality, 'high', 'high quality was not forwarded');
    console.log('explicit high: separate cache entry');

    console.log('stream quality probe: all checks passed');
  } finally {
    handle.server.close();
    upstream.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('stream quality probe failed:', error.message);
  process.exitCode = 1;
});

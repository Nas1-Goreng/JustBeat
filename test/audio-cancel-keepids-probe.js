'use strict';

// Throwaway probe: prefetch cancel must keep the current and next ids, cancel
// stale jobs, and leave no .part files behind.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');
const ytdlp = require('../lib/ytdlp');

const FIRST = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const SECOND = process.env.PROBE_VIDEO_ID_2 || 'TfOsGnWy8qA';
const THIRD = process.env.PROBE_VIDEO_ID_3 || 'kIft-LUHHVA';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-cancel-keepids-'));
const cacheDir = path.join(root, 'audio-cache');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Keep jobs in flight long enough to cancel them deterministically.
const realResolve = ytdlp.resolveStream;
ytdlp.resolveStream = async (...args) => {
  await sleep(1200);
  return realResolve(...args);
};

async function postJson(base, route, payload) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function waitForCache(base, count, timeoutMs = 60000) {
  const started = Date.now();
  let stats = null;
  while (Date.now() - started < timeoutMs) {
    stats = (await (await fetch(`${base}/api/cache`)).json()).audio;
    if (stats.count >= count) return stats;
    await sleep(200);
  }
  return stats;
}

async function waitForNoParts(timeoutMs = 20000) {
  const started = Date.now();
  let parts = [];
  while (Date.now() - started < timeoutMs) {
    parts = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.part') || name.endsWith('.tmp'));
    if (!parts.length) return parts;
    await sleep(100);
  }
  return parts;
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
    audioCacheDir: cacheDir,
  });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const queued = await postJson(base, '/api/cache/audio/prefetch', { id: SECOND });
    console.log('prefetch next:', JSON.stringify(queued.body));
    assert.strictEqual(queued.body.queued, true, 'next prefetch queued');

    // Next becomes current; the following track is next. Both must be kept.
    const keptCurrent = await postJson(base, '/api/cache/audio/prefetch/cancel', {
      keepIds: [SECOND, THIRD],
    });
    console.log('cancel with current+next kept:', JSON.stringify(keptCurrent.body));
    assert.strictEqual(keptCurrent.body.cancelled, 0, 'current/next prefetch was cancelled');

    const keptAgain = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: [SECOND] });
    assert.strictEqual(keptAgain.body.cancelled, 0, 'current prefetch was cancelled again');

    const stats = await waitForCache(base, 1);
    console.log('cache after kept prefetch:', JSON.stringify(stats));
    assert.strictEqual(stats.count, 1, 'kept prefetch did not complete');
    assert.deepStrictEqual(await waitForNoParts(), [], 'kept prefetch left a .part');

    const stale = await postJson(base, '/api/cache/audio/prefetch', { id: THIRD });
    assert.strictEqual(stale.body.queued, true, 'stale prefetch queued');
    await sleep(150);
    const cancelled = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: [SECOND] });
    console.log('cancel stale:', JSON.stringify(cancelled.body));
    assert.strictEqual(cancelled.body.cancelled, 1, 'stale prefetch was not cancelled');

    await sleep(2500);
    const after = (await (await fetch(`${base}/api/cache`)).json()).audio;
    assert.strictEqual(after.count, 1, 'cancelled prefetch still committed');
    assert.deepStrictEqual(await waitForNoParts(), [], 'cancelled prefetch left a .part');
    const files = fs.readdirSync(cacheDir);
    assert(!files.some((name) => name.startsWith(`${THIRD}_`)), 'cancelled track file exists');

    const redo = await postJson(base, '/api/cache/audio/prefetch', { id: THIRD });
    assert.strictEqual(redo.body.queued, true, 'replacement prefetch queued');
    const redoCancel = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: [THIRD] });
    assert.strictEqual(redoCancel.body.cancelled, 0, 'kept replacement was cancelled');
    const finalStats = await waitForCache(base, 2);
    assert.strictEqual(finalStats.count, 2, 'replacement prefetch did not complete');

    const patch = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songCacheLimit: 0 }),
    });
    assert.strictEqual(patch.status, 200, 'disable cache');
    const disabledPrefetch = await postJson(base, '/api/cache/audio/prefetch', { id: FIRST });
    assert.strictEqual(disabledPrefetch.body.skipped, 'disabled', 'disabled prefetch skipped');
    const disabledWarm = await postJson(base, '/api/cache/audio/warm', { ids: [SECOND] });
    assert.strictEqual(disabledWarm.body.skipped, 'disabled', 'disabled warm skipped');

    assert.deepStrictEqual(await waitForNoParts(), [], 'orphan .part files remain');
    console.log('audio cancel keepIds probe: all checks passed');
  } finally {
    handle.server.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('audio cancel keepIds probe failed:', error);
  process.exitCode = 1;
});

'use strict';

// Throwaway probe: an early skip must attach to the prefetch's byte download
// instead of starting a second one, and the cache entry must still complete.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');
const ytdlp = require('../lib/ytdlp');

const VIDEO = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const OTHER = process.env.PROBE_VIDEO_ID_2 || 'TfOsGnWy8qA';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'at-early-skip-'));
const cacheDir = path.join(root, 'audio-cache');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let resolveCalls = 0;
const upstreamFetches = [];
const realResolve = ytdlp.resolveStream;
ytdlp.resolveStream = async (...args) => {
  resolveCalls += 1;
  const started = performance.now();
  try {
    return await realResolve(...args);
  } finally {
    console.log('resolve', resolveCalls, 'took', Math.round(performance.now() - started), 'ms');
  }
};
const realFetch = global.fetch;
global.fetch = async (url, options) => {
  const target = String(url);
  const local = target.startsWith('http://127.0.0.1');
  const started = performance.now();
  const response = await realFetch(url, options);
  if (!local) {
    upstreamFetches.push({
      range: options?.headers?.Range || options?.headers?.range || '',
      status: response.status,
      host: (() => {
        try {
          return new URL(target).host;
        } catch {
          return '';
        }
      })(),
      ms: Math.round(performance.now() - started),
    });
  }
  return response;
};

function successfulFetches() {
  return upstreamFetches.filter((entry) => entry.status === 200 || entry.status === 206);
}

async function waitFor(check, timeoutMs = 20000, stepMs = 20) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return false;
}

async function json(base, route, options = {}) {
  const response = await fetch(`${base}${route}`, options);
  const body = await response.json();
  return { response, body };
}

async function postJson(base, route, payload) {
  return json(base, route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function readAll(response) {
  const chunks = [];
  for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function firstChunk(response) {
  const reader = response.body.getReader();
  const { value, done } = await reader.read();
  if (done) return { reader, first: Buffer.alloc(0) };
  return { reader, first: Buffer.from(value) };
}

async function readRest(reader) {
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function waitForCache(base, count) {
  let stats = null;
  for (let i = 0; i < 240; i += 1) {
    stats = (await json(base, '/api/cache')).body;
    if (stats.audio.count >= count) return stats;
    await sleep(250);
  }
  return stats;
}

async function waitForNoParts() {
  for (let i = 0; i < 80; i += 1) {
    const names = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.part') || name.endsWith('.tmp'));
    if (!names.length) return names;
    await sleep(100);
  }
  return fs.readdirSync(cacheDir).filter((name) => name.endsWith('.part') || name.endsWith('.tmp'));
}

async function startPrefetch(base, id) {
  const prefetch = await postJson(base, '/api/cache/audio/prefetch', { id });
  assert.strictEqual(prefetch.body.queued, true, 'prefetch queued');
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
    // 1. Warm attach: the prefetch already has bytes in flight when the skip
    //    lands. The stream must replay them immediately and never fetch again.
    await startPrefetch(base, VIDEO);
    assert(
      await waitFor(() => successfulFetches().length === 1),
      'prefetch upstream fetch started'
    );
    await sleep(250);

    const warmStarted = performance.now();
    const warm = await fetch(`${base}/api/stream/${VIDEO}?probe=warm`, {
      headers: { Range: 'bytes=0-' },
    });
    const warmTtfb = performance.now() - warmStarted;
    assert.strictEqual(warm.status, 206, 'warm attach status');
    assert.strictEqual(warm.headers.get('x-audio-cache'), 'miss', 'warm attach is miss');
    assert.strictEqual(successfulFetches().length, 1, 'no second upstream fetch');

    const warmFirst = await firstChunk(warm);
    assert(warmFirst.first.length > 0, 'warm attach delivered bytes');
    assert(warmTtfb < 500, `warm attach TTFB too slow (${Math.round(warmTtfb)} ms)`);
    console.log('warm attach TTFB:', Math.round(warmTtfb), 'ms, first chunk:', warmFirst.first.length, 'bytes');

    const warmBytes = Buffer.concat([warmFirst.first, await readRest(warmFirst.reader)]);
    assert.strictEqual(warmBytes.length, Number(warm.headers.get('content-length')), 'warm body length');
    assert.strictEqual(successfulFetches().length, 1, 'warm attach kept one upstream fetch');
    console.log('warm bytes:', warmBytes.length, 'resolves:', resolveCalls);

    const warmStats = await waitForCache(base, 1);
    assert.strictEqual(warmStats.audio.count, 1, 'prefetch committed one entry');
    assert.strictEqual(warmStats.audio.size, warmBytes.length, 'cache size matches attach');
    assert(!fs.readdirSync(cacheDir).some((name) => name.endsWith('.part')), 'no .part after commit');

    const replay = await fetch(`${base}/api/stream/${VIDEO}?probe=replay`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.strictEqual(replay.status, 206, 'replay status');
    assert.strictEqual(replay.headers.get('x-audio-cache'), 'hit', 'replay is a cache hit');
    assert((await readAll(replay)).equals(warmBytes), 'replay is byte-identical');

    // 2. Cold attach: the skip arrives before the prefetch has resolved. The
    //    stream must wait for that same job instead of starting its own copy.
    await json(base, '/api/cache/audio', { method: 'DELETE' });
    upstreamFetches.length = 0;
    resolveCalls = 0;
    await startPrefetch(base, OTHER);
    const coldStarted = performance.now();
    const coldPending = fetch(`${base}/api/stream/${OTHER}?probe=cold`, {
      headers: { Range: 'bytes=0-' },
    });
    await sleep(400);
    const cancelWaiting = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: [VIDEO] });
    assert.strictEqual(cancelWaiting.body.cancelled, 0, 'waiting prefetch is not cancelled');
    const cold = await coldPending;
    const coldTtfb = performance.now() - coldStarted;
    assert.strictEqual(cold.status, 206, 'cold attach status');
    assert.strictEqual(cold.headers.get('x-audio-cache'), 'miss', 'cold attach is miss');
    assert.strictEqual(successfulFetches().length, 1, 'cold attach did not download a second copy');
    console.log('cold attach TTFB:', Math.round(coldTtfb), 'ms (includes a cold resolve)');

    const coldFirst = await firstChunk(cold);
    assert(coldFirst.first.length > 0, 'cold attach delivered bytes');
    const coldBytes = Buffer.concat([coldFirst.first, await readRest(coldFirst.reader)]);
    assert.strictEqual(coldBytes.length, Number(cold.headers.get('content-length')), 'cold body length');
    assert.strictEqual(successfulFetches().length, 1, 'cold attach kept one upstream fetch');
    const coldStats = await waitForCache(base, 1);
    assert.strictEqual(coldStats.audio.count, 1, 'cold prefetch committed one entry');
    assert.strictEqual(coldStats.audio.size, coldBytes.length, 'cold cache size matches attach');
    console.log('cold bytes:', coldBytes.length, 'resolves:', resolveCalls);

    // 3. Cancelling while a stream is attached must not kill that stream.
    await json(base, '/api/cache/audio', { method: 'DELETE' });
    upstreamFetches.length = 0;
    resolveCalls = 0;
    await startPrefetch(base, VIDEO);
    assert(
      await waitFor(() => successfulFetches().length === 1),
      'third prefetch upstream fetch started'
    );
    const liveResponse = await fetch(`${base}/api/stream/${VIDEO}?probe=cancel-attached`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.strictEqual(liveResponse.headers.get('x-audio-cache'), 'miss', 'live attach is miss');
    const live = await firstChunk(liveResponse);
    assert(live.first.length > 0, 'live attach started');
    const cancel = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: ['keep-other'] });
    console.log('cancel while attached:', JSON.stringify(cancel.body));
    assert.strictEqual(cancel.body.cancelled, 0, 'attached prefetch is not cancelled');
    const liveBytes = Buffer.concat([live.first, await readRest(live.reader)]);
    assert.strictEqual(liveBytes.length, Number(liveResponse.headers.get('content-length')), 'live body complete');
    assert.strictEqual(successfulFetches().length, 1, 'attached stream kept one upstream fetch');
    const liveStats = await waitForCache(base, 1);
    assert.strictEqual(liveStats.audio.count, 1, 'attached prefetch still committed');

    // 4. Cancel a prefetch that no stream is using: the .part must disappear.
    await json(base, '/api/cache/audio', { method: 'DELETE' });
    upstreamFetches.length = 0;
    resolveCalls = 0;
    await startPrefetch(base, OTHER);
    const stale = await postJson(base, '/api/cache/audio/prefetch/cancel', { keepIds: [VIDEO] });
    console.log('cancel stale prefetch:', JSON.stringify(stale.body));
    assert(stale.body.cancelled >= 1, 'stale prefetch cancelled');
    const parts = await waitForNoParts();
    assert.deepStrictEqual(parts, [], 'no orphan .part after cancel');
    const afterCancel = (await json(base, '/api/cache')).body;
    assert.strictEqual(afterCancel.audio.count, 0, 'cancelled prefetch left no entry');

    // 5. Disabled cache still bypasses everything.
    const patch = await json(base, '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songCacheLimit: 0 }),
    });
    assert.strictEqual(patch.response.status, 200, 'disable song cache');
    const disabled = await postJson(base, '/api/cache/audio/prefetch', { id: VIDEO });
    assert.strictEqual(disabled.body.skipped, 'disabled', 'disabled prefetch skipped');
    const bypass = await fetch(`${base}/api/stream/${VIDEO}?probe=disabled`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.strictEqual(bypass.headers.get('x-audio-cache'), 'bypass', 'disabled stream bypass');
    await bypass.body?.cancel().catch(() => {});

    console.log('audio early-skip probe: all checks passed');
  } finally {
    handle.server.close();
    store.flush();
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('audio early-skip probe failed:', error);
  process.exitCode = 1;
});

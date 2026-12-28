'use strict';

// Download queue probe. Uses an injected yt-dlp stub so the test can hold
// promises open and observe the 2-slot scheduler, retry backoff, cancel, and
// restart cleanup without touching YouTube.

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  DownloadManager,
  MAX_CONCURRENT_DOWNLOADS,
  MIN_CONCURRENT_DOWNLOADS,
  MAX_CONCURRENT_DOWNLOAD_LIMIT,
  DOWNLOAD_START_STAGGER_MS,
  clampDownloadConcurrency,
  MAX_DOWNLOAD_RETRIES,
} = require('../lib/downloads');
const { Store } = require('../lib/store');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id = (n) => `q${String(n).padStart(10, '0')}`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-download-queue-'));
  return { dir, store: new Store(path.join(dir, 'library.json')) };
}

function stubDownloader() {
  const handles = [];
  const cancelled = [];
  const startDownload = ({ id: videoId }) => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const handle = {
      id: videoId,
      promise,
      cancel: () => {},
      resolve: (file = path.join(os.tmpdir(), `${videoId}.m4a`)) =>
        resolve({ file, size: 1024 }),
      reject,
    };
    handles.push(handle);
    return handle;
  };
  const cancelDownload = (videoId) => {
    cancelled.push(videoId);
    return true;
  };
  return { handles, cancelled, startDownload, cancelDownload };
}

async function testQueue() {
  const { dir, store } = makeStore();
  const stub = stubDownloader();
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: stub.startDownload,
    cancelDownload: stub.cancelDownload,
    startStaggerMs: 0,
  });

  for (let n = 1; n <= 5; n += 1) {
    manager.start({ id: id(n), title: `Track ${n}`, artist: 'Probe', type: 'song' });
  }

  assert(MAX_CONCURRENT_DOWNLOADS === 2, 'concurrency constant changed');
  assert(manager.activeCount() === 2, `expected 2 active, got ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 3, `expected 3 queued, got ${manager.pendingQueue.length}`);
  const statuses = manager.list().map((entry) => entry.status);
  assert(statuses.filter((status) => status === 'downloading').length === 2, 'two tracks are not downloading');
  assert(statuses.filter((status) => status === 'queued').length === 3, 'three tracks are not queued');

  stub.handles.find((handle) => handle.id === id(1)).resolve();
  await sleep(20);
  assert(store.getDownload(id(1)).status === 'completed', 'first track did not complete');
  assert(manager.activeCount() === 2, 'queue did not start the next track');
  assert(store.getDownload(id(3)).status === 'downloading', 'third track did not start');
  assert(store.getDownload(id(4)).status === 'queued', 'fourth track left the queue early');

  assert(manager.cancel(id(3)) === true, 'cancel did not report a running track');
  assert(store.getDownload(id(3)).status === 'cancelled', 'cancelled track kept its status');
  await sleep(20);
  assert(manager.activeCount() === 2, 'cancel did not free the slot');
  assert(store.getDownload(id(4)).status === 'downloading', 'queued track did not start after cancel');

  stub.handles.find((handle) => handle.id === id(2)).resolve();
  stub.handles.find((handle) => handle.id === id(4)).resolve();
  await sleep(20);
  assert(manager.activeCount() === 1, `expected one track left, got ${manager.activeCount()}`);
  assert(store.getDownload(id(5)).status === 'downloading', 'last queued track did not start');

  console.log('queue limit, FIFO start, completion, cancel: ok');
  store.flush();
}

async function testRetry() {
  const { dir, store } = makeStore();
  const attempts = [];
  let attempt = 0;
  const startDownload = ({ id: videoId }) => {
    attempt += 1;
    attempts.push(attempt);
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    if (attempt === 1) {
      setTimeout(() => reject(new Error('HTTP Error 429: Too Many Requests')), 5);
    } else {
      setTimeout(() => resolve({ file: path.join(dir, `${videoId}.m4a`), size: 2048 }), 5);
    }
    return { promise, cancel: () => {} };
  };
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload,
    cancelDownload: () => true,
    retryDelays: [20, 20, 20],
  });
  manager.start({ id: id(11), title: 'Retry', type: 'song' });
  await sleep(70);
  const entry = store.getDownload(id(11));
  assert(entry.status === 'completed', `retry did not complete: ${entry.status}`);
  assert(entry.attempts === 1, `expected 1 retry, got ${entry.attempts}`);
  assert(attempts.length === 2, `expected 2 attempts, got ${attempts.length}`);

  const { dir: dir2, store: store2 } = makeStore();
  let failures = 0;
  const alwaysFail = () => {
    failures += 1;
    return {
      promise: Promise.reject(new Error('HTTP Error 403: Forbidden')),
      cancel: () => {},
    };
  };
  const manager2 = new DownloadManager(store2, () => dir2, () => '', {
    startDownload: alwaysFail,
    cancelDownload: () => true,
    retryDelays: [10, 10, 10],
  });
  manager2.start({ id: id(12), title: 'Fail', type: 'song' });
  await sleep(120);
  const failed = store2.getDownload(id(12));
  assert(failed.status === 'error', `expected error after retries, got ${failed.status}`);
  assert(failed.attempts === MAX_DOWNLOAD_RETRIES, `expected ${MAX_DOWNLOAD_RETRIES} retries, got ${failed.attempts}`);
  assert(failures === MAX_DOWNLOAD_RETRIES + 1, `expected 4 attempts, got ${failures}`);

  console.log('429/403 backoff and retry exhaustion: ok');
  store.flush();
  store2.flush();
}

async function testProgress() {
  const { dir, store } = makeStore();
  let output = null;
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: ({ onOutput }) => {
      output = onOutput;
      return { promise: new Promise(() => {}), cancel: () => {} };
    },
    cancelDownload: () => true,
  });
  manager.start({ id: id(31), title: 'Progress', type: 'song' });
  assert(typeof output === 'function', 'manager did not pass onOutput to yt-dlp');
  output('[download]  12.5% of 3.2MiB at 1MiB/s\r');
  assert(store.getDownload(id(31)).progress === 12.5, 'first progress line was not parsed');
  output('[download]  4');
  output('8.0% of 3.2MiB at 1MiB/s\r');
  assert(store.getDownload(id(31)).progress === 48, 'chunk-split progress line was not parsed');
  output('[download] 120.0% of 3.2MiB at 1MiB/s\n');
  assert(store.getDownload(id(31)).progress === 100, 'progress was not clamped to 100');
  manager.cancel(id(31));
  store.flush();
  console.log('chunked yt-dlp progress parsing and clamping: ok');
}

function testRestart() {  const { dir, store } = makeStore();
  store.addDownload({ id: id(21), title: 'Queued', status: 'queued', error: '', file: '' });
  store.addDownload({ id: id(22), title: 'Active', status: 'downloading', error: '', file: '' });
  store.flush();
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
  });
  const queued = store.getDownload(id(21));
  const active = store.getDownload(id(22));
  assert(queued.status === 'error', `queued entry was not failed on restart: ${queued.status}`);
  assert(active.status === 'error', `active entry was not failed on restart: ${active.status}`);
  assert(queued.error === 'Interrupted by restart', `queued entry lost its message: ${queued.error}`);
  assert(active.error === 'Interrupted by restart', `active entry lost its message: ${active.error}`);
  assert(manager.activeCount() === 0, 'restart started a download without a user action');
  console.log('restart marks queued/downloading as failed, no auto-resume: ok');
  store.flush();
}

async function testStagger() {
  assert(DOWNLOAD_START_STAGGER_MS === 250, 'default start stagger changed');
  const { dir, store } = makeStore();
  const stub = stubDownloader();
  const starts = [];
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: (args) => {
      starts.push(Date.now());
      return stub.startDownload(args);
    },
    cancelDownload: stub.cancelDownload,
  });
  for (let n = 1; n <= 3; n += 1) {
    manager.start({ id: id(n), title: `Stagger ${n}`, type: 'song' });
  }
  // Only the first slot starts in the current stagger window; the second is
  // scheduled after ~250 ms and the third waits for a free slot.
  assert(manager.activeCount() === 1, `expected 1 immediate start, got ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, `expected 2 waiting, got ${manager.pendingQueue.length}`);
  assert(starts.length === 1, 'second start ignored the stagger window');
  await sleep(360);
  assert(manager.activeCount() === 2, `expected 2 active after stagger, got ${manager.activeCount()}`);
  assert(starts.length === 2, `expected 2 starts after stagger, got ${starts.length}`);
  assert(starts[1] - starts[0] >= 180, `starts were only ${starts[1] - starts[0]} ms apart`);
  assert(store.getDownload(id(2)).status === 'downloading', 'second track did not start after stagger');
  assert(store.getDownload(id(3)).status === 'queued', 'third track left the queue early');
  manager.cancelAll();
  store.flush();
  console.log('250 ms stagger between new download starts: ok');
}

async function testStaggeredIncrease() {
  const { dir, store } = makeStore();
  const stub = stubDownloader();
  const starts = [];
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: (args) => {
      starts.push(Date.now());
      return stub.startDownload(args);
    },
    cancelDownload: stub.cancelDownload,
    startStaggerMs: 70,
  });
  for (let n = 1; n <= 4; n += 1) {
    manager.start({ id: id(n), title: `Ramp ${n}`, type: 'song' });
  }
  await sleep(110);
  assert(manager.activeCount() === 2, `expected 2 active before increase, got ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, `expected 2 waiting before increase, got ${manager.pendingQueue.length}`);
  manager.setMaxConcurrent(4);
  // Increasing the limit pumps the waiting jobs through the same 70 ms stagger,
  // so both extras start, one per window, instead of bursting together.
  await sleep(230);
  assert(manager.activeCount() === 4, `staggered increase did not fill: ${manager.activeCount()} active`);
  assert(manager.pendingQueue.length === 0, `increase left ${manager.pendingQueue.length} waiting`);
  assert(starts.length === 4, `expected 4 starts, got ${starts.length}`);
  for (let i = 1; i < starts.length; i += 1) {
    assert(starts[i] - starts[i - 1] >= 55, `starts ${i - 1}/${i} were only ${starts[i] - starts[i - 1]} ms apart`);
  }
  assert(starts[1] - starts[0] >= 55, 'initial pair ignored the 70 ms stagger');
  manager.cancelAll();
  store.flush();
  console.log('concurrency increase also staggers new starts: ok');
}

async function testConcurrencyControls() {
  assert(MIN_CONCURRENT_DOWNLOADS === 1 && MAX_CONCURRENT_DOWNLOAD_LIMIT === 10, 'concurrency bounds changed');
  assert(clampDownloadConcurrency(0) === 1, '0 did not clamp to 1');
  assert(clampDownloadConcurrency(99) === 10, '99 did not clamp to 10');
  assert(clampDownloadConcurrency(4.6) === 5, 'fraction was not rounded');
  assert(clampDownloadConcurrency('7') === 7, 'numeric string was not accepted');
  assert(clampDownloadConcurrency('nope', 3) === 3, 'invalid value did not use fallback');
  assert(clampDownloadConcurrency(null, 4) === 4, 'null did not use fallback');

  const { dir, store } = makeStore();
  const stub = stubDownloader();
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: stub.startDownload,
    cancelDownload: stub.cancelDownload,
    startStaggerMs: 0,
  });
  for (let n = 1; n <= 12; n += 1) {
    manager.start({ id: id(n), title: `Limit ${n}`, type: 'song' });
  }
  assert(manager.activeCount() === 2, `expected default 2 active, got ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 10, `expected 10 waiting, got ${manager.pendingQueue.length}`);

  assert(manager.setMaxConcurrent(4) === 4, 'increase was not applied');
  assert(manager.activeCount() === 4, `increase did not pump waiting jobs: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 8, `expected 8 waiting, got ${manager.pendingQueue.length}`);
  assert(manager.setMaxConcurrent(10) === 10, '10 was not applied');
  assert(manager.activeCount() === 10, `increase to 10 did not fill: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, `expected 2 waiting, got ${manager.pendingQueue.length}`);

  // Lowering never kills active jobs; new starts wait until active < limit.
  assert(manager.setMaxConcurrent(1) === 1, 'decrease was not applied');
  assert(manager.activeCount() === 10, `decrease killed active downloads: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, 'decrease dropped queued downloads');
  stub.handles.find((handle) => handle.id === id(1)).resolve();
  await sleep(25);
  assert(manager.activeCount() === 9, `decrease started a job above its limit: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, 'decrease started a queued job');
  for (let n = 2; n <= 9; n += 1) {
    stub.handles.find((handle) => handle.id === id(n)).resolve();
  }
  await sleep(40);
  assert(manager.activeCount() === 1, `expected one running job, got ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 2, 'queued jobs started above the lowered limit');
  stub.handles.find((handle) => handle.id === id(10)).resolve();
  await sleep(25);
  assert(manager.activeCount() === 1, `lowered limit did not release exactly one slot: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 1, `expected 1 waiting, got ${manager.pendingQueue.length}`);
  assert(manager.setMaxConcurrent(3) === 3, 'second increase was not applied');
  assert(manager.activeCount() === 2, `second increase did not pump the rest: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 0, 'queue should be empty after second increase');
  assert(manager.setMaxConcurrent(0) === 1, '0 was not clamped to 1');
  assert(manager.setMaxConcurrent(99) === 10, '99 was not clamped to 10');
  manager.cancelAll();
  store.flush();
  console.log('live concurrency increase/decrease, clamp and no-kill rule: ok');
}

async function testStoreConcurrency() {
  const { dir, store } = makeStore();
  store.patchSettings({ downloadMaxConcurrent: 3 });
  const stub = stubDownloader();
  const manager = new DownloadManager(store, () => dir, () => '', {
    startDownload: stub.startDownload,
    cancelDownload: stub.cancelDownload,
    startStaggerMs: 0,
  });
  assert(manager.maxConcurrent === 3, `store limit was not adopted: ${manager.maxConcurrent}`);
  for (let n = 1; n <= 5; n += 1) {
    manager.start({ id: id(n), title: `Stored ${n}`, type: 'song' });
  }
  assert(manager.activeCount() === 3, `expected 3 active from store, got ${manager.activeCount()}`);
  // A restored backup (or PATCH) writes the store; syncSettings applies it live
  // without touching the three running downloads.
  store.patchSettings({ downloadMaxConcurrent: 1 });
  assert(manager.syncSettings() === 1, 'syncSettings did not adopt the stored value');
  assert(manager.activeCount() === 3, 'syncSettings killed active downloads');
  assert(manager.pendingQueue.length === 2, 'syncSettings dropped queued downloads');
  stub.handles.find((handle) => handle.id === id(1)).resolve();
  await sleep(25);
  assert(manager.activeCount() === 2, 'lowered stored limit started a job too early');
  store.patchSettings({ downloadMaxConcurrent: 5 });
  assert(manager.syncSettings() === 5, 'syncSettings did not adopt the raised value');
  assert(manager.activeCount() === 4, `expected remaining queue to start: ${manager.activeCount()}`);
  assert(manager.pendingQueue.length === 0, 'raised stored limit left jobs waiting');
  manager.cancelAll();
  store.flush();
  console.log('store/backup concurrency limit adopted on construct and syncSettings: ok');
}

async function main() {
  await testStagger();
  await testStaggeredIncrease();
  await testConcurrencyControls();
  await testStoreConcurrency();
  await testQueue();
  await testRetry();
  await testProgress();
  testRestart();
  console.log('PROBE PASSED');
}

main().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  process.exitCode = 1;
});

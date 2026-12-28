'use strict';

// Artist catalog loader probe. Loads desktop-app/renderer/js/artist-catalog.js
// directly in Node (no Electron, no real network) and drives
// createArtistCatalogLoader() with an injected stub fetch and fake sleep:
//  - the releases endpoint is requested first, then one tracklist request per
//    release; every URL is a same-origin relative /api/ path and every request
//    carries an AbortSignal and the accept header (FR-036);
//  - at most 3 requests are in flight at once and all 6 releases still load;
//  - a request failing twice succeeds on attempt 3, a request failing three
//    times is recorded failed after exactly 3 attempts, backoff delays grow
//    exponentially with bounded jitter, HTTP 429 honours Retry-After numeric
//    seconds and HTTP-date, and retries stop on abort;
//  - loader.abort(), opts.signal and an artist switch abort every in-flight
//    request signal, issue no further requests and reject with AbortError;
//  - artistId mismatches and malformed arrays are rejected and never merged;
//  - failed release pages and failed release tracklists are tracked
//    separately and complete requires both;
//  - retryFailed targets only failures (releases?retry=failed only when pages
//    failed, and only previously failed tracklists) and merges to complete;
//  - onProgress reports 0/total then increments per settled tracklist and
//    onChunk fires incrementally per release;
//  - the combined cache calls onStale synchronously before a refresh, replaces
//    the entry on refresh, serves refresh:false from cache with zero requests,
//    never cross-serves another artist id, and clearCache scopes correctly;
//  - the module source has no interval timer, web storage, cookie access or
//    module imports, and runtime guards count zero timers/storage accesses
//    (FR-023, FR-024).
// Run from desktop-app/: node test/artist-catalog-loader-probe.js

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('node:url');

const MODULE_PATH = path.join(__dirname, '..', 'renderer', 'js', 'artist-catalog.js');
const ARTIST_A = 'UCcatalogArtistAAAAAA';
const ARTIST_B = 'UCcatalogArtistBBBBBB';
const ARTIST_C = 'UCcatalogArtistCCCCCC';

const unhandledRejections = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason);
});

let createArtistCatalogLoader = null;
const allStubs = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(
    actual === expected,
    `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

function drain() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function drainTicks(count = 4) {
  for (let index = 0; index < count; index += 1) await drain();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function observe(promise) {
  const record = { status: 'pending', value: undefined, error: undefined, settled: false };
  record.promise = promise.then(
    (value) => {
      record.status = 'fulfilled';
      record.value = value;
      record.settled = true;
    },
    (error) => {
      record.status = 'rejected';
      record.error = error;
      record.settled = true;
    }
  );
  return record;
}

function jsonResponse(status, body, headers = {}) {
  const headerMap = {};
  for (const [key, value] of Object.entries(headers)) {
    headerMap[String(key).toLowerCase()] = String(value);
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(headerMap, key) ? headerMap[key] : null;
      },
    },
    json: async () => {
      if (typeof body === 'string') return JSON.parse(body);
      return JSON.parse(JSON.stringify(body));
    },
  };
}

function makeStubFetch(handler) {
  const state = {
    requests: [],
    inFlight: 0,
    peakInFlight: 0,
    fetchImpl: async (url, init) => {
      const entry = {
        url: String(url),
        init,
        signal: init?.signal,
        headers: init?.headers,
        method: init?.method || null,
      };
      state.requests.push(entry);
      state.inFlight += 1;
      if (state.inFlight > state.peakInFlight) state.peakInFlight = state.inFlight;
      try {
        const response = await handler(entry, state);
        entry.response = response;
        return response;
      } catch (error) {
        entry.failure = error;
        throw error;
      } finally {
        state.inFlight -= 1;
      }
    },
  };
  allStubs.push(state);
  return state;
}

function makeSleepLog(implementation) {
  const calls = [];
  function sleep(ms, signal) {
    const entry = { ms, signal, aborted: Boolean(signal?.aborted) };
    calls.push(entry);
    if (typeof implementation === 'function') return implementation(ms, signal, entry, calls);
    return Promise.resolve();
  }
  return { sleep, calls };
}

function makeReleases(prefix, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    title: `Catalog Release ${index + 1}`,
    thumb: `https://example.invalid/${prefix}${index + 1}.jpg`,
    typeLabel: index % 2 === 0 ? 'Album' : 'Single',
    year: String(2018 + (index % 7)),
  }));
}

function makeTracks(releaseId) {
  return [
    {
      id: `${releaseId}_a`,
      title: `Song A ${releaseId}`,
      artist: 'Probe Artist',
      duration: 180,
      type: 'song',
      album: { id: releaseId, name: `Release ${releaseId}` },
    },
    {
      id: `${releaseId}_b`,
      title: `Song B ${releaseId}`,
      artist: 'Probe Artist',
      duration: 210,
      type: 'song',
      album: { id: releaseId, name: `Release ${releaseId}` },
    },
  ];
}

function releaseEnvelope(artistId, releases, overrides = {}) {
  const failedPages = overrides.failedPages || [];
  return {
    artistId,
    releases,
    pages: overrides.pages || { loaded: 2, total: 2 },
    failedPages,
    complete:
      overrides.complete !== undefined ? overrides.complete : failedPages.length === 0,
  };
}

function tracksEnvelope(artistId, releaseId, tracks) {
  return { artistId, releaseId, title: `Release ${releaseId}`, tracks };
}

function matchTracksUrl(url) {
  const match = /^\/api\/release\/([^/]+)\/tracks$/.exec(url);
  return match ? decodeURIComponent(match[1]) : null;
}

const SECRET_KEY =
  /(cookie|visitorData|dataSyncId|authorization|password|secret|token|api[_-]?key|userAgent)/i;

function assertNoSecretFields(value, label, seen = new Set()) {
  if (value == null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    assert(!SECRET_KEY.test(key), `${label}: secret-like field exposed: ${key}`);
    assertNoSecretFields(value[key], `${label}.${key}`, seen);
  }
  assert(!/set-cookie/i.test(JSON.stringify(value)), `${label}: exposes set-cookie text`);
}

function assertRequestsSafe(requests, label) {
  for (const [index, entry] of requests.entries()) {
    const where = `${label} request ${index} (${entry.url})`;
    assert(entry.url.startsWith('/api/'), `${where}: not a relative /api/ URL`);
    assert(!/^[a-z]+:\/\//i.test(entry.url), `${where}: absolute URL requested`);
    assert(!SECRET_KEY.test(entry.url), `${where}: secret-like URL`);
    assert(matchTracksUrl(entry.url) || entry.url.startsWith('/api/artist/'), `${where}: outside catalog routes`);
    assert(entry.init && typeof entry.init === 'object', `${where}: missing request init`);
    assertEqual(Object.keys(entry.init).sort().join(','), 'headers,signal', `${where} init keys`);
    assertEqual(Object.keys(entry.headers || {}).sort().join(','), 'accept', `${where} header keys`);
    assertEqual(entry.headers.accept, 'application/json', `${where} accept header`);
    assertNoSecretFields(entry.headers, `${where} headers`);
    assert(entry.signal && typeof entry.signal.aborted === 'boolean', `${where}: no AbortSignal`);
    assert(
      typeof entry.signal.addEventListener === 'function' &&
        typeof entry.signal.removeEventListener === 'function',
      `${where}: signal is not an AbortSignal`
    );
    assertEqual(entry.method, null, `${where} method`);
  }
}

function expectedResultKeys() {
  return [
    'artistId',
    'complete',
    'failedPages',
    'failedReleases',
    'fromCache',
    'pages',
    'pagesComplete',
    'releases',
    'tracklists',
    'tracksByRelease',
    'tracklistsComplete',
  ]
    .sort()
    .join(',');
}

async function testInitialAndShape() {
  const releases = makeReleases('ra', 2);
  const tracksById = new Map(releases.map((release) => [release.id, makeTracks(release.id)]));
  const stub = makeStubFetch(async (entry) => {
    if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
      return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
    }
    const releaseId = matchTracksUrl(entry.url);
    assert(releaseId && tracksById.has(releaseId), `unexpected request ${entry.url}`);
    return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, tracksById.get(releaseId)));
  });
  const sleepLog = makeSleepLog();
  const loader = createArtistCatalogLoader({
    fetchImpl: stub.fetchImpl,
    sleep: sleepLog.sleep,
  });

  const progress = [];
  const chunks = [];
  const result = await loader.loadCatalog(ARTIST_A, {
    onProgress: (event) => progress.push(event),
    onChunk: (chunk) => chunks.push(chunk),
  });

  assertRequestsSafe(stub.requests, 'initial');
  assertEqual(stub.requests[0].url, `/api/artist/${ARTIST_A}/releases`, 'first request');
  assertEqual(stub.requests.length, 1 + releases.length, 'initial request count');
  const expectedTrackUrls = releases
    .map((release) => `/api/release/${release.id}/tracks`)
    .sort()
    .join(',');
  const actualTrackUrls = stub.requests
    .slice(1)
    .map((entry) => entry.url)
    .sort()
    .join(',');
  assertEqual(actualTrackUrls, expectedTrackUrls, 'tracklist request URLs');
  assertEqual(sleepLog.calls.length, 0, 'healthy load should not wait for retries');

  assertEqual(Object.keys(result).sort().join(','), expectedResultKeys(), 'result keys');
  assertEqual(result.artistId, ARTIST_A, 'result artistId');
  assertEqual(JSON.stringify(result.releases), JSON.stringify(releases), 'result releases');
  assertEqual(result.pages.loaded, 2, 'result pages.loaded');
  assertEqual(result.pages.total, 2, 'result pages.total');
  assertEqual(result.failedPages.length, 0, 'result failedPages');
  assertEqual(result.pagesComplete, true, 'result pagesComplete');
  assertEqual(result.failedReleases.length, 0, 'result failedReleases');
  assertEqual(result.tracklists.loaded, 2, 'result tracklists.loaded');
  assertEqual(result.tracklists.total, 2, 'result tracklists.total');
  assertEqual(result.tracklistsComplete, true, 'result tracklistsComplete');
  assertEqual(result.complete, true, 'result complete');
  assertEqual(result.fromCache, false, 'result fromCache');
  for (const release of releases) {
    assertEqual(
      JSON.stringify(result.tracksByRelease[release.id]),
      JSON.stringify(tracksById.get(release.id)),
      `result tracks for ${release.id}`
    );
  }
  assertNoSecretFields(result, 'initial result');

  assertEqual(progress.length, 3, 'progress event count');
  assertEqual(progress[0].loaded, 0, 'progress initial loaded');
  assertEqual(progress[0].total, 2, 'progress initial total');
  assertEqual(progress[0].stage, 'tracks', 'progress initial stage');
  assertEqual(progress[1].loaded, 1, 'progress second loaded');
  assertEqual(progress[2].loaded, 2, 'progress final loaded');
  assertEqual(progress.map((event) => event.loaded).join(','), '0,1,2', 'progress sequence');
  assert(
    progress.every((event) => event.total === 2 && event.stage === 'tracks'),
    'progress total/stage wrong'
  );
  assertEqual(
    progress
      .slice(1)
      .map((event) => event.releaseId)
      .sort()
      .join(','),
    releases.map((release) => release.id).sort().join(','),
    'progress releaseIds'
  );

  assertEqual(chunks.length, 2, 'chunk count');
  const chunkByRelease = new Map(chunks.map((chunk) => [chunk.releaseId, chunk]));
  for (const release of releases) {
    const chunk = chunkByRelease.get(release.id);
    assert(chunk, `missing chunk for ${release.id}`);
    assertEqual(Object.keys(chunk).sort().join(','), 'release,releaseId,tracks', 'chunk keys');
    assertEqual(JSON.stringify(chunk.release), JSON.stringify(release), `chunk release for ${release.id}`);
    assertEqual(
      JSON.stringify(chunk.tracks),
      JSON.stringify(tracksById.get(release.id)),
      `chunk tracks for ${release.id}`
    );
  }

  const cached = loader.getCached(ARTIST_A);
  assert(
    cached && cached.fromCache === true && cached.artistId === ARTIST_A && cached.releases.length === 2,
    'getCached did not return the combined result'
  );
  assertEqual(loader.getCached(ARTIST_B), null, 'uncached artist returned a result');
}

async function testConcurrencyCap() {
  const releases = makeReleases('rc', 6);
  const pending = [];
  const stub = makeStubFetch(async (entry) => {
    if (entry.url === `/api/artist/${ARTIST_C}/releases`) {
      return jsonResponse(200, releaseEnvelope(ARTIST_C, releases));
    }
    const releaseId = matchTracksUrl(entry.url);
    assert(releaseId, `unexpected request ${entry.url}`);
    const gate = deferred();
    pending.push({ releaseId, gate, done: false });
    return gate.promise;
  });
  const loader = createArtistCatalogLoader({
    fetchImpl: stub.fetchImpl,
    sleep: makeSleepLog().sleep,
    baseDelayMs: 50,
  });

  const observed = observe(loader.loadCatalog(ARTIST_C));
  await drainTicks(6);
  assertEqual(stub.requests[0].url, `/api/artist/${ARTIST_C}/releases`, 'releases request first');
  assertEqual(stub.requests.length, 1 + 3, 'requests started before cap drain');
  assertEqual(stub.inFlight, 3, 'initial in-flight count');
  assertEqual(stub.peakInFlight, 3, 'initial peak in-flight count');
  assertEqual(pending.length, 3, 'pending tracklist gates');

  let resolved = 0;
  while (resolved < releases.length) {
    const next = pending.find((entry) => !entry.done);
    assert(next, `no pending tracklist request at ${resolved}`);
    next.done = true;
    next.gate.resolve(
      jsonResponse(200, tracksEnvelope(ARTIST_C, next.releaseId, makeTracks(next.releaseId)))
    );
    resolved += 1;
    await drainTicks(4);
    assert(stub.peakInFlight <= 3, `concurrency cap exceeded: ${stub.peakInFlight}`);
  }
  await observed.promise;
  assertEqual(observed.status, 'fulfilled', 'concurrency load status');
  const result = observed.value;
  assertEqual(stub.peakInFlight, 3, 'max simultaneous requests');
  assertEqual(result.complete, true, 'concurrency load complete');
  assertEqual(result.releases.length, 6, 'concurrency releases');
  assertEqual(result.tracklists.loaded, 6, 'concurrency tracklists loaded');
  assertEqual(result.tracklists.total, 6, 'concurrency tracklists total');
  assertEqual(Object.keys(result.tracksByRelease).length, 6, 'concurrency tracks keys');
  assertEqual(stub.requests.length, 1 + 6, 'concurrency total requests');
  assertEqual(stub.requests[1].url.startsWith('/api/release/'), true, 'releases request precedes tracklists');
  assertRequestsSafe(stub.requests, 'concurrency');
  assertNoSecretFields(result, 'concurrency result');
}

async function testRetries() {
  // A) a tracklist failing twice succeeds on attempt 3; delays are
  //    exponential base*2^n + floor(random()*base) with bounded jitter.
  {
    const releases = makeReleases('rd', 1);
    let attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      attempts += 1;
      if (attempts === 1) throw new Error('simulated network failure');
      if (attempts === 2) return jsonResponse(500, { error: 'temporary' });
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const randomValues = [0, 0.5];
    let randomIndex = 0;
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => randomValues[randomIndex++] ?? 0,
      baseDelayMs: 100,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(attempts, 3, 'attempts before success');
    assertEqual(
      stub.requests.filter((entry) => matchTracksUrl(entry.url)).length,
      3,
      'tracklist request attempts'
    );
    assertEqual(result.complete, true, 'retry-then-success complete');
    assertEqual(result.failedReleases.length, 0, 'retry-then-success failedReleases');
    assertEqual(result.tracklists.loaded, 1, 'retry-then-success tracklists.loaded');
    assertEqual(sleepLog.calls.length, 2, 'retry wait count');
    assertEqual(sleepLog.calls[0].ms, 100, 'first backoff delay');
    assertEqual(sleepLog.calls[1].ms, 250, 'second backoff delay');
    assert(
      sleepLog.calls[0].ms >= 100 && sleepLog.calls[0].ms < 200,
      `first delay outside jitter bounds: ${sleepLog.calls[0].ms}`
    );
    assert(
      sleepLog.calls[1].ms >= 200 && sleepLog.calls[1].ms < 300,
      `second delay outside jitter bounds: ${sleepLog.calls[1].ms}`
    );
    assert(sleepLog.calls[1].ms > sleepLog.calls[0].ms, 'backoff delays did not grow');
    assert(
      sleepLog.calls.every((call) => call.signal && typeof call.signal.aborted === 'boolean'),
      'retry wait missing AbortSignal'
    );
    assertEqual(randomIndex, 2, 'random() should be called once per retry delay');
  }

  // B) a request failing three times is recorded failed after exactly 3
  //    attempts (1 initial + 2 retries).
  {
    const releases = makeReleases('re', 1);
    let attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      attempts += 1;
      return jsonResponse(503, { error: 'unavailable' });
    });
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const progress = [];
    const result = await loader.loadCatalog(ARTIST_A, {
      onProgress: (event) => progress.push(event),
    });
    assertEqual(attempts, 3, 'attempts before giving up');
    assertEqual(
      stub.requests.filter((entry) => matchTracksUrl(entry.url)).length,
      3,
      'tracklist request attempts before giving up'
    );
    assertEqual(sleepLog.calls.length, 2, 'waits before giving up');
    assertEqual(sleepLog.calls[0].ms, 10, 'give-up first backoff delay');
    assertEqual(sleepLog.calls[1].ms, 20, 'give-up second backoff delay');
    assertEqual(
      JSON.stringify(result.failedReleases),
      JSON.stringify([releases[0].id]),
      'give-up failedReleases'
    );
    assertEqual(Object.keys(result.tracksByRelease).length, 0, 'give-up tracks merged');
    assertEqual(result.tracklists.loaded, 0, 'give-up tracklists.loaded');
    assertEqual(result.tracklists.total, 1, 'give-up tracklists.total');
    assertEqual(result.tracklistsComplete, false, 'give-up tracklistsComplete');
    assertEqual(result.pagesComplete, true, 'give-up pagesComplete');
    assertEqual(result.complete, false, 'give-up complete');
    assertEqual(
      progress[progress.length - 1].loaded,
      1,
      'progress should reach total after a failed tracklist settles'
    );
  }

  // C) HTTP 429 Retry-After numeric seconds and HTTP-date.
  {
    const releases = makeReleases('rf', 1);
    let releasesAttempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        releasesAttempts += 1;
        if (releasesAttempts === 1) {
          return jsonResponse(429, { error: 'slow down' }, { 'Retry-After': '2' });
        }
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 50,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(result.complete, true, '429 numeric retry result');
    assertEqual(releasesAttempts, 2, '429 numeric attempts');
    assertEqual(sleepLog.calls.length, 1, '429 numeric wait count');
    assert(
      sleepLog.calls[0].ms >= 2000,
      `Retry-After numeric seconds not honoured: ${sleepLog.calls[0].ms}`
    );
  }
  {
    const releases = makeReleases('rg', 1);
    let releasesAttempts = 0;
    const futureDate = new Date(Math.ceil((Date.now() + 10000) / 1000) * 1000).toUTCString();
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        releasesAttempts += 1;
        if (releasesAttempts === 1) {
          return jsonResponse(429, { error: 'slow down' }, { 'retry-after': futureDate });
        }
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 50,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(result.complete, true, '429 date retry result');
    assertEqual(releasesAttempts, 2, '429 date attempts');
    assertEqual(sleepLog.calls.length, 1, '429 date wait count');
    assert(
      sleepLog.calls[0].ms >= 9000,
      `Retry-After HTTP-date not honoured: ${sleepLog.calls[0].ms}`
    );
  }

  // D) retries stop on abort (including while waiting between attempts).
  {
    const releases = makeReleases('rh', 1);
    let trackAttempts = 0;
    let releaseSleep = null;
    const sleepLog = makeSleepLog((ms, signal, entry) => {
      entry.gate = deferred();
      releaseSleep = entry.gate.resolve;
      return entry.gate.promise;
    });
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      trackAttempts += 1;
      return jsonResponse(500, { error: 'fail' });
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 50,
    });
    const observed = observe(loader.loadCatalog(ARTIST_A));
    await drainTicks(6);
    assertEqual(trackAttempts, 1, 'first attempt before retry wait');
    assertEqual(sleepLog.calls.length, 1, 'pending retry wait');
    loader.abort();
    assertEqual(sleepLog.calls[0].signal.aborted, true, 'retry wait signal not aborted');
    await observed.promise;
    assertEqual(observed.status, 'rejected', 'abort during retry status');
    assertEqual(observed.error && observed.error.name, 'AbortError', 'abort during retry error name');
    await drainTicks(4);
    assertEqual(trackAttempts, 1, 'retry issued after abort');
    if (releaseSleep) releaseSleep();
    await drainTicks(2);
    assertEqual(trackAttempts, 1, 'retry issued after pending wait release');
  }
}

async function testAbort() {
  // A) loader.abort() mid-load aborts every in-flight request signal, issues
  //    no further requests and rejects with AbortError.
  {
    const releases = makeReleases('ri', 4);
    const gates = [];
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      const gate = deferred();
      gates.push({ releaseId, gate });
      return gate.promise;
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const observed = observe(loader.loadCatalog(ARTIST_A));
    await drainTicks(6);
    assertEqual(gates.length, 3, 'in-flight tracklist requests before abort');
    const requestCount = stub.requests.length;
    assertEqual(requestCount, 1 + 3, 'requests before abort');
    loader.abort();
    for (const entry of stub.requests) {
      assertEqual(entry.signal.aborted, true, `request signal not aborted: ${entry.url}`);
    }
    await observed.promise;
    assertEqual(observed.status, 'rejected', 'abort status');
    assertEqual(observed.error && observed.error.name, 'AbortError', 'abort error name');
    await drainTicks(6);
    assertEqual(stub.requests.length, requestCount, 'requests issued after abort');
    for (const gate of gates) {
      gate.gate.resolve(jsonResponse(500, { error: 'late' }));
    }
    await drainTicks(4);
    assertEqual(stub.requests.length, requestCount, 'requests issued after late resolution');
  }

  // B) starting loadCatalog() for another artist aborts the first run.
  {
    const releasesA = makeReleases('rj', 4);
    const releasesB = makeReleases('rk', 2);
    const gatesA = [];
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releasesA));
      }
      if (entry.url === `/api/artist/${ARTIST_B}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_B, releasesB));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      if (releaseId.startsWith('rj')) {
        const gate = deferred();
        gatesA.push({ releaseId, gate });
        return gate.promise;
      }
      return jsonResponse(200, tracksEnvelope(ARTIST_B, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const first = observe(loader.loadCatalog(ARTIST_A));
    await drainTicks(6);
    assertEqual(gatesA.length, 3, 'artist A in-flight tracklists before switch');
    const beforeSwitch = stub.requests.length;
    assertEqual(beforeSwitch, 1 + 3, 'artist A requests before switch');
    const second = loader.loadCatalog(ARTIST_B);
    await drainTicks(6);
    await first.promise;
    assertEqual(first.status, 'rejected', 'artist switch first status');
    assertEqual(first.error && first.error.name, 'AbortError', 'artist switch error name');
    const artistARequests = stub.requests.filter(
      (entry) => entry.url.includes(ARTIST_A) || /\/api\/release\/rj\d+\/tracks$/.test(entry.url)
    );
    assertEqual(artistARequests.length, 1 + 3, 'artist A request count after switch');
    for (const entry of artistARequests) {
      assertEqual(entry.signal.aborted, true, `artist A request not aborted: ${entry.url}`);
    }
    const resultB = await second;
    assertEqual(resultB.artistId, ARTIST_B, 'artist B result artistId');
    assertEqual(resultB.complete, true, 'artist B result complete');
    assert(
      resultB.releases.every((release) => release.id.startsWith('rk')),
      'artist B received artist A releases'
    );
    await drainTicks(4);
    assertEqual(stub.requests.length, beforeSwitch + 1 + 2, 'total requests after artist switch');
    const aTracklistRequests = stub.requests.filter((entry) => {
      const releaseId = matchTracksUrl(entry.url);
      return Boolean(releaseId && releaseId.startsWith('rj'));
    });
    assertEqual(aTracklistRequests.length, 3, 'artist A tracklist requested after switch');
    for (const gate of gatesA) {
      gate.gate.resolve(jsonResponse(200, tracksEnvelope(ARTIST_A, gate.releaseId, makeTracks(gate.releaseId))));
    }
    await drainTicks(2);
  }

  // C) opts.signal aborts the run the same way.
  {
    const releases = makeReleases('rl', 3);
    const gates = [];
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      const gate = deferred();
      gates.push({ releaseId, gate });
      return gate.promise;
    });
    const external = new AbortController();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const observed = observe(loader.loadCatalog(ARTIST_A, { signal: external.signal }));
    await drainTicks(6);
    assertEqual(gates.length, 3, 'in-flight requests before opts.signal abort');
    const requestCount = stub.requests.length;
    external.abort();
    await observed.promise;
    assertEqual(observed.status, 'rejected', 'opts.signal abort status');
    assertEqual(observed.error && observed.error.name, 'AbortError', 'opts.signal error name');
    for (const entry of stub.requests) {
      assertEqual(entry.signal.aborted, true, `request signal not aborted by opts.signal: ${entry.url}`);
    }
    await drainTicks(4);
    assertEqual(stub.requests.length, requestCount, 'requests issued after opts.signal abort');
    for (const gate of gates) {
      gate.gate.resolve(jsonResponse(200, tracksEnvelope(ARTIST_A, gate.releaseId, makeTracks(gate.releaseId))));
    }
    await drainTicks(2);
  }

  // D) an already-aborted opts.signal rejects with zero requests.
  {
    const controller = new AbortController();
    controller.abort();
    const stub = makeStubFetch(async () => {
      throw new Error('fetch should not run for an aborted signal');
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const observed = observe(loader.loadCatalog(ARTIST_A, { signal: controller.signal }));
    await observed.promise;
    assertEqual(observed.status, 'rejected', 'pre-aborted signal status');
    assertEqual(observed.error && observed.error.name, 'AbortError', 'pre-aborted signal error name');
    assertEqual(stub.requests.length, 0, 'pre-aborted signal requests');
  }

  // E) the default retry wait (one-shot timer) stops immediately on abort.
  {
    const releases = makeReleases('rm', 1);
    let attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      attempts += 1;
      return jsonResponse(500, { error: 'fail' });
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      baseDelayMs: 5000,
      random: () => 0,
    });
    const observed = observe(loader.loadCatalog(ARTIST_A));
    await drainTicks(6);
    assertEqual(attempts, 1, 'attempt before default retry wait');
    const startedAt = Date.now();
    loader.abort();
    await observed.promise;
    const elapsed = Date.now() - startedAt;
    assertEqual(observed.status, 'rejected', 'default wait abort status');
    assertEqual(observed.error && observed.error.name, 'AbortError', 'default wait abort error name');
    assert(elapsed < 1000, `default retry wait did not stop on abort (${elapsed} ms)`);
    await drainTicks(4);
    assertEqual(attempts, 1, 'default retry wait issued a retry after abort');
  }
}

async function testArtistIdVerification() {
  // A) mismatched artistId on the release list is retried, then recorded as a
  //    failed page; its releases are never merged and no tracklist is fetched.
  {
    const wrongReleases = makeReleases('wrong', 2);
    let attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      assertEqual(entry.url, `/api/artist/${ARTIST_A}/releases`, 'mismatched releases request URL');
      attempts += 1;
      return jsonResponse(200, releaseEnvelope(ARTIST_B, wrongReleases));
    });
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(attempts, 3, 'mismatched releases attempts');
    assertEqual(stub.requests.length, 3, 'mismatched releases produced extra requests');
    assertEqual(result.releases.length, 0, 'mismatched releases were merged');
    assert(result.failedPages.length > 0, 'mismatched releases did not record failedPages');
    assertEqual(result.pages.loaded, 0, 'mismatched releases pages.loaded');
    assertEqual(result.pagesComplete, false, 'mismatched releases pagesComplete');
    assertEqual(result.complete, false, 'mismatched releases complete');
    assertEqual(result.failedReleases.length, 0, 'mismatched releases failedReleases');
    assertEqual(result.tracklists.loaded, 0, 'mismatched releases tracklists.loaded');
    assertEqual(result.tracklistsComplete, true, 'mismatched releases zero-tracklist completeness');
    assertEqual(sleepLog.calls.length, 2, 'mismatched releases retry waits');
    assert(!JSON.stringify(result).includes('wrong1'), 'mismatched release data leaked into result');
  }

  // B) mismatched artistId on a tracklist is retried, recorded failed, and its
  //    tracks are never merged while its sibling still loads.
  {
    const releases = makeReleases('rn', 2);
    const wrongTracks = makeTracks('rn1');
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      if (releaseId === 'rn1') {
        return jsonResponse(200, tracksEnvelope(ARTIST_B, releaseId, wrongTracks));
      }
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const sleepLog = makeSleepLog();
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: sleepLog.sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    const rn1Requests = stub.requests.filter((entry) => entry.url === '/api/release/rn1/tracks');
    assertEqual(rn1Requests.length, 3, 'mismatched tracklist attempts');
    assertEqual(result.failedPages.length, 0, 'mismatched tracklist failedPages');
    assertEqual(result.pagesComplete, true, 'mismatched tracklist pagesComplete');
    assertEqual(JSON.stringify(result.failedReleases), JSON.stringify(['rn1']), 'mismatched tracklist failedReleases');
    assertEqual(
      Object.prototype.hasOwnProperty.call(result.tracksByRelease, 'rn1'),
      false,
      'mismatched tracklist was merged'
    );
    assert(
      Object.prototype.hasOwnProperty.call(result.tracksByRelease, 'rn2'),
      'valid sibling tracklist missing'
    );
    assert(!JSON.stringify(result).includes('rn1_a'), 'mismatched track data leaked into result');
    assertEqual(result.tracklists.loaded, 1, 'mismatched tracklist loaded count');
    assertEqual(result.tracklists.total, 2, 'mismatched tracklist total count');
    assertEqual(result.tracklistsComplete, false, 'mismatched tracklist tracklistsComplete');
    assertEqual(result.complete, false, 'mismatched tracklist complete');
    assertEqual(sleepLog.calls.length, 2, 'mismatched tracklist retry waits');
  }

  // C) malformed release-list body (missing arrays) is rejected like a failed
  //    request.
  {
    let attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      assertEqual(entry.url, `/api/artist/${ARTIST_A}/releases`, 'malformed request URL');
      attempts += 1;
      return jsonResponse(200, {
        artistId: ARTIST_A,
        releases: 'not-an-array',
        failedPages: [],
        complete: true,
      });
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(attempts, 3, 'malformed releases attempts');
    assertEqual(result.releases.length, 0, 'malformed releases merged');
    assert(result.failedPages.length > 0, 'malformed releases not recorded as failed pages');
    assertEqual(result.complete, false, 'malformed releases complete');
  }
}

async function testSeparateTracking() {
  // A) one failed tracklist: failedReleases only, failedPages stays empty.
  {
    const releases = makeReleases('rp', 3);
    let rp2Attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      const releaseId = matchTracksUrl(entry.url);
      if (releaseId === 'rp2') {
        rp2Attempts += 1;
        return jsonResponse(500, { error: 'tracklist broken' });
      }
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(rp2Attempts, 3, 'failed tracklist attempts');
    assertEqual(result.failedPages.length, 0, 'failed tracklist should not add failedPages');
    assertEqual(result.pagesComplete, true, 'failed tracklist pagesComplete');
    assertEqual(JSON.stringify(result.failedReleases), JSON.stringify(['rp2']), 'failedReleases');
    assertEqual(result.tracklists.loaded, 2, 'failed tracklist loaded count');
    assertEqual(result.tracklists.total, 3, 'failed tracklist total count');
    assertEqual(result.tracklistsComplete, false, 'failed tracklist tracklistsComplete');
    assertEqual(result.complete, false, 'failed tracklist complete');
    assertEqual(
      JSON.stringify(Object.keys(result.tracksByRelease).sort()),
      JSON.stringify(['rp1', 'rp3']),
      'failed tracklist tracksByRelease keys'
    );
    assertNoSecretFields(result, 'separate tracking result');
  }

  // B) failedPages from the envelope: pagesComplete false and complete false
  //    even when every tracklist loads.
  {
    const releases = makeReleases('rq', 2);
    const failedPage = {
      shelf: 'Albums',
      page: 2,
      kind: 'continuation',
      continuation: 'probe-cont',
    };
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        return jsonResponse(
          200,
          releaseEnvelope(ARTIST_A, releases, {
            failedPages: [failedPage],
            complete: false,
            pages: { loaded: 2, total: 3 },
          })
        );
      }
      const releaseId = matchTracksUrl(entry.url);
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(result.failedPages.length, 1, 'envelope failedPages count');
    assertEqual(result.failedPages[0].shelf, 'Albums', 'envelope failedPages shelf');
    assertEqual(result.failedPages[0].continuation, 'probe-cont', 'envelope failedPages identity');
    assertEqual(result.pages.loaded, 2, 'envelope pages.loaded');
    assertEqual(result.pages.total, 3, 'envelope pages.total');
    assertEqual(result.pagesComplete, false, 'envelope failedPages did not clear pagesComplete');
    assertEqual(result.tracklists.loaded, 2, 'envelope tracklists loaded');
    assertEqual(result.tracklistsComplete, true, 'envelope tracklistsComplete');
    assertEqual(result.complete, false, 'complete ignored failed pages');
  }

  // C) zero releases: tracklistsComplete is true, complete requires pages.
  {
    const stub = makeStubFetch(async (entry) => {
      assertEqual(entry.url, `/api/artist/${ARTIST_A}/releases`, 'zero-release request URL');
      return jsonResponse(200, releaseEnvelope(ARTIST_A, []));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
    });
    const result = await loader.loadCatalog(ARTIST_A);
    assertEqual(result.releases.length, 0, 'zero releases');
    assertEqual(result.pagesComplete, true, 'zero-release pagesComplete');
    assertEqual(result.tracklistsComplete, true, 'zero-release tracklistsComplete');
    assertEqual(result.complete, true, 'zero-release complete');
    assertEqual(result.tracklists.loaded, 0, 'zero-release tracklists.loaded');
    assertEqual(result.tracklists.total, 0, 'zero-release tracklists.total');
    assertEqual(stub.requests.length, 1, 'zero-release request count');
  }
}

async function testRetryOnlyFailed() {
  // A) both pages and one tracklist failed: retryFailed requests
  //    releases?retry=failed once and only the failed tracklist, then merges.
  {
    const releases = makeReleases('rr', 3);
    const failedPage = {
      shelf: 'Singles & EPs',
      page: 2,
      kind: 'browse',
      browseId: 'MPAD_probeSingles',
    };
    let phase = 'initial';
    let rr2Attempts = 0;
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        assertEqual(phase, 'initial', 'initial releases request phase');
        return jsonResponse(
          200,
          releaseEnvelope(ARTIST_A, releases, {
            failedPages: [failedPage],
            complete: false,
            pages: { loaded: 2, total: 3 },
          })
        );
      }
      if (entry.url === `/api/artist/${ARTIST_A}/releases?retry=failed`) {
        assertEqual(phase, 'retry', 'retry=failed request phase');
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases, { pages: { loaded: 3, total: 3 } }));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      if (releaseId === 'rr2') {
        rr2Attempts += 1;
        if (phase === 'initial') return jsonResponse(500, { error: 'initial tracklist failure' });
        return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
      }
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const staleEvents = [];
    const first = await loader.loadCatalog(ARTIST_A, {
      onStale: (stale) => staleEvents.push(stale),
    });
    assertEqual(staleEvents.length, 0, 'onStale called on a cold load');
    assertEqual(first.failedPages.length, 1, 'initial failedPages');
    assertEqual(JSON.stringify(first.failedReleases), JSON.stringify(['rr2']), 'initial failedReleases');
    assertEqual(first.pagesComplete, false, 'initial pagesComplete');
    assertEqual(first.complete, false, 'initial complete');
    assert(Boolean(first.tracksByRelease.rr1), 'initial missing rr1 tracks');
    assert(Boolean(first.tracksByRelease.rr3), 'initial missing rr3 tracks');
    assertEqual(Boolean(first.tracksByRelease.rr2), false, 'initial merged rr2 tracks');

    const beforeRetry = stub.requests.length;
    phase = 'retry';
    const retried = await loader.loadCatalog(ARTIST_A, {
      retryFailed: true,
      onStale: (stale) => staleEvents.push(stale),
    });
    assertEqual(staleEvents.length, 1, 'onStale not called on cached retry');
    assertEqual(staleEvents[0].releases.length, 3, 'stale result releases');
    assertEqual(JSON.stringify(staleEvents[0].failedReleases), JSON.stringify(['rr2']), 'stale result failedReleases');
    const retryRequests = stub.requests.slice(beforeRetry).map((entry) => entry.url);
    const expectedRetry = [`/api/artist/${ARTIST_A}/releases?retry=failed`, '/api/release/rr2/tracks'];
    assertEqual(
      JSON.stringify(retryRequests.slice().sort()),
      JSON.stringify(expectedRetry.slice().sort()),
      'retryFailed request set'
    );
    assertEqual(rr2Attempts, 4, 'rr2 attempts across initial and retry');
    assertEqual(retried.complete, true, 'merged retry complete');
    assertEqual(retried.pagesComplete, true, 'merged retry pagesComplete');
    assertEqual(retried.tracklistsComplete, true, 'merged retry tracklistsComplete');
    assertEqual(retried.failedPages.length, 0, 'merged retry failedPages');
    assertEqual(retried.failedReleases.length, 0, 'merged retry failedReleases');
    assertEqual(retried.pages.loaded, 3, 'merged retry pages.loaded');
    assertEqual(retried.pages.total, 3, 'merged retry pages.total');
    assertEqual(retried.tracklists.loaded, 3, 'merged retry tracklists.loaded');
    assertEqual(retried.tracklists.total, 3, 'merged retry tracklists.total');
    assertEqual(retried.fromCache, false, 'merged retry fromCache');
    for (const release of releases) {
      assertEqual(
        JSON.stringify(retried.tracksByRelease[release.id]),
        JSON.stringify(makeTracks(release.id)),
        `merged retry tracks for ${release.id}`
      );
    }
    assertRequestsSafe(stub.requests, 'retryFailed both');
  }

  // B) pages loaded, one tracklist failed: retryFailed must not touch the
  //    releases route and refetches only the failed tracklist.
  {
    const releases = makeReleases('rs', 2);
    let phase = 'initial';
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        assertEqual(phase, 'initial', 'releases endpoint requested during tracklist-only retryFailed');
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
      }
      assertEqual(entry.url.startsWith('/api/artist/'), false, 'unexpected artist route during retryFailed');
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      if (releaseId === 'rs2' && phase === 'initial') {
        return jsonResponse(500, { error: 'initial tracklist failure' });
      }
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const first = await loader.loadCatalog(ARTIST_A);
    assertEqual(first.pagesComplete, true, 'tracklist-only initial pagesComplete');
    assertEqual(JSON.stringify(first.failedReleases), JSON.stringify(['rs2']), 'tracklist-only initial failedReleases');
    const beforeRetry = stub.requests.length;
    phase = 'retry';
    const retried = await loader.loadCatalog(ARTIST_A, { retryFailed: true });
    const retryRequests = stub.requests.slice(beforeRetry).map((entry) => entry.url);
    assertEqual(
      JSON.stringify(retryRequests),
      JSON.stringify(['/api/release/rs2/tracks']),
      'tracklist-only retryFailed request set'
    );
    assertEqual(retried.complete, true, 'tracklist-only retry complete');
    assertEqual(retried.failedReleases.length, 0, 'tracklist-only retry failedReleases');
    assert(Boolean(retried.tracksByRelease.rs1), 'tracklist-only retry lost rs1 tracks');
    assert(Boolean(retried.tracksByRelease.rs2), 'tracklist-only retry missing rs2 tracks');
  }

  // C) pages failed, all tracklists loaded: retryFailed refetches only
  //    releases?retry=failed and completes without tracklist requests.
  {
    const releases = makeReleases('rt', 2);
    const failedPage = {
      shelf: 'Albums',
      page: 2,
      kind: 'browse',
      browseId: 'MPAD_probeAlbums',
    };
    let phase = 'initial';
    const stub = makeStubFetch(async (entry) => {
      if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
        assertEqual(phase, 'initial', 'initial releases phase');
        return jsonResponse(
          200,
          releaseEnvelope(ARTIST_A, releases, {
            failedPages: [failedPage],
            complete: false,
            pages: { loaded: 1, total: 2 },
          })
        );
      }
      if (entry.url === `/api/artist/${ARTIST_A}/releases?retry=failed`) {
        assertEqual(phase, 'retry', 'pages-only retry phase');
        return jsonResponse(200, releaseEnvelope(ARTIST_A, releases, { pages: { loaded: 2, total: 2 } }));
      }
      const releaseId = matchTracksUrl(entry.url);
      assert(releaseId, `unexpected request ${entry.url}`);
      return jsonResponse(200, tracksEnvelope(ARTIST_A, releaseId, makeTracks(releaseId)));
    });
    const loader = createArtistCatalogLoader({
      fetchImpl: stub.fetchImpl,
      sleep: makeSleepLog().sleep,
      random: () => 0,
      baseDelayMs: 10,
    });
    const first = await loader.loadCatalog(ARTIST_A);
    assertEqual(first.tracklistsComplete, true, 'pages-only initial tracklistsComplete');
    assertEqual(first.pagesComplete, false, 'pages-only initial pagesComplete');
    const beforeRetry = stub.requests.length;
    phase = 'retry';
    const retried = await loader.loadCatalog(ARTIST_A, { retryFailed: true });
    const retryRequests = stub.requests.slice(beforeRetry).map((entry) => entry.url);
    assertEqual(
      JSON.stringify(retryRequests),
      JSON.stringify([`/api/artist/${ARTIST_A}/releases?retry=failed`]),
      'pages-only retryFailed request set'
    );
    assertEqual(retried.complete, true, 'pages-only retry complete');
    assertEqual(retried.pagesComplete, true, 'pages-only retry pagesComplete');
    assertEqual(retried.tracklists.loaded, 2, 'pages-only retry tracklists.loaded');
  }
}

async function testProgressChunks() {
  const releases = makeReleases('ru', 2);
  const gates = new Map();
  const stub = makeStubFetch(async (entry) => {
    if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
      return jsonResponse(200, releaseEnvelope(ARTIST_A, releases));
    }
    const releaseId = matchTracksUrl(entry.url);
    assert(releaseId, `unexpected request ${entry.url}`);
    const gate = deferred();
    gates.set(releaseId, gate);
    return gate.promise;
  });
  const progress = [];
  const chunks = [];
  const loader = createArtistCatalogLoader({
    fetchImpl: stub.fetchImpl,
    sleep: makeSleepLog().sleep,
  });
  const observed = observe(
    loader.loadCatalog(ARTIST_A, {
      onProgress: (event) => progress.push(event),
      onChunk: (chunk) => chunks.push(chunk),
    })
  );
  await drainTicks(6);
  assertEqual(progress.length, 1, 'initial progress count');
  assertEqual(progress[0].loaded, 0, 'initial progress loaded');
  assertEqual(progress[0].total, 2, 'initial progress total');
  assertEqual(progress[0].stage, 'tracks', 'initial progress stage');
  assertEqual(chunks.length, 0, 'chunk fired before any tracklist settled');
  assertEqual(gates.size, 2, 'pending tracklist gates');
  assertEqual(observed.settled, false, 'load settled before tracklists');

  gates.get(releases[0].id).resolve(
    jsonResponse(200, tracksEnvelope(ARTIST_A, releases[0].id, makeTracks(releases[0].id)))
  );
  await drainTicks(4);
  assertEqual(chunks.length, 1, 'first chunk was not incremental');
  assertEqual(Object.keys(chunks[0]).sort().join(','), 'release,releaseId,tracks', 'chunk keys');
  assertEqual(chunks[0].releaseId, releases[0].id, 'first chunk releaseId');
  assertEqual(chunks[0].release.id, releases[0].id, 'first chunk release');
  assertEqual(
    JSON.stringify(chunks[0].tracks),
    JSON.stringify(makeTracks(releases[0].id)),
    'first chunk tracks'
  );
  assertEqual(progress.length, 2, 'progress after first tracklist');
  assertEqual(progress[1].loaded, 1, 'progress after first tracklist loaded');
  assertEqual(progress[1].total, 2, 'progress after first tracklist total');
  assertEqual(progress[1].releaseId, releases[0].id, 'progress after first tracklist releaseId');
  assertEqual(observed.settled, false, 'load settled while second tracklist pending');
  assertEqual(chunks.length, 1, 'second chunk fired before its request settled');

  gates.get(releases[1].id).resolve(
    jsonResponse(200, tracksEnvelope(ARTIST_A, releases[1].id, makeTracks(releases[1].id)))
  );
  await drainTicks(4);
  await observed.promise;
  assertEqual(observed.status, 'fulfilled', 'progress load status');
  assertEqual(observed.value.complete, true, 'progress load complete');
  assertEqual(chunks.length, 2, 'final chunk count');
  assertEqual(chunks[1].releaseId, releases[1].id, 'second chunk releaseId');
  assertEqual(
    progress.map((event) => event.loaded).join(','),
    '0,1,2',
    'progress loaded sequence'
  );
  assert(
    progress.every((event) => event.total === 2 && event.stage === 'tracks'),
    'progress total/stage wrong'
  );
  assertEqual(progress[2].releaseId, releases[1].id, 'final progress releaseId');
}

async function testCacheStaleRefresh() {
  const releasesV1 = makeReleases('rv', 1);
  const releasesV2 = makeReleases('rv', 2);
  const releasesB = makeReleases('rw', 1);
  let version = 1;
  let refreshGate = null;
  let refreshGateStarted = false;
  const stub = makeStubFetch(async (entry) => {
    if (entry.url === `/api/artist/${ARTIST_A}/releases`) {
      if (version === 2) {
        const gate = deferred();
        refreshGate = gate;
        refreshGateStarted = true;
        const releases = releasesV2;
        return gate.promise.then(() => jsonResponse(200, releaseEnvelope(ARTIST_A, releases)));
      }
      return jsonResponse(200, releaseEnvelope(ARTIST_A, releasesV1));
    }
    if (entry.url === `/api/artist/${ARTIST_B}/releases`) {
      return jsonResponse(200, releaseEnvelope(ARTIST_B, releasesB));
    }
    const releaseId = matchTracksUrl(entry.url);
    assert(releaseId, `unexpected request ${entry.url}`);
    const owner = releaseId.startsWith('rw') ? ARTIST_B : ARTIST_A;
    return jsonResponse(200, tracksEnvelope(owner, releaseId, makeTracks(releaseId)));
  });
  const loader = createArtistCatalogLoader({
    fetchImpl: stub.fetchImpl,
    sleep: makeSleepLog().sleep,
  });

  const first = await loader.loadCatalog(ARTIST_A);
  assertEqual(first.fromCache, false, 'first load fromCache');
  assertEqual(first.releases.length, 1, 'first load releases');
  assertEqual(first.complete, true, 'first load complete');
  const cached = loader.getCached(ARTIST_A);
  assert(cached && cached.fromCache === true && cached.releases.length === 1, 'getCached result');
  assertEqual(loader.getCached('UCunknownArtist000000'), null, 'getCached unknown artist');
  cached.releases.push({ id: 'mutated' });
  assertEqual(loader.getCached(ARTIST_A).releases.length, 1, 'getCached exposed cache internals');

  version = 2;
  const staleEvents = [];
  const beforeRefresh = stub.requests.length;
  const observed = observe(
    loader.loadCatalog(ARTIST_A, {
      onStale: (stale) => {
        staleEvents.push({ stale, requestCount: stub.requests.length });
      },
    })
  );
  assertEqual(staleEvents.length, 1, 'onStale was not called synchronously');
  assertEqual(staleEvents[0].requestCount, beforeRefresh, 'network started before onStale');
  assertEqual(staleEvents[0].stale.fromCache, true, 'stale result fromCache');
  assertEqual(staleEvents[0].stale.releases.length, 1, 'stale result releases');
  assertEqual(staleEvents[0].stale.releases[0].id, 'rv1', 'stale result release id');
  assertEqual(observed.settled, false, 'refresh resolved before deferred response');
  await drainTicks(6);
  assert(refreshGateStarted && refreshGate, 'refresh never requested the release list');
  refreshGate.resolve();
  await drainTicks(6);
  await observed.promise;
  assertEqual(observed.status, 'fulfilled', 'refresh status');
  const refreshed = observed.value;
  assertEqual(refreshed.fromCache, false, 'refreshed fromCache');
  assertEqual(refreshed.releases.length, 2, 'refreshed releases');
  assertEqual(refreshed.complete, true, 'refreshed complete');
  const entryAfterRefresh = loader.getCached(ARTIST_A);
  assert(entryAfterRefresh && entryAfterRefresh.releases.length === 2, 'cache not replaced by refresh');

  const afterRefresh = stub.requests.length;
  const cacheOnly = await loader.loadCatalog(ARTIST_A, { refresh: false });
  assertEqual(cacheOnly.fromCache, true, 'refresh:false fromCache');
  assertEqual(cacheOnly.releases.length, 2, 'refresh:false releases');
  assertEqual(cacheOnly.complete, true, 'refresh:false complete');
  assertEqual(stub.requests.length, afterRefresh, 'refresh:false made network requests');

  const staleForB = [];
  const beforeB = stub.requests.length;
  const resultB = await loader.loadCatalog(ARTIST_B, {
    onStale: (stale) => staleForB.push(stale),
  });
  assertEqual(staleForB.length, 0, 'onStale fired for another artist id');
  assertEqual(resultB.artistId, ARTIST_B, 'artist B artistId');
  assertEqual(resultB.fromCache, false, 'artist B fromCache');
  assertEqual(resultB.complete, true, 'artist B complete');
  assert(
    resultB.releases.every((release) => release.id.startsWith('rw')),
    'artist B cross-served artist A releases'
  );
  assertEqual(loader.getCached(ARTIST_A).artistId, ARTIST_A, 'artist B load clobbered artist A cache');
  assertEqual(loader.getCached(ARTIST_B).artistId, ARTIST_B, 'artist B cache missing');
  const bRequests = stub.requests.slice(beforeB).map((entry) => entry.url);
  assert(
    bRequests.every((url) => url.includes(ARTIST_B) || url.includes('/rw')),
    `artist B load requested non-B routes: ${JSON.stringify(bRequests)}`
  );
  assertEqual(stub.requests.length, beforeB + 1 + releasesB.length, 'artist B request count');

  loader.clearCache(ARTIST_A);
  assertEqual(loader.getCached(ARTIST_A), null, 'clearCache(artistId) left artist A cached');
  assert(loader.getCached(ARTIST_B) !== null, 'clearCache(artistId) dropped artist B');
  loader.clearCache();
  assertEqual(loader.getCached(ARTIST_B), null, 'clearCache() left artist B cached');
  assertEqual(stub.requests.length, beforeB + 1 + releasesB.length, 'cache access made network requests');
}

function testStaticSource(source) {
  assert(typeof source === 'string' && source.length > 0, 'artist-catalog.js source missing');
  const forbidden = [
    'setInterval',
    'localStorage',
    'sessionStorage',
    'document.cookie',
    'inner' + 'HTML',
  ];
  for (const text of forbidden) {
    assert(!source.includes(text), `artist-catalog.js source contains forbidden text: ${text}`);
  }
  assert(!/^\s*import\s/m.test(source), 'artist-catalog.js must not contain import statements');
  assert(!/\bfrom\s+['"]/.test(source), 'artist-catalog.js must not contain from-imports');
  assert(!/\brequire\s*\(/.test(source), 'artist-catalog.js must not use require()');
  assert(
    /export\s+function\s+createArtistCatalogLoader\s*\(/.test(source),
    'createArtistCatalogLoader export missing'
  );
}

function installRuntimeGuards() {
  const originalSetInterval = global.setInterval;
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const counters = { timers: 0, localStorage: 0, sessionStorage: 0 };

  global.setInterval = () => {
    counters.timers += 1;
    return 0;
  };

  function storageGuard(counterKey) {
    return {
      configurable: true,
      enumerable: false,
      get() {
        counters[counterKey] += 1;
        return undefined;
      },
    };
  }

  Object.defineProperty(globalThis, 'localStorage', storageGuard('localStorage'));
  Object.defineProperty(globalThis, 'sessionStorage', storageGuard('sessionStorage'));

  function restoreStorage(name, descriptor) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }

  return {
    counters,
    restore() {
      global.setInterval = originalSetInterval;
      restoreStorage('localStorage', originalLocalStorage);
      restoreStorage('sessionStorage', originalSessionStorage);
    },
  };
}

async function main() {
  const moduleSource = fs.readFileSync(MODULE_PATH, 'utf8');
  testStaticSource(moduleSource);
  const guards = installRuntimeGuards();
  try {
    const loaded = await import(pathToFileURL(MODULE_PATH).href);
    createArtistCatalogLoader = loaded.createArtistCatalogLoader;
    assertEqual(typeof createArtistCatalogLoader, 'function', 'createArtistCatalogLoader export type');

    await testInitialAndShape();
    console.log('initial load: request order, relative /api URLs, AbortSignal, shape, progress, chunks');
    await testConcurrencyCap();
    console.log('concurrency: peak 3 in flight, all 6 releases load');
    await testRetries();
    console.log('retries: 3 attempts, exponential jitter bounds, Retry-After numeric/date, abort stops retry');
    await testAbort();
    console.log('abort: loader.abort, artist switch, opts.signal, default wait cancellation');
    await testArtistIdVerification();
    console.log('verification: artistId mismatch and malformed arrays rejected, never merged');
    await testSeparateTracking();
    console.log('tracking: failedPages and failedReleases separate; complete requires both');
    await testRetryOnlyFailed();
    console.log('retryFailed: only failed pages/tracklists refetched, merged to complete');
    await testProgressChunks();
    console.log('progress/chunks: 0/total increments and incremental chunk delivery');
    await testCacheStaleRefresh();
    console.log('cache: onStale before refresh, refresh replaces entry, refresh:false cached, no cross-serve');

    for (const stub of allStubs) {
      assertRequestsSafe(stub.requests, 'final request scan');
    }
    await drainTicks(6);
    assertEqual(
      unhandledRejections.length,
      0,
      `unhandled rejection(s): ${unhandledRejections
        .map((reason) => (reason && reason.message) || String(reason))
        .join('; ')}`
    );
    assertEqual(
      guards.counters.timers,
      0,
      `catalog loader scheduled ${guards.counters.timers} interval timer(s)`
    );
    assertEqual(
      guards.counters.localStorage,
      0,
      `catalog loader accessed web storage ${guards.counters.localStorage} time(s)`
    );
    assertEqual(
      guards.counters.sessionStorage,
      0,
      `catalog loader accessed session storage ${guards.counters.sessionStorage} time(s)`
    );
    console.log('safety: 0 interval timers, 0 storage accesses, 0 unhandled rejections, clean requests/results');
    console.log('artist catalog loader probe: all checks passed');
  } finally {
    guards.restore();
  }
}

main().catch((error) => {
  console.error('artist catalog loader probe failed:', error.stack || error.message);
  process.exitCode = 1;
});





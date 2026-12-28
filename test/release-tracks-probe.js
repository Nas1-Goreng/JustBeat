'use strict';

// Release tracks probe. Runs the real exported music.releaseTracks() and the
// real Express GET /api/release/:id/tracks route against a canned YouTube Music
// client whose music.getAlbum returns a release header and track rows:
//  - the envelope is exactly { artistId, releaseId, title, tracks }, with
//    artistId/title from the header and every mapped track carrying
//    album: { id, name: <title> } plus the normal mapped track fields (FR-035);
//  - only one music.getAlbum call runs per uncached fetch: no duration
//    enrichment and no other client call is made;
//  - a repeat request within 30 minutes is served from cache, and
//    clearBrowseCaches() forces the next request to refetch (FR-037);
//  - no polling timers, web storage accesses, external fetches, secret-like
//    fields or leaked credential values are observed (FR-023, FR-024).
// Run from desktop-app/: node test/release-tracks-probe.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const RELEASE_ID = 'MPREb_probeRelease';
const ARTIST_ID = 'UCreleaseProbe000000000';
const ALBUM_TITLE = 'Release Probe Album';
const ARTIST_NAME = 'Release Probe Artist';

const ROWS = [
  {
    item_type: 'song',
    video_id: 'probeSong01',
    title: 'Release Probe One',
    duration: '3:21',
    artists: [{ name: ARTIST_NAME, channel_id: ARTIST_ID }],
  },
  {
    item_type: 'song',
    video_id: 'probeSong02',
    title: 'Release Probe Two',
    duration: '4:02',
    artists: [{ name: ARTIST_NAME, channel_id: ARTIST_ID }],
  },
  {
    item_type: 'song',
    video_id: 'probeSong03',
    title: 'Release Probe Three',
    artists: [{ name: ARTIST_NAME, channel_id: ARTIST_ID }],
  },
];

const headerArtistText = {
  toString: () => ARTIST_NAME,
  endpoint: { payload: { browseId: ARTIST_ID } },
};

const albumData = {
  header: {
    title: ALBUM_TITLE,
    strapline_text_one: headerArtistText,
  },
  contents: ROWS,
};

const state = {
  getAlbumCalls: [],
  otherCalls: [],
};

function unexpectedCall(name) {
  return (...args) => {
    state.otherCalls.push(name);
    throw new Error(`unexpected client call: ${name} (${args.length} args)`);
  };
}

const musicClient = new Proxy(
  {
    getAlbum: async (id) => {
      state.getAlbumCalls.push(id);
      if (id !== RELEASE_ID) throw new Error(`unexpected release id: ${id}`);
      return albumData;
    },
  },
  {
    get(target, prop) {
      if (prop === 'getAlbum') return target.getAlbum;
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unexpectedCall(`music.${String(prop)}`);
    },
  }
);

const cannedClient = new Proxy(
  { music: musicClient },
  {
    get(_target, prop) {
      if (prop === 'music') return musicClient;
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unexpectedCall(String(prop));
    },
  }
);

music.createClient = async () => cannedClient;

// External network access is a failure: the release route must not fetch
// anything beyond the local probe server.
const realFetch = global.fetch;
let externalFetchCalls = 0;
global.fetch = async (url, options) => {
  const target = String(url);
  if (!target.startsWith('http://127.0.0.1:') && !target.startsWith('http://localhost:')) {
    externalFetchCalls += 1;
    throw new Error('external network disabled in probe');
  }
  return realFetch(url, options);
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// SC-007-style runtime guards: counting stubs replace the timer and web-storage
// globals while the probe runs; the originals are restored afterwards.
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

const SECRET_KEY = /(cookie|visitorData|dataSyncId|authorization|password|secret|token|api[_-]?key|userAgent)/i;

// FR-024: no release response may carry a secret-like field or set-cookie text.
function assertNoSecretFields(value, label, seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    assert(!SECRET_KEY.test(key), `${label}: secret-like field exposed: ${key}`);
    assertNoSecretFields(value[key], `${label}.${key}`, seen);
  }
  assert(!/set-cookie/i.test(JSON.stringify(value)), `${label}: response exposes a set-cookie header`);
}

const SECRET_VALUES = [
  'release-probe-sapisid',
  'release-probe-sid',
  'release-probe-hsid',
  'release-probe-ssid',
  'release-probe-apisid',
  'release-probe-visitor',
  'release-probe-page',
  'release-probe-user',
  'JustBeatReleaseProbe/1.0',
  'release-probe@example.com',
];

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const secret of SECRET_VALUES) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
}

const session = {
  cookie:
    'SAPISID=release-probe-sapisid; SID=release-probe-sid; HSID=release-probe-hsid; ' +
    'SSID=release-probe-ssid; APISID=release-probe-apisid',
  visitorData: 'release-probe-visitor',
  dataSyncId: 'release-probe-page||release-probe-user',
  userAgent: 'Mozilla/5.0 JustBeatReleaseProbe/1.0',
  accountName: 'Release Probe',
  accountEmail: 'release-probe@example.com',
  accountChannelHandle: '@release-probe',
  savedAt: Date.now(),
};

function makeSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptString: (text) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    decryptString: (buffer) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
      decipher.setAuthTag(buffer.subarray(0, 28));
      return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

const ENVELOPE_KEYS = 'artistId,releaseId,title,tracks';
const TRACK_KEYS = 'album,artist,artists,duration,explicit,id,thumb,title,type';

function assertEnvelope(data, label) {
  assert(data && typeof data === 'object', `${label}: envelope missing`);
  assert(
    Object.keys(data).sort().join(',') === ENVELOPE_KEYS,
    `${label}: envelope keys changed: ${Object.keys(data).join(',')}`
  );
  assert(data.artistId === ARTIST_ID, `${label}: artistId not from header (${data.artistId})`);
  assert(data.releaseId === RELEASE_ID, `${label}: releaseId wrong (${data.releaseId})`);
  assert(data.title === ALBUM_TITLE, `${label}: title not from header (${data.title})`);
  assert(Array.isArray(data.tracks), `${label}: tracks is not an array`);
  assert(
    data.tracks.length === ROWS.length,
    `${label}: expected ${ROWS.length} tracks, got ${data.tracks.length}`
  );
  data.tracks.forEach((track, index) => {
    const row = ROWS[index];
    const where = `${label} track ${index}`;
    assert(
      Object.keys(track).sort().join(',') === TRACK_KEYS,
      `${where}: track keys changed: ${Object.keys(track).join(',')}`
    );
    assert(track.id === row.video_id, `${where}: id wrong (${track.id})`);
    assert(track.title === row.title, `${where}: title wrong (${track.title})`);
    assert(track.type === 'song', `${where}: type wrong (${track.type})`);
    assert(track.artist === ARTIST_NAME, `${where}: artist wrong (${track.artist})`);
    assert(
      Array.isArray(track.artists) &&
        track.artists.length === 1 &&
        track.artists[0].name === ARTIST_NAME &&
        track.artists[0].id === ARTIST_ID,
      `${where}: artists wrong (${JSON.stringify(track.artists)})`
    );
    assert(
      track.album && track.album.id === RELEASE_ID && track.album.name === ALBUM_TITLE,
      `${where}: album name/id fallback wrong (${JSON.stringify(track.album)})`
    );
    assert(typeof track.duration === 'number', `${where}: duration wrong (${track.duration})`);
    assert(
      typeof track.thumb === 'string' && track.thumb.includes(row.video_id),
      `${where}: thumb wrong (${track.thumb})`
    );
    assert(track.explicit === false, `${where}: explicit wrong (${track.explicit})`);
  });
  assert(
    data.tracks.map((track) => track.duration).join(',') === '201,242,0',
    `${label}: durations changed: ${data.tracks.map((track) => track.duration).join(',')}`
  );
  assertNoSecretFields(data, label);
  assertNoSecrets(data, label);
}

async function getJson(base, route) {
  const response = await fetch(base + route);
  const data = await response.json();
  return { status: response.status, data };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-release-tracks-'));
  const guards = installRuntimeGuards();
  let server = null;
  console.log('dir:', dir);

  try {
    // --- Part 1: real music.releaseTracks() with the canned client ---------
    assert(state.getAlbumCalls.length === 0, 'getAlbum called before releaseTracks');
    const direct = await music.releaseTracks(RELEASE_ID);
    assertEnvelope(direct, 'music.releaseTracks()');
    assert(
      state.getAlbumCalls.length === 1 && state.getAlbumCalls[0] === RELEASE_ID,
      `releaseTracks expected one getAlbum(${RELEASE_ID}), got ${JSON.stringify(state.getAlbumCalls)}`
    );
    assert(
      state.otherCalls.length === 0,
      `releaseTracks made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    console.log(
      'direct releaseTracks: header envelope, album fallback on every track, no enrichment calls'
    );

    // --- Part 2: real startServer() GET /api/release/:id/tracks ------------
    account.init({ dir, safeStorage: makeSafeStorage() });
    account.saveSession(session);

    const store = new Store(path.join(dir, 'library.json'));
    const downloads = { list: () => [], ensureCovers: () => {} };
    server = await startServer({
      store,
      downloads,
      port: 0,
      cacheDir: path.join(dir, 'image-cache'),
      coversDir: path.join(dir, 'covers'),
      audioCacheDir: path.join(dir, 'audio-cache'),
    });
    const base = `http://127.0.0.1:${server.port}`;
    const route = `/api/release/${RELEASE_ID}/tracks`;
    assert(
      state.getAlbumCalls.length === 1 && state.otherCalls.length === 0,
      `startServer made unexpected client calls: getAlbum=${state.getAlbumCalls.length}, other=${state.otherCalls.join(', ')}`
    );

    state.getAlbumCalls.length = 0;
    state.otherCalls.length = 0;

    const first = await getJson(base, route);
    assert(first.status === 200, `first /api/release/:id/tracks should be 200, got ${first.status}`);
    assertEnvelope(first.data, 'first /api/release/:id/tracks');
    assert(
      state.getAlbumCalls.length === 1 && state.getAlbumCalls[0] === RELEASE_ID,
      `first request expected one getAlbum call, got ${JSON.stringify(state.getAlbumCalls)}`
    );
    assert(
      state.otherCalls.length === 0,
      `first request made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    console.log('server first request: 200 envelope, exactly one getAlbum call, no other calls');

    // A second request within 30 minutes is served from the memo cache.
    const cached = await getJson(base, route);
    assert(cached.status === 200, `cached /api/release/:id/tracks should be 200, got ${cached.status}`);
    assertEnvelope(cached.data, 'cached /api/release/:id/tracks');
    assert(
      state.getAlbumCalls.length === 1,
      `cached repeat refetched getAlbum (${state.getAlbumCalls.length} calls)`
    );
    assert(
      state.otherCalls.length === 0,
      `cached repeat made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    assert(
      JSON.stringify(cached.data) === JSON.stringify(first.data),
      'cached repeat envelope differs from the first response'
    );
    console.log('server cached repeat: still 1 getAlbum call, same envelope');

    // Clearing browse caches forces the next request to refetch.
    server.clearBrowseCaches();
    const refreshed = await getJson(base, route);
    assert(
      refreshed.status === 200,
      `refreshed /api/release/:id/tracks should be 200, got ${refreshed.status}`
    );
    assertEnvelope(refreshed.data, 'refreshed /api/release/:id/tracks');
    assert(
      state.getAlbumCalls.length === 2,
      `clearBrowseCaches did not force a refetch (${state.getAlbumCalls.length} getAlbum calls)`
    );
    assert(
      state.otherCalls.length === 0,
      `refreshed request made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    console.log('server after clearBrowseCaches(): refetched (2 getAlbum calls), same envelope');

    // --- Safety guards (FR-023, FR-024) ------------------------------------
    assert(externalFetchCalls === 0, `release tracks made ${externalFetchCalls} external fetch(es)`);
    assert(guards.counters.timers === 0, `release tracks scheduled ${guards.counters.timers} polling timer(s)`);
    assert(
      guards.counters.localStorage === 0,
      `release tracks accessed localStorage ${guards.counters.localStorage} time(s)`
    );
    assert(
      guards.counters.sessionStorage === 0,
      `release tracks accessed sessionStorage ${guards.counters.sessionStorage} time(s)`
    );
    console.log(
      'safety: 0 polling timers, 0 storage accesses, 0 external fetches, 0 secret-like fields'
    );

    console.log('release tracks probe: all checks passed');
  } finally {
    guards.restore();
    global.fetch = realFetch;
    if (server) await new Promise((resolve) => server.server.close(resolve));
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}

main().catch((error) => {
  console.error('release tracks probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

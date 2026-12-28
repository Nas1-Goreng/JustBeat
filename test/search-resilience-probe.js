'use strict';

// Search resilience probe. Runs the real exported music.search() and the real
// Express /api/search route against a canned YouTube Music client whose general
// search rejects while the typed artist/album/playlist searches succeed:
//  - a failing general search still resolves with the typed results merged into
//    the standard response shape (FR-028);
//  - the degraded merge carries a non-enumerable __degraded flag, while a
//    healthy response does not;
//  - a single-character query (typed searches skipped) and a query whose typed
//    searches also fail still reject with the original general error;
//  - /api/search never caches a degraded result, a repeat search fetches fresh
//    and succeeds once the general request works again, and the same query
//    after a simulated re-sign-in succeeds (FR-029, SC-009);
//  - no polling timer, no web storage access, no external fetch, no
//    secret-like field or leaked credential in any response, and the
//    general-search failure warning redacts secrets before logging
//    (FR-023, FR-024).
// Run from desktop-app/: node test/search-resilience-probe.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const EXOSPHERE_ID = 'exosphere01';
const AURORA_ID = 'aurora00001';
const ARTIST_ID = 'UCCREOARTIST000000000000';
const ALBUM_ID = 'MPREb_exosphere';
const PLAYLIST_ID = 'VLPLcreo0001';

const CREO_ARTIST = {
  type: 'MusicTwoRowItem',
  item_type: 'artist',
  id: ARTIST_ID,
  title: 'Creo',
  subtitle: 'Artist • 1.2M monthly audience',
};

const artistResult = {
  contents: [{ type: 'MusicShelf', contents: [CREO_ARTIST] }],
};

const albumResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: ALBUM_ID,
          title: 'Exosphere',
          subtitle: 'Album • Creo • 2014',
        },
      ],
    },
  ],
};

const playlistResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'playlist',
          id: PLAYLIST_ID,
          title: 'Creo Mix',
          subtitle: 'Playlist • Creo',
        },
      ],
    },
  ],
};

const generalResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [
        {
          type: 'MusicResponsiveListItem',
          item_type: 'song',
          video_id: EXOSPHERE_ID,
          title: 'Exosphere',
          subtitle: 'Song • Creo',
          duration: '4:31',
          album: { id: ALBUM_ID, name: 'Exosphere' },
        },
        {
          type: 'MusicResponsiveListItem',
          item_type: 'song',
          video_id: AURORA_ID,
          title: 'Aurora',
          subtitle: 'Song • Creo',
          duration: '3:12',
          album: { id: 'MPREb_aurora', name: 'Aurora' },
        },
      ],
    },
  ],
};

const state = {
  generalFails: true,
  typedFails: false,
  lastGeneralError: null,
  searchCalls: [],
};

const cannedClient = {
  getBasicInfo: async () => ({ basic_info: { duration: 0 } }),
  music: {
    search: async (query, options = {}) => {
      const type = options.type || '';
      state.searchCalls.push({ query, type, signedIn: music.isAuthenticated() });
      if (!type) {
        if (state.generalFails) {
          const error = new Error(
            'Search temporarily unavailable (status code 503); cookie: SAPISID=sapisid-value; ' +
              'SID=sid-value; HSID=hsid-value; SSID=ssid-value; APISID=apisid-value; ' +
              'visitorData=visitor-data-value; dataSyncId=page-id; userAgent=JustBeatProbe/1.0'
          );
          state.lastGeneralError = error;
          throw error;
        }
        return generalResult;
      }
      if (state.typedFails) throw new Error('Typed search unavailable');
      if (type === 'artist') return artistResult;
      if (type === 'album') return albumResult;
      if (type === 'playlist') return playlistResult;
      return { contents: [] };
    },
  },
};

music.createClient = async () => cannedClient;

// External network access is a failure: search resilience must not fetch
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

async function assertRejects(fn, label) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error(`${label}: expected rejection`);
}

const STANDARD_KEYS = 'albums,all,artists,playlists,query,songs,top,videos';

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

// FR-024: no search result may carry a secret-like field or a set-cookie header.
function assertNoSecretFields(value, label, seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    assert(!SECRET_KEY.test(key), `${label}: secret-like field exposed: ${key}`);
    assertNoSecretFields(value[key], `${label}.${key}`, seen);
  }
  assert(
    !/set-cookie/i.test(JSON.stringify(value)),
    `${label}: response exposes a set-cookie header`
  );
}

const SECRETS = [
  'SAPISID',
  'sapisid-value',
  'sid-value',
  'hsid-value',
  'ssid-value',
  'apisid-value',
  'visitor-data-value',
  'page-id',
  'JustBeatProbe/1.0',
];

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
}

// FR-024: the general-search failure warning is a log surface. Check the raw
// secret values (not key names, which stay as the redaction label) never appear.
const LOG_SECRET_VALUES = SECRETS.filter((secret) => secret !== 'SAPISID');

const session = {
  cookie:
    'SAPISID=sapisid-value; SID=sid-value; HSID=hsid-value; SSID=ssid-value; APISID=apisid-value',
  visitorData: 'visitor-data-value',
  dataSyncId: 'page-id||user-id',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) JustBeatProbe/1.0',
  accountName: 'Probe Account',
  accountEmail: 'probe@example.com',
  accountChannelHandle: '@probe',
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
      decipher.setAuthTag(buffer.subarray(12, 28));
      return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function generalCalls() {
  return state.searchCalls.filter((call) => call.type === '');
}

async function getJson(base, route) {
  const response = await fetch(base + route);
  const data = await response.json();
  return { status: response.status, data };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-search-resilience-'));
  const guards = installRuntimeGuards();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  let server = null;
  console.log('dir:', dir);

  try {
    // --- Part 1: real music.search() with a rejecting general request --------
    state.searchCalls.length = 0;
    state.generalFails = true;
    state.typedFails = false;
    const degraded = await music.search('creo');

    assert(degraded.query === 'creo', 'query was not echoed back');
    assert(
      Object.keys(degraded).sort().join(',') === STANDARD_KEYS,
      `degraded response shape changed: ${Object.keys(degraded).join(',')}`
    );
    assert(!Object.keys(degraded).includes('__degraded'), '__degraded must not be enumerable');
    assert(degraded.__degraded === true, 'degraded merge was not flagged');
    const descriptor = Object.getOwnPropertyDescriptor(degraded, '__degraded');
    assert(descriptor && descriptor.enumerable === false, '__degraded must be non-enumerable');
    assert(
      (degraded.artists || []).some((item) => item.id === ARTIST_ID),
      'typed artist result missing from degraded merge'
    );
    assert(
      (degraded.albums || []).some((item) => item.id === ALBUM_ID),
      'typed album result missing from degraded merge'
    );
    assert(
      (degraded.playlists || []).some((item) => item.id === PLAYLIST_ID),
      'typed playlist result missing from degraded merge'
    );
    assert((degraded.songs || []).length === 0, 'general songs should be absent when general search failed');
    assert(degraded.top && degraded.top.type === 'artist', 'top result should be the typed artist');
    assert(generalCalls().length === 1, 'general search was not attempted once');
    assert(
      state.searchCalls.some((call) => call.type === 'artist') &&
        state.searchCalls.some((call) => call.type === 'album') &&
        state.searchCalls.some((call) => call.type === 'playlist'),
      'typed searches were not attempted'
    );
    console.log('degraded merge: typed artist/album/playlist merged, standard shape, __degraded set');

    // A healthy search carries no degraded flag and includes the general songs.
    state.generalFails = false;
    const healthy = await music.search('creo');
    assert(!('__degraded' in healthy), 'healthy search must not carry __degraded');
    assert(
      Object.keys(healthy).sort().join(',') === STANDARD_KEYS,
      'healthy response shape changed'
    );
    assert(
      (healthy.songs || []).some((item) => item.id === EXOSPHERE_ID),
      'healthy search missing general song'
    );
    assert(
      (healthy.albums || []).some((item) => item.id === ALBUM_ID),
      'healthy search missing typed album'
    );
    console.log('healthy search: general songs and typed results merged, no degraded flag');

    // A single-character query skips typed searches, so a failed general
    // request leaves no usable result and must rethrow the original error.
    state.searchCalls.length = 0;
    state.generalFails = true;
    state.lastGeneralError = null;
    const singleError = await assertRejects(() => music.search('c'), 'single-character query');
    assert(
      singleError === state.lastGeneralError,
      'single-character query did not rethrow the original general error'
    );
    assert(
      state.searchCalls.length === 1 && state.searchCalls[0].type === '',
      'single-character query should attempt only the general search'
    );
    console.log('single-character failure: rejected with original error, typed searches skipped');

    // Typed searches that also fail leave nothing usable: same original error.
    state.searchCalls.length = 0;
    state.generalFails = true;
    state.typedFails = true;
    state.lastGeneralError = null;
    const emptyError = await assertRejects(() => music.search('creo'), 'all searches failing');
    assert(
      emptyError === state.lastGeneralError,
      'all-searches-failed did not rethrow the original general error'
    );
    state.typedFails = false;
    console.log('typed searches failing too: rejected with original error');

    // --- Part 2: real startServer() /api/search caching ---------------------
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

    state.searchCalls.length = 0;
    state.generalFails = true;

    const first = await getJson(base, '/api/search?q=creo');
    assert(first.status === 200, `degraded /api/search should be 200, got ${first.status}`);
    assert(first.data.query === 'creo', 'server response query missing');
    assert(
      Object.keys(first.data).sort().join(',') === STANDARD_KEYS,
      `server degraded response shape changed: ${Object.keys(first.data).join(',')}`
    );
    assert(!('__degraded' in first.data), '__degraded leaked into the JSON response');
    assert(
      (first.data.artists || []).some((item) => item.id === ARTIST_ID),
      'server degraded response missing typed artist'
    );
    assert(
      (first.data.albums || []).some((item) => item.id === ALBUM_ID),
      'server degraded response missing typed album'
    );
    assert(
      (first.data.playlists || []).some((item) => item.id === PLAYLIST_ID),
      'server degraded response missing typed playlist'
    );
    assert((first.data.songs || []).length === 0, 'server degraded response should have no general songs');
    assert(generalCalls().length === 1, `first /api/search should make one general call, got ${generalCalls().length}`);
    assert(generalCalls()[0].signedIn === true, 'first /api/search was not authenticated');
    assertNoSecrets(first.data, 'degraded /api/search');
    assertNoSecretFields(first.data, 'degraded /api/search');
    console.log('server degraded search: 200 merged typed results, no degraded flag in JSON');

    // Same query while the general request still fails: a degraded response
    // must not be cached, so the upstream is called again.
    const second = await getJson(base, '/api/search?q=creo');
    assert(second.status === 200, 'repeat degraded /api/search should be 200');
    assert(
      generalCalls().length === 2,
      `degraded response was cached: expected 2 general calls, got ${generalCalls().length}`
    );
    assert((second.data.songs || []).length === 0, 'repeat degraded response should still have no general songs');
    console.log('degraded search not cached: repeat query called upstream again (2 calls)');

    // The general request works again (no restart, no cache clear): the same
    // query must fetch a fresh healthy response instead of a cached degraded one.
    state.generalFails = false;
    const recovered = await getJson(base, '/api/search?q=creo');
    assert(recovered.status === 200, 'recovered /api/search should be 200');
    assert(
      generalCalls().length === 3,
      `recovered search should fetch fresh, got ${generalCalls().length} general calls`
    );
    assert(!('__degraded' in recovered.data), 'recovered response still degraded');
    assert(
      (recovered.data.songs || []).some((item) => item.id === EXOSPHERE_ID),
      'recovered search missing general song'
    );
    assert(
      (recovered.data.artists || []).some((item) => item.id === ARTIST_ID),
      'recovered search missing typed artist'
    );
    assertNoSecretFields(recovered.data, 'recovered /api/search');
    console.log('recovered search: fresh request, general songs and typed results merged');

    // Healthy results still cache for the existing window: a repeat is served
    // from the memo without another upstream call.
    const cached = await getJson(base, '/api/search?q=creo');
    assert(cached.status === 200, 'cached /api/search should be 200');
    assert(
      generalCalls().length === 3,
      `healthy search should stay cached, got ${generalCalls().length} general calls`
    );
    assert(
      (cached.data.songs || []).some((item) => item.id === EXOSPHERE_ID),
      'cached healthy response missing general song'
    );
    console.log('healthy search cached: repeat served from memo (still 3 calls)');

    // Simulated re-sign-in: sign out (general search fails again, degraded
    // response), then save a fresh session and sign in again. The same query
    // must succeed without restarting the server.
    state.generalFails = true;
    account.clearSession();
    server.syncMusicAuth();
    server.clearBrowseCaches();
    state.searchCalls.length = 0;
    const signedOut = await getJson(base, '/api/search?q=creo');
    assert(signedOut.status === 200, 'signed-out degraded /api/search should be 200');
    assert(generalCalls().length === 1, 'signed-out search should make one general call');
    assert(generalCalls()[0].signedIn === false, 'signed-out search should be anonymous');
    assert((signedOut.data.songs || []).length === 0, 'signed-out degraded response should have no songs');
    console.log('sign-out search: degraded merged typed results, anonymous');

    account.saveSession({ ...session, savedAt: Date.now() + 5000 });
    server.syncMusicAuth();
    server.clearBrowseCaches();
    state.generalFails = false;
    state.searchCalls.length = 0;
    const resignedIn = await getJson(base, '/api/search?q=creo');
    assert(resignedIn.status === 200, `re-signed-in /api/search should be 200, got ${resignedIn.status}`);
    assert(generalCalls().length === 1, 're-signed-in search should fetch fresh');
    assert(generalCalls()[0].signedIn === true, 're-signed-in search was not authenticated');
    assert(
      (resignedIn.data.songs || []).some((item) => item.id === EXOSPHERE_ID),
      're-signed-in search missing general song'
    );
    assert(
      (resignedIn.data.artists || []).some((item) => item.id === ARTIST_ID),
      're-signed-in search missing typed artist'
    );
    assert(!('__degraded' in resignedIn.data), 're-signed-in response still degraded');
    assertNoSecrets(resignedIn.data, 're-signed-in /api/search');
    assertNoSecretFields(resignedIn.data, 're-signed-in /api/search');
    console.log('re-sign-in search: same query succeeded fresh without restart');

    // --- Safety guards (FR-023, FR-024) -------------------------------------
    assert(externalFetchCalls === 0, `search made ${externalFetchCalls} external fetch(es)`);
    assert(guards.counters.timers === 0, `search scheduled ${guards.counters.timers} polling timer(s)`);
    assert(
      guards.counters.localStorage === 0,
      `search accessed localStorage ${guards.counters.localStorage} time(s)`
    );
    assert(
      guards.counters.sessionStorage === 0,
      `search accessed sessionStorage ${guards.counters.sessionStorage} time(s)`
    );
    // Exactly one warning per failed general request: part 1 degraded, single-
    // character, all-typed-failing, server degraded (x2) and signed-out.
    assert(
      warnings.length === 6,
      `expected 6 general-search failure warnings, got ${warnings.length}`
    );
    for (const line of warnings) {
      assert(
        line.includes('[search] General search failed; using typed results:'),
        `unexpected warning text: ${line}`
      );
      assert(
        line.includes('[redacted]'),
        'general-search failure warning must redact upstream details'
      );
      for (const secret of LOG_SECRET_VALUES) {
        assert(!line.includes(secret), `general-search failure warning leaked ${secret}`);
      }
    }
    console.log(
      'safety: 0 polling timers, 0 storage accesses, 0 secret-like fields, 6 redacted warnings'
    );

    console.log('search resilience probe: all checks passed');
  } finally {
    console.warn = originalWarn;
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
  console.error('search resilience probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

'use strict';

// Account API probe. Boots the real Express server with a temp profile and
// stubs only the YouTube Music calls, so it can verify account routes, cache
// keys, personalization, sign-out and expiry without a live Google account.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-api-'));
const key = crypto.randomBytes(32);
const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'dpapi',
  encryptString: (text) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  },
  decryptString: (buffer) => {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      buffer.subarray(0, 12)
    );
    decipher.setAuthTag(buffer.subarray(12, 28));
    return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
  },
};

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

const calls = [];
let failLibrary = false;
let historyAvailable = true;

music.home = async () => {
  calls.push({ route: 'home', auth: music.isAuthenticated(), email: music.getAuth()?.accountEmail || '' });
  return { greeting: 'Probe', quickPicks: [], shelves: [] };
};
music.search = async (query) => {
  calls.push({ route: 'search', query, auth: music.isAuthenticated(), email: music.getAuth()?.accountEmail || '' });
  return { query, top: null, songs: [], albums: [], artists: [], playlists: [], videos: [], all: [] };
};
music.createClient = async (auth) => ({ auth });
music.safeGetLibrary = async (yt) => {
  if (failLibrary) throw new Error('Page contents not found');
  calls.push({ route: 'library', email: yt?.auth?.accountEmail || '' });
  return {
    playlists: [
      { id: 'VLPLprobe', title: 'Probe playlist', subtitle: 'Playlist', type: 'playlist', thumb: '' },
    ],
    empty: false,
  };
};
music.safeGetHistory = async () => {
  if (!historyAvailable) return { available: false, tracks: [] };
  return {
    available: true,
    tracks: [{ id: 'dQw4w9WgXcQ', title: 'Probe song', artist: 'Probe', type: 'song' }],
  };
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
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
  'sync-user',
  'JustBeatProbe/1.0',
];

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
}

async function get(base, route) {
  const response = await fetch(base + route);
  const data = await response.json();
  return { status: response.status, data };
}

async function patch(base, route, body) {
  const response = await fetch(base + route, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  return { status: response.status, data };
}

async function main() {
  console.log('dir:', dir);
  account.init({ dir, safeStorage });
  account.saveSession(session);

  const store = new Store(path.join(dir, 'library.json'));
  const downloads = { list: () => [], ensureCovers: () => {} };
  const server = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir: path.join(dir, 'covers'),
    audioCacheDir: path.join(dir, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const status = await get(base, '/api/account');
    assert(status.status === 200, 'GET /api/account failed');
    assert(status.data.signedIn === true, 'saved session was not reported as signed in');
    assert(status.data.name === 'Probe Account', 'account name missing');
    assertNoSecrets(status.data, 'GET /api/account');
    console.log('GET /api/account: signed in, no secrets');

    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    console.log('GET /api/library: no secrets');

    const health = await get(base, '/api/health');
    assertNoSecrets(health.data, 'GET /api/health');
    const cache = await get(base, '/api/cache');
    assertNoSecrets(cache.data, 'GET /api/cache');
    const downloads = await get(base, '/api/downloads');
    assertNoSecrets(downloads.data, 'GET /api/downloads');
    console.log('health, cache and downloads: no secrets');

    const playlists = await get(base, '/api/account/playlists');
    assert(playlists.status === 200, 'GET /api/account/playlists failed');
    assert(playlists.data.playlists?.[0]?.id === 'VLPLprobe', 'account playlist was not mapped');
    assertNoSecrets(playlists.data, 'GET /api/account/playlists');
    console.log('GET /api/account/playlists:', playlists.data.playlists.length, 'card(s)');

    const history = await get(base, '/api/account/history');
    assert(history.status === 200, 'GET /api/account/history failed');
    assert(history.data.available === true, 'history should be available');
    assert(history.data.tracks?.[0]?.id === 'dQw4w9WgXcQ', 'history track was not mapped');
    assertNoSecrets(history.data, 'GET /api/account/history');
    console.log('GET /api/account/history:', history.data.tracks.length, 'track(s)');

    calls.length = 0;
    await get(base, '/api/home');
    await get(base, '/api/home');
    const homeCalls = calls.filter((entry) => entry.route === 'home');
    assert(homeCalls.length === 1, `home cache should make one call, got ${homeCalls.length}`);
    assert(homeCalls[0].auth === true, 'home feed was not authenticated');
    console.log('home personalization: authenticated, cached (1 call)');

    calls.length = 0;
    await get(base, '/api/search?q=probe');
    await get(base, '/api/search?q=probe');
    const searchCalls = calls.filter((entry) => entry.route === 'search');
    assert(searchCalls.length === 1, `search cache should make one call, got ${searchCalls.length}`);
    assert(searchCalls[0].auth === true, 'search was not authenticated');
    console.log('search personalization: authenticated, cached (1 call)');

    const off = await patch(base, '/api/settings', { useLoginForBrowse: false });
    assert(off.status === 200, 'PATCH useLoginForBrowse failed');
    assert(off.data.useLoginForBrowse === false, 'setting did not persist');
    calls.length = 0;
    await get(base, '/api/home');
    const anonHome = calls.filter((entry) => entry.route === 'home');
    assert(anonHome.length === 1 && anonHome[0].auth === false, 'home did not switch to anonymous');
    calls.length = 0;
    await get(base, '/api/search?q=probe');
    const anonSearch = calls.filter((entry) => entry.route === 'search');
    assert(anonSearch.length === 1 && anonSearch[0].auth === false, 'search did not switch to anonymous');
    console.log('useLoginForBrowse=false: caches cleared, browse anonymous');

    await patch(base, '/api/settings', { useLoginForBrowse: true });
    calls.length = 0;
    await get(base, '/api/home');
    assert(calls.find((entry) => entry.route === 'home')?.auth === true, 'toggle back did not restore auth');
    console.log('useLoginForBrowse=true: browse authenticated again');

    account.clearSession();
    server.syncMusicAuth();
    server.clearBrowseCaches();
    const signedOut = await get(base, '/api/account');
    assert(signedOut.data.signedIn === false, 'sign-out did not clear account status');
    assert((await get(base, '/api/account/playlists')).status === 401, 'playlists should be 401 signed out');
    assert((await get(base, '/api/account/history')).status === 401, 'history should be 401 signed out');
    calls.length = 0;
    await get(base, '/api/home');
    assert(calls.find((entry) => entry.route === 'home')?.auth === false, 'anonymous home failed');
    console.log('sign-out: routes 401, home anonymous');

    account.saveSession(session);
    server.syncMusicAuth();
    server.clearBrowseCaches();
    failLibrary = true;
    const expired = await get(base, '/api/account/playlists');
    assert(expired.status === 401, `expired library should be 401, got ${expired.status}`);
    assert(!fs.existsSync(path.join(dir, 'account.bin')), 'expired session was not deleted');
    assert((await get(base, '/api/account')).data.signedIn === false, 'expiry did not update account status');
    console.log('expired session: 401, account.bin deleted');

    failLibrary = false;
    historyAvailable = false;
    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    server.clearBrowseCaches();
    const unsupported = await get(base, '/api/account/history');
    assert(unsupported.status === 200, 'unsupported history should be 200');
    assert(unsupported.data.available === false, 'unsupported history should report available:false');
    console.log('unsupported history: 200 { available: false }');

    console.log('account API probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('account API probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

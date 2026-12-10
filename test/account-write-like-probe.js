'use strict';

// Phase 3 write probe: like/unlike is local-first and only pushes when the
// account session is active and useLoginForBrowse is on. Failures roll the
// local mutation back and map to the user-facing contract.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-write-like-'));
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
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
  },
};

const session = {
  cookie: 'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
  visitorData: 'probe-visitor',
  dataSyncId: 'probe-page||probe-user',
  userAgent: 'JustBeatWriteProbe/1.0',
  accountName: 'Write Probe',
  accountEmail: 'write-probe@example.com',
  accountChannelHandle: '@write-probe',
  savedAt: Date.now(),
};

const TRACK = {
  id: 'dQw4w9WgXcQ',
  title: 'Probe song',
  artist: 'Probe artist',
  album: { id: 'MPREb_probe', name: 'Probe album' },
  duration: 213,
  thumb: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  type: 'song',
};

const calls = [];
let likeMode = 'ok';

music.likeSong = async (id, liked) => {
  calls.push({ op: 'like', id, liked });
  if (likeMode === '401') throw new Error('Request to /like/like failed with status code 401');
  if (likeMode === '403') throw new Error('Request to /like/like failed with status code 403');
  if (likeMode === 'network') throw new Error('fetch failed');
  return { success: true };
};
music.album = async () => ({ kind: 'album', id: 'MPREb_probe', playlistId: 'OLAK5uy_probe' });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(base, method, route, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(base + route, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

const get = (base, route) => request(base, 'GET', route);
const post = (base, route, body) => request(base, 'POST', route, body);
const patch = (base, route, body) => request(base, 'PATCH', route, body);

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const secret of ['probe-secret', 'probe-visitor', 'probe-page', 'JustBeatWriteProbe/1.0']) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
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
    assert(status.data.signedIn === true, 'probe session was not loaded');

    calls.length = 0;
    const liked = await post(base, '/api/like', { track: TRACK, liked: true });
    assert(liked.status === 200, `like failed: ${liked.status} ${JSON.stringify(liked.data)}`);
    assert(liked.data.liked === true && liked.data.pushed === true, 'like was not pushed');
    assert(liked.data.localOnly === false, 'like should not be local-only');
    assert(store.isLiked(TRACK.id), 'like was not stored locally');
    assert(calls.length === 1 && calls[0].liked === true, 'like push was not called once');
    console.log('like: local-first, pushed once');

    calls.length = 0;
    const unliked = await post(base, '/api/like', { track: TRACK, liked: false });
    assert(unliked.status === 200 && unliked.data.liked === false, 'unlike failed');
    assert(unliked.data.pushed === true, 'unlike was not pushed');
    assert(!store.isLiked(TRACK.id), 'unlike was not stored locally');
    assert(calls.length === 1 && calls[0].liked === false, 'unlike push was not called');
    console.log('unlike: local-first, pushed once');

    await patch(base, '/api/settings', { useLoginForBrowse: false });
    calls.length = 0;
    const localOnly = await post(base, '/api/like', { track: TRACK, liked: true });
    assert(localOnly.status === 200, 'local-only like failed');
    assert(localOnly.data.liked === true, 'local-only like state missing');
    assert(localOnly.data.pushed === false, 'local-only like must not push');
    assert(localOnly.data.localOnly === true, 'local-only like must report localOnly');
    assert(store.isLiked(TRACK.id), 'local-only like was not stored');
    assert(calls.length === 0, 'useLoginForBrowse=false still called YouTube');
    console.log('useLoginForBrowse=false: local-only, no YouTube call');
    await patch(base, '/api/settings', { useLoginForBrowse: true });

    likeMode = '401';
    calls.length = 0;
    const expired = await post(base, '/api/like', { track: TRACK, liked: false });
    assert(expired.status === 401, `401 like returned ${expired.status}`);
    assert(
      expired.data.error === 'Session expired. Please sign in again.',
      `unexpected 401 message: ${expired.data.error}`
    );
    assert(store.isLiked(TRACK.id), '401 did not roll the like back');
    assert(!fs.existsSync(path.join(dir, 'account.bin')), '401 did not delete account.bin');
    assert((await get(base, '/api/account')).data.signedIn === false, '401 did not clear account state');
    assertNoSecrets(expired.data, '401 like response');
    console.log('401: like rolled back, session cleared');

    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    store.setLiked(TRACK, false);
    for (const mode of ['403', 'network']) {
      likeMode = mode;
      const expectedStatus = mode === '403' ? 403 : 502;
      const expectedMessage =
        mode === '403'
          ? 'YouTube rejected this action. You may need to sign in again or wait a moment.'
          : 'Network error, please try again.';
      const failed = await post(base, '/api/like', { track: TRACK, liked: true });
      assert(failed.status === expectedStatus, `${mode} like returned ${failed.status}`);
      assert(failed.data.error === expectedMessage, `${mode} message was ${failed.data.error}`);
      assert(!store.isLiked(TRACK.id), `${mode} did not roll the like back`);
      assert(fs.existsSync(path.join(dir, 'account.bin')), `${mode} should not clear the session`);
      console.log(`${mode}: like rolled back, session preserved`);
    }

    likeMode = 'ok';
    const invalid = await post(base, '/api/like', { track: { id: 'MPREb_bad' }, liked: true });
    assert(invalid.status === 400, `invalid track returned ${invalid.status}`);
    assertNoSecrets(invalid.data, 'invalid like response');
    console.log('invalid track: 400');

    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    console.log('account-write-like probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('account-write-like probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

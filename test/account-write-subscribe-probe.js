'use strict';

// Phase 3 write probe: follow/unfollow an artist and save/unsave an album.
// Covers direct ids, the album/artist page fallback, local-only mode and
// rollback for 401/403/network failures.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-write-saved-'));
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

const ARTIST_ID = 'UClYV6hHlupm_S_ObS1W-DYw';
const CHANNEL_ID = 'UC0WP5P-ufpRfjbNrmOWwLBQ';
const ALBUM_ID = 'MPREb_probe';
const ALBUM_PLAYLIST_ID = 'OLAK5uy_probe';

const calls = [];
let mode = 'ok';

music.subscribeArtist = async (channelId, subscribed) => {
  calls.push({ op: 'subscribe', channelId, subscribed });
  if (mode === '401') throw new Error('Request to /subscription/subscribe failed with status code 401');
  if (mode === '403') throw new Error('Request to /subscription/subscribe failed with status code 403');
  if (mode === 'network') throw new Error('fetch failed');
  return { success: true };
};
music.saveAlbum = async (playlistId, saved) => {
  calls.push({ op: 'album', playlistId, saved });
  if (mode === '401') throw new Error('Request to /like/like failed with status code 401');
  if (mode === '403') throw new Error('Request to /like/like failed with status code 403');
  if (mode === 'network') throw new Error('fetch failed');
  return { success: true };
};
music.artist = async (id) => {
  calls.push({ op: 'artist-page', id });
  return { kind: 'artist', id, channelId: CHANNEL_ID, title: 'Probe artist' };
};
music.album = async (id) => {
  calls.push({ op: 'album-page', id });
  return { kind: 'album', id, playlistId: ALBUM_PLAYLIST_ID, title: 'Probe album' };
};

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
    assert((await get(base, '/api/account')).data.signedIn === true, 'probe session was not loaded');

    calls.length = 0;
    const followed = await post(base, '/api/saved/artist', {
      artist: { id: ARTIST_ID, channelId: CHANNEL_ID, title: 'Probe artist', type: 'artist' },
      saved: true,
    });
    assert(followed.status === 200, `follow returned ${followed.status}`);
    assert(followed.data.saved === true && followed.data.pushed === true, 'follow was not pushed');
    assert(store.data.savedArtists.some((entry) => entry.id === ARTIST_ID), 'follow was not stored');
    assert(calls.length === 1 && calls[0].channelId === CHANNEL_ID, 'follow used the wrong channel');
    console.log('follow artist: direct channel id, pushed once');

    calls.length = 0;
    const unfollowed = await post(base, '/api/saved/artist', {
      artist: { id: ARTIST_ID, title: 'Probe artist', type: 'artist' },
      saved: false,
    });
    assert(unfollowed.status === 200 && unfollowed.data.saved === false, 'unfollow failed');
    assert(unfollowed.data.pushed === true, 'unfollow was not pushed');
    assert(!store.data.savedArtists.some((entry) => entry.id === ARTIST_ID), 'unfollow was not stored');
    assert(
      calls.some((entry) => entry.op === 'artist-page' && entry.id === ARTIST_ID),
      'unfollow did not resolve the missing channel id'
    );
    assert(calls.some((entry) => entry.op === 'subscribe' && entry.channelId === CHANNEL_ID), 'unfollow push missing');
    console.log('unfollow artist: resolved channel id from page, pushed once');

    calls.length = 0;
    const albumSaved = await post(base, '/api/saved/album', {
      album: { id: ALBUM_ID, title: 'Probe album', type: 'album' },
      saved: true,
    });
    assert(albumSaved.status === 200, `album save returned ${albumSaved.status}`);
    assert(albumSaved.data.saved === true && albumSaved.data.pushed === true, 'album save was not pushed');
    assert(store.data.savedAlbums.some((entry) => entry.id === ALBUM_ID), 'album save was not stored');
    assert(
      calls.some((entry) => entry.op === 'album-page' && entry.id === ALBUM_ID),
      'album save did not resolve the playlist id'
    );
    assert(
      calls.some((entry) => entry.op === 'album' && entry.playlistId === ALBUM_PLAYLIST_ID && entry.saved === true),
      'album save push used the wrong playlist'
    );
    console.log('save album: resolved OLAK5uy id from page, pushed once');

    calls.length = 0;
    const albumRemoved = await post(base, '/api/saved/album', {
      album: { id: ALBUM_ID, playlistId: ALBUM_PLAYLIST_ID, title: 'Probe album', type: 'album' },
      saved: false,
    });
    assert(albumRemoved.status === 200 && albumRemoved.data.saved === false, 'album remove failed');
    assert(albumRemoved.data.pushed === true, 'album remove was not pushed');
    assert(!store.data.savedAlbums.some((entry) => entry.id === ALBUM_ID), 'album remove was not stored');
    assert(calls.length === 1 && calls[0].op === 'album' && calls[0].playlistId === ALBUM_PLAYLIST_ID, 'album remove push missing');
    console.log('remove album: OLAK5uy id from the card, pushed once');

    await patch(base, '/api/settings', { useLoginForBrowse: false });
    calls.length = 0;
    const localFollow = await post(base, '/api/saved/artist', {
      artist: { id: ARTIST_ID, channelId: CHANNEL_ID, title: 'Probe artist', type: 'artist' },
      saved: true,
    });
    assert(localFollow.status === 200 && localFollow.data.saved === true, 'local follow failed');
    assert(localFollow.data.pushed === false && localFollow.data.localOnly === true, 'local follow should be local-only');
    assert(store.data.savedArtists.some((entry) => entry.id === ARTIST_ID), 'local follow was not stored');
    const localAlbum = await post(base, '/api/saved/album', {
      album: { id: ALBUM_ID, playlistId: ALBUM_PLAYLIST_ID, title: 'Probe album', type: 'album' },
      saved: true,
    });
    assert(localAlbum.status === 200 && localAlbum.data.saved === true, 'local album save failed');
    assert(localAlbum.data.pushed === false && localAlbum.data.localOnly === true, 'local album save should be local-only');
    assert(calls.length === 0, 'useLoginForBrowse=false still called YouTube');
    console.log('useLoginForBrowse=false: follow and album save local-only, no calls');
    await patch(base, '/api/settings', { useLoginForBrowse: true });

    mode = '401';
    const expired = await post(base, '/api/saved/artist', {
      artist: { id: ARTIST_ID, channelId: CHANNEL_ID, title: 'Probe artist', type: 'artist' },
      saved: false,
    });
    assert(expired.status === 401, `401 unfollow returned ${expired.status}`);
    assert(
      expired.data.error === 'Session expired. Please sign in again.',
      `unexpected 401 message: ${expired.data.error}`
    );
    assert(store.data.savedArtists.some((entry) => entry.id === ARTIST_ID), '401 did not roll the unfollow back');
    assert(!fs.existsSync(path.join(dir, 'account.bin')), '401 did not delete account.bin');
    assert((await get(base, '/api/account')).data.signedIn === false, '401 did not clear account state');
    assertNoSecrets(expired.data, '401 unfollow response');
    console.log('401: unfollow rolled back, session cleared');

    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    store.setSavedAlbum({ id: ALBUM_ID, title: 'Probe album', type: 'album' }, false);
    for (const failure of ['403', 'network']) {
      mode = failure;
      const expectedStatus = failure === '403' ? 403 : 502;
      const expectedMessage =
        failure === '403'
          ? 'YouTube rejected this action. You may need to sign in again or wait a moment.'
          : 'Network error, please try again.';
      const failed = await post(base, '/api/saved/album', {
        album: { id: ALBUM_ID, playlistId: ALBUM_PLAYLIST_ID, title: 'Probe album', type: 'album' },
        saved: true,
      });
      assert(failed.status === expectedStatus, `${failure} album save returned ${failed.status}`);
      assert(failed.data.error === expectedMessage, `${failure} album save message was ${failed.data.error}`);
      assert(!store.data.savedAlbums.some((entry) => entry.id === ALBUM_ID), `${failure} did not roll the album back`);
      assert(fs.existsSync(path.join(dir, 'account.bin')), `${failure} should not clear the session`);
      console.log(`${failure}: album save rolled back, session preserved`);
    }

    mode = 'ok';
    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    console.log('account-write-saved probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('account-write-saved probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

'use strict';

// Phase 3 expiry probe: one expired session (401 / "Page contents not found")
// must roll every write family back, clear account.bin, drop the account
// projection, and leave local likes, saved albums/artists and playlists intact.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-write-expiry-'));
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
  duration: 213,
  thumb: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  type: 'song',
};
const TRACK_B = {
  id: '9bZkp7q19f0',
  title: 'Probe song B',
  artist: 'Probe artist',
  duration: 252,
  thumb: 'https://i.ytimg.com/vi/9bZkp7q19f0/hqdefault.jpg',
  type: 'song',
};
const ALBUM = {
  id: 'MPREb_probe',
  playlistId: 'OLAK5uy_probe',
  title: 'Probe album',
  type: 'album',
};
const ARTIST = { id: 'UClYV6hHlupm_S_ObS1W-DYw', channelId: 'UC0WP5P-ufpRfjbNrmOWwLBQ', title: 'Probe artist', type: 'artist' };
const PLAYLIST_ID = 'local_probe_expiry';
const REMOTE_PLAYLIST_ID = 'PLprobe_expiry';

let authMessage = 'Request to /like/like failed with status code 401';
const calls = [];

function reject() {
  return async (...args) => {
    calls.push(args);
    throw new Error(authMessage);
  };
}

music.likeSong = reject();
music.subscribeArtist = reject();
music.saveAlbum = reject();
music.savePlaylist = reject();
music.createPlaylist = reject();
music.addToPlaylist = reject();
music.removeFromPlaylist = reject();
music.renamePlaylist = reject();
music.deletePlaylist = reject();
music.album = async () => ALBUM;
music.artist = async () => ARTIST;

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
const del = (base, route) => request(base, 'DELETE', route);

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
  store.setLiked(TRACK, true);
  store.setSavedAlbum(ALBUM, true);
  store.setSavedArtist(ARTIST, true);
  store.createPlaylist('Expiry probe', '', {
    id: PLAYLIST_ID,
    remotePlaylistId: REMOTE_PLAYLIST_ID,
    remoteOwned: true,
    remoteSaved: true,
    tracks: [TRACK],
  });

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

  async function reauth() {
    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    assert((await get(base, '/api/account')).data.signedIn === true, 're-auth failed');
  }

  async function expectExpired(response, label) {
    assert(response.status === 401, `${label} returned ${response.status}`);
    assert(
      response.data.error === 'Session expired. Please sign in again.',
      `${label} message was ${response.data.error}`
    );
    assert(!fs.existsSync(path.join(dir, 'account.bin')), `${label} did not delete account.bin`);
    const status = await get(base, '/api/account');
    assert(status.data.signedIn === false, `${label} did not clear the public account projection`);
    assert(status.data.name === '' && status.data.email === '', `${label} kept display metadata`);
    assertNoSecrets(response.data, label);
  }

  try {
    assert((await get(base, '/api/account')).data.signedIn === true, 'probe session was not loaded');
    const playlistSnapshot = () => {
      const playlist = store.getPlaylist(PLAYLIST_ID);
      if (!playlist) return null;
      // Rollbacks restore the content and stamp `updatedAt`; the timestamp is
      // not part of the user-visible snapshot this probe checks.
      const { updatedAt, ...rest } = JSON.parse(JSON.stringify(playlist));
      return rest;
    };

    // Like write.
    await reauth();
    calls.length = 0;
    let response = await post(base, '/api/like', { track: TRACK, liked: false });
    await expectExpired(response, 'like');
    assert(store.isLiked(TRACK.id), 'like 401 did not restore the local like');
    assert(calls.length === 1, 'like 401 did not reach YouTube once');
    console.log('like: 401 rolled back, session cleared');

    // Saved album write.
    await reauth();
    response = await post(base, '/api/saved/album', { album: ALBUM, saved: false });
    await expectExpired(response, 'saved album');
    assert(store.data.savedAlbums.some((entry) => entry.id === ALBUM.id), 'album 401 did not restore the album');
    console.log('saved album: 401 rolled back, session cleared');

    // Saved artist write.
    await reauth();
    response = await post(base, '/api/saved/artist', { artist: ARTIST, saved: false });
    await expectExpired(response, 'saved artist');
    assert(store.data.savedArtists.some((entry) => entry.id === ARTIST.id), 'artist 401 did not restore the follow');
    console.log('saved artist: 401 rolled back, session cleared');

    // Remote playlist create, without touching the existing playlist.
    await reauth();
    const beforeCreate = store.data.playlists.length;
    calls.length = 0;
    response = await post(base, '/api/playlists/remote', { id: 'local_probe_expired_create', name: 'Expired' });
    await expectExpired(response, 'playlist create');
    assert(store.data.playlists.length === beforeCreate, 'create 401 left the optimistic playlist behind');
    assert(!store.getPlaylist('local_probe_expired_create'), 'create 401 kept the local id');
    console.log('playlist create: 401 rolled back, session cleared');

    // Rename.
    await reauth();
    const beforeRename = playlistSnapshot();
    response = await patch(base, `/api/playlists/remote/${PLAYLIST_ID}`, { name: 'Expired rename' });
    await expectExpired(response, 'playlist rename');
    assert(
      JSON.stringify(playlistSnapshot()) === JSON.stringify(beforeRename),
      'rename 401 did not restore the playlist snapshot'
    );
    console.log('playlist rename: 401 rolled back, session cleared');

    // Add track.
    await reauth();
    const beforeAdd = playlistSnapshot();
    response = await post(base, `/api/playlists/remote/${PLAYLIST_ID}/tracks`, { track: TRACK_B });
    await expectExpired(response, 'playlist add');
    assert(
      JSON.stringify(playlistSnapshot()) === JSON.stringify(beforeAdd),
      'add 401 did not restore the playlist snapshot'
    );
    assert(store.getPlaylist(PLAYLIST_ID).tracks.length === 1, 'add 401 left the track behind');
    console.log('playlist add: 401 rolled back, session cleared');

    // Remove track.
    await reauth();
    const beforeRemove = playlistSnapshot();
    response = await del(base, `/api/playlists/remote/${PLAYLIST_ID}/tracks/${TRACK.id}`);
    await expectExpired(response, 'playlist remove');
    assert(
      JSON.stringify(playlistSnapshot()) === JSON.stringify(beforeRemove),
      'remove 401 did not restore the playlist snapshot'
    );
    assert(store.getPlaylist(PLAYLIST_ID).tracks.length === 1, 'remove 401 left the track removed');
    console.log('playlist remove: 401 rolled back, session cleared');

    // Delete with the "also delete on YouTube" answer.
    await reauth();
    const beforeDelete = playlistSnapshot();
    response = await del(base, `/api/playlists/remote/${PLAYLIST_ID}?remote=1`);
    await expectExpired(response, 'playlist delete');
    assert(
      JSON.stringify(playlistSnapshot()) === JSON.stringify(beforeDelete),
      'delete 401 did not restore the playlist'
    );
    console.log('playlist delete: 401 rolled back, session cleared');

    // "Page contents not found" is the other common expiry shape.
    await reauth();
    authMessage = 'Page contents not found';
    response = await post(base, '/api/like', { track: TRACK, liked: false });
    await expectExpired(response, 'page contents not found');
    assert(store.isLiked(TRACK.id), '"Page contents not found" did not restore the like');
    console.log('"Page contents not found": treated as expiry and rolled back');

    // Local data survives every expiry cycle.
    assert(store.isLiked(TRACK.id), 'local like was lost');
    assert(store.data.savedAlbums.some((entry) => entry.id === ALBUM.id), 'local album was lost');
    assert(store.data.savedArtists.some((entry) => entry.id === ARTIST.id), 'local artist was lost');
    const playlist = store.getPlaylist(PLAYLIST_ID);
    assert(playlist, 'local playlist was lost');
    assert(playlist.remotePlaylistId === REMOTE_PLAYLIST_ID, 'local playlist remote id was lost');
    assert(playlist.tracks.length === 1 && playlist.tracks[0].id === TRACK.id, 'local playlist tracks changed');
    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    console.log('local data preserved across expiry cycles');
    console.log('account-write-expiry probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('account-write-expiry probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

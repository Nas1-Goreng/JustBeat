'use strict';

// Regression probe for the post-sign-out playlist contamination bug.
//
// Repro: delete a song from a synced playlist, sign out while the remote delete
// is still in flight, then create a playlist. The deleted song must not come
// back. The server removes the track locally first, so a failed remote push
// normally restores its snapshot. After an account change that snapshot belongs
// to the previous session and must be discarded instead.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-signout-playlist-'));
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
  cookie:
    'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
  visitorData: 'probe-visitor',
  dataSyncId: 'probe-page||probe-user',
  userAgent: 'JustBeatSignOutProbe/1.0',
  accountName: 'Sign-out Probe',
  accountEmail: 'signout-probe@example.com',
  accountChannelHandle: '@signout-probe',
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

  let rejectRemote = null;

  try {
    assert((await request(base, 'GET', '/api/account')).data.signedIn === true, 'session not loaded');

    // Control: without an account change, a failed push still rolls back.
    const control = store.createPlaylist('Control playlist', '', {
      id: 'local_probe_control',
      tracks: [TRACK],
      remotePlaylistId: 'PLprobe_control',
      remoteOwned: true,
      remoteSaved: true,
    });
    assert(control, 'control playlist missing');
    music.removeFromPlaylist = async () => {
      throw new Error('Request to /browse/edit_playlist failed with status code 403');
    };
    const controlDelete = await request(
      base,
      'DELETE',
      '/api/playlists/remote/local_probe_control/tracks/' + TRACK.id
    );
    assert(controlDelete.status === 403, `control delete returned ${controlDelete.status}`);
    const controlAfter = store.getPlaylist('local_probe_control');
    assert(
      controlAfter.tracks.some((entry) => entry.id === TRACK.id),
      'control: failed push did not restore the track'
    );
    console.log('control: failed push still rolls back');

    // Race: sign out while the remote delete is pending, then fail the push.
    const owned = store.createPlaylist('Synced playlist', '', {
      id: 'local_probe_synced',
      tracks: [TRACK],
      remotePlaylistId: 'PLprobe_synced',
      remoteOwned: true,
      remoteSaved: true,
    });
    assert(owned, 'synced playlist missing');

    music.removeFromPlaylist = () =>
      new Promise((resolve, reject) => {
        rejectRemote = reject;
      });
    const pending = request(
      base,
      'DELETE',
      '/api/playlists/remote/local_probe_synced/tracks/' + TRACK.id
    );
    for (let i = 0; i < 100 && !rejectRemote; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(rejectRemote, 'remote delete never started');

    // Mirror main.js logoutInternal(): clear the session, drop the auth client,
    // then clear caches (which bumps the server's account epoch).
    account.clearSession();
    music.setAuth(null);
    server.clearBrowseCaches();

    rejectRemote(new Error('Request to /browse/edit_playlist failed with status code 401'));
    const result = await pending;
    assert(result.status === 401, `race delete returned ${result.status}`);

    const after = store.getPlaylist('local_probe_synced');
    assert(after, 'synced playlist disappeared');
    assert(
      !after.tracks.some((entry) => entry.id === TRACK.id),
      'sign-out rollback resurrected the deleted song'
    );

    const library = await request(base, 'GET', '/api/library');
    const fromDisk = library.data.playlists.find((entry) => entry.id === 'local_probe_synced');
    assert(fromDisk, 'synced playlist missing from /api/library');
    assert(
      !fromDisk.tracks.some((entry) => entry.id === TRACK.id),
      'deleted song came back in the persisted library'
    );

    // The persisted file must match too (store.save is debounced).
    await new Promise((resolve) => setTimeout(resolve, 400));
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
    const saved = persisted.playlists.find((entry) => entry.id === 'local_probe_synced');
    assert(saved, 'synced playlist missing from library.json');
    assert(
      !saved.tracks.some((entry) => entry.id === TRACK.id),
      'deleted song came back in library.json'
    );

    console.log('sign-out: in-flight delete rollback discarded, song stays deleted');
    console.log('sign-out playlist probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main().catch((error) => {
  console.error('sign-out playlist probe failed:', error);
  process.exitCode = 1;
});

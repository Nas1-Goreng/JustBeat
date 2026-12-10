'use strict';

// Owned playlist delete probe: deleting an owned YouTube playlist with
// ?remote=1 removes the audio files queued for that playlist, keeps files that
// belong to other entries, and leaves files alone for a local-only delete.
// Also covers deleting an owned playlist that has no local mirror.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-owned-delete-'));
const downloadDir = path.join(dir, 'downloads');
const coversDir = path.join(dir, 'covers');
fs.mkdirSync(downloadDir, { recursive: true });
fs.mkdirSync(coversDir, { recursive: true });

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
  userAgent: 'JustBeatDeleteProbe/1.0',
  accountName: 'Delete Probe',
  accountEmail: 'delete-probe@example.com',
  accountChannelHandle: '@delete-probe',
  savedAt: Date.now(),
};

const TRACK = {
  id: 'probe000001',
  title: 'Probe delete song',
  artist: 'Probe artist',
  duration: 213,
  thumb: '',
  type: 'song',
};

const calls = [];
let pullOwned = true;

music.deletePlaylist = async (...args) => {
  calls.push({ op: 'playlist/delete', args });
  return { success: true };
};
music.savePlaylist = async (...args) => {
  calls.push({ op: 'like/like', args });
  return { success: true };
};
music.pullPlaylist = async (id) => {
  calls.push({ op: 'playlist/pull', args: [id] });
  return {
    kind: 'playlist',
    id,
    remotePlaylistId: id,
    remoteOwned: pullOwned,
    savable: false,
    title: 'Probe playlist',
    description: '',
    thumb: '',
    tracks: [{ ...TRACK }],
    complete: true,
  };
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(base, method, route) {
  const response = await fetch(base + route, { method });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

const del = (base, route) => request(base, 'DELETE', route);

function writeFile(name) {
  const file = path.join(downloadDir, name);
  fs.writeFileSync(file, Buffer.alloc(2048, 1));
  return file;
}

function addCompletedDownload(store, id, file, playlistId) {
  store.addDownload({
    id,
    title: `Probe ${id}`,
    artist: TRACK.artist,
    duration: TRACK.duration,
    thumb: '',
    status: 'completed',
    progress: 100,
    file,
    playlistId: playlistId || '',
    batchId: playlistId || '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

function createOwnedMirror(store, id, remoteId) {
  return store.createPlaylist('Probe owned', '', {
    id,
    tracks: [TRACK],
    syncMode: 'remote',
    origin: 'youtube',
    remotePlaylistId: remoteId,
    remoteOwned: true,
    remoteSaved: true,
    remoteAccountId: session.accountEmail,
    syncedTrackIds: [TRACK.id],
  });
}

async function main() {
  console.log('dir:', dir);
  account.init({ dir, safeStorage });
  account.saveSession(session);

  const store = new Store(path.join(dir, 'library.json'));
  const downloads = new DownloadManager(
    store,
    () => downloadDir,
    () => coversDir
  );
  const server = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir,
    audioCacheDir: path.join(dir, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    // 1. Remote delete removes the playlist's completed download file.
    const playlist = createOwnedMirror(store, 'local_probe_del_1', 'PLprobe_del_1');
    const file = writeFile('probe000001.m4a');
    addCompletedDownload(store, TRACK.id, file, playlist.id);
    calls.length = 0;
    const removed = await del(base, `/api/playlists/remote/${playlist.id}?remote=1`);
    assert(removed.status === 200, `remote delete returned ${removed.status}`);
    assert(removed.data.remoteDeleted === true, 'remote delete did not delete on YouTube');
    assert(removed.data.filesDeleted === 1, `filesDeleted was ${removed.data.filesDeleted}`);
    assert(!fs.existsSync(file), 'linked .m4a file still exists');
    assert(!store.getDownload(TRACK.id), 'linked download entry still exists');
    assert(!store.getPlaylist(playlist.id), 'playlist still exists locally');
    assert(
      calls.some((call) => call.op === 'playlist/delete' && call.args[0] === 'PLprobe_del_1'),
      'remote delete was not pushed'
    );
    console.log('remote delete: linked .m4a and download entry removed');

    // 2. A local-only delete keeps the file and the download entry.
    const localOnly = createOwnedMirror(store, 'local_probe_del_2', 'PLprobe_del_2');
    const keptFile = writeFile('probe000002.m4a');
    addCompletedDownload(store, 'probe000002', keptFile, localOnly.id);
    calls.length = 0;
    const localDelete = await del(base, `/api/playlists/remote/${localOnly.id}`);
    assert(localDelete.status === 200, `local delete returned ${localDelete.status}`);
    assert(localDelete.data.remoteDeleted === false, 'local delete touched YouTube');
    assert(fs.existsSync(keptFile), 'local delete removed the .m4a file');
    assert(store.getDownload('probe000002'), 'local delete removed the download entry');
    assert(!store.getPlaylist(localOnly.id), 'local delete did not remove the playlist');
    assert(!calls.some((call) => call.op === 'playlist/delete'), 'local delete pushed a YouTube delete');
    console.log('local delete: .m4a and download entry kept');

    // 3. A file shared with another download entry is kept; only the linked
    //    record is removed.
    const sharedPlaylist = createOwnedMirror(store, 'local_probe_del_3', 'PLprobe_del_3');
    const sharedFile = writeFile('probe000003.m4a');
    addCompletedDownload(store, 'probe000003', sharedFile, sharedPlaylist.id);
    addCompletedDownload(store, 'probe000004', sharedFile, '');
    calls.length = 0;
    const shared = await del(base, `/api/playlists/remote/${sharedPlaylist.id}?remote=1`);
    assert(shared.status === 200, `shared delete returned ${shared.status}`);
    assert(shared.data.filesDeleted === 1, `shared filesDeleted was ${shared.data.filesDeleted}`);
    assert(fs.existsSync(sharedFile), 'shared file was removed');
    assert(!store.getDownload('probe000003'), 'linked shared download entry still exists');
    assert(store.getDownload('probe000004'), 'unrelated shared download entry was removed');
    console.log('shared file: kept for the other download entry');

    // 4. An owned playlist with no local mirror is deleted after verifying
    //    ownership with the saved session.
    pullOwned = true;
    calls.length = 0;
    const unsaved = await del(base, '/api/playlists/remote/PLprobe_del_unsaved?remote=1');
    assert(unsaved.status === 200, `unsaved delete returned ${unsaved.status}`);
    assert(unsaved.data.remoteDeleted === true, 'unsaved delete did not delete on YouTube');
    assert(
      calls.some((call) => call.op === 'playlist/delete' && call.args[0] === 'PLprobe_del_unsaved'),
      'unsaved delete was not pushed'
    );
    assert(!store.findPlaylistByRemoteId('PLprobe_del_unsaved'), 'unsaved delete created a local entry');
    console.log('unsaved owned delete: verified, deleted, no local entry');

    // 5. A playlist the account does not own is rejected before any delete.
    pullOwned = false;
    calls.length = 0;
    const denied = await del(base, '/api/playlists/remote/PLprobe_del_denied?remote=1');
    assert(denied.status === 400, `non-owned delete returned ${denied.status}`);
    assert(!calls.some((call) => call.op === 'playlist/delete'), 'non-owned delete was pushed');
    console.log('unsaved non-owned delete: rejected, no push');

    console.log('owned-playlist-delete probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main().catch((error) => {
  console.error('owned-playlist-delete probe failed:', error);
  process.exitCode = 1;
});

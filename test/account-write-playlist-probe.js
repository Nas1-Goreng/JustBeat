'use strict';

// Phase 3 write probe: remote playlist create/save/rename/add/remove/delete.
// Covers owned mirrors, read-only saved mirrors, local-only mode (signed out or
// useLoginForBrowse off), and rollback for 401/403/network failures.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-write-playlist-'));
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

const TRACK_A = {
  id: 'dQw4w9WgXcQ',
  title: 'Probe song A',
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
const TRACK_C = {
  id: 'kJQP7kiw5Fk',
  title: 'Probe song C',
  artist: 'Probe artist',
  duration: 280,
  thumb: 'https://i.ytimg.com/vi/kJQP7kiw5Fk/hqdefault.jpg',
  type: 'song',
};

const calls = [];
let mode = 'ok';
let pullMode = 'not-owned';
let pulledTracks = [TRACK_A, TRACK_B];

function wire(call, result) {
  return async (...args) => {
    calls.push({ op: call, args });
    if (mode === '401') throw new Error(`Request to /${call} failed with status code 401`);
    if (mode === '403') throw new Error(`Request to /${call} failed with status code 403`);
    if (mode === 'network') throw new Error('fetch failed');
    return result;
  };
}

music.createPlaylist = wire('playlist/create', 'PLprobe_owned_1');
music.savePlaylist = wire('like/like', { success: true });
music.renamePlaylist = wire('browse/edit_playlist', { success: true });
music.addToPlaylist = wire('browse/edit_playlist', { success: true });
music.removeFromPlaylist = wire('browse/edit_playlist', { success: true });
music.deletePlaylist = wire('playlist/delete', { success: true });
music.pullPlaylist = async (id) => {
  calls.push({ op: 'playlist/pull', args: [id] });
  return {
    kind: 'playlist',
    id,
    remotePlaylistId: id,
    remoteOwned: pullMode === 'owned',
    savable: false,
    title: 'Pulled playlist',
    description: '',
    thumb: '',
    tracks: pulledTracks.map((track) => ({ ...track })),
    complete: true,
  };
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

    // Create an owned remote playlist with one track.
    calls.length = 0;
    const created = await post(base, '/api/playlists/remote', {
      id: 'local_probe_owned',
      name: 'Phase 3 probe',
      description: 'write probe',
      track: TRACK_A,
    });
    assert(created.status === 200, `create returned ${created.status}`);
    assert(created.data.pushed === true && created.data.localOnly === false, 'create was not pushed');
    let owned = store.getPlaylist('local_probe_owned');
    assert(owned, 'created playlist is missing locally');
    assert(owned.remotePlaylistId === 'PLprobe_owned_1', 'remote id was not stored');
    assert(owned.remoteOwned === true && owned.remoteSaved === true, 'ownership flags missing');
    assert(owned.tracks.length === 1 && owned.tracks[0].id === TRACK_A.id, 'created track missing');
    assert(calls.length === 1 && calls[0].op === 'playlist/create', 'create push missing');
    assert(
      Array.isArray(calls[0].args[2]) && calls[0].args[2][0] === TRACK_A.id,
      'create did not send the track'
    );
    console.log('create: owned mirror stored, pushed once with track');

    // Add a second track.
    calls.length = 0;
    const added = await post(base, '/api/playlists/remote/local_probe_owned/tracks', { track: TRACK_B });
    assert(added.status === 200 && added.data.pushed === true, 'add was not pushed');
    assert(owned.tracks.length === 2, 'add did not update the local tracks');
    assert(calls.length === 1 && calls[0].op === 'browse/edit_playlist', 'add push missing');
    assert(calls[0].args[0] === 'PLprobe_owned_1', 'add used the wrong remote id');
    console.log('add track: local-first, pushed once');

    // Duplicate add is a local no-op.
    calls.length = 0;
    const duplicate = await post(base, '/api/playlists/remote/local_probe_owned/tracks', { track: TRACK_B });
    assert(duplicate.status === 200 && duplicate.data.pushed === false, 'duplicate add should be a no-op');
    assert(owned.tracks.length === 2, 'duplicate add changed the tracks');
    assert(calls.length === 0, 'duplicate add called YouTube');
    console.log('add duplicate: local no-op, no push');

    // Rename.
    calls.length = 0;
    const renamed = await patch(base, '/api/playlists/remote/local_probe_owned', { name: 'Phase 3 renamed' });
    assert(renamed.status === 200 && renamed.data.pushed === true, 'rename was not pushed');
    assert(owned.name === 'Phase 3 renamed', 'rename was not stored');
    assert(calls.length === 1 && calls[0].op === 'browse/edit_playlist', 'rename push missing');
    assert(calls[0].args[1] === 'Phase 3 renamed', 'rename sent the wrong name');
    console.log('rename: local-first, pushed once');

    // Remove a track.
    calls.length = 0;
    const removed = await del(base, `/api/playlists/remote/local_probe_owned/tracks/${TRACK_A.id}`);
    assert(removed.status === 200 && removed.data.pushed === true, 'remove was not pushed');
    assert(owned.tracks.length === 1 && owned.tracks[0].id === TRACK_B.id, 'remove did not update locally');
    assert(calls.length === 1 && calls[0].op === 'browse/edit_playlist', 'remove push missing');
    assert(calls[0].args[1] === TRACK_A.id, 'remove sent the wrong video id');
    console.log('remove track: local-first, pushed once');

    // Save a playlist the account does not own; it is a read-only mirror.
    calls.length = 0;
    const saved = await post(base, '/api/saved/playlist', {
      saved: true,
      localId: 'local_probe_saved',
      remotePlaylistId: 'PLprobe_saved',
      playlist: { name: 'Someone else playlist', thumb: TRACK_A.thumb, tracks: [TRACK_A] },
    });
    assert(saved.status === 200 && saved.data.pushed === true, 'save playlist was not pushed');
    const mirror = store.getPlaylist('local_probe_saved');
    assert(mirror && mirror.remoteOwned === false, 'saved playlist should not be owned');
    console.log('save remote playlist: read-only mirror stored, pushed once');

    calls.length = 0;
    for (const attempt of [
      patch(base, '/api/playlists/remote/local_probe_saved', { name: 'Nope' }),
      post(base, '/api/playlists/remote/local_probe_saved/tracks', { track: TRACK_B }),
      del(base, `/api/playlists/remote/local_probe_saved/tracks/${TRACK_A.id}`),
    ]) {
      const response = await attempt;
      assert(response.status === 400, `read-only mirror write returned ${response.status}`);
    }
    assert(calls.length === 0, 'read-only mirror writes called YouTube');
    console.log('read-only mirror: rename/add/remove rejected, no calls');

    // An owned mirror (a downloaded account playlist) stays syncMode 'remote'
    // but is editable: add/remove/rename push once and maintain syncedTrackIds.
    const ownedMirror = store.createPlaylist('Owned mirror', '', {
      id: 'local_probe_owned_mirror',
      tracks: [TRACK_A],
      syncMode: 'remote',
      origin: 'youtube',
      remotePlaylistId: 'PLprobe_owned_mirror',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: session.accountEmail,
      syncedTrackIds: [TRACK_A.id],
    });
    calls.length = 0;
    const mirrorAdd = await post(base, '/api/playlists/remote/local_probe_owned_mirror/tracks', {
      track: TRACK_B,
    });
    assert(mirrorAdd.status === 200 && mirrorAdd.data.pushed === true, 'owned mirror add was not pushed');
    assert(ownedMirror.tracks.length === 2, 'owned mirror add did not update locally');
    assert(
      ownedMirror.syncedTrackIds.includes(TRACK_B.id),
      'owned mirror add did not mark the track synced'
    );
    assert(calls.length === 1 && calls[0].op === 'browse/edit_playlist', 'owned mirror add push missing');
    const mirrorRename = await patch(base, '/api/playlists/remote/local_probe_owned_mirror', {
      name: 'Owned mirror renamed',
    });
    assert(mirrorRename.status === 200 && mirrorRename.data.pushed === true, 'owned mirror rename was not pushed');
    assert(ownedMirror.name === 'Owned mirror renamed', 'owned mirror rename was not stored');
    const mirrorRemove = await del(
      base,
      `/api/playlists/remote/local_probe_owned_mirror/tracks/${TRACK_A.id}`
    );
    assert(mirrorRemove.status === 200 && mirrorRemove.data.pushed === true, 'owned mirror remove was not pushed');
    assert(
      !ownedMirror.syncedTrackIds.includes(TRACK_A.id),
      'owned mirror remove did not clear the synced id'
    );
    assert(ownedMirror.tracks.length === 1 && ownedMirror.tracks[0].id === TRACK_B.id, 'owned mirror remove did not update locally');
    console.log('owned mirror: rename/add/remove pushed, synced ids maintained');

    // Removing an owned mirror from the library is local-only: the playlist
    // itself stays on YouTube Music.
    calls.length = 0;
    const unsaveOwned = await post(base, '/api/saved/playlist', {
      saved: false,
      remotePlaylistId: 'PLprobe_owned_mirror',
      playlist: { name: 'Owned mirror', remoteOwned: true },
    });
    assert(unsaveOwned.status === 200, `owned mirror unsave returned ${unsaveOwned.status}`);
    assert(unsaveOwned.data.pushed === false && unsaveOwned.data.localOnly === true, 'owned mirror unsave pushed');
    assert(!store.getPlaylist('local_probe_owned_mirror'), 'owned mirror unsave did not remove locally');
    assert(calls.length === 0, 'owned mirror unsave called YouTube');
    console.log('owned mirror unsave: local only, YouTube playlist kept');

    calls.length = 0;
    const unsaved = await del(base, '/api/playlists/remote/local_probe_saved?remote=1');
    assert(unsaved.status === 200 && unsaved.data.remoteDeleted === true, 'unsave was not pushed');
    assert(!store.getPlaylist('local_probe_saved'), 'unsave did not remove the local mirror');
    assert(
      calls.some((call) => call.op === 'like/like' && call.args[1] === false),
      'unsave push missing'
    );
    assert(
      !calls.some((call) => call.op === 'playlist/delete'),
      'unsave deleted a playlist the account does not own'
    );
    console.log('unsave remote playlist: local removal mirrors YouTube');

    // An owned playlist opened from the account library has no local mirror.
    // Adding a track creates the mirror silently, then pushes the add once.
    pullMode = 'owned';
    pulledTracks = [TRACK_A, TRACK_B];
    calls.length = 0;
    const unsavedAdd = await post(base, '/api/playlists/remote/PLprobe_unsaved_owned/tracks', {
      track: TRACK_C,
    });
    assert(unsavedAdd.status === 200 && unsavedAdd.data.pushed === true, 'unsaved add was not pushed');
    const pulledMirror = store.findPlaylistByRemoteId('PLprobe_unsaved_owned');
    assert(pulledMirror, 'unsaved add did not create a mirror');
    assert(pulledMirror.remoteOwned === true && pulledMirror.remoteSaved === true, 'auto mirror is not owned');
    assert(
      pulledMirror.tracks.some((track) => track.id === TRACK_C.id),
      'auto mirror is missing the added track'
    );
    assert(
      calls.some(
        (call) =>
          call.op === 'browse/edit_playlist' &&
          call.args[0] === 'PLprobe_unsaved_owned' &&
          call.args[1] === TRACK_C.id
      ),
      'unsaved add did not push the track'
    );
    console.log('unsaved owned add: mirror created silently, pushed once');

    calls.length = 0;
    const unsavedRemove = await del(
      base,
      `/api/playlists/remote/${pulledMirror.id}/tracks/${TRACK_C.id}?from=page`
    );
    assert(
      unsavedRemove.status === 200 && unsavedRemove.data.pushed === true,
      'unsaved page remove was not pushed'
    );
    assert(
      !pulledMirror.tracks.some((track) => track.id === TRACK_C.id),
      'unsaved page remove did not update the mirror'
    );
    assert(
      calls.some(
        (call) =>
          call.op === 'browse/edit_playlist' &&
          call.args[0] === 'PLprobe_unsaved_owned' &&
          call.args[1] === TRACK_C.id
      ),
      'unsaved page remove did not push the track'
    );
    console.log('unsaved owned remove: mirror updated, pushed once');

    // A playlist the account does not own cannot create a mirror or a write.
    pullMode = 'not-owned';
    calls.length = 0;
    const deniedUnsaved = await post(base, '/api/playlists/remote/PLprobe_not_owned/tracks', {
      track: TRACK_A,
    });
    assert(deniedUnsaved.status === 400, `non-owned unsaved add returned ${deniedUnsaved.status}`);
    assert(!store.findPlaylistByRemoteId('PLprobe_not_owned'), 'non-owned add created a mirror');
    assert(
      !calls.some((call) => call.op === 'browse/edit_playlist'),
      'non-owned add called YouTube'
    );
    console.log('unsaved non-owned add: rejected, no mirror, no push');

    // Deleting an owned playlist that was never mirrored verifies ownership,
    // deletes it on YouTube, and leaves no local entry.
    pullMode = 'owned';
    calls.length = 0;
    const unsavedDelete = await del(base, '/api/playlists/remote/PLprobe_unsaved_delete?remote=1');
    assert(
      unsavedDelete.status === 200 && unsavedDelete.data.remoteDeleted === true,
      'unsaved delete did not remove the playlist on YouTube'
    );
    assert(
      calls.some((call) => call.op === 'playlist/delete' && call.args[0] === 'PLprobe_unsaved_delete'),
      'unsaved delete did not push the delete'
    );
    assert(!store.findPlaylistByRemoteId('PLprobe_unsaved_delete'), 'unsaved delete left a local entry');
    console.log('unsaved owned delete: verified, deleted on YouTube, no local entry');

    pullMode = 'not-owned';
    calls.length = 0;
    const deniedDelete = await del(base, '/api/playlists/remote/PLprobe_not_owned_delete?remote=1');
    assert(deniedDelete.status === 400, `non-owned unsaved delete returned ${deniedDelete.status}`);
    assert(
      !calls.some((call) => call.op === 'playlist/delete'),
      'non-owned unsaved delete called YouTube delete'
    );
    console.log('unsaved non-owned delete: rejected, no push');

    // Delete an owned playlist locally without touching YouTube.
    calls.length = 0;
    const localDelete = await del(base, '/api/playlists/remote/local_probe_owned');
    assert(localDelete.status === 200, `local delete returned ${localDelete.status}`);
    assert(localDelete.data.remoteDeleted === false && localDelete.data.localOnly === true, 'local delete should not push');
    assert(!store.getPlaylist('local_probe_owned'), 'local delete did not remove the playlist');
    assert(calls.length === 0, 'local delete called YouTube');
    console.log('delete local only: playlist removed, no push');

    // Delete an owned playlist on YouTube as well.
    calls.length = 0;
    const second = await post(base, '/api/playlists/remote', { id: 'local_probe_delete', name: 'Delete me' });
    assert(second.status === 200 && second.data.pushed === true, 'second create failed');
    calls.length = 0;
    const remoteDelete = await del(base, '/api/playlists/remote/local_probe_delete?remote=1');
    assert(remoteDelete.status === 200 && remoteDelete.data.remoteDeleted === true, 'remote delete failed');
    assert(!store.getPlaylist('local_probe_delete'), 'remote delete did not remove the playlist');
    assert(calls.length === 1 && calls[0].op === 'playlist/delete', 'remote delete push missing');
    assert(calls[0].args[0] === 'PLprobe_owned_1', 'remote delete used the wrong id');
    console.log('delete remote too: owned playlist deleted on YouTube');

    // useLoginForBrowse off: every playlist write stays local.
    await patch(base, '/api/settings', { useLoginForBrowse: false });
    calls.length = 0;
    const localCreate = await post(base, '/api/playlists/remote', {
      id: 'local_probe_off',
      name: 'Local only',
      track: TRACK_A,
    });
    assert(localCreate.status === 200, 'local-only create failed');
    assert(localCreate.data.pushed === false && localCreate.data.localOnly === true, 'create should be local-only');
    const off = store.getPlaylist('local_probe_off');
    assert(off && !off.remotePlaylistId, 'local-only create should not get a remote id');
    const localAdd = await post(base, '/api/playlists/remote/local_probe_off/tracks', { track: TRACK_B });
    assert(localAdd.status === 200 && localAdd.data.pushed === false, 'local-only add should not push');
    const localRename = await patch(base, '/api/playlists/remote/local_probe_off', { name: 'Still local' });
    assert(localRename.status === 200 && localRename.data.pushed === false, 'local-only rename should not push');
    assert(off.tracks.length === 2 && off.name === 'Still local', 'local-only mutations were not stored');
    assert(calls.length === 0, 'useLoginForBrowse=false still called YouTube');
    console.log('useLoginForBrowse=false: create/add/rename local-only, no calls');
    await patch(base, '/api/settings', { useLoginForBrowse: true });

    // Signed out: writes are accepted locally but never pushed.
    account.clearSession();
    server.syncMusicAuth();
    calls.length = 0;
    const signedOut = await post(base, '/api/playlists/remote', { id: 'local_probe_out', name: 'Signed out' });
    assert(signedOut.status === 200 && signedOut.data.localOnly === true, 'signed-out create should be local-only');
    assert(calls.length === 0, 'signed-out create called YouTube');
    console.log('signed out: create local-only, no calls');
    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();

    // 401 on rename rolls back and clears the session.
    store.createPlaylist('Rollback', '', {
      id: 'local_probe_rollback',
      remotePlaylistId: 'PLprobe_rollback',
      remoteOwned: true,
      remoteSaved: true,
      tracks: [TRACK_A],
    });
    mode = '401';
    const expired = await patch(base, '/api/playlists/remote/local_probe_rollback', { name: 'Expired rename' });
    assert(expired.status === 401, `401 rename returned ${expired.status}`);
    assert(expired.data.error === 'Session expired. Please sign in again.', `401 message was ${expired.data.error}`);
    assert(store.getPlaylist('local_probe_rollback').name === 'Rollback', '401 did not roll the rename back');
    assert(!fs.existsSync(path.join(dir, 'account.bin')), '401 did not delete account.bin');
    assert((await get(base, '/api/account')).data.signedIn === false, '401 did not clear account state');
    assertNoSecrets(expired.data, '401 rename response');
    console.log('401: rename rolled back, session cleared');

    // 403 and network roll back without clearing the session.
    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    for (const failure of ['403', 'network']) {
      mode = failure;
      const expectedStatus = failure === '403' ? 403 : 502;
      const expectedMessage =
        failure === '403'
          ? 'YouTube rejected this action. You may need to sign in again or wait a moment.'
          : 'Network error, please try again.';
      const failed = await post(base, '/api/playlists/remote/local_probe_rollback/tracks', { track: TRACK_B });
      assert(failed.status === expectedStatus, `${failure} add returned ${failed.status}`);
      assert(failed.data.error === expectedMessage, `${failure} add message was ${failed.data.error}`);
      assert(
        store.getPlaylist('local_probe_rollback').tracks.length === 1,
        `${failure} did not roll the add back`
      );
      assert(fs.existsSync(path.join(dir, 'account.bin')), `${failure} should not clear the session`);
      console.log(`${failure}: add rolled back, session preserved`);
    }

    mode = 'ok';
    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    console.log('account-write-playlist probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('account-write-playlist probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

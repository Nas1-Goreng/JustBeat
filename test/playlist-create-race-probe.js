'use strict';

// Throwaway probe for the synced-playlist create race. A remote create is held
// open while a rename, a track add and a delete arrive. The server must wait
// for the YouTube id instead of treating those writes as local only, must clean
// up an orphaned remote copy, and must not leave a phantom ON playlist when the
// create fails.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-create-race-'));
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

const EMAIL = 'race-probe@example.com';
const session = {
  cookie: 'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
  visitorData: 'probe-visitor',
  dataSyncId: 'probe-page||probe-user',
  userAgent: 'JustBeatRaceProbe/1.0',
  accountName: 'Race Probe',
  accountEmail: EMAIL,
  accountChannelHandle: '@race-probe',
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

const calls = [];
let createGate = null;
let createResult = 'PLrace_created';
let createFailure = null;

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

music.createPlaylist = async (...args) => {
  calls.push({ op: 'playlist/create', args });
  if (createGate) await createGate.promise;
  if (createFailure) throw createFailure;
  return createResult;
};
music.renamePlaylist = async (...args) => {
  calls.push({ op: 'playlist/rename', args });
  return { success: true };
};
music.addToPlaylist = async (...args) => {
  calls.push({ op: 'playlist/add', args });
  return { success: true };
};
music.removeFromPlaylist = async (...args) => {
  calls.push({ op: 'playlist/remove', args });
  return { success: true };
};
music.deletePlaylist = async (...args) => {
  calls.push({ op: 'playlist/delete', args });
  return { success: true };
};
music.savePlaylist = async (...args) => {
  calls.push({ op: 'playlist/save', args });
  return { success: true };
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

const ops = () => calls.map((call) => call.op);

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

    // A rename and a track add that arrive while the remote create is open must
    // wait for the YouTube id and then push, not fall back to the local route.
    calls.length = 0;
    createGate = deferred();
    createFailure = null;
    createResult = 'PLrace_edit';
    const createEdit = post(base, '/api/playlists/remote', {
      id: 'local_race_edit',
      name: 'Race edit',
      syncMode: 'on',
      track: TRACK_A,
    });
    await waitFor(() => ops().includes('playlist/create'), 'create start');
    const rename = patch(base, '/api/playlists/remote/local_race_edit', {
      name: 'Renamed during create',
    });
    const add = post(base, '/api/playlists/remote/local_race_edit/tracks', { track: TRACK_B });
    await sleep(150);
    assert(!ops().includes('playlist/rename'), 'rename must wait for the remote id');
    assert(!ops().includes('playlist/add'), 'add must wait for the remote id');
    const waiting = store.getPlaylist('local_race_edit');
    assert(waiting && !waiting.remotePlaylistId, 'playlist should still be unlinked while the create is open');
    createGate.resolve();
    createGate = null;
    const createdEdit = await createEdit;
    const renamed = await rename;
    const added = await add;
    assert(createdEdit.status === 200, `edit create returned ${createdEdit.status}`);
    assert(renamed.status === 200, `rename returned ${renamed.status}: ${JSON.stringify(renamed.data)}`);
    assert(added.status === 200, `add returned ${added.status}: ${JSON.stringify(added.data)}`);
    const editOps = ops();
    assert(
      editOps.indexOf('playlist/rename') > editOps.indexOf('playlist/create'),
      'rename must push after the create resolves'
    );
    assert(
      editOps.indexOf('playlist/add') > editOps.indexOf('playlist/create'),
      'add must push after the create resolves'
    );
    const edited = store.getPlaylist('local_race_edit');
    assert(edited.remotePlaylistId === 'PLrace_edit', 'playlist should adopt the remote id');
    assert(edited.remoteOwned === true, 'created playlist should be owned remotely');
    assert(edited.name === 'Renamed during create', 'rename should survive the create response');
    assert(
      edited.tracks.map((track) => track.id).join(',') === `${TRACK_A.id},${TRACK_B.id}`,
      'both tracks should remain in order'
    );
    assert(
      edited.syncedTrackIds.includes(TRACK_A.id) && edited.syncedTrackIds.includes(TRACK_B.id),
      'both pushed tracks should be marked synced'
    );
    console.log('edit during create: rename and add waited, then pushed');

    // A remote delete that lands while the create is open must wait for the
    // link, let the create clean up the orphan, and report the remote delete.
    calls.length = 0;
    createGate = deferred();
    createFailure = null;
    createResult = 'PLrace_delete';
    const createDelete = post(base, '/api/playlists/remote', {
      id: 'local_race_delete',
      name: 'Race delete',
      syncMode: 'on',
      track: TRACK_A,
    });
    await waitFor(() => ops().includes('playlist/create'), 'delete create start');
    const remove = del(base, '/api/playlists/remote/local_race_delete?remote=1');
    await sleep(150);
    assert(!ops().includes('playlist/delete'), 'delete must wait for the remote id');
    assert(!store.getPlaylist('local_race_delete'), 'delete should remove the local entry immediately');
    createGate.resolve();
    createGate = null;
    const createdDelete = await createDelete;
    const removed = await remove;
    assert(createdDelete.status === 200, `delete create returned ${createdDelete.status}`);
    assert(removed.status === 200, `delete returned ${removed.status}: ${JSON.stringify(removed.data)}`);
    assert(createdDelete.data?.deleted === true, 'create response should report the deletion');
    assert(removed.data?.remoteDeleted === true, 'delete should report the remote copy removed');
    assert(!store.getPlaylist('local_race_delete'), 'playlist must stay deleted');
    const deleteCalls = calls.filter((call) => call.op === 'playlist/delete');
    assert(deleteCalls.length === 1, `expected one remote delete, got ${deleteCalls.length}`);
    assert(deleteCalls[0].args[0] === 'PLrace_delete', 'remote delete should use the created id');
    console.log('remote delete during create: waited, cleaned up the orphan');

    // A local-only delete keeps the YouTube copy: the create must not treat the
    // missing local entry as an orphan.
    calls.length = 0;
    createGate = deferred();
    createFailure = null;
    createResult = 'PLrace_keep';
    const createKeep = post(base, '/api/playlists/remote', {
      id: 'local_race_keep',
      name: 'Race keep',
      syncMode: 'on',
      track: TRACK_A,
    });
    await waitFor(() => ops().includes('playlist/create'), 'keep create start');
    const keep = del(base, '/api/playlists/remote/local_race_keep?remote=0');
    await sleep(100);
    createGate.resolve();
    createGate = null;
    const createdKeep = await createKeep;
    const kept = await keep;
    assert(createdKeep.status === 200, `keep create returned ${createdKeep.status}`);
    assert(kept.status === 200, `keep delete returned ${kept.status}`);
    assert(!ops().includes('playlist/delete'), 'local-only delete must not remove the YouTube copy');
    assert(kept.data?.localOnly === true, 'local-only delete should report localOnly');
    assert(!store.getPlaylist('local_race_keep'), 'playlist must stay deleted locally');
    console.log('local-only delete during create: YouTube copy kept');

    // A failed create must not leave a phantom ON playlist, and a rename that
    // waited on it must fail instead of returning a detached success.
    calls.length = 0;
    createGate = deferred();
    createFailure = new Error('fetch failed');
    const createFail = post(base, '/api/playlists/remote', {
      id: 'local_race_fail',
      name: 'Race fail',
      syncMode: 'on',
      track: TRACK_A,
    });
    await waitFor(() => ops().includes('playlist/create'), 'fail create start');
    const renameFail = patch(base, '/api/playlists/remote/local_race_fail', {
      name: 'Rename while failing',
    });
    const addFail = post(base, '/api/playlists/remote/local_race_fail/tracks', { track: TRACK_B });
    await sleep(100);
    createGate.resolve();
    createGate = null;
    const failed = await createFail;
    const failedRename = await renameFail;
    const failedAdd = await addFail;
    assert(failed.status === 502, `failed create returned ${failed.status}: ${JSON.stringify(failed.data)}`);
    assert(failedRename.status === 404, `rename after failed create returned ${failedRename.status}`);
    assert(failedAdd.status === 404, `add after failed create returned ${failedAdd.status}`);
    assert(!store.getPlaylist('local_race_fail'), 'failed create must not leave a playlist');
    assert((await get(base, '/api/account')).data.signedIn === true, 'network failure must keep the session');
    console.log('failed create: no phantom playlist, waiting writes got 404');

    console.log('playlist create race probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

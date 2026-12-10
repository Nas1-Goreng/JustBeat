'use strict';

// Phase 4 playlist sync probe. Covers immutable OFF/ON modes, ON creation,
// pull merge (including local-only tracks), stale pulls, mirror refresh,
// account mismatch, network/not-found failures, and signed-out behavior.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-sync-'));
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

const EMAIL = 'sync-probe@example.com';
const session = {
  cookie: 'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
  visitorData: 'probe-visitor',
  dataSyncId: 'probe-page||probe-user',
  userAgent: 'JustBeatSyncProbe/1.0',
  accountName: 'Sync Probe',
  accountEmail: EMAIL,
  accountChannelHandle: '@sync-probe',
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
  duration: 279,
  thumb: 'https://i.ytimg.com/vi/kJQP7kiw5Fk/hqdefault.jpg',
  type: 'song',
};
const TRACK_D = {
  id: 'JGwWNGJdvx8',
  title: 'Probe song D',
  artist: 'Probe artist',
  duration: 237,
  thumb: 'https://i.ytimg.com/vi/JGwWNGJdvx8/hqdefault.jpg',
  type: 'song',
};
const TRACK_E = {
  id: 'RgKAFK5djSk',
  title: 'Probe song E',
  artist: 'Probe artist',
  duration: 201,
  thumb: 'https://i.ytimg.com/vi/RgKAFK5djSk/hqdefault.jpg',
  type: 'song',
};

const calls = [];
let mode = 'ok';
let pullResult = null;

function wire(call, result) {
  return async (...args) => {
    calls.push({ op: call, args });
    if (mode === '401') throw new Error(`Request to /${call} failed with status code 401`);
    if (mode === '403') throw new Error(`Request to /${call} failed with status code 403`);
    if (mode === 'network') throw new Error('fetch failed');
    return result;
  };
}

music.createPlaylist = wire('playlist/create', 'PLprobe_created');
music.savePlaylist = wire('like/like', { success: true });
music.renamePlaylist = wire('browse/edit_playlist', { success: true });
music.addToPlaylist = wire('browse/edit_playlist', { success: true });
music.removeFromPlaylist = wire('browse/edit_playlist', { success: true });
music.deletePlaylist = wire('playlist/delete', { success: true });
let accountLibraryPlaylists = [];
music.createClient = async () => ({});
music.safeGetLibrary = async () => {
  calls.push({ op: 'library/get', args: [] });
  return { playlists: accountLibraryPlaylists, empty: accountLibraryPlaylists.length === 0 };
};
music.pullPlaylist = async (...args) => {
  calls.push({ op: 'playlist/pull', args });
  if (mode === 'network') throw new Error('fetch failed');
  if (mode === 'not-found') {
    throw new music.MusicWriteError('Playlist not found', { code: 'not-found', status: 404 });
  }
  return pullResult;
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
  for (const secret of ['probe-secret', 'probe-visitor', 'probe-page', 'JustBeatSyncProbe/1.0']) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
}

function ids(playlist) {
  return playlist.tracks.map((track) => track.id);
}

async function main() {
  console.log('dir:', dir);

  // The playlist page only offers Save when the header carries the bookmark
  // toggle. Your own playlists and system lists have no toggle; /like/like on
  // them is rejected upstream with 403/404.
  const publicPage = music.mapPlaylistPage(
    {
      header: {
        type: 'MusicResponsiveHeader',
        title: { text: 'Public playlist' },
        buttons: [{ type: 'ToggleButton' }, { type: 'MusicPlayButton' }, { type: 'Menu' }],
      },
    },
    'VLPLprobe_public'
  );
  const ownedPage = music.mapPlaylistPage(
    {
      header: {
        type: 'MusicResponsiveHeader',
        title: { text: 'Owned playlist' },
        buttons: [{ type: 'Button' }, { type: 'MusicPlayButton' }, { type: 'Menu' }],
      },
    },
    'VLPLprobe_owned'
  );
  assert(publicPage.savable === true, 'public playlist should be savable');
  assert(ownedPage.savable === false, 'owned playlist should not be savable');
  const translated = music.mapSavePlaylistError({ status: 403, code: 'forbidden' }, true);
  assert(translated.status === 400, 'owned save should map to a 400');
  assert(/can't be saved/.test(translated.message), 'owned save should have a clear message');
  assert(
    music.mapSavePlaylistError({ status: 403, code: 'forbidden' }, false).status === 403,
    'unsave errors should keep their status'
  );
  console.log('playlist page: savable flag follows the bookmark toggle');

  // Migration: old owned playlists become ON, old saved mirrors become remote,
  // and anything without a remote id becomes OFF with no remote metadata.
  const migrationFile = path.join(dir, 'migration.json');
  fs.writeFileSync(
    migrationFile,
    JSON.stringify({
      playlists: [
        {
          id: 'local_old_owned',
          name: 'Old owned',
          remotePlaylistId: 'PLold_owned',
          remoteOwned: true,
          remoteSaved: true,
          tracks: [TRACK_A],
        },
        {
          id: 'local_old_saved',
          name: 'Old saved',
          remotePlaylistId: 'VLPLold_saved',
          remoteOwned: false,
          remoteSaved: true,
          tracks: [TRACK_B],
        },
        { id: 'local_old_local', name: 'Old local', tracks: [TRACK_C] },
      ],
    })
  );
  const migrated = new Store(migrationFile);
  const oldOwned = migrated.getPlaylist('local_old_owned');
  const oldSaved = migrated.getPlaylist('local_old_saved');
  const oldLocal = migrated.getPlaylist('local_old_local');
  assert(oldOwned.syncMode === 'on' && oldOwned.origin === 'user', 'owned migration should be ON');
  assert(oldSaved.syncMode === 'remote' && oldSaved.origin === 'youtube', 'saved migration should be remote');
  assert(oldSaved.remotePlaylistId === 'PLold_saved', 'saved migration should strip VL');
  assert(oldLocal.syncMode === 'off' && oldLocal.origin === 'user', 'plain migration should be OFF');
  assert(oldOwned.syncedTrackIds[0] === TRACK_A.id, 'owned migration should seed synced ids');
  console.log('migration: owned -> ON, saved -> remote, local -> OFF');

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

    // OFF creation uses the local route and never calls YouTube.
    calls.length = 0;
    const off = await post(base, '/api/playlists', {
      id: 'local_probe_off_create',
      name: 'Local probe',
      syncMode: 'off',
      track: TRACK_A,
    });
    assert(off.status === 200, `OFF create returned ${off.status}`);
    assert(off.data.syncMode === 'off' && off.data.origin === 'user', 'OFF create stored the wrong mode');
    assert(!off.data.remotePlaylistId && off.data.syncedTrackIds.length === 0, 'OFF create kept remote metadata');
    assert(calls.length === 0, 'OFF create called YouTube');
    console.log('create OFF: local only, no calls');

    // ON creation requires an account and pushes once.
    calls.length = 0;
    const on = await post(base, '/api/playlists/remote', {
      id: 'local_probe_on_create',
      name: 'Synced probe',
      syncMode: 'on',
      track: TRACK_A,
    });
    assert(on.status === 200 && on.data.pushed === true, `ON create returned ${on.status}`);
    const onPlaylist = store.getPlaylist('local_probe_on_create');
    assert(onPlaylist.syncMode === 'on' && onPlaylist.remotePlaylistId === 'PLprobe_created', 'ON create missing remote id');
    assert(onPlaylist.remoteAccountId === EMAIL, 'ON create missing account id');
    assert(onPlaylist.syncedTrackIds.length === 1 && onPlaylist.syncedTrackIds[0] === TRACK_A.id, 'ON create missing synced id');
    assert(calls.length === 1 && calls[0].op === 'playlist/create', 'ON create did not push');
    console.log('create ON: pushed once, account and synced ids stored');

    // Sync mode is immutable through both edit routes.
    const localMode = await patch(base, '/api/playlists/local_probe_off_create', { syncMode: 'on' });
    assert(localMode.status === 400 && localMode.data.code === 'sync-mode-immutable', 'local syncMode change was accepted');
    const remoteMode = await patch(base, '/api/playlists/remote/local_probe_on_create', { syncMode: 'off' });
    assert(remoteMode.status === 400 && remoteMode.data.code === 'sync-mode-immutable', 'remote syncMode change was accepted');
    console.log('immutability: syncMode edits rejected with 400');

    // Pull merge removes remote deletions, appends remote additions, preserves
    // local-only tracks, and adopts YouTube's order for common entries. It also
    // refreshes the playlist entry id so a later move can target it.
    store.createPlaylist('Pull merge', '', {
      id: 'local_probe_pull',
      syncMode: 'on',
      remotePlaylistId: 'PLprobe_pull',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: EMAIL,
      tracks: [TRACK_A, TRACK_B, TRACK_C],
      syncedTrackIds: [TRACK_A.id, TRACK_B.id, TRACK_C.id],
    });
    store.addToPlaylist('local_probe_pull', TRACK_E);
    calls.length = 0;
    mode = 'ok';
    pullResult = {
      title: 'Pull merge',
      description: '',
      thumb: TRACK_B.thumb,
      total: 2,
      complete: true,
      tracks: [
        { ...TRACK_D, setVideoId: 'sv-d' },
        { ...TRACK_B, setVideoId: 'sv-b' },
      ],
    };
    const pulled = await post(base, '/api/playlists/local_probe_pull/sync', {});
    assert(pulled.status === 200 && pulled.data.synced === true, `pull returned ${pulled.status}`);
    assert(pulled.data.added === 1 && pulled.data.removed === 2, 'pull counts are wrong');
    assert(
      JSON.stringify(pulled.data.removedIds) === JSON.stringify([TRACK_A.id, TRACK_C.id]),
      'pull removedIds are wrong'
    );
    const merged = store.getPlaylist('local_probe_pull');
    assert(
      JSON.stringify(ids(merged)) === JSON.stringify([TRACK_D.id, TRACK_B.id, TRACK_E.id]),
      `merged order is ${ids(merged).join(',')}`
    );
    assert(
      merged.tracks[0].setVideoId === 'sv-d' && merged.tracks[1].setVideoId === 'sv-b',
      'pull did not hydrate the playlist entry ids'
    );
    assert(
      JSON.stringify(merged.syncedTrackIds) === JSON.stringify([TRACK_D.id, TRACK_B.id]),
      'synced ids were not replaced by the remote list'
    );
    assert(merged.lastSyncedAt > 0, 'lastSyncedAt was not stored');
    assert(calls.length === 1 && calls[0].op === 'playlist/pull', 'pull did not call YouTube once');
    console.log('pull merge: remote order adopted, removed 2, added 1, entry ids hydrated');

    // A remote reorder with the same track set updates the local order too.
    store.createPlaylist('Remote order', '', {
      id: 'local_probe_order',
      syncMode: 'on',
      remotePlaylistId: 'PLprobe_order',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: EMAIL,
      tracks: [
        { ...TRACK_A, setVideoId: 'sv-a' },
        { ...TRACK_B, setVideoId: 'sv-b' },
        { ...TRACK_C, setVideoId: 'sv-c' },
      ],
      syncedTrackIds: [TRACK_A.id, TRACK_B.id, TRACK_C.id],
    });
    pullResult = {
      title: 'Remote order',
      description: '',
      thumb: TRACK_A.thumb,
      total: 3,
      complete: true,
      tracks: [
        { ...TRACK_C, setVideoId: 'sv-c' },
        { ...TRACK_A, setVideoId: 'sv-a' },
        { ...TRACK_B, setVideoId: 'sv-b' },
      ],
    };
    const reordered = await post(base, '/api/playlists/local_probe_order/sync', {});
    assert(
      reordered.status === 200 && reordered.data.synced === true,
      `remote order pull returned ${reordered.status}`
    );
    assert(reordered.data.changed === true, 'remote reorder was not reported as a change');
    assert(
      reordered.data.added === 0 && reordered.data.removed === 0,
      'remote reorder changed the track set'
    );
    assert(
      JSON.stringify(ids(store.getPlaylist('local_probe_order'))) ===
        JSON.stringify([TRACK_C.id, TRACK_A.id, TRACK_B.id]),
      `remote reorder order is ${ids(store.getPlaylist('local_probe_order')).join(',')}`
    );
    console.log('remote reorder: same tracks, YouTube order adopted');

    // A local write during the pull invalidates the result.
    store.createPlaylist('Stale pull', '', {
      id: 'local_probe_stale',
      syncMode: 'on',
      remotePlaylistId: 'PLprobe_stale',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: EMAIL,
      tracks: [TRACK_A],
      syncedTrackIds: [TRACK_A.id],
    });
    store.getPlaylist('local_probe_stale').updatedAt = Date.now() - 1000;
    let resolvePull = null;
    music.pullPlaylist = () =>
      new Promise((resolve) => {
        resolvePull = () => resolve({ total: 1, complete: true, tracks: [TRACK_B] });
      });
    const staleRequest = post(base, '/api/playlists/local_probe_stale/sync', {});
    for (let index = 0; index < 100 && !resolvePull; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(resolvePull, 'pull request did not start');
    const renamed = await patch(base, '/api/playlists/remote/local_probe_stale', { name: 'Stale renamed' });
    assert(renamed.status === 200, `rename during pull returned ${renamed.status}`);
    resolvePull();
    const stale = await staleRequest;
    assert(stale.status === 200 && stale.data.stale === true, 'stale pull was not reported');
    const stalePlaylist = store.getPlaylist('local_probe_stale');
    assert(stalePlaylist.name === 'Stale renamed', 'stale pull overwrote the local rename');
    assert(JSON.stringify(ids(stalePlaylist)) === JSON.stringify([TRACK_A.id]), 'stale pull changed tracks');
    console.log('stale pull: local write wins, remote result discarded');

    music.pullPlaylist = async (...args) => {
      calls.push({ op: 'playlist/pull', args });
      if (mode === 'network') throw new Error('fetch failed');
      if (mode === 'not-found') {
        throw new music.MusicWriteError('Playlist not found', { code: 'not-found', status: 404 });
      }
      return pullResult;
    };

    // A saved mirror refreshes metadata and tracks, but stays read-only.
    store.createPlaylist('Mirror before', 'before', {
      id: 'local_probe_mirror',
      syncMode: 'remote',
      origin: 'youtube',
      remotePlaylistId: 'PLprobe_mirror',
      remoteOwned: false,
      remoteSaved: true,
      remoteAccountId: EMAIL,
      thumb: TRACK_A.thumb,
      tracks: [TRACK_A, TRACK_B],
      syncedTrackIds: [TRACK_A.id, TRACK_B.id],
    });
    pullResult = {
      title: 'Mirror after',
      description: 'after',
      thumb: TRACK_C.thumb,
      total: 2,
      complete: true,
      tracks: [TRACK_A, TRACK_C],
    };
    const mirrorPull = await post(base, '/api/playlists/local_probe_mirror/sync', {});
    assert(mirrorPull.status === 200 && mirrorPull.data.synced === true, `mirror pull returned ${mirrorPull.status}`);
    const mirror = store.getPlaylist('local_probe_mirror');
    assert(mirror.name === 'Mirror after' && mirror.description === 'after', 'mirror metadata did not refresh');
    assert(mirror.thumb === TRACK_C.thumb, 'mirror thumb did not refresh');
    assert(JSON.stringify(ids(mirror)) === JSON.stringify([TRACK_A.id, TRACK_C.id]), 'mirror tracks did not refresh');
    const mirrorEdit = await patch(base, '/api/playlists/remote/local_probe_mirror', { name: 'Nope' });
    assert(mirrorEdit.status === 400, 'mirror rename should be rejected');
    console.log('mirror pull: metadata/tracks refreshed, edits still read-only');

    // A playlist linked to another account is never pulled or pushed.
    store.createPlaylist('Other account', '', {
      id: 'local_probe_other',
      syncMode: 'on',
      remotePlaylistId: 'PLprobe_other',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: 'other.account@example.com',
      tracks: [TRACK_A],
      syncedTrackIds: [TRACK_A.id],
    });
    calls.length = 0;
    const mismatch = await post(base, '/api/playlists/local_probe_other/sync', {});
    assert(mismatch.status === 409 && mismatch.data.code === 'account-mismatch', 'account mismatch was not rejected');
    assert(mismatch.data.account === 'other•••@example.com', `mismatch email was ${mismatch.data.account}`);
    assert(!JSON.stringify(mismatch.data).includes('other.account@example.com'), 'mismatch leaked the owner email');
    assert(calls.length === 0, 'account mismatch called YouTube');
    assert(store.getPlaylist('local_probe_other').tracks.length === 1, 'account mismatch changed local tracks');
    console.log('account mismatch: 409 with a masked owner, no calls, local data untouched');

    // The lock covers every write path, not just sync: a stale client cannot
    // rename, add or remove tracks on the previous account's playlist either.
    calls.length = 0;
    const lockedRename = await patch(base, '/api/playlists/remote/local_probe_other', {
      name: 'Renamed by the wrong account',
    });
    assert(lockedRename.status === 409, `locked rename returned ${lockedRename.status}`);
    assert(store.getPlaylist('local_probe_other').name === 'Other account', 'locked rename changed the name');
    const lockedLocalRename = await patch(base, '/api/playlists/local_probe_other', {
      description: 'nope',
    });
    assert(lockedLocalRename.status === 409, `locked local rename returned ${lockedLocalRename.status}`);
    const lockedAdd = await post(base, '/api/playlists/remote/local_probe_other/tracks', {
      track: TRACK_B,
    });
    assert(lockedAdd.status === 409, `locked add returned ${lockedAdd.status}`);
    assert(
      !store.getPlaylist('local_probe_other').tracks.some((entry) => entry.id === TRACK_B.id),
      'locked add changed the tracks'
    );
    const lockedRemove = await del(
      base,
      `/api/playlists/remote/local_probe_other/tracks/${TRACK_A.id}?from=page`
    );
    assert(lockedRemove.status === 409, `locked remove returned ${lockedRemove.status}`);
    assert(
      store.getPlaylist('local_probe_other').tracks.some((entry) => entry.id === TRACK_A.id),
      'locked remove changed the tracks'
    );
    assert(calls.length === 0, 'a locked write called YouTube');
    console.log('account lock: rename/add/remove rejected before mutation');

    // Network failure keeps local tracks and reports retryable inline state.
    mode = 'network';
    calls.length = 0;
    const network = await post(base, '/api/playlists/local_probe_stale/sync', {});
    assert(network.status === 502 && network.data.code === 'network', 'network pull did not return 502');
    assert(store.getPlaylist('local_probe_stale').tracks.length === 1, 'network pull wiped local tracks');
    assert(fs.existsSync(path.join(dir, 'account.bin')), 'network pull cleared the session');
    console.log('network failure: 502, local data preserved');

    // A missing remote playlist is not an expired session.
    mode = 'not-found';
    const missing = await post(base, '/api/playlists/local_probe_stale/sync', {});
    assert(missing.status === 404 && missing.data.code === 'not-found', 'not-found pull returned the wrong status');
    assert(fs.existsSync(path.join(dir, 'account.bin')), 'not-found pull cleared the session');
    assert(store.getPlaylist('local_probe_stale').tracks.length === 1, 'not-found pull wiped local tracks');
    console.log('not-found: 404, session preserved, local data preserved');

    // An incomplete remote page never removes tracks.
    mode = 'ok';
    pullResult = { total: 3, complete: false, tracks: [TRACK_A] };
    const incomplete = await post(base, '/api/playlists/local_probe_stale/sync', {});
    assert(incomplete.status === 502 && incomplete.data.code === 'incomplete', 'incomplete pull was accepted');
    assert(store.getPlaylist('local_probe_stale').tracks.length === 1, 'incomplete pull changed local tracks');
    console.log('incomplete pull: 502, local data preserved');

    // OFF playlists never pull.
    const offSync = await post(base, '/api/playlists/local_probe_off_create/sync', {});
    assert(offSync.status === 400 && offSync.data.code === 'local-only', 'OFF pull was accepted');
    console.log('OFF pull: rejected with local-only');

    // A track added while signed out is local only. Removing it after signing
    // back in must not push to YouTube or roll the local removal back.
    account.clearSession();
    server.syncMusicAuth();
    calls.length = 0;
    const localOnlyAdd = await post(base, '/api/playlists/remote/local_probe_on_create/tracks', {
      track: TRACK_B,
    });
    assert(localOnlyAdd.status === 200, `signed-out add returned ${localOnlyAdd.status}`);
    assert(localOnlyAdd.data.pushed === false && localOnlyAdd.data.localOnly === true, 'signed-out add pushed');
    const withLocalOnly = store.getPlaylist('local_probe_on_create');
    assert(ids(withLocalOnly).includes(TRACK_B.id), 'signed-out add did not stay local');
    assert(!withLocalOnly.syncedTrackIds.includes(TRACK_B.id), 'signed-out add was marked synced');
    assert(calls.length === 0, 'signed-out add called YouTube');

    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    calls.length = 0;
    const localOnlyRemove = await request(
      base,
      'DELETE',
      `/api/playlists/remote/local_probe_on_create/tracks/${TRACK_B.id}`
    );
    assert(localOnlyRemove.status === 200, `local-only remove returned ${localOnlyRemove.status}`);
    assert(
      localOnlyRemove.data.pushed === false && localOnlyRemove.data.localOnly === true,
      'local-only remove pushed'
    );
    assert(!ids(store.getPlaylist('local_probe_on_create')).includes(TRACK_B.id), 'local-only remove stayed');
    assert(calls.length === 0, 'local-only remove called YouTube');

    // A synced track still pushes its removal once.
    calls.length = 0;
    const syncedRemove = await request(
      base,
      'DELETE',
      `/api/playlists/remote/local_probe_on_create/tracks/${TRACK_A.id}`
    );
    assert(syncedRemove.status === 200 && syncedRemove.data.pushed === true, 'synced remove did not push');
    assert(
      calls.length === 1 && calls[0].op === 'browse/edit_playlist',
      'synced remove did not call YouTube once'
    );
    assert(
      calls[0].args[0] === 'PLprobe_created' && calls[0].args[1] === TRACK_A.id,
      'synced remove used the wrong ids'
    );
    const afterSynced = store.getPlaylist('local_probe_on_create');
    assert(!ids(afterSynced).includes(TRACK_A.id), 'synced remove stayed locally');
    assert(!afterSynced.syncedTrackIds.includes(TRACK_A.id), 'synced id was not cleared');

    // Removing an id that is not in the list is a local no-op.
    calls.length = 0;
    const missingRemove = await request(
      base,
      'DELETE',
      `/api/playlists/remote/local_probe_on_create/tracks/${TRACK_C.id}`
    );
    assert(missingRemove.status === 200 && missingRemove.data.pushed === false, 'missing remove pushed');
    assert(calls.length === 0, 'missing remove called YouTube');
    console.log('remove: local-only tracks stay local, synced tracks push once');

    // A remote delete must invalidate the account playlist memo and the disk
    // snapshot. Otherwise the sidebar keeps a ghost cloud row for a playlist
    // that no longer exists on YouTube.
    accountLibraryPlaylists = [
      { id: 'VLPLprobe_ghost', title: 'Ghost playlist', thumb: '', trackCount: 1 },
    ];
    store.createPlaylist('Ghost playlist', '', {
      id: 'local_probe_ghost',
      syncMode: 'on',
      remotePlaylistId: 'PLprobe_ghost',
      remoteOwned: true,
      remoteSaved: true,
      remoteAccountId: EMAIL,
      tracks: [TRACK_A],
      syncedTrackIds: [TRACK_A.id],
    });
    calls.length = 0;
    const primed = await get(base, '/api/account/playlists');
    assert(primed.status === 200 && primed.data.playlists.length === 1, 'account playlist memo was not primed');
    assert(
      calls.some((entry) => entry.op === 'library/get'),
      'priming did not read the account library'
    );
    calls.length = 0;
    const ghostDelete = await del(base, '/api/playlists/remote/local_probe_ghost?remote=1');
    assert(
      ghostDelete.status === 200 && ghostDelete.data.remoteDeleted === true,
      `ghost delete returned ${ghostDelete.status}`
    );
    accountLibraryPlaylists = [];
    const afterDelete = await get(base, '/api/account/playlists');
    assert(
      afterDelete.status === 200 && afterDelete.data.playlists.length === 0,
      'deleted playlist was still served from the account memo'
    );
    assert(
      calls.some((entry) => entry.op === 'library/get'),
      'account playlist memo was not invalidated'
    );
    const cachedAfterDelete = await get(base, '/api/account/playlists?cached=true');
    assert(
      cachedAfterDelete.data.playlists.length === 0,
      'disk snapshot still listed the deleted playlist'
    );
    console.log('remote delete: account playlist memo and disk snapshot invalidated');

    // Signed out, ON creation and pull are rejected rather than downgraded.
    account.clearSession();
    server.syncMusicAuth();
    calls.length = 0;
    const signedOutOn = await post(base, '/api/playlists/remote', {
      id: 'local_probe_signed_out',
      name: 'Signed out ON',
      syncMode: 'on',
    });
    assert(signedOutOn.status === 401 && signedOutOn.data.code === 'auth', 'signed-out ON create was accepted');
    assert(!store.getPlaylist('local_probe_signed_out'), 'signed-out ON create left a local playlist');
    const signedOutPull = await post(base, '/api/playlists/local_probe_pull/sync', {});
    assert(signedOutPull.status === 401, 'signed-out pull was accepted');
    assert(calls.length === 0, 'signed-out ON operations called YouTube');
    console.log('signed out: ON create and pull rejected, no calls');

    account.saveSession({ ...session, savedAt: Date.now() });
    server.syncMusicAuth();
    const library = await get(base, '/api/library');
    assertNoSecrets(library.data, 'GET /api/library');
    for (const playlist of library.data.playlists) {
      assert(['off', 'on', 'remote'].includes(playlist.syncMode), `library playlist ${playlist.id} lacks syncMode`);
    }
    console.log('playlist-sync probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('playlist-sync probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

'use strict';

// Playlist reorder API probe. Covers the local OFF move, the same-position
// no-op, validation, read-only mirrors, ON/owned push payloads (predecessor and
// top-of-list successor), local-only tracks, account mismatch, signed-out
// behavior, duplicate setVideoIds and rollback after a failed push.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-reorder-'));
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

const EMAIL = 'reorder-probe@example.com';
const session = {
  cookie: 'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
  visitorData: 'probe-visitor',
  dataSyncId: 'probe-page||probe-user',
  userAgent: 'JustBeatReorderProbe/1.0',
  accountName: 'Reorder Probe',
  accountEmail: EMAIL,
  accountChannelHandle: '@reorder-probe',
  savedAt: Date.now(),
};

function track(id, title, setVideoId) {
  return {
    id,
    title,
    artist: 'Probe artist',
    artists: [{ name: 'Probe artist' }],
    album: null,
    duration: 180,
    thumb: '',
    type: 'song',
    ...(setVideoId ? { setVideoId } : {}),
  };
}

const A = track('dQw4w9WgXcQ', 'Probe A', 'sv-a');
const B = track('9bZkp7q19f0', 'Probe B', 'sv-b');
const C = track('kJQP7kiw5Fk', 'Probe C', 'sv-c');
const L = track('JGwWNGJdvx8', 'Probe Local Only', '');

const liveRemoteId = 'PLprobe_reorder_live_owned';
const livePublicId = 'PLprobe_reorder_live_public';
const liveFailId = 'PLprobe_reorder_live_fail';
const livePage = (overrides = {}) => ({
  kind: 'playlist',
  id: liveRemoteId,
  remotePlaylistId: liveRemoteId,
  title: 'Probe Live Owned',
  description: '',
  thumb: '',
  tracks: [A, B, C],
  owned: true,
  remoteOwned: true,
  ...overrides,
});

const calls = [];
let moveMode = 'ok';
music.movePlaylistVideo = async (playlistId, options) => {
  calls.push({ playlistId, options });
  if (moveMode === 'network') {
    throw new music.MusicWriteError('Network error', { code: 'network', status: 0 });
  }
  return { success: true };
};

const pullCalls = [];
let pullMode = 'ok';
const pullPages = new Map();
music.pullPlaylist = async (playlistId) => {
  pullCalls.push(playlistId);
  if (pullMode === 'network') {
    throw new music.MusicWriteError('Network error', { code: 'network', status: 0 });
  }
  return pullPages.get(playlistId) || { tracks: [A, B, C] };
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
const patch = (base, route, body) => request(base, 'PATCH', route, body);

const ids = (playlist) => playlist.tracks.map((entry) => entry.id);

async function main() {
  console.log('dir:', dir);
  account.init({ dir, safeStorage });
  account.saveSession(session);

  const store = new Store(path.join(dir, 'library.json'));
  const off = store.createPlaylist('Probe OFF', '', {
    id: 'local_probe_reorder_off',
    syncMode: 'off',
    tracks: [A, B, C],
  });
  const on = store.createPlaylist('Probe ON', '', {
    id: 'local_probe_reorder_on',
    syncMode: 'on',
    remotePlaylistId: 'PLprobe_reorder_on',
    remoteOwned: true,
    remoteAccountId: EMAIL,
    tracks: [A, B, C],
  });
  const onLocal = store.createPlaylist('Probe ON local-only', '', {
    id: 'local_probe_reorder_on_local',
    syncMode: 'on',
    remotePlaylistId: 'PLprobe_reorder_on_local',
    remoteOwned: true,
    remoteAccountId: EMAIL,
    syncedTrackIds: [A.id, B.id, C.id],
    tracks: [A, L, B, C],
  });
  const onHydrate = store.createPlaylist('Probe ON hydrate', '', {
    id: 'local_probe_reorder_hydrate',
    syncMode: 'on',
    remotePlaylistId: 'PLprobe_reorder_hydrate',
    remoteOwned: true,
    remoteAccountId: EMAIL,
    syncedTrackIds: [A.id, B.id, C.id],
    tracks: [track(A.id, 'Probe A'), track(B.id, 'Probe B'), track(C.id, 'Probe C'), L],
  });
  const onMismatch = store.createPlaylist('Probe ON mismatch', '', {
    id: 'local_probe_reorder_mismatch',
    syncMode: 'on',
    remotePlaylistId: 'PLprobe_reorder_mismatch',
    remoteOwned: true,
    remoteAccountId: 'someone-else@example.com',
    tracks: [A, B, C],
  });
  const mirror = store.createPlaylist('Probe Read-only mirror', '', {
    id: 'local_probe_reorder_mirror',
    syncMode: 'remote',
    remotePlaylistId: 'PLprobe_reorder_mirror',
    remoteOwned: false,
    tracks: [A, B, C],
  });
  const duplicates = store.createPlaylist('Probe Duplicates', '', {
    id: 'local_probe_reorder_dupes',
    syncMode: 'off',
    tracks: [A, track(A.id, 'Probe A again', 'sv-a2'), B],
  });
  off.updatedAt = 1000;
  on.updatedAt = 1000;
  store.save();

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
    // OFF: a local move never calls YouTube, even while signed in.
    calls.length = 0;
    let result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 200, `OFF top move returned ${result.status}`);
    assert(result.data.changed === true && result.data.pushed === false, 'OFF top move was not local-only');
    assert(ids(result.data.playlist).join(',') === [C.id, A.id, B.id].join(','), 'OFF top order is wrong');
    assert(calls.length === 0, 'OFF move called YouTube');
    console.log('OFF: top move applied locally, no push');

    const unchangedAt = result.data.playlist.updatedAt;
    result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 200, `same-position move returned ${result.status}`);
    assert(result.data.changed === false, 'same-position move reported a change');
    assert(result.data.playlist.updatedAt === unchangedAt, 'same-position move touched updatedAt');
    console.log('same position: no-op, updatedAt untouched');

    result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: A.id,
      predecessorId: B.id,
    });
    assert(result.status === 200 && result.data.changed === true, 'OFF move-after failed');
    assert(ids(result.data.playlist).join(',') === [C.id, B.id, A.id].join(','), 'OFF move-after order is wrong');
    result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: B.id,
      predecessorId: null,
    });
    assert(ids(result.data.playlist).join(',') === [B.id, C.id, A.id].join(','), 'OFF move-to-top order is wrong');
    console.log('OFF: move after a predecessor and back to the top');

    result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: 'not-a-video',
      predecessorId: null,
    });
    assert(result.status === 400, `invalid track returned ${result.status}`);
    result = await patch(base, `/api/playlists/${off.id}/reorder`, {
      trackId: A.id,
      predecessorId: 'not-a-video',
    });
    assert(result.status === 400, `invalid predecessor returned ${result.status}`);
    result = await patch(base, '/api/playlists/local_missing/reorder', {
      trackId: A.id,
      predecessorId: null,
    });
    assert(result.status === 404, `unknown playlist returned ${result.status}`);
    console.log('validation: invalid ids 400, unknown playlist 404');

    // A saved mirror owned by someone else is read-only.
    calls.length = 0;
    result = await patch(base, `/api/playlists/${mirror.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 400, `read-only mirror returned ${result.status}`);
    assert(result.data.code === 'read-only-playlist', 'read-only mirror code is wrong');
    assert(ids(store.getPlaylist(mirror.id)).join(',') === [A.id, B.id, C.id].join(','), 'read-only order changed');
    assert(calls.length === 0, 'read-only mirror called YouTube');
    console.log('read-only mirror: 400 read-only-playlist, order unchanged');

    // ON: top drop has no predecessor, so the first remote entry is the successor.
    calls.length = 0;
    result = await patch(base, `/api/playlists/${on.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
      trackSetVideoId: 'sv-c',
    });
    assert(result.status === 200, `ON top move returned ${result.status}`);
    assert(result.data.pushed === true, 'ON top move was not pushed');
    assert(ids(result.data.playlist).join(',') === [C.id, A.id, B.id].join(','), 'ON top order is wrong');
    assert(calls.length === 1, `ON top move made ${calls.length} calls`);
    assert(calls[0].playlistId === 'PLprobe_reorder_on', 'ON move used the wrong playlist id');
    assert(calls[0].options.setVideoId === 'sv-c', 'ON move used the wrong setVideoId');
    assert(calls[0].options.predecessorSetVideoId === '', 'top move sent a predecessor');
    assert(calls[0].options.successorSetVideoId === 'sv-a', 'top move did not send the first entry as successor');
    console.log('ON: top move pushes ACTION_MOVE_VIDEO_BEFORE target');

    calls.length = 0;
    result = await patch(base, `/api/playlists/${on.id}/reorder`, {
      trackId: B.id,
      predecessorId: C.id,
      trackSetVideoId: 'sv-b',
      predecessorSetVideoId: 'sv-c',
    });
    assert(result.data.pushed === true, 'ON middle move was not pushed');
    assert(ids(result.data.playlist).join(',') === [C.id, B.id, A.id].join(','), 'ON middle order is wrong');
    assert(calls[0].options.predecessorSetVideoId === 'sv-c', 'middle move used the wrong predecessor');
    assert(calls[0].options.successorSetVideoId === '', 'middle move also sent a successor');
    console.log('ON: normal drop pushes ACTION_MOVE_VIDEO_AFTER predecessor');

    // A track added while signed in is in syncedTrackIds but has no setVideoId
    // yet. One pull hydrates it, then the move pushes with the real entry id.
    calls.length = 0;
    pullCalls.length = 0;
    result = await patch(base, `/api/playlists/${onHydrate.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 200 && result.data.pushed === true, 'hydrated move was not pushed');
    assert(pullCalls.length === 1, `hydrated move pulled ${pullCalls.length} times`);
    assert(pullCalls[0] === 'PLprobe_reorder_hydrate', 'hydrated move pulled the wrong playlist');
    assert(ids(result.data.playlist).join(',') === [C.id, A.id, B.id, L.id].join(','), 'hydrated move order is wrong');
    assert(calls.length === 1, `hydrated move made ${calls.length} calls`);
    assert(calls[0].options.setVideoId === 'sv-c', 'hydrated move used the wrong setVideoId');
    assert(calls[0].options.successorSetVideoId === 'sv-a', 'hydrated top move did not use the successor');
    assert(store.getPlaylist(onHydrate.id).tracks[0].setVideoId === 'sv-c', 'hydrated setVideoId was not stored');
    assert(!store.getPlaylist(onHydrate.id).tracks[3].setVideoId, 'local-only track was given a remote setVideoId');
    console.log('missing setVideoId: one pull hydrates synced entries only, then pushes');

    // A failed hydration restores the local order and reports the failure.
    calls.length = 0;
    pullCalls.length = 0;
    for (const entry of store.getPlaylist(onHydrate.id).tracks) delete entry.setVideoId;
    const beforeHydrate = ids(store.getPlaylist(onHydrate.id)).join(',');
    pullMode = 'network';
    result = await patch(base, `/api/playlists/${onHydrate.id}/reorder`, {
      trackId: A.id,
      predecessorId: null,
    });
    pullMode = 'ok';
    assert(result.status === 502 && result.data.code === 'network', `failed hydration returned ${result.status}`);
    assert(ids(store.getPlaylist(onHydrate.id)).join(',') === beforeHydrate, 'failed hydration kept the move');
    assert(calls.length === 0, 'failed hydration still called YouTube');
    console.log('failed hydration: 502, local order restored, no move call');

    // A local-only track has no remote position; the move stays local.
    calls.length = 0;
    pullCalls.length = 0;
    result = await patch(base, `/api/playlists/${onLocal.id}/reorder`, {
      trackId: L.id,
      predecessorId: null,
    });
    assert(result.status === 200 && result.data.pushed === false, 'local-only moved track was pushed');
    assert(ids(result.data.playlist).join(',') === [L.id, A.id, B.id, C.id].join(','), 'local-only move order is wrong');
    assert(calls.length === 0, 'local-only moved track called YouTube');
    assert(pullCalls.length === 0, 'local-only moved track pulled the remote playlist');
    console.log('ON local-only track: local order, no push, no pull');

    // A local-only predecessor is skipped; the nearest remote predecessor wins.
    calls.length = 0;
    store.updatePlaylist(onLocal.id, { tracks: [A, L, B, C] });
    result = await patch(base, `/api/playlists/${onLocal.id}/reorder`, {
      trackId: C.id,
      predecessorId: L.id,
    });
    assert(result.data.pushed === true, 'remote move behind a local-only predecessor was not pushed');
    assert(ids(result.data.playlist).join(',') === [A.id, L.id, C.id, B.id].join(','), 'local predecessor order is wrong');
    assert(calls[0].options.predecessorSetVideoId === 'sv-a', 'local predecessor was sent to YouTube');
    console.log('ON local-only predecessor: skipped to the nearest remote entry');

    // A live owned page with no local mirror is resolved through the pull: the
    // server verifies ownership, creates the mirror silently and pushes the
    // move. The response carries the new local playlist.
    pullPages.set(liveRemoteId, livePage());
    calls.length = 0;
    pullCalls.length = 0;
    result = await patch(base, `/api/playlists/${liveRemoteId}/reorder`, {
      trackId: C.id,
      predecessorId: null,
      trackSetVideoId: 'sv-c',
    });
    assert(result.status === 200, `live owned move returned ${result.status}`);
    assert(result.data.pushed === true, 'live owned move was not pushed');
    assert(result.data.mirrorCreated === true, 'live owned move did not report the mirror');
    const liveMirror = store.findPlaylistByRemoteId(liveRemoteId);
    assert(liveMirror, 'live owned move did not create a mirror');
    assert(result.data.playlist.id === liveMirror.id, 'live move returned another playlist');
    assert(
      liveMirror.syncMode === 'remote' && liveMirror.remoteOwned === true,
      'live mirror is not an owned remote mirror'
    );
    assert(liveMirror.remoteAccountId === EMAIL, 'live mirror has the wrong account');
    assert(
      ids(liveMirror).join(',') === [C.id, A.id, B.id].join(','),
      'live mirror order is wrong'
    );
    assert(pullCalls.join(',') === liveRemoteId, 'live move pulled the wrong playlist');
    assert(calls.length === 1 && calls[0].playlistId === liveRemoteId, 'live move used the wrong id');
    assert(calls[0].options.setVideoId === 'sv-c', 'live move used the wrong setVideoId');
    assert(calls[0].options.predecessorSetVideoId === '', 'live top move sent a predecessor');
    assert(calls[0].options.successorSetVideoId === 'sv-a', 'live top move sent the wrong successor');
    console.log('live owned page: mirror created, top move pushed');

    // A second reorder addressed by the same YouTube id reuses the mirror and
    // does not pull the page again.
    calls.length = 0;
    pullCalls.length = 0;
    result = await patch(base, `/api/playlists/${liveRemoteId}/reorder`, {
      trackId: B.id,
      predecessorId: null,
      trackSetVideoId: 'sv-b',
    });
    assert(result.status === 200 && result.data.pushed === true, 'live reuse move was not pushed');
    assert(result.data.mirrorCreated !== true, 'live reuse move created a second mirror');
    assert(result.data.playlist.id === liveMirror.id, 'live reuse move returned another playlist');
    assert(pullCalls.length === 0, 'live reuse move pulled the page again');
    assert(
      ids(store.getPlaylist(liveMirror.id)).join(',') === [B.id, C.id, A.id].join(','),
      'live reuse move order is wrong'
    );
    assert(calls[0].options.successorSetVideoId === 'sv-c', 'live reuse move sent the wrong successor');
    console.log('live page with a mirror: reused, no pull, pushed again');

    // A public (non-owned) live page is rejected before any mirror or push.
    pullPages.set(livePublicId, livePage({ id: livePublicId, remotePlaylistId: livePublicId, owned: false, remoteOwned: false }));
    calls.length = 0;
    pullCalls.length = 0;
    result = await patch(base, `/api/playlists/${livePublicId}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 400, `non-owned live page returned ${result.status}`);
    assert(result.data.code === 'invalid', 'non-owned live page code is wrong');
    assert(!store.findPlaylistByRemoteId(livePublicId), 'non-owned live page left a mirror');
    assert(calls.length === 0, 'non-owned live page called YouTube');
    console.log('non-owned live page: 400, no mirror, no push');

    // A failed push drops a mirror created for that request.
    pullPages.set(liveFailId, livePage({ id: liveFailId, remotePlaylistId: liveFailId }));
    calls.length = 0;
    pullCalls.length = 0;
    moveMode = 'network';
    result = await patch(base, `/api/playlists/${liveFailId}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    moveMode = 'ok';
    assert(result.status === 502 && result.data.code === 'network', `failed live move returned ${result.status}`);
    assert(!store.findPlaylistByRemoteId(liveFailId), 'failed live move left the mirror behind');
    assert(calls.length === 1, `failed live move made ${calls.length} calls`);
    console.log('failed live move: 502, created mirror dropped');

    // Account mismatch is a hard lock: 409, no push and no local reorder.
    calls.length = 0;
    const mismatchBefore = ids(store.getPlaylist(onMismatch.id)).join(',');
    result = await patch(base, `/api/playlists/${onMismatch.id}/reorder`, {
      trackId: C.id,
      predecessorId: null,
    });
    assert(result.status === 409, `account mismatch returned ${result.status}`);
    assert(result.data.code === 'account-mismatch', 'account mismatch code is wrong');
    assert(!/someone-else@example\.com/.test(result.data.account), 'account mismatch leaked the owner email');
    assert(calls.length === 0, 'account mismatch called YouTube');
    assert(
      ids(store.getPlaylist(onMismatch.id)).join(',') === mismatchBefore,
      'account mismatch reordered the local playlist'
    );
    console.log('account mismatch: 409, order untouched, no push');

    // A failed push restores the previous order.
    calls.length = 0;
    moveMode = 'network';
    const before = ids(store.getPlaylist(on.id)).join(',');
    result = await patch(base, `/api/playlists/${on.id}/reorder`, {
      trackId: A.id,
      predecessorId: null,
    });
    assert(result.status === 502, `failed push returned ${result.status}`);
    assert(result.data.code === 'network', 'failed push code is wrong');
    assert(ids(store.getPlaylist(on.id)).join(',') === before, 'failed push did not restore the order');
    moveMode = 'ok';
    console.log('failed push: 502, local order restored');

    // Signed out: an ON move stays local and makes no call.
    calls.length = 0;
    music.isAuthenticated = () => false;
    result = await patch(base, `/api/playlists/${on.id}/reorder`, {
      trackId: A.id,
      predecessorId: null,
    });
    music.isAuthenticated = () => true;
    assert(result.status === 200 && result.data.pushed === false, 'signed-out move pushed');
    assert(calls.length === 0, 'signed-out move called YouTube');
    console.log('signed out: local order only, no push');

    // Duplicate video ids are matched by setVideoId, not by video id.
    calls.length = 0;
    result = await patch(base, `/api/playlists/${duplicates.id}/reorder`, {
      trackId: A.id,
      predecessorId: B.id,
      trackSetVideoId: 'sv-a',
    });
    assert(result.status === 200 && result.data.changed === true, 'duplicate move failed');
    assert(
      result.data.playlist.tracks.map((entry) => entry.setVideoId).join(',') === 'sv-a2,sv-b,sv-a',
      'duplicate move matched the wrong entry'
    );
    console.log('duplicates: setVideoId selects the exact entry');

    const library = await get(base, '/api/library');
    assert(library.status === 200, '/api/library failed');
    assert(!JSON.stringify(library.data).includes('probe-secret'), 'library leaked a session secret');
    console.log('secret audit: no cookie/visitor values in /api/library');

    console.log('playlist reorder probe: all checks passed');
  } finally {
    server.server.close();
    store.flush();
  }
}

main().catch((error) => {
  console.error('playlist reorder probe failed:', error);
  process.exit(1);
});

'use strict';

// Batch download probe. Boots the real Express routes with a stubbed yt-dlp so
// it can verify dedupe, completed-track skipping, queue counts, queue status
// fields, the account lock, and cancel-all without network access.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { DownloadManager } = require('../lib/downloads');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-download-batch-'));
const store = new Store(path.join(dir, 'library.json'));
const id = (n) => `t${String(n).padStart(10, '0')}`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function stubDownloader() {
  const handles = [];
  const startDownload = ({ id: videoId }) => {
    const promise = new Promise(() => {});
    const handle = { id: videoId, promise, cancel: () => {} };
    handles.push(handle);
    return handle;
  };
  return { handles, startDownload };
}

async function json(base, route, options = {}) {
  const response = await fetch(base + route, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

async function main() {
  console.log('dir:', dir);
  store.patchSettings({ downloadDir: path.join(dir, 'downloads') });

  for (let n = 1; n <= 3; n += 1) {
    const file = path.join(dir, 'downloads', `${id(n)}.m4a`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'probe');
    store.addDownload({
      id: id(n),
      title: `Done ${n}`,
      artist: 'Probe',
      status: 'completed',
      progress: 100,
      file,
      size: 1024,
      error: '',
    });
  }

  const stub = stubDownloader();
  const downloads = new DownloadManager(store, () => path.join(dir, 'downloads'), () => '', {
    startDownload: stub.startDownload,
    cancelDownload: () => true,
    startStaggerMs: 0,
  });

  const handle = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir: path.join(dir, 'covers'),
    audioCacheDir: path.join(dir, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const tracks = [];
    for (let n = 1; n <= 10; n += 1) {
      tracks.push({ id: id(n), title: `Track ${n}`, artist: 'Probe', type: 'song' });
    }

    const first = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({ tracks }),
    });
    assert(first.status === 200, `batch status ${first.status}`);
    assert(first.body.queued === 7, `expected 7 queued, got ${first.body.queued}`);
    assert(first.body.skipped === 3, `expected 3 skipped, got ${first.body.skipped}`);
    assert(first.body.accountMismatch === false, 'batch reported a mismatch without a playlist');
    assert(downloads.activeCount() === 2, `expected 2 active, got ${downloads.activeCount()}`);
    assert(downloads.pendingQueue.length === 5, `expected 5 waiting, got ${downloads.pendingQueue.length}`);
    assert(store.getDownload(id(4)).status === 'downloading', 'first two missing tracks did not start');
    assert(store.getDownload(id(6)).status === 'queued', 'third missing track did not wait');
    console.log('batch dedupe + completed skip + 2-slot queue: ok');

    const listed = await json(base, '/api/downloads');
    assert(listed.status === 200, `downloads status ${listed.status}`);
    const byId = new Map(listed.body.map((entry) => [entry.id, entry]));
    assert(byId.get(id(1)).status === 'completed', 'completed entry changed status');
    assert(byId.get(id(4)).active === true, 'active entry was not marked active');
    assert(byId.get(id(6)).queued === true, 'queued entry was not marked queued');
    assert(byId.get(id(6)).position === 1, `queued position was ${byId.get(id(6)).position}`);
    console.log('downloads route exposes active/queued/position: ok');

    const dedupe = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: [
          tracks[3],
          tracks[3],
          tracks[4],
          tracks[4],
          { id: id(11), title: 'Track 11', artist: 'Probe', type: 'song' },
        ],
      }),
    });
    assert(dedupe.status === 200, `dedupe status ${dedupe.status}`);
    assert(dedupe.body.queued === 1, `expected 1 new track, got ${dedupe.body.queued}`);
    assert(dedupe.body.skipped === 2, `expected 2 in-flight tracks skipped, got ${dedupe.body.skipped}`);
    assert(
      store.data.downloads.filter((entry) => entry.id === id(4)).length === 1,
      'duplicate id created a second download entry'
    );
    console.log('duplicate ids are enqueued once: ok');

    store.data.playlists.push({
      id: 'local_on',
      name: 'Owned elsewhere',
      syncMode: 'on',
      remotePlaylistId: 'PLon',
      remoteOwned: true,
      remoteAccountId: 'owner.account@example.com',
      tracks: [
        { id: id(20), title: 'Foreign 1', type: 'song' },
        { id: id(21), title: 'Foreign 2', type: 'song' },
      ],
    });
    store.data.account.email = 'me@example.com';
    store.save();
    const mismatch = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: [
          { id: id(20), title: 'Foreign 1', type: 'song' },
          { id: id(21), title: 'Foreign 2', type: 'song' },
        ],
        playlistId: 'local_on',
      }),
    });
    assert(mismatch.status === 409, `mismatch status ${mismatch.status}`);
    assert(mismatch.body.code === 'account-mismatch', 'mismatch code is wrong');
    assert(!/owner\.account@example\.com/.test(mismatch.body.account), 'mismatch leaked the owner email');
    assert(/^owner•••@example\.com$/.test(mismatch.body.account), 'mismatch email was not masked');
    assert(!store.getDownload(id(20)), 'locked playlist queued a download');
    console.log('account mismatch blocks the batch and masks the owner email: ok');

    const bad = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({ tracks: 'nope' }),
    });
    assert(bad.status === 400, `non-array batch status ${bad.status}`);

    const cancelled = await json(base, '/api/downloads/batch', { method: 'DELETE' });
    assert(cancelled.status === 200, `cancel status ${cancelled.status}`);
    assert(cancelled.body.cancelled === 8, `expected 8 cancelled, got ${cancelled.body.cancelled}`);
    assert(downloads.activeCount() === 0, 'cancel left an active download');
    assert(downloads.pendingQueue.length === 0, 'cancel left the queue populated');
    assert(
      store.data.downloads
        .filter((entry) => entry.status === 'cancelled')
        .length === 8,
      'not every queued/active entry was cancelled'
    );
    console.log('DELETE /api/downloads/batch clears queued and active downloads: ok');

    const mirrorTracks = [
      { id: id(30), title: 'Mirror 1', artist: 'Probe', type: 'song' },
      { id: id(31), title: 'Mirror 2', artist: 'Probe', type: 'song' },
    ];
    const mirror = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: mirrorTracks,
        remotePlaylistId: 'VLPLmirror',
        localId: 'local_mirror_probe',
        playlist: { name: 'Mirror Probe', description: 'From probe', thumb: '' },
        batchId: 'remote:PLmirror',
        batchTitle: 'Mirror Probe',
      }),
    });
    assert(mirror.status === 200, `mirror batch status ${mirror.status}`);
    assert(mirror.body.queued === 2, `mirror batch queued ${mirror.body.queued}`);
    assert(mirror.body.playlist?.id === 'local_mirror_probe', 'batch did not return the mirror');
    assert(mirror.body.playlist.syncMode === 'remote', 'mirror sync mode is not remote');
    assert(mirror.body.playlist.remoteOwned === false, 'mirror should not be remotely owned');
    assert(mirror.body.playlist.remotePlaylistId === 'PLmirror', 'mirror lost the remote id');
    assert(mirror.body.playlist.tracks.length === 2, 'mirror did not copy the playlist tracks');
    assert(
      store.getDownload(id(30)).playlistId === 'local_mirror_probe',
      'mirror downloads were not linked to the local playlist'
    );
    console.log('account-only batch creates a read-only local mirror: ok');

    const mirrorAgain = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: mirrorTracks,
        remotePlaylistId: 'PLmirror',
        localId: 'local_other_probe',
        playlist: { name: 'Mirror Renamed', description: '', thumb: '' },
      }),
    });
    assert(mirrorAgain.status === 200, `second mirror batch status ${mirrorAgain.status}`);
    assert(mirrorAgain.body.queued === 0 && mirrorAgain.body.skipped === 2, 'second mirror batch re-queued tracks');
    assert(mirrorAgain.body.playlist?.id === 'local_mirror_probe', 'second batch created a duplicate mirror');
    assert(
      store.data.playlists.filter((entry) => entry.remotePlaylistId === 'PLmirror').length === 1,
      'duplicate mirrors were written to the store'
    );
    console.log('mirror creation is idempotent: ok');

    // An account playlist the signed-in user owns becomes an editable mirror.
    const ownedMirror = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: [{ id: id(33), title: 'Owned Mirror 1', artist: 'Probe', type: 'song' }],
        remotePlaylistId: 'PLownedMirror',
        localId: 'local_owned_mirror_probe',
        playlist: { name: 'Owned Mirror', description: '', thumb: '', remoteOwned: true },
        batchId: 'remote:PLownedMirror',
        batchTitle: 'Owned Mirror',
      }),
    });
    assert(ownedMirror.status === 200, `owned mirror batch status ${ownedMirror.status}`);
    assert(ownedMirror.body.playlist?.remoteOwned === true, 'owned batch mirror was not marked owned');
    assert(
      ownedMirror.body.playlist.syncedTrackIds.includes(id(33)),
      'owned batch mirror did not mark its tracks synced'
    );
    console.log('owned account playlist creates an editable mirror: ok');

    // A later owned batch upgrades an existing read-only mirror in place.
    const upgraded = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: mirrorTracks,
        remotePlaylistId: 'PLmirror',
        playlist: { name: 'Mirror Probe', description: '', thumb: '', remoteOwned: true },
      }),
    });
    assert(upgraded.status === 200, `upgrade batch status ${upgraded.status}`);
    assert(upgraded.body.playlist?.remoteOwned === true, 'existing mirror was not upgraded to owned');
    assert(store.getPlaylist('local_mirror_probe').remoteOwned === true, 'upgraded ownership was not stored');
    console.log('owned batch upgrades an existing read-only mirror: ok');

    const systemList = await json(base, '/api/downloads/batch', {
      method: 'POST',
      body: JSON.stringify({
        tracks: [{ id: id(32), title: 'System track', artist: 'Probe', type: 'song' }],
        remotePlaylistId: 'VLLM',
        localId: 'local_lm_probe',
        playlist: { name: 'Liked Music', description: '', thumb: '' },
      }),
    });
    assert(systemList.status === 200, `system list batch status ${systemList.status}`);
    assert(!systemList.body.playlist, 'system list should not create a sidebar mirror');
    assert(!store.findPlaylistByRemoteId('LM'), 'system list mirror leaked into the store');
    console.log('system playlists stay out of the sidebar mirror path: ok');

    const beforeRemove = await json(base, '/api/downloads');
    const completedEntry = beforeRemove.body.find((entry) => entry.status === 'completed');
    const activeEntry = beforeRemove.body.find(
      (entry) => entry.status === 'downloading' || entry.status === 'queued'
    );
    assert(completedEntry && activeEntry, 'remove probe needs one completed and one active entry');
    const completedFile = store.getDownload(completedEntry.id)?.file || '';
    const removed = await json(base, '/api/downloads/remove', {
      method: 'POST',
      body: JSON.stringify({ ids: [completedEntry.id, activeEntry.id, 'missing_entry'] }),
    });
    assert(removed.status === 200, `remove status ${removed.status}`);
    assert(removed.body.deleted === 2, `expected 2 deleted, got ${removed.body.deleted}`);
    assert(removed.body.cancelled === 1, `expected 1 cancelled, got ${removed.body.cancelled}`);
    assert(!store.getDownload(completedEntry.id), 'completed entry survived the bulk remove');
    assert(!store.getDownload(activeEntry.id), 'active entry survived the bulk remove');
    assert(!completedFile || !fs.existsSync(completedFile), 'completed file survived the bulk remove');
    const badRemove = await json(base, '/api/downloads/remove', {
      method: 'POST',
      body: JSON.stringify({ ids: 'nope' }),
    });
    assert(badRemove.status === 400, `non-array remove status ${badRemove.status}`);
    console.log('bulk download remove deletes files and cancels active entries: ok');

    console.log('PROBE PASSED');
  } finally {
    store.flush();
    handle.server.close();
  }
}

main().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  store.flush();
  process.exitCode = 1;
});

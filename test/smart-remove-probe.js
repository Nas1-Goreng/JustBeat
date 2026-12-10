'use strict';

// Smart remove probe. Boots the real Express routes with real completed
// download files and checks the read-only pre-check that decides whether a
// removed track's offline file is still used somewhere else.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { DownloadManager } = require('../lib/downloads');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-smart-remove-'));
const downloadDir = path.join(dir, 'downloads');
fs.mkdirSync(downloadDir, { recursive: true });

const TRACK_A = {
  id: 'probe000001',
  title: 'Probe shared song',
  artist: 'Probe artist',
  duration: 180,
  thumb: '',
  type: 'song',
};
const TRACK_B = {
  id: 'probe000002',
  title: 'Probe standalone song',
  artist: 'Probe artist',
  duration: 200,
  thumb: '',
  type: 'song',
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function writeFile(name) {
  const file = path.join(downloadDir, name);
  fs.writeFileSync(file, Buffer.alloc(2048, 1));
  return file;
}

function addCompletedDownload(store, track, file, playlistId = '') {
  store.addDownload({
    id: track.id,
    title: track.title,
    artist: track.artist,
    duration: track.duration,
    thumb: '',
    status: 'completed',
    progress: 100,
    file,
    playlistId,
    playlistTitle: playlistId ? 'Probe playlist' : '',
    batchId: playlistId,
    batchTitle: playlistId ? 'Probe playlist' : '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

async function get(base, route) {
  const response = await fetch(base + route);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

async function del(base, route) {
  const response = await fetch(base + route, { method: 'DELETE' });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function removalUrl(trackId, { playlistId = '', remotePlaylistId = '' } = {}) {
  const params = new URLSearchParams({ trackId });
  if (playlistId) params.set('playlistId', playlistId);
  if (remotePlaylistId) params.set('remotePlaylistId', remotePlaylistId);
  return `/api/track-removal?${params.toString()}`;
}

async function main() {
  console.log('dir:', dir);

  const store = new Store(path.join(dir, 'library.json'));
  store.patchSettings({ downloadDir });
  const downloads = new DownloadManager(store, () => downloadDir, () => path.join(dir, 'covers'));

  const playlistA = store.createPlaylist('Probe A', '', {
    id: 'local_probe_smart_a',
    tracks: [{ ...TRACK_A }, { ...TRACK_B }],
    syncMode: 'off',
  });
  const playlistB = store.createPlaylist('Probe B', '', {
    id: 'local_probe_smart_b',
    tracks: [{ ...TRACK_A }],
    syncMode: 'off',
  });
  const fileA = writeFile('probe000001.m4a');
  const fileB = writeFile('probe000002.m4a');
  addCompletedDownload(store, TRACK_A, fileA, playlistA.id);
  addCompletedDownload(store, TRACK_B, fileB);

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
    // A completed file used by another playlist is shared.
    const shared = await get(base, removalUrl(TRACK_A.id, { playlistId: playlistA.id }));
    assert(shared.status === 200, `shared check returned ${shared.status}`);
    assert(shared.body.downloaded === true, 'completed file was not reported downloaded');
    assert(shared.body.isShared === true, 'file used by another playlist was not shared');
    assert(shared.body.otherPlaylist === true, 'other playlist was not detected');
    assert(shared.body.standalone === false, 'playlist download was reported standalone');
    console.log('shared by another playlist: downloaded + isShared');

    // The check is read-only.
    assert(store.getPlaylist(playlistA.id).tracks.length === 2, 'pre-check mutated playlist A');
    assert(store.getPlaylist(playlistB.id).tracks.length === 1, 'pre-check mutated playlist B');
    assert(store.getDownload(TRACK_A.id), 'pre-check removed the download entry');
    assert(fs.existsSync(fileA), 'pre-check removed the download file');
    console.log('pre-check is read-only');

    // A standalone download is the file itself, so it does not count as a
    // second use. The renderer asks whether to delete it.
    const standalone = await get(base, removalUrl(TRACK_B.id, { playlistId: playlistA.id }));
    assert(standalone.status === 200, `standalone check returned ${standalone.status}`);
    assert(standalone.body.downloaded === true, 'standalone file was not downloaded');
    assert(standalone.body.isShared === false, 'standalone download was reported shared');
    assert(standalone.body.standalone === true, 'standalone download was not detected');
    console.log('standalone download: downloaded + not shared');

    // Removing the track from the other playlist clears the sharing flag.
    store.removeFromPlaylist(playlistB.id, TRACK_A.id);
    const unshared = await get(base, removalUrl(TRACK_A.id, { playlistId: playlistA.id }));
    assert(unshared.status === 200, `unshared check returned ${unshared.status}`);
    assert(unshared.body.downloaded === true, 'unshared file was not downloaded');
    assert(unshared.body.isShared === false, 'file was still reported shared');
    assert(unshared.body.otherPlaylist === false, 'removed playlist was still detected');
    console.log('last playlist use: downloaded + not shared');

    // A missing file is not downloaded even when the entry is completed.
    fs.unlinkSync(fileA);
    const missing = await get(base, removalUrl(TRACK_A.id, { playlistId: playlistA.id }));
    assert(missing.status === 200, `missing-file check returned ${missing.status}`);
    assert(missing.body.downloaded === false, 'missing file was reported downloaded');
    assert(missing.body.isShared === false, 'missing file was reported shared');
    console.log('missing file: not downloaded, not shared');

    // A remote page without a local mirror can check by YouTube id.
    fs.writeFileSync(fileA, Buffer.alloc(2048, 1));
    store.addToPlaylist(playlistB.id, TRACK_A);
    const remotePage = await get(
      base,
      removalUrl(TRACK_A.id, { remotePlaylistId: 'PLprobe_smart_remote' })
    );
    assert(remotePage.status === 200, `remote page check returned ${remotePage.status}`);
    assert(remotePage.body.downloaded === true, 'remote page file was not downloaded');
    assert(remotePage.body.isShared === true, 'remote page did not see the other playlist');
    console.log('remote page without mirror: other playlist detected');

    // Invalid ids are rejected instead of guessing.
    const badTrack = await get(base, removalUrl('nope'));
    assert(badTrack.status === 400, `invalid track returned ${badTrack.status}`);
    const badPlaylist = await get(base, removalUrl(TRACK_A.id, { playlistId: 'local_missing' }));
    assert(badPlaylist.status === 404, `unknown playlist returned ${badPlaylist.status}`);
    console.log('invalid track / unknown playlist: rejected');

    // Automatic smart remove uses the existing download route and removes the file.
    const deleted = await del(base, `/api/downloads/${TRACK_B.id}`);
    assert(deleted.status === 200 && deleted.body.deleted === true, 'download delete failed');
    assert(!fs.existsSync(fileB), 'download delete left the file on disk');
    assert(!store.getDownload(TRACK_B.id), 'download delete left the store entry');
    console.log('download delete: file and entry removed');

    console.log('smart remove probe: all checks passed');
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
}

main().catch((error) => {
  console.error('smart remove probe failed:', error);
  process.exitCode = 1;
});

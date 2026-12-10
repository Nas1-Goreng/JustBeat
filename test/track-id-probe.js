'use strict';

// Throwaway probe: non-video browse ids must never become playable tracks.
// Needs network for the YouTube Music checks.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yt = require('../lib/ytmusic');
const { Store } = require('../lib/store');

const isId = (value) => /^[A-Za-z0-9_-]{11}$/.test(String(value || ''));
const CAMELIA_ARTIST = 'UCRjVmUQ3CW1kH6vP1VGskWA';

(async () => {
  assert.strictEqual(
    yt.mapTrack({
      id: 'MPREb_5ue0TTMeHqp',
      item_type: 'album',
      title: 'crystallized',
    }),
    null,
    'album card must not map to a track'
  );
  assert.strictEqual(
    yt.mapTrack({ id: 'VLRDCLAK5uy_nyHvBYfH5eU0lnHtKudwBU2baBWYcAHzs', item_type: 'playlist' }),
    null,
    'playlist card must not map to a track'
  );
  const song = yt.mapTrack({ id: 'oZdO3yHSYYw', item_type: 'song', title: 'crystallized' });
  assert(song && song.id === 'oZdO3yHSYYw' && song.type === 'song', 'song must still map');
  const panel = yt.mapTrack({ video_id: 'bUaw3DaCcD8', title: 'QuomodocunquizE' });
  assert(panel && panel.id === 'bUaw3DaCcD8', 'playlist panel video must still map');
  console.log('mapTrack checks passed');

  const artist = await yt.artist(CAMELIA_ARTIST);
  const badArtist = artist.tracks.filter((track) => !isId(track.id));
  assert.strictEqual(badArtist.length, 0, `artist tracks contain browse ids: ${badArtist.map((t) => t.id)}`);
  assert(!artist.tracks.some((track) => track.id === 'MPREb_5ue0TTMeHqp'), 'artist page still has the album');
  console.log(
    'artist tracks:',
    artist.tracks.length,
    artist.tracks.map((track) => track.id)
  );

  const album = await yt.album('MPREb_5ue0TTMeHqp');
  assert(album.tracks.every((track) => isId(track.id)), 'album contains a browse id');
  const radio = await yt.radio('oZdO3yHSYYw');
  assert(radio.every((track) => isId(track.id)), 'radio contains a browse id');
  console.log('album tracks:', album.tracks.length, 'radio tracks:', radio.length);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-store-ids-'));
  const file = path.join(dir, 'library.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      liked: [{ id: 'oZdO3yHSYYw', title: 'song' }, { id: 'MPREb_5ue0TTMeHqp', title: 'album' }],
      playlists: [
        {
          id: 'local_test',
          name: 'Test',
          tracks: [{ id: 'bUaw3DaCcD8', title: 'song' }, { id: 'VLPLaN19gIKi5ZosVk2E1JYkHUW_Zm_-_wqn' }],
        },
      ],
      history: [{ id: 'MPREb_5ue0TTMeHqp', title: 'album' }, { id: 'dkYHgxfQZBA', title: 'song' }],
    })
  );
  const store = new Store(file);
  assert.deepStrictEqual(store.data.liked.map((entry) => entry.id), ['oZdO3yHSYYw']);
  assert.deepStrictEqual(store.data.playlists[0].tracks.map((entry) => entry.id), ['bUaw3DaCcD8']);
  assert.deepStrictEqual(store.data.history.map((entry) => entry.id), ['dkYHgxfQZBA']);
  store.addHistory({ id: 'MPREb_5ue0TTMeHqp', title: 'album' });
  assert.strictEqual(store.data.history[0].id, 'dkYHgxfQZBA', 'invalid history was accepted');
  assert.strictEqual(store.toggleLike({ id: 'MPREb_5ue0TTMeHqp' }), false);
  console.log('store sanitization passed');
  fs.rmSync(dir, { recursive: true, force: true });

  console.log('track id probe: all checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

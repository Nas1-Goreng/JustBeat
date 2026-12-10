'use strict';

// Library/history parser probe. Exercises the empty-library workaround and the
// custom FEmusic_history browse without touching YouTube.

const music = require('../lib/ytmusic');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function fakeLibrary(items) {
  return {
    contents: [
      {
        items,
        contents: items,
      },
    ],
  };
}

function historyResponse(items) {
  return {
    contents_memo: {
      getType: () => items,
    },
  };
}

async function main() {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    const emptyClient = {
      music: {
        getLibrary: async () => {
          throw new Error('Expected node of any type Grid, MusicShelf, got ItemSection');
        },
      },
    };
    const empty = await music.safeGetLibrary(emptyClient);
    assert(empty.empty === true, 'empty library was not marked empty');
    assert(empty.playlists.length === 0, 'empty library returned playlists');
    assert(warnings.length === 1, `empty library should log once, got ${warnings.length}`);
    assert(warnings[0].includes('Account library is empty'), 'empty library log is missing');
    const emptyAgain = await music.safeGetLibrary(emptyClient);
    assert(emptyAgain.empty === true && warnings.length === 1, 'empty library logged more than once');
    console.log('empty library: { playlists: [], empty: true }, logged once');

    const playlistClient = {
      music: {
        getLibrary: async () =>
          fakeLibrary([
            { item_type: 'playlist', id: 'VLPLprobe', title: 'Probe playlist', subtitle: 'Playlist' },
            { item_type: 'playlist', id: 'VLPLprobe', title: 'Duplicate', subtitle: 'Playlist' },
            { item_type: 'album', id: 'MPREb_probe', title: 'Probe album', subtitle: 'Album' },
          ]),
      },
    };
    const library = await music.safeGetLibrary(playlistClient);
    assert(library.empty === false, 'non-empty library was marked empty');
    assert(library.playlists.length === 1, `expected 1 deduped playlist, got ${library.playlists.length}`);
    assert(library.playlists[0].id === 'VLPLprobe', 'playlist id changed');
    assert(library.playlists[0].type === 'playlist', 'playlist type changed');
    console.log('library mapping: playlist card mapped and deduped');

    const historyClient = {
      actions: {
        execute: async () =>
          historyResponse([
            {
              item_type: 'song',
              id: 'dQw4w9WgXcQ',
              title: 'Probe song',
              artists: [{ name: 'Probe artist', channel_id: 'UCprobe' }],
              duration: { seconds: 213 },
            },
            {
              item_type: 'song',
              id: 'dQw4w9WgXcQ',
              title: 'Probe duplicate',
              artists: [{ name: 'Probe artist', channel_id: 'UCprobe' }],
              duration: { seconds: 213 },
            },
          ]),
      },
    };
    const history = await music.safeGetHistory(historyClient);
    assert(history.available === true, 'history should be available');
    assert(history.tracks.length === 1, `history should dedupe to 1 track, got ${history.tracks.length}`);
    assert(history.tracks[0].title === 'Probe song', 'history title changed');
    assert(history.tracks[0].artist === 'Probe artist', 'history artist missing');
    console.log('history mapping: FEmusic_history response mapped and deduped');

    const unsupportedClient = {
      actions: {
        execute: async () => {
          throw new Error('Expected node of any type MusicShelf, got ItemSection');
        },
      },
    };
    const unsupported = await music.safeGetHistory(unsupportedClient);
    assert(unsupported.available === false, 'parser shape error should report unavailable');
    assert(unsupported.tracks.length === 0, 'unavailable history returned tracks');
    console.log('history unsupported: { available: false }');

    const signedOutClient = {
      actions: {
        execute: async () => ({
          contents_memo: {
            getType: ({ type }) =>
              type === 'Message' ? [{ type: 'Message', text: 'Sign in to view your history' }] : [],
          },
        }),
      },
    };
    try {
      await music.safeGetHistory(signedOutClient);
      throw new Error('signed-out history should throw an auth failure');
    } catch (error) {
      assert(/signed in/i.test(error.message), 'signed-out history threw the wrong error');
    }
    console.log('history signed out: auth failure detected for session expiry');

    console.log('account library probe: all checks passed');
  } finally {
    console.warn = originalWarn;
  }
}

main().catch((error) => {
  console.error('account library probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

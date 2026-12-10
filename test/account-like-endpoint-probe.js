'use strict';

// Regression probe for the live-account HTTP 400 on /like/like.
//
// youtubei.js v18 sends a bare video id as the like target and uses the TV
// client. YouTube Music requires `{ videoId }` (and `{ playlistId }` for albums
// and playlists), so the app calls the action directly with the YTMUSIC client.
// This probe stubs the youtubei.js module, captures the outgoing action, and
// also checks the WEB_REMIX version refresh.

const assert = require('assert');
const Module = require('module');

const MODULE_PATH = require.resolve('../lib/ytmusic');

function loadMusic(fakeYoutubei) {
  delete require.cache[MODULE_PATH];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'youtubei.js') return fakeYoutubei;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../lib/ytmusic');
  } finally {
    Module._load = originalLoad;
  }
}

function makeFake(calls) {
  const fakeYt = {
    session: { logged_in: true },
    actions: {
      async execute(endpoint, args) {
        calls.push({ endpoint, args });
        return { success: true, status_code: 200 };
      },
    },
  };
  return {
    Constants: {
      CLIENTS: {
        YTMUSIC: { NAME: 'WEB_REMIX', VERSION: '1.20250219.01.00' },
      },
    },
    Innertube: {
      async create() {
        return fakeYt;
      },
    },
  };
}

function session() {
  return {
    cookie: 'SAPISID=probe',
    visitorData: 'probe',
    dataSyncId: 'probe',
    userAgent: 'probe',
    accountEmail: 'probe@example.com',
  };
}

async function main() {
  const calls = [];
  const realFetch = global.fetch;

  // Phase 1: an unreachable/garbled page must leave the bundled version alone.
  const bundled = makeFake(calls);
  global.fetch = async () => ({
    ok: true,
    text: async () => '<html><script>var ytcfg={};</script></html>',
  });
  const musicBundled = loadMusic(bundled);
  musicBundled.setAuth(session());
  await musicBundled.likeSong('dQw4w9WgXcQ', true);
  assert.strictEqual(bundled.Constants.CLIENTS.YTMUSIC.VERSION, '1.20250219.01.00');
  assert.deepStrictEqual(calls.at(-1), {
    endpoint: '/like/like',
    args: { target: { videoId: 'dQw4w9WgXcQ' }, client: 'YTMUSIC' },
  });
  await musicBundled.likeSong('dQw4w9WgXcQ', false);
  assert.strictEqual(calls.at(-1).endpoint, '/like/removelike');
  assert.deepStrictEqual(calls.at(-1).args.target, { videoId: 'dQw4w9WgXcQ' });

  // Phase 2: a fresh module instance reads the live version from music.youtube.com.
  calls.length = 0;
  const refreshed = makeFake(calls);
  global.fetch = async () => ({
    ok: true,
    text: async () =>
      '<script>var ytcfg={"INNERTUBE_CLIENT_VERSION":"1.20261124.13.00"};</script>',
  });
  const music = loadMusic(refreshed);
  music.setAuth(session());
  await music.likeSong('dQw4w9WgXcQ', true);
  assert.strictEqual(refreshed.Constants.CLIENTS.YTMUSIC.VERSION, '1.20261124.13.00');
  assert.deepStrictEqual(calls.at(-1).args, {
    target: { videoId: 'dQw4w9WgXcQ' },
    client: 'YTMUSIC',
  });

  await music.savePlaylist('VLPLprobe', true);
  assert.deepStrictEqual(calls.at(-1), {
    endpoint: '/like/like',
    args: { target: { playlistId: 'PLprobe' }, client: 'YTMUSIC' },
  });

  global.fetch = realFetch;
  console.log('like endpoint probe: all checks passed');
}

main().catch((error) => {
  console.error('like endpoint probe failed:', error);
  process.exitCode = 1;
});

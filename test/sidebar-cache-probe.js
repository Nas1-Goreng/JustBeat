'use strict';

// Account playlist disk-cache probe. Verifies the stale-while-revalidate
// contract on the server: a successful live fetch writes the display-only
// cache, ?cached=true reads it without touching YouTube, a stale account cache
// is ignored, and sign-out/expiry deletes it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-sidebar-cache-'));
const cacheFile = path.join(dir, 'account-playlists-cache.json');
const key = crypto.randomBytes(32);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const EMAIL_A = 'sidebar-cache-a@example.com';
const EMAIL_B = 'sidebar-cache-b@example.com';

function session(email, savedAt = Date.now()) {
  return {
    cookie:
      'SAPISID=probe-secret; SID=probe-secret; HSID=probe-secret; SSID=probe-secret; APISID=probe-secret',
    visitorData: 'probe-visitor-secret',
    dataSyncId: 'probe-page||probe-user',
    userAgent: 'JustBeatSidebarCacheProbe/1.0',
    accountName: 'Sidebar Cache Probe',
    accountEmail: email,
    accountChannelHandle: '@sidebar-cache-probe',
    savedAt,
  };
}

const cards = [
  {
    id: 'VLPLalpha',
    title: 'Alpha playlist',
    subtitle: 'Playlist • 25 songs',
    thumb: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg',
    type: 'playlist',
    trackCount: 25,
  },
  {
    id: 'VLPLbeta',
    title: 'Beta playlist',
    subtitle: 'Playlist • 3 songs',
    thumb: 'https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg',
    type: 'playlist',
    trackCount: 3,
  },
];

const cardsPlus = [
  ...cards,
  {
    id: 'VLPLgamma',
    title: 'Gamma playlist',
    subtitle: 'Playlist • 1 song',
    thumb: 'https://i.ytimg.com/vi/ccccccccccc/hqdefault.jpg',
    type: 'playlist',
    trackCount: 1,
  },
];

const cardsPlus2 = [
  ...cardsPlus,
  {
    id: 'VLPLdelta',
    title: 'Delta playlist',
    subtitle: 'Playlist • 2 songs',
    thumb: 'https://i.ytimg.com/vi/ddddddddddd/hqdefault.jpg',
    type: 'playlist',
    trackCount: 2,
  },
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function json(base, pathname) {
  const response = await fetch(`${base}${pathname}`);
  return { status: response.status, body: await response.json() };
}

async function waitForFile(file, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await sleep(50);
  }
  return false;
}

async function waitForCacheCount(file, count, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(data.playlists) && data.playlists.length === count) return data;
    } catch {
      // The write may be between temp file and rename.
    }
    await sleep(50);
  }
  return null;
}

async function main() {
  console.log('dir:', dir);

  // The sidebar reads trackCount from mapped account cards, not from display
  // text. Cover both the dedicated item_count field and the subtitle fallback.
  const mapped = await music.safeGetLibrary({
    music: {
      getLibrary: async () => ({
        contents: [
          {
            contents: [
              {
                type: 'MusicTwoRowItem',
                item_type: 'playlist',
                id: 'VLPLmapped',
                title: 'Mapped playlist',
                subtitle: 'Playlist • 25 songs',
                item_count: '25 songs',
                thumbnail: [{ url: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg', width: 120 }],
              },
              {
                type: 'MusicTwoRowItem',
                item_type: 'playlist',
                id: 'VLPLsubtitleonly',
                title: 'Subtitle only',
                subtitle: 'Playlist • 1,234 songs',
              },
            ],
          },
        ],
      }),
    },
  });
  assert(mapped.playlists[0].trackCount === 25, 'item_count did not map to trackCount');
  assert(mapped.playlists[1].trackCount === 1234, 'subtitle count did not map to trackCount');
  console.log('trackCount mapping: item_count + subtitle fallback ok');

  account.init({ dir, safeStorage });
  account.saveSession(session(EMAIL_A));

  const store = new Store(path.join(dir, 'library.json'));
  store.patchSettings({ downloadDir: path.join(dir, 'downloads') });

  let networkCalls = 0;
  let libraryCalls = 0;
  music.createClient = async () => ({ probe: true });
  music.safeGetLibrary = async () => {
    networkCalls += 1;
    return { playlists: cards, empty: false };
  };
  music.safeGetAccountLibrary = async (yt, type) => {
    libraryCalls += 1;
    return { type, items: cardsPlus2, complete: true, empty: false };
  };

  const handle = await startServer({
    store,
    downloads: { ensureCovers() {} },
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir: path.join(dir, 'covers'),
    audioCacheDir: path.join(dir, 'audio-cache'),
    accountPlaylistsCachePath: cacheFile,
  });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    const live = await json(base, '/api/account/playlists');
    assert(live.status === 200, `live route status ${live.status}`);
    assert(live.body.playlists?.length === 2, 'live route did not return both playlists');
    assert(networkCalls === 1, 'live route did not call the account client exactly once');

    assert(await waitForFile(cacheFile), 'cache file was not written after the live fetch');
    const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert(disk.accountEmail === EMAIL_A, 'cache accountEmail is wrong');
    assert(typeof disk.lastUpdated === 'string' && disk.lastUpdated.length > 0, 'cache lastUpdated missing');
    assert(disk.playlists.length === 2, 'cache did not store both playlists');
    assert(disk.playlists[0].id === 'VLPLalpha', 'cache playlist id is wrong');
    assert(disk.playlists[0].thumbnail === cards[0].thumb, 'cache thumbnail is wrong');
    assert(disk.playlists[0].trackCount === 25, 'cache trackCount is wrong');
    assert(
      Object.keys(disk.playlists[0]).sort().join(',') === 'id,thumbnail,title,trackCount',
      'cache playlist shape leaked extra fields'
    );
    const serialized = JSON.stringify(disk);
    for (const secret of ['SAPISID', 'probe-secret', 'probe-visitor-secret', 'JustBeatSidebarCacheProbe']) {
      assert(!serialized.includes(secret), `cache leaked a secret: ${secret}`);
    }
    console.log('cache write: display-only payload, no secrets');

    const beforeCached = networkCalls;
    const cached = await json(base, '/api/account/playlists?cached=true');
    assert(cached.status === 200, `cached route status ${cached.status}`);
    assert(cached.body.cached === true, 'cached route did not mark the response');
    assert(cached.body.playlists.length === 2, 'cached route did not return both playlists');
    assert(cached.body.playlists[0].thumb === cards[0].thumb, 'cached route lost the thumbnail');
    assert(cached.body.playlists[0].trackCount === 25, 'cached route lost trackCount');
    assert(cached.body.playlists[0].subtitle === '25 songs', 'cached route did not rebuild the subtitle');
    assert(cached.body.playlists[0].type === 'playlist', 'cached route lost the card type');
    assert(networkCalls === beforeCached, 'cached route touched the network');
    console.log('cached read: immediate and network-free');

    // A manual Refresh sends force=true. It must bypass the 5-minute memo and
    // rewrite the disk cache; the unforced route keeps serving the memo.
    music.safeGetLibrary = async () => {
      networkCalls += 1;
      return { playlists: cardsPlus, empty: false };
    };
    const memoized = await json(base, '/api/account/playlists');
    assert(
      memoized.status === 200 && memoized.body.playlists.length === 2,
      'unforced route did not keep the memo'
    );
    assert(networkCalls === beforeCached, 'unforced route refetched inside the memo window');
    const forced = await json(base, '/api/account/playlists?force=true');
    assert(forced.status === 200, `forced route status ${forced.status}`);
    assert(forced.body.playlists.length === 3, 'forced route did not return the new playlist');
    assert(
      forced.body.playlists.some((card) => card.id === 'VLPLgamma'),
      'forced route lost the new playlist'
    );
    assert(networkCalls === beforeCached + 1, 'forced route did not bypass the memo exactly once');
    const forcedDisk = await waitForCacheCount(cacheFile, 3);
    assert(forcedDisk, 'forced fetch did not rewrite the disk cache');
    assert(
      forcedDisk.playlists.some((entry) => entry.id === 'VLPLgamma'),
      'disk cache kept the stale playlist list'
    );
    console.log('force: bypasses the memo and rewrites the disk cache');

    // Refreshing the Library Playlists tab also invalidates the sidebar memo, so
    // a following sidebar fetch sees the same new list even without force.
    const libraryForced = await json(base, '/api/account/library?type=playlists&force=true');
    assert(libraryForced.status === 200, `forced library status ${libraryForced.status}`);
    assert(libraryForced.body.items.length === 4, 'forced library did not return the new list');
    assert(libraryCalls === 1, 'forced library did not fetch exactly once');
    const libraryMemoized = await json(base, '/api/account/library?type=playlists');
    assert(
      libraryMemoized.status === 200 && libraryMemoized.body.items.length === 4,
      'library memo was not reused'
    );
    assert(libraryCalls === 1, 'unforced library refetched inside the memo window');
    music.safeGetLibrary = async () => {
      networkCalls += 1;
      return { playlists: cardsPlus2, empty: false };
    };
    const afterLibrary = await json(base, '/api/account/playlists');
    assert(
      afterLibrary.status === 200 && afterLibrary.body.playlists.length === 4,
      'library refresh did not clear the sidebar memo'
    );
    assert(networkCalls === beforeCached + 2, 'sidebar route did not refetch after the library refresh');
    assert(
      await waitForCacheCount(cacheFile, 4),
      'sidebar fetch did not update the disk cache after the library refresh'
    );
    console.log('library force: clears the sidebar memo and keeps the disk cache current');

    music.safeGetLibrary = async () => {
      networkCalls += 1;
      throw new Error('offline probe');
    };
    const offline = await json(base, '/api/account/playlists?cached=true');
    assert(offline.status === 200 && offline.body.playlists.length === 4, 'offline cached read failed');
    assert(networkCalls === beforeCached + 2, 'offline cached read touched the network');
    console.log('offline cached read: ok');

    account.saveSession(session(EMAIL_B));
    const other = await json(base, '/api/account/playlists?cached=true');
    assert(other.status === 200, `other-account cached route status ${other.status}`);
    assert(other.body.playlists.length === 0, 'cache for a different account was served');
    assert(other.body.cached === true, 'other-account cached route did not mark the response');
    console.log('stale account cache: ignored');

    account.saveSession(session(EMAIL_A));
    music.safeGetLibrary = async () => {
      networkCalls += 1;
      return { playlists: cards, empty: false };
    };
    handle.clearBrowseCaches();
    const refreshed = await json(base, '/api/account/playlists');
    assert(refreshed.status === 200, 'cache could not be recreated for the expiry test');
    assert(await waitForFile(cacheFile), 'cache was not recreated for the expiry test');

    handle.clearBrowseCaches();
    music.safeGetLibrary = async () => {
      throw new Error('You must be signed in');
    };
    const expired = await json(base, '/api/account/playlists');
    assert(expired.status === 401, `expired session route status ${expired.status}`);
    assert(!fs.existsSync(cacheFile), 'expiry did not delete the playlist cache');
    assert(!account.isLoggedIn(), 'expiry did not clear the account session');
    console.log('expiry: cache deleted with the session');

    account.saveSession(session(EMAIL_A));
    music.safeGetLibrary = async () => ({ playlists: cards, empty: false });
    handle.clearBrowseCaches();
    const recreated = await json(base, '/api/account/playlists');
    assert(recreated.status === 200, 'cache could not be recreated for the sign-out test');
    assert(await waitForFile(cacheFile), 'cache was not recreated for the sign-out test');
    handle.clearAccountPlaylistCache();
    assert(!fs.existsSync(cacheFile), 'explicit cache clear did not delete the file');
    const afterClear = await json(base, '/api/account/playlists?cached=true');
    assert(afterClear.body.playlists.length === 0, 'cached route served a cleared cache');
    console.log('explicit clear: file deleted, cached route empty');
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
}

main().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  process.exitCode = 1;
});

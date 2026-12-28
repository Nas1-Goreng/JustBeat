'use strict';

// Artist releases probe. Runs the real exported music.artistReleases() and
// the real Express GET /api/artist/:id/releases route against a canned YouTube
// Music client whose artist page exposes release shelves with "See all"
// more_content endpoints (browseEndpoint and continuationCommand shapes) and
// canned See-all/continuation pages:
//  - releases combine the artist page and every targeted See-all page plus
//    its continuations, normalized through the same card/release mapping
//    (typeLabel, year with raw item.year fallback, non-album cards excluded),
//    deduped first-seen in display order and ordered dated newest-first with
//    undated last (FR-034, FR-035, FR-041);
//  - the envelope is exactly { artistId, releases, pages: { loaded, total },
//    failedPages, complete } with no hidden state serialized;
//  - a failed page keeps its loaded siblings, is recorded in failedPages with
//    a stable serializable identity, marks complete false and invents no
//    releases;
//  - retry=failed refetches only the failed page, merges with the loaded ones
//    and updates the 30-minute memo to complete true;
//  - repeat requests within 30 minutes are served from cache, and
//    clearBrowseCaches() forces a fresh fetch for both artists (FR-037);
//  - no polling timers, web storage accesses, external fetches, secret-like
//    fields or leaked credential values are observed (FR-023, FR-024).
// Run from desktop-app/: node test/artist-releases-probe.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const account = require('../lib/account');
const music = require('../lib/ytmusic');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const ARTIST_ID = 'UCartistReleases000000000';
const FLAKY_ARTIST_ID = 'UCartistReleasesFlaky00000';
const BROKEN_ARTIST_ID = 'UCartistReleasesBroken0000';

const TOP_SONG_VIDEO_ID = 'probeTopSong1';

const topSongShelf = {
  type: 'MusicShelf',
  // MusicShelf sections (Top songs) are never release sources.
  header: {
    title: 'Top songs',
    more_content: { endpoint: { payload: { browseId: 'MPAD_shouldNotLoad' } } },
  },
  contents: [
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_VIDEO_ID,
      title: 'Top Song',
      subtitle: 'Song • Probe Artist',
      duration: '3:00',
    },
  ],
};

const completeArtistData = {
  header: { title: 'Probe Artist' },
  sections: [
    topSongShelf,
    {
      type: 'MusicCarouselShelf',
      header: {
        title: 'Albums',
        // Parsed NavigationEndpoint browseEndpoint payload shape.
        more_content: {
          endpoint: {
            name: 'browseEndpoint',
            payload: { browseId: 'MPAD_probeAlbums', params: 'paramsAlbums' },
          },
        },
      },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_artist2024',
          title: 'Artist Page Album',
          subtitle: 'Album • Probe Artist • 2024',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_artist2022single',
          title: 'Artist Page Single',
          subtitle: 'Single • Probe Artist • 2022',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_artistUndated',
          title: 'Artist Page Undated',
          subtitle: 'EP • Probe Artist',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'video',
          id: 'videoCardAA',
          title: 'Video Card',
          subtitle: 'Video • Probe Artist • 2025',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'playlist',
          id: 'VLPLprobe0001',
          title: 'Playlist Card',
          subtitle: 'Playlist • Probe Artist',
        },
      ],
    },
    {
      type: 'MusicCarouselShelf',
      header: {
        title: 'Singles & EPs',
        // Raw serviceEndpoint shell wrapping a continuationCommand token.
        more_content: {
          endpoint: {
            serviceEndpoint: { continuationCommand: { token: 'seeall-singles-page' } },
          },
        },
      },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_artist2020',
          title: 'Artist Page 2020',
          subtitle: 'Album • Probe Artist • 2020',
        },
      ],
    },
  ],
};

// See-all page 1 for the Albums shelf: duplicate of an artist-page release,
// a fresh 2026 album with artwork, a raw item.year fallback and a same-page
// duplicate, plus the next continuation in the action list.
const albumsSeeAllPage = {
  contents: [
    {
      type: 'MusicShelf',
      header: { title: 'Albums' },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_artist2024',
          title: 'Dup From See All',
          subtitle: 'Album • Probe Artist • 2024',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_albums2026',
          title: 'See All Album 2026',
          subtitle: 'Album • Probe Artist • 2026',
          thumbnail: { contents: [{ url: 'https://example.invalid/albums2026.jpg', width: 120 }] },
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_albums2019raw',
          title: 'See All Raw Year',
          subtitle: 'Album • Probe Artist',
          year: 2019,
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_albums2026',
          title: 'See All Album 2026 Later',
          subtitle: 'Album • Probe Artist • 2026',
        },
      ],
    },
  ],
  on_response_received_actions: [
    {
      type: 'AppendContinuationItemsAction',
      continuationItems: [
        {
          type: 'ContinuationItem',
          endpoint: { payload: { token: 'albums-cont-2' } },
        },
      ],
    },
  ],
};

const albumsContinuation2 = {
  continuation_contents: {
    type: 'MusicShelfContinuation',
    contents: [
      {
        type: 'MusicTwoRowItem',
        item_type: 'album',
        id: 'MPREb_albumsCont2021',
        title: 'Continuation Album 2021',
        subtitle: 'Album • Probe Artist • 2021',
      },
      {
        type: 'MusicTwoRowItem',
        item_type: 'album',
        id: 'MPREb_albumsContNoYear',
        title: 'Continuation No Year',
        subtitle: 'Album • Probe Artist',
      },
    ],
    continuations: [{ nextContinuationData: { continuation: 'albums-cont-3' } }],
  },
};

const albumsContinuation3 = {
  continuation_contents: {
    type: 'MusicShelfContinuation',
    contents: [
      {
        type: 'MusicTwoRowItem',
        item_type: 'album',
        id: 'MPREb_albumsCont2023',
        title: 'Continuation Album 2023',
        subtitle: 'Album • Probe Artist • 2023',
      },
    ],
  },
};

const singlesSeeAllPage = {
  on_response_received_actions: [
    {
      type: 'ReloadContinuationItemsCommand',
      continuationItems: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_singles2025',
          title: 'See All Single 2025',
          subtitle: 'Single • Probe Artist • 2025',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_singles2024ep',
          title: 'See All EP 2024',
          subtitle: 'EP • Probe Artist • 2024',
        },
      ],
    },
  ],
};

const COMPLETE_RELEASE_IDS = [
  'MPREb_albums2026',
  'MPREb_singles2025',
  'MPREb_artist2024',
  'MPREb_singles2024ep',
  'MPREb_albumsCont2023',
  'MPREb_artist2022single',
  'MPREb_albumsCont2021',
  'MPREb_artist2020',
  'MPREb_albums2019raw',
  'MPREb_artistUndated',
  'MPREb_albumsContNoYear',
].join(',');

const flakyArtistData = {
  header: { title: 'Flaky Artist' },
  sections: [
    {
      type: 'MusicCarouselShelf',
      header: {
        title: 'Flaky Releases',
        more_content: {
          endpoint: { payload: { browseId: 'MPAD_flakySeeAll' } },
        },
      },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_flaky2022',
          title: 'Flaky Page Album',
          subtitle: 'Album • Flaky Artist • 2022',
        },
      ],
    },
  ],
};

const flakySeeAllPage = {
  continuation_contents: {
    type: 'MusicShelfContinuation',
    contents: [
      {
        type: 'MusicTwoRowItem',
        item_type: 'album',
        id: 'MPREb_flaky2025',
        title: 'Flaky See All 2025',
        subtitle: 'Album • Flaky Artist • 2025',
      },
    ],
    continuations: [{ nextContinuationData: { continuation: 'flaky-cont-2' } }],
  },
};

const flakyContinuationPage = {
  contents: [
    {
      type: 'MusicShelf',
      header: { title: 'Flaky Releases' },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_flaky2021',
          title: 'Flaky Continuation 2021',
          subtitle: 'Album • Flaky Artist • 2021',
        },
      ],
    },
  ],
};

const state = {
  getArtistCalls: [],
  browseCalls: [],
  flakyContAttempts: 0,
  otherCalls: [],
};

function unintendedCall(name) {
  return () => {
    state.otherCalls.push(name);
    throw new Error(`unexpected client call: ${name}`);
  };
}

function browseResponse(body) {
  if (body.browseId === 'MPAD_probeAlbums') {
    if (body.params !== 'paramsAlbums') {
      throw new Error(`albums See-all params wrong: ${JSON.stringify(body)}`);
    }
    return albumsSeeAllPage;
  }
  if (body.continuation === 'albums-cont-2') return albumsContinuation2;
  if (body.continuation === 'albums-cont-3') return albumsContinuation3;
  if (body.continuation === 'seeall-singles-page') return singlesSeeAllPage;
  if (body.browseId === 'MPAD_flakySeeAll') {
    if (body.params) throw new Error(`flaky See-all should not carry params: ${JSON.stringify(body)}`);
    return flakySeeAllPage;
  }
  if (body.continuation === 'flaky-cont-2') {
    state.flakyContAttempts += 1;
    if (state.flakyContAttempts === 1) throw new Error('simulated failed continuation page');
    return flakyContinuationPage;
  }
  throw new Error(`unexpected browse request: ${JSON.stringify(body)}`);
}

const actionsClient = new Proxy(
  {
    execute: async (endpoint, body) => {
      if (endpoint !== '/browse') {
        state.otherCalls.push(`actions.execute(${endpoint})`);
        throw new Error(`unexpected actions.execute endpoint: ${endpoint}`);
      }
      state.browseCalls.push(body);
      return browseResponse(body);
    },
  },
  {
    get(target, prop) {
      if (prop === 'execute') return target.execute;
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unintendedCall(`actions.${String(prop)}`);
    },
  }
);

const musicClient = new Proxy(
  {
    getArtist: async (id) => {
      state.getArtistCalls.push(id);
      if (id === ARTIST_ID) return completeArtistData;
      if (id === FLAKY_ARTIST_ID) return flakyArtistData;
      if (id === BROKEN_ARTIST_ID) throw new Error('simulated artist page failure');
      throw new Error(`unexpected artist id: ${id}`);
    },
  },
  {
    get(target, prop) {
      if (prop === 'getArtist') return target.getArtist;
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unintendedCall(`music.${String(prop)}`);
    },
  }
);

const cannedClient = new Proxy(
  { music: musicClient, actions: actionsClient },
  {
    get(target, prop) {
      if (prop === 'music') return musicClient;
      if (prop === 'actions') return actionsClient;
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unintendedCall(`client.${String(prop)}`);
    },
  }
);

music.createClient = async () => cannedClient;

// External network access is a failure: the probe may only talk to its local
// Express server on 127.0.0.1.
const realFetch = global.fetch;
let externalFetchCalls = 0;
global.fetch = async (url, options) => {
  const target = String(url);
  if (!target.startsWith('http://127.0.0.1:') && !target.startsWith('http://localhost:')) {
    externalFetchCalls += 1;
    throw new Error('external network disabled in probe');
  }
  return realFetch(url, options);
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// SC-007-style runtime guards: counting stubs replace the timer and web-storage
// globals while the probe runs; the originals are restored afterwards.
function installRuntimeGuards() {
  const originalSetInterval = global.setInterval;
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const counters = { timers: 0, localStorage: 0, sessionStorage: 0 };

  global.setInterval = () => {
    counters.timers += 1;
    return 0;
  };

  function storageGuard(counterKey) {
    return {
      configurable: true,
      enumerable: false,
      get() {
        counters[counterKey] += 1;
        return undefined;
      },
    };
  }

  Object.defineProperty(globalThis, 'localStorage', storageGuard('localStorage'));
  Object.defineProperty(globalThis, 'sessionStorage', storageGuard('sessionStorage'));

  function restoreStorage(name, descriptor) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }

  return {
    counters,
    restore() {
      global.setInterval = originalSetInterval;
      restoreStorage('localStorage', originalLocalStorage);
      restoreStorage('sessionStorage', originalSessionStorage);
    },
  };
}

const SECRET_KEY = /(cookie|visitorData|dataSyncId|authorization|password|secret|token|api[_-]?key|userAgent)/i;

// FR-024: no artist release response may carry a secret-like field or
// set-cookie text.
function assertNoSecretFields(value, label, seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    assert(!SECRET_KEY.test(key), `${label}: secret-like field exposed: ${key}`);
    assertNoSecretFields(value[key], `${label}.${key}`, seen);
  }
  assert(!/set-cookie/i.test(JSON.stringify(value)), `${label}: response exposes a set-cookie header`);
}

const SECRET_VALUES = [
  'releases-probe-sapisid',
  'releases-probe-sid',
  'releases-probe-hsid',
  'releases-probe-ssid',
  'releases-probe-apisid',
  'releases-probe-visitor',
  'releases-probe-page',
  'releases-probe-user',
  'JustBeatReleasesProbe/1.0',
  'releases-probe@example.com',
];

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const secret of SECRET_VALUES) {
    assert(!text.includes(secret), `${label} leaked ${secret}`);
  }
}

const session = {
  cookie:
    'SAPISID=releases-probe-sapisid; SID=releases-probe-sid; HSID=releases-probe-hsid; ' +
    'SSID=releases-probe-ssid; APISID=releases-probe-apisid',
  visitorData: 'releases-probe-visitor',
  dataSyncId: 'releases-probe-page||releases-probe-user',
  userAgent: 'Mozilla/5.0 JustBeatReleasesProbe/1.0',
  accountName: 'Releases Probe',
  accountEmail: 'releases-probe@example.com',
  accountChannelHandle: '@releases-probe',
  savedAt: Date.now(),
};

function makeSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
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
      decipher.setAuthTag(buffer.subarray(0, 28));
      return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

const ENVELOPE_KEYS = 'artistId,complete,failedPages,pages,releases';
const RELEASE_KEYS = 'id,thumb,title,typeLabel,year';
const PAGE_KEYS = 'loaded,total';

function assertEnvelopeShape(data, artistId, label) {
  assert(data && typeof data === 'object', `${label}: envelope missing`);
  assert(
    Object.keys(data).sort().join(',') === ENVELOPE_KEYS,
    `${label}: envelope keys changed: ${Object.keys(data).join(',')}`
  );
  assert(data.artistId === artistId, `${label}: artistId wrong (${data.artistId})`);
  assert(Array.isArray(data.releases), `${label}: releases is not an array`);
  assert(Array.isArray(data.failedPages), `${label}: failedPages is not an array`);
  assert(typeof data.complete === 'boolean', `${label}: complete is not a boolean`);
  assert(
    data.complete === (data.failedPages.length === 0),
    `${label}: complete flag disagrees with failedPages (${data.complete}, ${data.failedPages.length})`
  );
  assert(data.pages && typeof data.pages === 'object', `${label}: pages missing`);
  assert(
    Object.keys(data.pages).sort().join(',') === PAGE_KEYS,
    `${label}: pages keys changed: ${Object.keys(data.pages).join(',')}`
  );
  assert(
    Number.isInteger(data.pages.loaded) &&
      Number.isInteger(data.pages.total) &&
      data.pages.loaded >= 0 &&
      data.pages.loaded <= data.pages.total,
    `${label}: pages counts invalid (${JSON.stringify(data.pages)})`
  );
  for (const [index, release] of data.releases.entries()) {
    assert(
      Object.keys(release).sort().join(',') === RELEASE_KEYS,
      `${label} release ${index}: keys changed: ${Object.keys(release).join(',')}`
    );
  }
  const text = JSON.stringify(data);
  assert(!text.includes('__state'), `${label}: hidden state leaked into the response`);
  assertNoSecretFields(data, label);
  assertNoSecrets(data, label);
}

function releaseMap(data) {
  return new Map(data.releases.map((release) => [release.id, release]));
}

function assertCompleteReleaseShape(data, label) {
  assertEnvelopeShape(data, ARTIST_ID, label);
  assert(data.complete === true, `${label}: expected complete`);
  assert(data.pages.loaded === 5 && data.pages.total === 5, `${label}: pages wrong (${JSON.stringify(data.pages)})`);
  assert(data.failedPages.length === 0, `${label}: unexpected failed pages`);
  const ids = data.releases.map((release) => release.id).join(',');
  assert(ids === COMPLETE_RELEASE_IDS, `${label}: release order wrong: ${ids}`);
  const byId = releaseMap(data);

  const album2026 = byId.get('MPREb_albums2026');
  assert(album2026.title === 'See All Album 2026', `${label}: 2026 album title wrong`);
  assert(album2026.typeLabel === 'Album', `${label}: 2026 album typeLabel wrong`);
  assert(album2026.year === '2026', `${label}: 2026 album year wrong`);
  assert(
    album2026.thumb === 'https://example.invalid/albums2026.jpg',
    `${label}: 2026 album thumb not from the mapped card (${album2026.thumb})`
  );

  // First-seen dedupe: the artist-page card kept its title, the See-all and
  // same-page duplicates were dropped.
  const artist2024 = byId.get('MPREb_artist2024');
  assert(artist2024.title === 'Artist Page Album', `${label}: duplicate took over the artist page card`);
  assert(
    data.releases.filter((release) => release.id === 'MPREb_artist2024').length === 1 &&
      data.releases.filter((release) => release.id === 'MPREb_albums2026').length === 1,
    `${label}: duplicate release ids survived`
  );

  const single2025 = byId.get('MPREb_singles2025');
  assert(single2025.typeLabel === 'Single' && single2025.year === '2025', `${label}: single 2025 wrong`);
  const ep2024 = byId.get('MPREb_singles2024ep');
  assert(ep2024.typeLabel === 'EP' && ep2024.year === '2024', `${label}: EP 2024 wrong`);
  const single2022 = byId.get('MPREb_artist2022single');
  assert(single2022.typeLabel === 'Single' && single2022.year === '2022', `${label}: single 2022 wrong`);
  const rawYear = byId.get('MPREb_albums2019raw');
  assert(rawYear.typeLabel === 'Album', `${label}: raw year fallback lost typeLabel`);
  assert(rawYear.year === '2019', `${label}: raw item.year fallback was not used`);
  const undated = byId.get('MPREb_artistUndated');
  assert(undated.typeLabel === 'EP', `${label}: undated EP typeLabel wrong`);
  assert(undated.year === '', `${label}: undated EP invented a year (${undated.year})`);
  const contNoYear = byId.get('MPREb_albumsContNoYear');
  assert(contNoYear.year === '', `${label}: undated continuation invented a year (${contNoYear.year})`);

  // Video and playlist cards never enter the release lists.
  assert(!byId.has('videoCardAA'), `${label}: video card leaked into releases`);
  assert(!byId.has('VLPLprobe0001'), `${label}: playlist card leaked into releases`);
  for (const release of data.releases) {
    assert(typeof release.thumb === 'string' && release.thumb, `${label}: release ${release.id} has no thumb`);
  }
}

async function getJson(base, route) {
  const response = await fetch(base + route);
  const data = await response.json();
  return { status: response.status, data };
}

const countArtist = (id) => state.getArtistCalls.filter((entry) => entry === id).length;
const countBrowseId = (id) => state.browseCalls.filter((body) => body.browseId === id).length;
const countContinuation = (token) =>
  state.browseCalls.filter((body) => body.continuation === token).length;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-artist-releases-'));
  const guards = installRuntimeGuards();
  let server = null;
  console.log('dir:', dir);

  try {
    // --- Part 1: real music.artistReleases() with the canned client --------
    assert(state.getArtistCalls.length === 0, 'getArtist called before artistReleases');
    const direct = await music.artistReleases(ARTIST_ID);
    assertCompleteReleaseShape(direct, 'music.artistReleases()');
    assert(
      countArtist(ARTIST_ID) === 1,
      `artistReleases expected one getArtist(${ARTIST_ID}), got ${JSON.stringify(state.getArtistCalls)}`
    );
    assert(
      state.browseCalls.filter((body) => body.browseId === 'MPAD_shouldNotLoad').length === 0,
      'MusicShelf section header was followed as a release shelf'
    );
    assert(
      state.browseCalls.length === 4,
      `expected 4 See-all/continuation requests, got ${JSON.stringify(state.browseCalls)}`
    );
    const seeAlsoBody = state.browseCalls.find((body) => body.browseId === 'MPAD_probeAlbums');
    assert(
      Object.keys(seeAlsoBody).sort().join(',') === 'browseId,client,params,parse' &&
        seeAlsoBody.client === 'YTMUSIC' &&
        seeAlsoBody.parse === true &&
        seeAlsoBody.params === 'paramsAlbums',
      `See-all browse request wrong: ${JSON.stringify(seeAlsoBody)}`
    );
    const contBody = state.browseCalls.find((body) => body.continuation === 'albums-cont-2');
    assert(
      Object.keys(contBody).sort().join(',') === 'client,continuation,parse' &&
        contBody.client === 'YTMUSIC' &&
        contBody.parse === true,
      `continuation request wrong: ${JSON.stringify(contBody)}`
    );
    const singlesBody = state.browseCalls.find((body) => body.continuation === 'seeall-singles-page');
    assert(
      singlesBody && Object.keys(singlesBody).sort().join(',') === 'client,continuation,parse',
      `continuationCommand See-all request wrong: ${JSON.stringify(singlesBody)}`
    );
    assert(
      countContinuation('seeall-singles-page') === 1 &&
        countContinuation('albums-cont-3') === 1 &&
        countBrowseId('MPAD_probeAlbums') === 1,
      'See-all/continuation pages were not requested exactly once each'
    );
    assert(
      state.otherCalls.length === 0,
      `artistReleases made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    console.log('direct artistReleases: full assembly, dedupe, normalization, 4 page requests');

    // Artist page failure: recorded as a failed page, no releases invented.
    const broken = await music.artistReleases(BROKEN_ARTIST_ID);
    assertEnvelopeShape(broken, BROKEN_ARTIST_ID, 'broken artist');
    assert(broken.complete === false, 'broken artist should be incomplete');
    assert(broken.releases.length === 0, 'broken artist invented releases');
    assert(
      broken.pages.loaded === 0 && broken.pages.total === 1,
      `broken artist pages wrong: ${JSON.stringify(broken.pages)}`
    );
    assert(
      broken.failedPages.length === 1 &&
        broken.failedPages[0].shelf === 'Artist' &&
        broken.failedPages[0].page === 1 &&
        broken.failedPages[0].kind === 'browse' &&
        broken.failedPages[0].browseId === BROKEN_ARTIST_ID,
      `broken artist failed page wrong: ${JSON.stringify(broken.failedPages)}`
    );
    console.log('direct artistReleases (failed artist page): 0 loaded of 1, no releases');

    // --- Part 2: real startServer() GET /api/artist/:id/releases -----------
    account.init({ dir, safeStorage: makeSafeStorage() });
    account.saveSession(session);

    const store = new Store(path.join(dir, 'library.json'));
    const downloads = { list: () => [], ensureCovers: () => {} };
    server = await startServer({
      store,
      downloads,
      port: 0,
      cacheDir: path.join(dir, 'image-cache'),
      coversDir: path.join(dir, 'covers'),
      audioCacheDir: path.join(dir, 'audio-cache'),
    });
    const base = `http://127.0.0.1:${server.port}`;
    const completeRoute = `/api/artist/${ARTIST_ID}/releases`;
    const flakyRoute = `/api/artist/${FLAKY_ARTIST_ID}/releases`;
    assert(
      state.browseCalls.length === 4 && state.otherCalls.length === 0,
      `startServer made unexpected client calls: browse=${state.browseCalls.length}, other=${state.otherCalls.join(', ')}`
    );

    // First request loads the release pages and memoizes the page state.
    const first = await getJson(base, completeRoute);
    assert(first.status === 200, `first ${completeRoute} should be 200, got ${first.status}`);
    assertCompleteReleaseShape(first.data, 'first server request');
    assert(JSON.stringify(first.data) === JSON.stringify(direct), 'server envelope differs from direct call');
    assert(
      countArtist(ARTIST_ID) === 2 &&
        countBrowseId('MPAD_probeAlbums') === 2 &&
        countContinuation('albums-cont-2') === 2 &&
        countContinuation('albums-cont-3') === 2 &&
        countContinuation('seeall-singles-page') === 2 &&
        state.browseCalls.length === 8,
      `first server request expected one full load, got getArtist=${countArtist(ARTIST_ID)}, browse=${state.browseCalls.length}`
    );
    assert(
      state.otherCalls.length === 0,
      `first server request made unexpected client calls: ${state.otherCalls.join(', ')}`
    );
    console.log('server first request: 200 envelope, full load, same as direct call');

    // Repeat within 30 minutes is served from the memo cache.
    const cached = await getJson(base, completeRoute);
    assert(cached.status === 200, `cached ${completeRoute} should be 200, got ${cached.status}`);
    assertCompleteReleaseShape(cached.data, 'cached server request');
    assert(JSON.stringify(cached.data) === JSON.stringify(first.data), 'cached envelope differs');
    assert(
      countArtist(ARTIST_ID) === 2 &&
        state.browseCalls.length === 8 &&
        state.otherCalls.length === 0,
      `cached repeat refetched (getArtist=${countArtist(ARTIST_ID)}, browse=${state.browseCalls.length})`
    );
    console.log('server cached repeat: 0 extra client calls, same envelope');

    // Flaky artist: the continuation page fails once. The failed page is
    // recorded, loaded pages stay, and no releases are invented for it.
    const flakyFirst = await getJson(base, flakyRoute);
    assert(flakyFirst.status === 200, `first ${flakyRoute} should be 200, got ${flakyFirst.status}`);
    assertEnvelopeShape(flakyFirst.data, FLAKY_ARTIST_ID, 'flaky first');
    assert(flakyFirst.data.complete === false, 'flaky first request should be incomplete');
    assert(
      flakyFirst.data.pages.loaded === 2 && flakyFirst.data.pages.total === 3,
      `flaky first pages wrong: ${JSON.stringify(flakyFirst.data.pages)}`
    );
    assert(
      flakyFirst.data.releases.map((release) => release.id).join(',') ===
        'MPREb_flaky2025,MPREb_flaky2022',
      `flaky first releases wrong: ${flakyFirst.data.releases.map((release) => release.id).join(',')}`
    );
    const failed = flakyFirst.data.failedPages[0];
    assert(
      flakyFirst.data.failedPages.length === 1 &&
        Object.keys(failed).sort().join(',') === 'continuation,kind,page,shelf' &&
        failed.shelf === 'Flaky Releases' &&
        failed.page === 2 &&
        failed.kind === 'continuation' &&
        failed.continuation === 'flaky-cont-2',
      `flaky failed page identity wrong: ${JSON.stringify(flakyFirst.data.failedPages)}`
    );
    assert(
      !flakyFirst.data.releases.some((release) => release.id === 'MPREb_flaky2021'),
      'failed page fabricated a release'
    );
    assert(
      countArtist(FLAKY_ARTIST_ID) === 1 &&
        countBrowseId('MPAD_flakySeeAll') === 1 &&
        countContinuation('flaky-cont-2') === 1 &&
        state.flakyContAttempts === 1 &&
        state.browseCalls.length === 10,
      `flaky first request call counts wrong (getArtist=${countArtist(FLAKY_ARTIST_ID)}, browse=${state.browseCalls.length})`
    );
    const flakySeeAllBody = state.browseCalls.find((body) => body.browseId === 'MPAD_flakySeeAll');
    assert(
      Object.keys(flakySeeAllBody).sort().join(',') === 'browseId,client,parse',
      `flaky See-all body wrong: ${JSON.stringify(flakySeeAllBody)}`
    );
    console.log('server flaky first request: 2/3 pages, failedPages recorded, complete false');

    const flakyCached = await getJson(base, flakyRoute);
    assert(
      flakyCached.status === 200 && JSON.stringify(flakyCached.data) === JSON.stringify(flakyFirst.data),
      'cached failed response differs'
    );
    assert(
      state.browseCalls.length === 10 &&
        state.flakyContAttempts === 1 &&
        countArtist(FLAKY_ARTIST_ID) === 1,
      'cached failed response refetched the failed page'
    );

    // retry=failed refetches ONLY the failed continuation and merges.
    const retried = await getJson(base, `${flakyRoute}?retry=failed`);
    assert(retried.status === 200, `retry ${flakyRoute} should be 200, got ${retried.status}`);
    assertEnvelopeShape(retried.data, FLAKY_ARTIST_ID, 'flaky retry');
    assert(retried.data.complete === true, 'retry did not complete the release list');
    assert(
      retried.data.pages.loaded === 3 && retried.data.pages.total === 3,
      `retry pages wrong: ${JSON.stringify(retried.data.pages)}`
    );
    assert(retried.data.failedPages.length === 0, `retry kept failed pages: ${JSON.stringify(retried.data.failedPages)}`);
    assert(
      retried.data.releases.map((release) => release.id).join(',') ===
        'MPREb_flaky2025,MPREb_flaky2022,MPREb_flaky2021',
      `retry releases wrong: ${retried.data.releases.map((release) => release.id).join(',')}`
    );
    const retriedById = releaseMap(retried.data);
    assert(retriedById.get('MPREb_flaky2025').year === '2025', 'retry lost the loaded See-all release');
    assert(retriedById.get('MPREb_flaky2022').year === '2022', 'retry lost the artist page release');
    assert(retriedById.get('MPREb_flaky2021').year === '2021', 'retry missed the failed continuation release');
    assert(
      countArtist(FLAKY_ARTIST_ID) === 1,
      `retry refetched the artist page (${countArtist(FLAKY_ARTIST_ID)} getArtist calls)`
    );
    assert(
      countBrowseId('MPAD_flakySeeAll') === 1,
      `retry refetched the loaded See-all page (${countBrowseId('MPAD_flakySeeAll')} calls)`
    );
    assert(
      countContinuation('flaky-cont-2') === 2 &&
        state.flakyContAttempts === 2 &&
        state.browseCalls.length === 11,
      `retry did not refetch only the failed page (continuation=${countContinuation('flaky-cont-2')}, browse=${state.browseCalls.length})`
    );
    assertNoSecrets(retried.data, 'flaky retry');
    console.log('server retry=failed: only the failed continuation refetched, merged, complete true');

    // The completed retry result replaces the memoized entry.
    const afterRetry = await getJson(base, flakyRoute);
    assert(
      afterRetry.status === 200 && JSON.stringify(afterRetry.data) === JSON.stringify(retried.data),
      'memo did not store the retried result'
    );
    assert(
      countArtist(FLAKY_ARTIST_ID) === 1 &&
        countBrowseId('MPAD_flakySeeAll') === 1 &&
        countContinuation('flaky-cont-2') === 2 &&
        state.browseCalls.length === 11,
      `cached completed retry refetched (browse=${state.browseCalls.length})`
    );
    const redundantRetry = await getJson(base, `${flakyRoute}?retry=failed`);
    assert(
      redundantRetry.status === 200 &&
        JSON.stringify(redundantRetry.data) === JSON.stringify(retried.data) &&
        state.browseCalls.length === 11,
      'retry=failed on a complete cached entry refetched pages'
    );

    // Validation matches the existing id-checked routes.
    const invalid = await getJson(base, '/api/artist/%20/releases');
    assert(
      invalid.status === 400 && invalid.data.error === 'Invalid artist id',
      `blank artist id should be 400 Invalid artist id, got ${invalid.status} ${JSON.stringify(invalid.data)}`
    );
    assert(state.browseCalls.length === 11, 'invalid artist request touched the client');

    // clearBrowseCaches() drops both artists' 30-minute memos; the next
    // request performs a full load again.
    server.clearBrowseCaches();
    const refreshed = await getJson(base, completeRoute);
    assert(refreshed.status === 200, `refreshed ${completeRoute} should be 200, got ${refreshed.status}`);
    assertCompleteReleaseShape(refreshed.data, 'refreshed complete artist');
    assert(
      countArtist(ARTIST_ID) === 3 &&
        countBrowseId('MPAD_probeAlbums') === 3 &&
        countContinuation('albums-cont-2') === 3 &&
        countContinuation('albums-cont-3') === 3 &&
        countContinuation('seeall-singles-page') === 3 &&
        state.browseCalls.length === 15,
      `clearBrowseCaches did not force a full refetch (getArtist=${countArtist(ARTIST_ID)}, browse=${state.browseCalls.length})`
    );
    const refreshedFlaky = await getJson(base, flakyRoute);
    assert(
      refreshedFlaky.status === 200,
      `refreshed ${flakyRoute} should be 200, got ${refreshedFlaky.status}`
    );
    assertEnvelopeShape(refreshedFlaky.data, FLAKY_ARTIST_ID, 'refreshed flaky artist');
    assert(
      refreshedFlaky.data.complete === true &&
        refreshedFlaky.data.releases.map((release) => release.id).join(',') ===
          'MPREb_flaky2025,MPREb_flaky2022,MPREb_flaky2021',
      `refreshed flaky artist wrong: ${JSON.stringify(refreshedFlaky.data)}`
    );
    assert(
      countArtist(FLAKY_ARTIST_ID) === 2 &&
        countBrowseId('MPAD_flakySeeAll') === 2 &&
        countContinuation('flaky-cont-2') === 3 &&
        state.flakyContAttempts === 3 &&
        state.browseCalls.length === 17,
      `clearBrowseCaches did not refetch the flaky artist (getArtist=${countArtist(FLAKY_ARTIST_ID)}, browse=${state.browseCalls.length})`
    );
    console.log('server after clearBrowseCaches(): both artists refetched in full');

    // --- Safety guards (FR-023, FR-024) ------------------------------------
    assert(
      state.browseCalls.every((body) => body.client === 'YTMUSIC' && body.parse === true),
      'a browse request omitted client YTMUSIC / parse'
    );
    assert(
      state.browseCalls.filter((body) => body.browseId === 'MPAD_shouldNotLoad').length === 0,
      'MusicShelf See-all target was requested'
    );
    assert(
      state.otherCalls.length === 0,
      `unexpected client calls ran: ${state.otherCalls.join(', ')}`
    );
    assert(externalFetchCalls === 0, `artist releases made ${externalFetchCalls} external fetch(es)`);
    assert(guards.counters.timers === 0, `artist releases scheduled ${guards.counters.timers} polling timer(s)`);
    assert(
      guards.counters.localStorage === 0,
      `artist releases accessed localStorage ${guards.counters.localStorage} time(s)`
    );
    assert(
      guards.counters.sessionStorage === 0,
      `artist releases accessed sessionStorage ${guards.counters.sessionStorage} time(s)`
    );
    console.log(
      'safety: 0 polling timers, 0 storage accesses, 0 external fetches, 0 secret-like fields'
    );

    console.log('artist releases probe: all checks passed');
  } finally {
    guards.restore();
    global.fetch = realFetch;
    if (server) await new Promise((resolve) => server.server.close(resolve));
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}

main().catch((error) => {
  console.error('artist releases probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

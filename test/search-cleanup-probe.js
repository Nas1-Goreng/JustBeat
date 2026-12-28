'use strict';

// Search cleanup probe. Runs the real exported music.search() against a canned
// YouTube Music client (general plus typed artist/album/playlist results) so the
// search cleanup can be verified without any network access:
//  - podcasts, podcast shows and episodes are gone from every group;
//  - very long non-music uploads are hidden while long music uploads stay;
//  - a duration-less long non-music upload is hidden after enrichment resolves
//    its length;
//  - weak substring-only matches are hidden for Latin queries but kept for CJK;
//  - no id is listed as both a song and a video;
//  - legitimate Creo songs, albums, artist, playlists and music videos remain;
//  - a query that matches nothing returns honest empty groups;
//  - searching schedules no polling timer, reads no web storage and exposes no
//    secret-like field (SC-007 runtime guards).
// Run from desktop-app/: node test/search-cleanup-probe.js

const music = require('../lib/ytmusic');

const EXOSPHERE_ID = 'exosphere01';
const AURORA_ID = 'aurora00001';
const OFFICIAL_AUDIO_ID = 'officialau1';
const FULL_ALBUM_ID = 'fullalbum01';
const MUSIC_VIDEO_ID = 'musicvideo1';
const STORY_ID = 'storyvideo1';
const NO_DURATION_LONG_ID = 'creodoc0001';
const EPISODE_ID = 'episode0002';
const WEAK_ID = 'micreophone';
const CJK_ID = 'cjkvideo001';
const ARTIST_ID = 'UCCREOARTIST000000000000';

const CREO_ARTIST = {
  type: 'MusicTwoRowItem',
  item_type: 'artist',
  id: ARTIST_ID,
  title: 'Creo',
  subtitle: 'Artist • 1.2M monthly audience',
};

const generalResult = {
  contents: [
    // A podcast card shelf is YouTube's top result for this canned query. It
    // must never become the top result or leak its episode preview.
    {
      type: 'MusicCardShelf',
      title: 'Creo Talk',
      subtitle: 'Podcast • Creo Podcasts',
      on_tap: { payload: { browseId: 'UCpodcast000' } },
      buttons: [],
      thumbnail: null,
      contents: [
        {
          type: 'MusicResponsiveListItem',
          item_type: 'episode',
          video_id: EPISODE_ID,
          title: 'Episode 1',
          subtitle: 'Episode • Creo Podcasts',
          duration: '25:00',
        },
      ],
    },
    {
      type: 'MusicShelf',
      contents: [
        // A video row before the song row of the same id: the song must win.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: AURORA_ID,
          title: 'Aurora (Official Video)',
          subtitle: 'Video • Creo • 40M views • 3:12',
          duration: '3:12',
        },
        {
          type: 'MusicResponsiveListItem',
          item_type: 'song',
          video_id: EXOSPHERE_ID,
          title: 'Exosphere',
          subtitle: 'Song • Creo',
          duration: '4:31',
          album: { id: 'MPREb_exosphere', name: 'Exosphere' },
        },
        {
          type: 'MusicResponsiveListItem',
          item_type: 'song',
          video_id: AURORA_ID,
          title: 'Aurora',
          subtitle: 'Song • Creo',
          duration: '3:12',
          album: { id: 'MPREb_aurora', name: 'Aurora' },
        },
        // A video row after the song row of the same id: still one row.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: EXOSPHERE_ID,
          title: 'Exosphere',
          subtitle: 'Video • Creo • 90M views • 4:31',
          duration: '4:31',
        },
        CREO_ARTIST,
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_exosphere',
          title: 'Exosphere',
          subtitle: 'Album • Creo • 2014',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_aurora',
          title: 'Aurora',
          subtitle: 'Album • Creo • 2011',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'playlist',
          id: 'VLPLcreo0001',
          title: 'Creo Mix',
          subtitle: 'Playlist • Creo',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'podcast_show',
          id: 'MPSPpodcast1',
          title: 'Creo Talk',
          subtitle: 'Podcast • Creo Podcasts',
        },
        {
          type: 'MusicResponsiveListItem',
          item_type: 'episode',
          video_id: EPISODE_ID,
          title: 'Episode 42',
          subtitle: 'Episode • Creo Podcasts',
          duration: '30:00',
        },
        // A one-hour commentary upload with no music markers is not a song.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: STORY_ID,
          title: 'The Story of Creo',
          subtitle: 'Video • Commentary Channel • 1.2M views',
          duration: '1:00:00',
        },
        // The same kind of one-hour commentary upload, but YouTube's row has
        // no length column; only duration enrichment reveals the 3600 seconds.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'non_music_track',
          video_id: NO_DURATION_LONG_ID,
          title: 'Creo Documentary Stream',
          subtitle: 'Video • Commentary Channel • 1.2M views',
        },
        // A 40-minute official audio upload is music and must stay.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: OFFICIAL_AUDIO_ID,
          title: 'Creo - Antipode (Official Audio)',
          subtitle: 'Video • Creo • 2M views',
          duration: '40:00',
        },
        // A 38-minute full-album upload is music and must stay.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: FULL_ALBUM_ID,
          title: 'Creo - Antipode (Full Album)',
          subtitle: 'Video • Creo • 1M views',
          duration: '38:00',
        },
        // "Micreophone" only matches "creo" by an incidental substring.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'song',
          video_id: WEAK_ID,
          title: 'Micreophone',
          subtitle: 'Song • Random Artist',
          duration: '3:00',
          album: { id: 'MPREb_weak', name: 'Weak' },
        },
        // An ordinary-length music video must stay.
        {
          type: 'MusicResponsiveListItem',
          item_type: 'video',
          video_id: MUSIC_VIDEO_ID,
          title: 'Creo - Exosphere (Official Video)',
          subtitle: 'Video • Creo • 100M views • 4:35',
          duration: '4:35',
        },
      ],
    },
  ],
};

const artistResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [CREO_ARTIST],
    },
  ],
};

const albumResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_exosphere',
          title: 'Exosphere',
          subtitle: 'Album • Creo • 2014',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_aurora',
          title: 'Aurora',
          subtitle: 'Album • Creo • 2011',
        },
      ],
    },
  ],
};

const playlistResult = {
  contents: [
    {
      type: 'MusicShelf',
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'playlist',
          id: 'VLPLcreo0001',
          title: 'Creo Mix',
          subtitle: 'Playlist • Creo',
        },
        // Typed playlist search used to admit podcast shows; it must not now.
        {
          type: 'MusicTwoRowItem',
          item_type: 'podcast_show',
          id: 'MPSPpodcast2',
          title: 'Creo Podcast',
          subtitle: 'Podcast • Creo',
        },
      ],
    },
  ],
};

// A CJK query has no word boundaries, so a substring hit is a real match.
function cjkResult(type) {
  if (type) return { contents: [] };
  return {
    contents: [
      {
        type: 'MusicShelf',
        contents: [
          {
            type: 'MusicResponsiveListItem',
            item_type: 'song',
            video_id: CJK_ID,
            title: '音乐克里奥',
            subtitle: 'Song • 音乐人',
            duration: '3:00',
          },
        ],
      },
    ],
  };
}

let longUploadEnrichmentCalls = 0;

const cannedClient = {
  getBasicInfo: async (videoId) => {
    if (videoId === NO_DURATION_LONG_ID) longUploadEnrichmentCalls += 1;
    return { basic_info: { duration: videoId === NO_DURATION_LONG_ID ? 3600 : 0 } };
  },
  music: {
    search: async (query, options = {}) => {
      const type = options.type || '';
      if (query === 'zzzznomatch') return { contents: [] };
      if (query === '克里奥') return cjkResult(type);
      if (type === 'artist') return artistResult;
      if (type === 'album') return albumResult;
      if (type === 'playlist') return playlistResult;
      return generalResult;
    },
  },
};

// Any real network access is a failure: search cleanup must not fetch.
let fetchCalls = 0;
global.fetch = async () => {
  fetchCalls += 1;
  throw new Error('network disabled in probe');
};

music.createClient = async () => cannedClient;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function groupsOf(result) {
  return [
    ...(result.top ? [result.top] : []),
    ...(result.songs || []),
    ...(result.albums || []),
    ...(result.artists || []),
    ...(result.playlists || []),
    ...(result.videos || []),
    ...(result.all || []),
  ];
}

const PODCAST_LABEL = /^\s*(?:podcast|episode)\b/i;

function assertNoPodcasts(result, label) {
  const groups = groupsOf(result);
  for (const item of groups) {
    assert(item.type !== 'podcast_show', `${label}: podcast show leaked: ${item.title}`);
    assert(item.type !== 'episode', `${label}: episode leaked: ${item.title}`);
    assert(
      !PODCAST_LABEL.test(String(item.title || '')),
      `${label}: podcast/episode title leaked: ${item.title}`
    );
    const bylineHead = String(item.subtitle || '').split('•')[0];
    assert(
      !PODCAST_LABEL.test(bylineHead),
      `${label}: podcast/episode byline leaked: ${item.subtitle}`
    );
  }
  assert(
    result.top?.type !== 'podcast_show' && result.top?.type !== 'episode',
    `${label}: top result is a podcast`
  );
}

function assertNoSongVideoDuplicates(result, label) {
  const typesById = new Map();
  for (const item of [...(result.songs || []), ...(result.videos || []), ...(result.top ? [result.top] : [])]) {
    if (!['song', 'video', 'non_music_track'].includes(item.type)) continue;
    if (!typesById.has(item.id)) typesById.set(item.id, new Set());
    typesById.get(item.id).add(item.type);
  }
  for (const [id, types] of typesById) {
    assert(types.size === 1, `${label}: id ${id} appears as ${[...types].join(' and ')}`);
  }
  const songIds = (result.songs || []).map((item) => item.id);
  assert(
    new Set(songIds).size === songIds.length,
    `${label}: songs list contains duplicate ids`
  );
}

// SC-007 runtime guards. Counting stubs replace the timer and web-storage
// globals while the searches run so the probe can assert that search never
// polls and never touches storage; the originals are restored afterwards.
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

// FR-024: no search result may carry a secret-like field or a set-cookie header.
function assertNoSecretFields(value, label, seen = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const key of Object.keys(value)) {
    assert(!SECRET_KEY.test(key), `${label}: secret-like field exposed: ${key}`);
    assertNoSecretFields(value[key], `${label}.${key}`, seen);
  }
  assert(
    !/set-cookie/i.test(JSON.stringify(value)),
    `${label}: response exposes a set-cookie header`
  );
}

async function main() {
  // Install the SC-007 guards before the first search so nothing scheduled or
  // touched during a search can escape the counters.
  const guards = installRuntimeGuards();
  try {
    const result = await music.search('creo');

    assert(result.query === 'creo', 'query was not echoed back');
    assert(
      Object.keys(result).sort().join(',') === 'albums,all,artists,playlists,query,songs,top,videos',
      'response shape changed'
    );

    // 1) Podcasts are gone from every group, including the top result.
    assertNoPodcasts(result, 'creo');
    const groups = groupsOf(result);
    const ids = new Set(groups.map((item) => item.id));
    assert(!ids.has('MPSPpodcast1'), 'podcast show was not dropped');
    assert(!ids.has('MPSPpodcast2'), 'typed playlist podcast show was not dropped');
    assert(!ids.has(EPISODE_ID), 'episode was not dropped');
    console.log('podcasts: 0 podcast shows, 0 episodes, 0 podcast top result');

    // 2) Long non-music uploads are hidden; long music uploads stay.
    assert(!ids.has(STORY_ID), 'long non-music upload was not dropped');
    assert(
      !ids.has(NO_DURATION_LONG_ID),
      'duration-less long non-music upload was not dropped after enrichment'
    );
    assert(
      longUploadEnrichmentCalls >= 1,
      'duration-less long non-music upload was never enriched'
    );
    assert(ids.has(OFFICIAL_AUDIO_ID), 'long official-audio upload was dropped');
    assert(ids.has(FULL_ALBUM_ID), 'long full-album upload was dropped');
    console.log('long uploads: non-music dropped, official audio and full album kept');

    // 3) Weak substring-only matches are hidden for a Latin query.
    assert(!ids.has(WEAK_ID), 'weak substring-only match was not hidden');
    assert(
      !groups.some((item) => /micreophone/i.test(String(item.title || ''))),
      'weak substring item leaked'
    );
    console.log('relevance: incidental substring match hidden');

    // 4) No id is listed as both a song and a video.
    assertNoSongVideoDuplicates(result, 'creo');
    assert(
      !(result.videos || []).some((item) => item.id === AURORA_ID),
      'Aurora video was not collapsed into the song'
    );
    assert(
      !(result.videos || []).some((item) => item.id === EXOSPHERE_ID),
      'Exosphere video was not collapsed into the song'
    );
    console.log('duplicates: 0 ids present as both song and video');

    // 5) Legitimate Creo results remain.
    const songs = result.songs || [];
    assert(songs.some((item) => item.id === EXOSPHERE_ID && item.type === 'song'), 'Exosphere song missing');
    assert(songs.some((item) => item.id === AURORA_ID && item.type === 'song'), 'Aurora song missing');
    assert(songs.some((item) => item.title === 'Exosphere'), 'Exosphere title missing');
    assert(songs.some((item) => item.title === 'Aurora'), 'Aurora title missing');
    assert((result.albums || []).some((item) => item.id === 'MPREb_exosphere'), 'Exosphere album missing');
    assert((result.albums || []).some((item) => item.id === 'MPREb_aurora'), 'Aurora album missing');
    assert((result.artists || []).some((item) => item.title === 'Creo'), 'Creo artist missing');
    assert((result.playlists || []).some((item) => item.id === 'VLPLcreo0001'), 'Creo playlist missing');
    assert(
      (result.videos || []).some((item) => item.id === MUSIC_VIDEO_ID && item.type === 'video'),
      'ordinary music video missing'
    );
    assert(result.top && result.top.type === 'artist', 'top result should be the Creo artist');
    console.log(
      'legit results:',
      songs.length,
      'song(s),',
      (result.albums || []).length,
      'album(s),',
      (result.artists || []).length,
      'artist(s),',
      (result.playlists || []).length,
      'playlist(s)'
    );

    // 6) CJK queries keep substring matching (no word boundaries).
    const cjk = await music.search('克里奥');
    assert(
      (cjk.songs || []).some((item) => item.id === CJK_ID),
      'CJK substring match was dropped'
    );
    console.log('cjk: substring match preserved');

    // 7) A query that matches nothing returns honest empty groups.
    const empty = await music.search('zzzznomatch');
    assert(empty.top === null, 'empty search top should be null');
    for (const key of ['songs', 'albums', 'artists', 'playlists', 'videos', 'all']) {
      assert(Array.isArray(empty[key]) && empty[key].length === 0, `empty search ${key} should be empty`);
    }
    console.log('empty query: top null and every group empty');

    // 8) Search cleanup never fetched anything.
    assert(fetchCalls === 0, `search made ${fetchCalls} network request(s)`);
    console.log('network: 0 requests');

    // 9) SC-007: the searches scheduled no polling timer, touched no web
    // storage and exposed no secret-like field on any response.
    assert(
      guards.counters.timers === 0,
      `search scheduled ${guards.counters.timers} polling timer(s)`
    );
    assert(
      guards.counters.localStorage === 0,
      `search accessed localStorage ${guards.counters.localStorage} time(s)`
    );
    assert(
      guards.counters.sessionStorage === 0,
      `search accessed sessionStorage ${guards.counters.sessionStorage} time(s)`
    );
    assertNoSecretFields(result, 'creo');
    assertNoSecretFields(cjk, 'cjk');
    assertNoSecretFields(empty, 'empty');
    console.log('safety: 0 polling timers, 0 storage accesses, 0 secret-like fields');

    console.log('search cleanup probe: all checks passed');
  } finally {
    guards.restore();
  }
}

main().catch((error) => {
  console.error('search cleanup probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

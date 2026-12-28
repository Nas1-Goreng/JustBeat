'use strict';

// Artist insights probe. Runs the real exported music.artist() against a
// canned YouTube Music client (artist page parsed output) so the release and
// play-count enrichment can be verified without any network access:
//  - releases are ordered newest year first, undated last in source order;
//  - typeLabel is only Album, Single or EP; anything else stays '';
//  - year comes from the byline or the raw item.year, never invented;
//  - video and playlist cards are excluded; duplicate ids keep the first card;
//  - latestRelease is the newest dated release, and null when every release
//    is undated (no releases[0] fallback);
//  - top-song rows carry `plays` only when the row actually had a count;
//  - existing artist payload fields are preserved and no fetch happened.
// Run from desktop-app/: node test/artist-insights-probe.js

const music = require('../lib/ytmusic');

const ARTIST_ID = 'UCCREOARTIST000000000000';
const UNDATED_ARTIST_ID = 'UCCREOUNDATED00000000000';

const TOP_SONG_IDS = [
  'exosphere01',
  'aurora00001',
  'outside0001',
  'nohope00001',
  'slowdown001',
  'meltdown001',
  'vacancy0001',
];

const topSongShelf = {
  type: 'MusicShelf',
  header: { title: 'Top songs' },
  contents: [
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[0],
      title: 'Exosphere',
      subtitle: 'Song • Creo',
      duration: '4:31',
      flex_columns: [{ title: 'Song' }, { title: 'Creo' }, { title: '1.4M plays' }],
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[1],
      title: 'Aurora',
      subtitle: 'Song • Creo',
      duration: '3:12',
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[2],
      title: 'Outside',
      subtitle: 'Song • Creo',
      duration: '2:58',
      flex_columns: [{ title: 'Song' }, { title: 'Creo' }, { title: '527K plays' }],
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[3],
      title: 'No Hope',
      subtitle: 'Song • Creo',
      duration: '3:40',
      flex_columns: [{ title: 'Song' }, { title: 'Creo' }, { title: '4:10' }],
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[4],
      title: 'Slow Down',
      subtitle: 'Song • Creo',
      duration: '3:05',
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[5],
      title: 'Meltdown',
      subtitle: 'Song • Creo',
      duration: '3:55',
    },
    {
      type: 'MusicResponsiveListItem',
      item_type: 'song',
      video_id: TOP_SONG_IDS[6],
      title: 'Vacancy',
      subtitle: 'Song • Creo',
      duration: '4:02',
    },
  ],
};

const releaseShelf = {
  type: 'MusicCarouselShelf',
  header: { title: 'Releases' },
  contents: [
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2023',
      title: 'Retro Wave',
      subtitle: 'Album • Creo • 2023',
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2026',
      title: 'Current Album',
      subtitle: 'Album • Creo • 2026',
      thumbnail: { contents: [{ url: 'https://example.invalid/2026.jpg', width: 120 }] },
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2025',
      title: 'Current Single',
      subtitle: 'Single • Creo • 2025',
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2024',
      title: 'Current EP',
      subtitle: 'EP • Creo • 2024',
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2027',
      title: 'Next Album',
      subtitle: 'Album • Creo • 2027',
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_undated',
      title: 'Undated Album',
      subtitle: 'Album • Creo',
    },
    {
      type: 'MusicTwoRowItem',
      item_type: 'video',
      id: 'videoCard01',
      title: 'Exosphere (Official Video)',
      subtitle: 'Video • Creo • 2026',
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
      item_type: 'album',
      id: 'MPREb_bare',
      title: 'Bare Album',
      subtitle: 'Creo',
    },
    {
      // Duplicate of the 2026 album: keep the first card only.
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_2026',
      title: 'Current Album (dup)',
      subtitle: 'Album • Creo • 2026',
    },
    {
      // No title: skipped rather than inventing "Unknown".
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_notitle',
      subtitle: 'Album • Creo • 2022',
    },
  ],
};

// Raw item.year fallback: byline has no year, item.year is a 4-digit number.
const yearOnlyShelf = {
  type: 'MusicCarouselShelf',
  header: { title: 'More releases' },
  contents: [
    {
      type: 'MusicTwoRowItem',
      item_type: 'album',
      id: 'MPREb_yearonly',
      title: 'Year Only Album',
      subtitle: 'Album • Creo',
      year: 2021,
    },
  ],
};

const artistData = {
  header: {
    title: 'Creo',
    subtitle: 'Artist • 1.2M monthly audience',
    description: 'Electronic music producer',
    second_subtitle: '1.2M subscribers',
    thumbnail: { contents: [{ url: 'https://example.invalid/creo.jpg', width: 300 }] },
    subscription_button: { channel_id: ARTIST_ID, subscribed: true },
  },
  sections: [topSongShelf, releaseShelf, yearOnlyShelf],
};

// Artist whose shelves carry only undated releases: latestRelease must stay
// null even though releases[0] exists.
const undatedArtistData = {
  header: {
    title: 'No Dates',
    subtitle: 'Artist',
  },
  sections: [
    topSongShelf,
    {
      type: 'MusicCarouselShelf',
      header: { title: 'Releases' },
      contents: [
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_undatedonly1',
          title: 'Undated One',
          subtitle: 'Album • No Dates',
        },
        {
          type: 'MusicTwoRowItem',
          item_type: 'album',
          id: 'MPREb_undatedonly2',
          title: 'Undated Two',
          subtitle: 'Single • No Dates',
        },
      ],
    },
  ],
};

let searchCalls = 0;
let basicInfoCalls = 0;

const cannedClient = {
  getBasicInfo: async () => {
    basicInfoCalls += 1;
    return { basic_info: { duration: 0 } };
  },
  music: {
    getArtist: async (id) => (id === UNDATED_ARTIST_ID ? undatedArtistData : artistData),
    search: async () => {
      searchCalls += 1;
      return { contents: [] };
    },
  },
};

// Any real network access is a failure: artist() must not fetch.
let fetchCalls = 0;
global.fetch = async () => {
  fetchCalls += 1;
  throw new Error('network disabled in probe');
};

music.createClient = async () => cannedClient;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const result = await music.artist(ARTIST_ID);
  const releases = result.releases || [];

  // 1) Ordering: dated newest first, then undated in source order.
  const order = releases.map((release) => release.id);
  assert(
    order.slice(0, 6).join(',') ===
      'MPREb_2027,MPREb_2026,MPREb_2025,MPREb_2024,MPREb_2023,MPREb_yearonly',
    `dated release order wrong: ${order.join(',')}`
  );
  assert(
    order.slice(6).join(',') === 'MPREb_undated,MPREb_bare',
    `undated release order wrong: ${order.slice(6).join(',')}`
  );
  assert(releases.length === 8, `expected 8 releases, got ${releases.length}`);
  console.log('releases order:', releases.map((release) => `${release.year || 'undated'}:${release.id}`).join(', '));

  // 2) Type labels and years.
  const byId = new Map(releases.map((release) => [release.id, release]));
  assert(byId.get('MPREb_2027').typeLabel === 'Album', '2027 album typeLabel wrong');
  assert(byId.get('MPREb_2027').year === '2027', '2027 album year wrong');
  assert(byId.get('MPREb_2026').typeLabel === 'Album', '2026 album typeLabel wrong');
  assert(byId.get('MPREb_2026').title === 'Current Album', 'duplicate card should not replace the first');
  assert(byId.get('MPREb_2026').thumb === 'https://example.invalid/2026.jpg', 'thumb not taken from the mapped card');
  assert(byId.get('MPREb_2025').typeLabel === 'Single', '2025 single typeLabel wrong');
  assert(byId.get('MPREb_2025').year === '2025', '2025 single year wrong');
  assert(byId.get('MPREb_2024').typeLabel === 'EP', '2024 EP typeLabel wrong');
  assert(byId.get('MPREb_2024').year === '2024', '2024 EP year wrong');
  assert(byId.get('MPREb_yearonly').year === '2021', 'raw item.year fallback was not used');
  assert(byId.get('MPREb_yearonly').typeLabel === 'Album', 'raw year fallback lost the typeLabel');
  console.log('typeLabel parsing: Album, Single, EP and raw-year fallback');

  // 3) Missing type/year stay '' (never invented).
  const undated = byId.get('MPREb_undated');
  assert(undated.typeLabel === 'Album', 'undated album typeLabel should parse from byline');
  assert(undated.year === '', `undated album invented a year: ${undated.year}`);
  const bare = byId.get('MPREb_bare');
  assert(bare.typeLabel === '', `bare album invented a typeLabel: ${bare.typeLabel}`);
  assert(bare.year === '', `bare album invented a year: ${bare.year}`);
  console.log('missing type/year: stay blank');

  // 4) Video, playlist, title-less and duplicate cards excluded.
  assert(!byId.has('videoCard01'), 'video card leaked into releases');
  assert(!byId.has('VLPLcreo0001'), 'playlist card leaked into releases');
  assert(!byId.has('MPREb_notitle'), 'title-less card leaked into releases');
  assert(
    releases.filter((release) => release.id === 'MPREb_2026').length === 1,
    'duplicate release id was not dropped'
  );
  console.log('excluded: video, playlist, title-less, duplicate');

  // 5) latestRelease is the newest dated release.
  assert(result.latestRelease && result.latestRelease.id === 'MPREb_2027', 'latestRelease should be the 2027 album');
  assert(result.latestRelease.title === 'Next Album', 'latestRelease title wrong');
  console.log('latestRelease:', result.latestRelease.id);

  // 5b) Dated-only eligibility: an undated-only artist has releases but no
  // latestRelease, and releases[0] is never used as a fallback.
  const undatedResult = await music.artist(UNDATED_ARTIST_ID);
  const undatedReleases = undatedResult.releases || [];
  assert(undatedReleases.length === 2, `expected 2 undated releases, got ${undatedReleases.length}`);
  assert(
    undatedReleases.every((release) => release.year === ''),
    `undated-only artist invented a year: ${JSON.stringify(undatedReleases)}`
  );
  assert(
    undatedResult.latestRelease === null,
    `latestRelease should be null, got ${JSON.stringify(undatedResult.latestRelease)}`
  );
  assert(
    undatedResult.latestRelease?.id !== undatedReleases[0].id,
    'latestRelease fell back to releases[0]'
  );
  console.log('latestRelease (undated only): null');

  // 6) Play counts only where the row had one.
  const tracksById = new Map((result.tracks || []).map((track) => [track.id, track]));
  const exosphere = tracksById.get(TOP_SONG_IDS[0]);
  const outside = tracksById.get(TOP_SONG_IDS[2]);
  assert(exosphere && exosphere.plays === '1.4M plays', 'Exosphere play count missing or wrong');
  assert(outside && outside.plays === '527K plays', 'Outside play count missing or wrong');
  for (const index of [1, 3, 4, 5, 6]) {
    const track = tracksById.get(TOP_SONG_IDS[index]);
    assert(track, `top song ${TOP_SONG_IDS[index]} missing`);
    assert(!Object.prototype.hasOwnProperty.call(track, 'plays'), `track ${track.id} invented a plays property`);
  }
  console.log('plays: 2 present, 5 omitted');

  // 7) Existing payload fields preserved.
  assert(result.kind === 'artist', 'kind changed');
  assert(result.id === ARTIST_ID, 'id changed');
  assert(result.channelId === ARTIST_ID, 'channelId changed');
  assert(result.subscribed === true, 'subscribed changed');
  assert(result.title === 'Creo', 'title changed');
  assert(result.subtitle === 'Artist • 1.2M monthly audience', 'subtitle changed');
  assert(result.description === 'Electronic music producer', 'description changed');
  assert(result.thumb === 'https://example.invalid/creo.jpg', 'thumb changed');
  assert(result.meta === '1.2M subscribers', 'meta changed');
  assert(Array.isArray(result.tracks) && result.tracks.length === TOP_SONG_IDS.length, 'tracks changed');
  assert(Array.isArray(result.shelves) && result.shelves.length >= 1, 'shelves changed');
  console.log('payload: existing fields preserved');

  // 8) No extra work: no search, no basic-info lookup, no network fetch.
  assert(searchCalls === 0, `artist() called music.search ${searchCalls} time(s)`);
  assert(basicInfoCalls === 0, `artist() called getBasicInfo ${basicInfoCalls} time(s)`);
  assert(fetchCalls === 0, `artist() made ${fetchCalls} network request(s)`);
  console.log('network: 0 requests, 0 search, 0 basic-info');

  console.log('artist insights probe: all checks passed');
}

main().catch((error) => {
  console.error('artist insights probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

'use strict';

// Artist catalog model probe. Loads desktop-app/renderer/js/artist-catalog.js
// directly in Node (no Electron, no network) and exercises the pure
// buildArtistCatalog({ artist, catalog }) model against synthetic fixtures:
//  - All Songs ordering: Top Songs first in payload order (cap 15), then
//    release tracklists newest release first in album track order; out-of-order
//    release input -> dated newest first, year ties keep input order, undated
//    last; merged Top Song keeps its Top Songs position;
//  - ID merge across Top Songs and releases with release union and plays kept;
//  - ISRC tier: same isrc merges, one-sided isrc never matches by ISRC,
//    ambiguous isrc (two existing carriers) stays separate;
//  - strict metadata tier: normalized title/artist + identical version words +
//    same primary artist + durations within 1 s; guards for >1 s, missing/zero
//    duration, differing artists, version mismatch, credit segments, segment
//    style variants, same-release guard, ambiguous key, already-merged key;
//  - release unions/descriptors and single primary album on every merge path;
//  - Albums vs Singles & EPs partition covers every release id once;
//  - catalog completion: independent pages/tracklists signals, complete vs
//    partial labels/warning/section note/retry label, derived pagesComplete
//    fallback, retry copies containing only failed items, isolation from input;
//  - latestRelease recomputed from ordered release list: newest dated string
//    year, ties keep source order, invalid/undated null, catalog-absent path;
//  - no-catalog fallback, failed/no tracklist releases, input purity,
//    determinism, and static/runtime guards (no markup sinks, timers, storage,
//    module imports or fetch dependency).
// Run from desktop-app/: node test/artist-catalog-model-probe.js

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('node:url');

const MODULE_PATH = path.join(__dirname, '..', 'renderer', 'js', 'artist-catalog.js');

let buildArtistCatalog = null;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  assert(
    actual === expected,
    `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

function assertJson(actual, expected, message) {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  assert(actualJson === expectedJson, `${message}: expected ${expectedJson}, got ${actualJson}`);
}

function assertUnique(values, label) {
  assertEqual(new Set(values).size, values.length, `${label} contains duplicates`);
}

function vid(number) {
  return `vid${String(number).padStart(8, '0')}`;
}

function makeTrack(fields = {}) {
  return {
    title: 'Probe Song',
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: 'UCprobeArtist0000001' }],
    album: null,
    duration: 180,
    thumb: 'https://example.invalid/thumb.jpg',
    type: 'song',
    explicit: false,
    ...fields,
  };
}

function makeRelease(id, fields = {}) {
  return {
    id,
    title: `Release ${id}`,
    thumb: `https://example.invalid/${id}.jpg`,
    typeLabel: 'Album',
    year: '2024',
    ...fields,
  };
}

function makeArtist(fields = {}) {
  return {
    kind: 'artist',
    id: 'UCprobeArtist0000001',
    title: 'Probe Artist',
    subtitle: '',
    description: '',
    thumb: '',
    tracks: [],
    shelves: [],
    releases: [],
    latestRelease: null,
    ...fields,
  };
}

function makeCatalog(fields = {}) {
  return {
    artistId: 'UCprobeArtist0000001',
    releases: [],
    tracksByRelease: {},
    failedReleases: [],
    pages: { loaded: 1, total: 1 },
    pagesComplete: true,
    tracklistsComplete: true,
    complete: true,
    ...fields,
  };
}

function releaseIdsOf(releases) {
  return releases.map((release) => release.id);
}

function songIds(result) {
  assert(Array.isArray(result.songs), 'result.songs is not an array');
  return result.songs.map((song) => song.id);
}

function findSong(result, id) {
  return result.songs.find((song) => song.id === id) || null;
}

function runPair(newerTracks, olderTracks, topTracks = []) {
  const artist = makeArtist({ tracks: topTracks });
  const catalog = makeCatalog({
    releases: [
      makeRelease('pair-new', { year: '2024', title: 'Pair New' }),
      makeRelease('pair-old', { year: '2023', title: 'Pair Old' }),
    ],
    tracksByRelease: {
      'pair-new': newerTracks,
      'pair-old': olderTracks,
    },
  });
  return buildArtistCatalog({ artist, catalog });
}

function assertReleaseDescriptors(result, label) {
  for (const song of result.songs) {
    assertUnique(song.releaseIds, `${label} song ${song.id} releaseIds`);
    assertEqual(
      song.releases.length,
      song.releaseIds.length,
      `${label} song ${song.id} releases/releaseIds length`
    );
    for (const [index, descriptor] of song.releases.entries()) {
      assertEqual(
        Object.keys(descriptor).sort().join(','),
        'id,title,typeLabel,year',
        `${label} song ${song.id} descriptor ${index} keys`
      );
      assertEqual(descriptor.id, song.releaseIds[index], `${label} song ${song.id} descriptor order`);
    }
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function testOrdering() {
  const topTracks = [];
  for (let index = 1; index <= 17; index += 1) {
    topTracks.push(
      makeTrack({
        id: vid(index),
        title: `Top Song Number ${index}`,
        duration: 100 + index,
      })
    );
  }

  const releases = [
    makeRelease('rel-old', { year: '2019', typeLabel: 'Album' }),
    makeRelease('rel-new', { year: '2024', typeLabel: 'Album' }),
    makeRelease('rel-tie-a', { year: '2023', typeLabel: 'Single' }),
    makeRelease('rel-undated', { year: '', typeLabel: 'EP' }),
    makeRelease('rel-tie-b', { year: '2023', typeLabel: 'Album' }),
    makeRelease('rel-future', { year: '2026', typeLabel: 'Single' }),
    makeRelease('rel-new-b', { year: '2024', typeLabel: 'EP' }),
  ];
  const expectedReleaseOrder = [
    'rel-future',
    'rel-new',
    'rel-new-b',
    'rel-tie-a',
    'rel-tie-b',
    'rel-old',
    'rel-undated',
  ];

  const tracksByRelease = {};
  releases.forEach((release, releaseIndex) => {
    tracksByRelease[release.id] = [0, 1].map((offset) => {
      const trackNumber = 500 + releaseIndex * 2 + offset;
      return makeTrack({
        id: vid(trackNumber),
        title: `Release Track ${release.id} ${offset}`,
        duration: 300 + trackNumber,
        album: { id: release.id, name: release.title },
      });
    });
  });
  const expectedTrackIds = expectedReleaseOrder.flatMap((releaseId) =>
    tracksByRelease[releaseId].map((track) => track.id)
  );

  const artist = makeArtist({ tracks: topTracks, releases });
  const catalog = makeCatalog({ releases, tracksByRelease });
  const result = buildArtistCatalog({ artist, catalog });

  assertEqual(result.artistId, artist.id, 'ordering artistId');
  assertEqual(result.topSongs.length, 15, 'ordering topSongs cap');
  assertJson(
    result.topSongs.map((song) => song.id),
    topTracks.slice(0, 15).map((track) => track.id),
    'ordering topSongs payload order'
  );
  assertJson(releaseIdsOf(result.releases), expectedReleaseOrder, 'ordering releases newest/year ties/undated');
  const expectedSongs = topTracks.slice(0, 15).map((track) => track.id).concat(expectedTrackIds);
  assertJson(songIds(result), expectedSongs, 'ordering All Songs');
  assert(result.topSongs[0] === result.songs[0], 'ordering topSongs not shared with All Songs prefix');
  assertUnique(songIds(result), 'ordering songs');
  assertReleaseDescriptors(result, 'ordering');
}

function testIdMerge() {
  const topTrack = makeTrack({
    id: vid(101),
    title: 'Merge By Id',
    album: { id: 'relA', name: 'Release A' },
    thumb: '',
    plays: 4321,
  });
  const relA = makeRelease('relA', { year: '2024', typeLabel: 'Album', title: 'Release A' });
  const relB = makeRelease('relB', { year: '2023', typeLabel: 'Single', title: 'Release B' });
  const artist = makeArtist({ tracks: [topTrack] });
  const catalog = makeCatalog({
    releases: [relA, relB],
    tracksByRelease: {
      relA: [
        makeTrack({
          id: vid(101),
          title: 'Merge By Id',
          album: { id: 'relA', name: 'Release A' },
          thumb: 'https://example.invalid/relA-merge.jpg',
          plays: 999,
        }),
        makeTrack({
          id: vid(102),
          title: 'Extra A',
          duration: 190,
          album: { id: 'relA', name: 'Release A' },
        }),
      ],
      relB: [
        makeTrack({
          id: vid(101),
          title: 'Merge By Id',
          album: { id: 'relB', name: 'Release B' },
        }),
        makeTrack({
          id: vid(103),
          title: 'Extra B',
          duration: 195,
          album: { id: 'relB', name: 'Release B' },
        }),
      ],
    },
  });

  const result = buildArtistCatalog({ artist, catalog });
  assertJson(songIds(result), [vid(101), vid(102), vid(103)], 'id merge song order');
  assertEqual(result.topSongs.length, 1, 'id merge topSongs length');
  assert(result.topSongs[0] === result.songs[0], 'id merge top song moved from Top Songs position');
  assertEqual(result.topSongs[0].id, vid(101), 'id merge top song id');

  const merged = findSong(result, vid(101));
  assert(merged, 'id merge song missing');
  assertJson(merged.releaseIds, ['relA', 'relB'], 'id merge releaseIds union');
  assertJson(
    merged.releases,
    [
      { id: 'relA', title: 'Release A', typeLabel: 'Album', year: '2024' },
      { id: 'relB', title: 'Release B', typeLabel: 'Single', year: '2023' },
    ],
    'id merge release descriptors'
  );
  assertEqual(merged.title, 'Merge By Id', 'id merge primary title');
  assertEqual(merged.album && merged.album.name, 'Release A', 'id merge primary album');
  assertEqual(merged.plays, 4321, 'id merge plays kept from primary');
  assertEqual(merged.thumb, 'https://example.invalid/relA-merge.jpg', 'id merge thumb adopted');
  assert(topTrack.thumb === '', 'id merge mutated input thumb');
  assertReleaseDescriptors(result, 'id merge');
}

function testIsrcTier() {
  // a) same isrc across two releases with different ids/titles merges.
  {
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [
        makeRelease('isrc-one', { year: '2024', typeLabel: 'Album', title: 'Isrc One' }),
        makeRelease('isrc-two', { year: '2023', typeLabel: 'Album', title: 'Isrc Two' }),
      ],
      tracksByRelease: {
        'isrc-one': [
          makeTrack({
            id: vid(201),
            title: 'Isrc Primary',
            artist: 'Iso Artist',
            artists: [{ name: 'Iso Artist' }],
            duration: 200,
            album: { id: 'isrc-one', name: 'Isrc One' },
            isrc: 'USAB12345678',
          }),
        ],
        'isrc-two': [
          makeTrack({
            id: vid(202),
            title: 'Isrc Alternate Title',
            artist: 'Iso Artist',
            artists: [{ name: 'Iso Artist' }],
            duration: 255,
            album: { id: 'isrc-two', name: 'Isrc Two' },
            isrc: ' USAB12345678 ',
          }),
        ],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(201)], 'isrc merge song ids');
    const merged = result.songs[0];
    assertJson(merged.releaseIds, ['isrc-one', 'isrc-two'], 'isrc merge releaseIds');
    assertJson(
      merged.releases,
      [
        { id: 'isrc-one', title: 'Isrc One', typeLabel: 'Album', year: '2024' },
        { id: 'isrc-two', title: 'Isrc Two', typeLabel: 'Album', year: '2023' },
      ],
      'isrc merge descriptors'
    );
    assertEqual(merged.isrc, 'USAB12345678', 'isrc merge isrc preserved');
    assertEqual(merged.album && merged.album.name, 'Isrc One', 'isrc merge primary album');
    assertReleaseDescriptors(result, 'isrc merge');
  }

  // b) isrc on one side only is never an ISRC match: falls through to
  //    metadata (merges there when metadata matches) or stays separate.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(211),
          title: 'One Sided Merge',
          artist: 'One Artist',
          artists: [{ name: 'One Artist' }],
          duration: 180,
          isrc: 'USAB99999999',
        }),
        makeTrack({
          id: vid(215),
          title: 'Isrc Mismatch Title',
          artist: 'One Artist',
          artists: [{ name: 'One Artist' }],
          duration: 180,
          isrc: 'USAB77777777',
        }),
      ],
      [
        makeTrack({
          id: vid(212),
          title: 'One Sided Merge',
          artist: 'One Artist',
          artists: [{ name: 'One Artist' }],
          duration: 180,
        }),
        makeTrack({
          id: vid(216),
          title: 'Different Base Title',
          artist: 'One Artist',
          artists: [{ name: 'One Artist' }],
          duration: 180,
        }),
      ]
    );
    assertJson(songIds(result), [vid(211), vid(215), vid(216)], 'one-sided isrc song ids');
    const merged = findSong(result, vid(211));
    assert(merged, 'one-sided isrc metadata merge failed');
    assertJson(merged.releaseIds, ['pair-new', 'pair-old'], 'one-sided isrc releaseIds');
    assertEqual(merged.isrc, 'USAB99999999', 'one-sided isrc primary isrc');
    const primaryIsrcOnly = findSong(result, vid(215));
    assert(primaryIsrcOnly, 'one-sided primary isrc song missing');
    assertJson(primaryIsrcOnly.releaseIds, ['pair-new'], 'one-sided isrc separate primary releaseIds');
    assertEqual(primaryIsrcOnly.isrc, 'USAB77777777', 'one-sided isrc separate isrc');
    const noIsrcMismatch = findSong(result, vid(216));
    assert(noIsrcMismatch, 'one-sided no-isrc mismatched song missing');
    assertJson(noIsrcMismatch.releaseIds, ['pair-old'], 'one-sided isrc mismatched releaseIds');
  }

  // c) candidate with an isrc merged by ID into a primary lacking one adopts
  //    the isrc; then a third isrc carrier sees two existing carriers and
  //    stays separate even though it would match metadata.
  {
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [
        makeRelease('iso-a', { year: '2025' }),
        makeRelease('iso-b', { year: '2024' }),
        makeRelease('iso-c', { year: '2023' }),
        makeRelease('iso-d', { year: '2022' }),
      ],
      tracksByRelease: {
        'iso-a': [
          makeTrack({
            id: vid(221),
            title: 'Alpha Isrc Song',
            artist: 'Iso Amb',
            artists: [{ name: 'Iso Amb' }],
            duration: 200,
            isrc: 'USAB44444444',
          }),
        ],
        'iso-b': [
          makeTrack({
            id: vid(222),
            title: 'Beta Isrc Song',
            artist: 'Iso Amb',
            artists: [{ name: 'Iso Amb' }],
            duration: 210,
          }),
        ],
        'iso-c': [
          makeTrack({
            id: vid(222),
            title: 'Beta Isrc Song',
            artist: 'Iso Amb',
            artists: [{ name: 'Iso Amb' }],
            duration: 210,
            isrc: 'USAB44444444',
          }),
        ],
        'iso-d': [
          makeTrack({
            id: vid(223),
            title: 'Alpha Isrc Song',
            artist: 'Iso Amb',
            artists: [{ name: 'Iso Amb' }],
            duration: 200,
            isrc: 'USAB44444444',
          }),
        ],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(221), vid(222), vid(223)], 'ambiguous isrc song ids');
    const adopted = findSong(result, vid(222));
    assert(adopted, 'ambiguous isrc adopted song missing');
    assertJson(adopted.releaseIds, ['iso-b', 'iso-c'], 'ambiguous isrc id-merge releaseIds');
    assertEqual(adopted.isrc, 'USAB44444444', 'ambiguous isrc id-merge adoption');
    const amb = findSong(result, vid(223));
    assert(amb, 'ambiguous isrc kept-separate song missing');
    assertJson(amb.releaseIds, ['iso-d'], 'ambiguous isrc separate releaseIds');
    assertEqual(amb.isrc, 'USAB44444444', 'ambiguous isrc separate isrc');
    const alpha = findSong(result, vid(221));
    assertJson(alpha.releaseIds, ['iso-a'], 'ambiguous isrc alpha releaseIds');
    assertReleaseDescriptors(result, 'ambiguous isrc');
  }
}

function testMetadataTier() {
  // diacritics/case/punctuation/whitespace + equal durations merge.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(301),
          title: 'Café  Nights!',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 200,
        }),
      ],
      [
        makeTrack({
          id: vid(302),
          title: 'cafe nights',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 200,
        }),
      ]
    );
    assertJson(songIds(result), [vid(301)], 'metadata normalized merge ids');
    assertJson(result.songs[0].releaseIds, ['pair-new', 'pair-old'], 'metadata normalized merge releases');
  }

  // "&" normalization, 1 s apart duration boundary and "(Live)" vs "- Live"
  // segment styles merge.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(303),
          title: 'Rock & Roll (Live)',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 150,
        }),
      ],
      [
        makeTrack({
          id: vid(304),
          title: 'rock and roll - Live',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 151,
        }),
      ]
    );
    assertJson(songIds(result), [vid(303)], 'metadata version style merge ids');
    assertJson(result.songs[0].releaseIds, ['pair-new', 'pair-old'], 'metadata version style releases');
  }

  // >1 s apart stays separate.
  {
    const result = runPair(
      [makeTrack({ id: vid(305), title: 'Too Far Apart', duration: 200 })],
      [makeTrack({ id: vid(306), title: 'Too Far Apart', duration: 202 })]
    );
    assertJson(songIds(result), [vid(305), vid(306)], 'metadata >1s apart ids');
    assertEqual(result.songs.length, 2, 'metadata >1s apart count');
  }

  // zero and missing durations never merge.
  {
    const missingDuration = makeTrack({
      id: vid(309),
      title: 'Missing Duration Song',
      artist: 'Meta Artist',
      artists: [{ name: 'Meta Artist' }],
    });
    delete missingDuration.duration;
    const result = runPair(
      [
        makeTrack({
          id: vid(307),
          title: 'Zero Duration Song',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 0,
        }),
        missingDuration,
      ],
      [
        makeTrack({
          id: vid(308),
          title: 'Zero Duration Song',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 0,
        }),
        makeTrack({
          id: vid(310),
          title: 'Missing Duration Song',
          artist: 'Meta Artist',
          artists: [{ name: 'Meta Artist' }],
          duration: 180,
        }),
      ]
    );
    assertEqual(result.songs.length, 4, 'metadata missing/zero duration merged');
    assertJson(
      songIds(result),
      [vid(307), vid(309), vid(308), vid(310)],
      'metadata missing/zero duration ids'
    );
  }

  // different primary artist stays separate.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(311),
          title: 'Different Artist Song',
          artist: 'Artist A',
          artists: [{ name: 'Artist A' }],
          duration: 200,
        }),
      ],
      [
        makeTrack({
          id: vid(312),
          title: 'Different Artist Song',
          artist: 'Artist B',
          artists: [{ name: 'Artist B' }],
          duration: 200,
        }),
      ]
    );
    assertEqual(result.songs.length, 2, 'metadata different artist merged');
  }

  // "(Live)" vs plain and "(Remix)" vs "(Acoustic)" stay separate.
  {
    const result = runPair(
      [
        makeTrack({ id: vid(313), title: 'Version Song (Live)', duration: 200 }),
        makeTrack({ id: vid(315), title: 'Mix Song (Remix)', duration: 200 }),
      ],
      [
        makeTrack({ id: vid(314), title: 'Version Song', duration: 200 }),
        makeTrack({ id: vid(316), title: 'Mix Song (Acoustic)', duration: 200 }),
      ]
    );
    assertEqual(result.songs.length, 4, 'metadata version mismatch merged');
  }

  // credit segment (feat. X) is ignored and does not block a merge.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(317),
          title: 'Credit Song (feat. Guest)',
          artist: 'Artist A',
          artists: [{ name: 'Artist A' }],
          duration: 200,
        }),
      ],
      [
        makeTrack({
          id: vid(318),
          title: 'Credit Song',
          artist: 'Artist A',
          artists: [{ name: 'Artist A' }],
          duration: 200,
        }),
      ]
    );
    assertJson(songIds(result), [vid(317)], 'metadata credit segment ids');
  }

  // primary artist falls back to the first comma-separated artist name.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(319),
          title: 'Comma Artist Song',
          artist: 'Lead Artist, Guest',
          artists: [],
          duration: 200,
        }),
      ],
      [
        makeTrack({
          id: vid(320),
          title: 'Comma Artist Song',
          artist: 'Lead Artist',
          artists: [],
          duration: 200,
        }),
      ]
    );
    assertJson(songIds(result), [vid(319)], 'metadata comma artist merge ids');
  }

  // missing primary artist never merges on title alone.
  {
    const result = runPair(
      [
        makeTrack({
          id: vid(351),
          title: 'No Artist Song',
          artist: '',
          artists: [],
          duration: 200,
        }),
      ],
      [
        makeTrack({
          id: vid(352),
          title: 'No Artist Song',
          artist: '',
          artists: [],
          duration: 200,
        }),
      ]
    );
    assertEqual(result.songs.length, 2, 'metadata missing artist merged');
  }
}

function testMetadataGuards() {
  // two different-id tracks on the same release with equal metadata stay
  // separate (same-release guard).
  {
    const release = makeRelease('same-rel', { year: '2024' });
    const shared = {
      title: 'Same Release Song',
      artist: 'Same Artist',
      artists: [{ name: 'Same Artist' }],
      duration: 200,
    };
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [release],
      tracksByRelease: {
        'same-rel': [
          makeTrack({ id: vid(321), ...shared }),
          makeTrack({ id: vid(322), ...shared }),
        ],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(321), vid(322)], 'same-release guard ids');
    for (const song of result.songs) {
      assertJson(song.releaseIds, ['same-rel'], `same-release guard ${song.id} releaseIds`);
    }
  }

  // a candidate matching two existing songs stays separate.
  {
    const amb1 = makeRelease('amb-1', { year: '2025' });
    const amb2 = makeRelease('amb-2', { year: '2024' });
    const shared = {
      title: 'Ambiguous Song',
      artist: 'Ambig Artist',
      artists: [{ name: 'Ambig Artist' }],
      duration: 200,
    };
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [amb1, amb2],
      tracksByRelease: {
        'amb-1': [makeTrack({ id: vid(331), ...shared }), makeTrack({ id: vid(332), ...shared })],
        'amb-2': [makeTrack({ id: vid(333), ...shared })],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(331), vid(332), vid(333)], 'ambiguous metadata ids');
    assertEqual(result.songs.length, 3, 'ambiguous metadata merged');
    assertJson(findSong(result, vid(331)).releaseIds, ['amb-1'], 'ambiguous metadata 331 releases');
    assertJson(findSong(result, vid(332)).releaseIds, ['amb-1'], 'ambiguous metadata 332 releases');
    assertJson(findSong(result, vid(333)).releaseIds, ['amb-2'], 'ambiguous metadata 333 releases');
  }

  // a third item on a metadata key that already merged stays separate.
  {
    const releaseNew = makeRelease('third-new', { year: '2024' });
    const releaseMid = makeRelease('third-mid', { year: '2023' });
    const releaseOld = makeRelease('third-old', { year: '2022' });
    const shared = {
      title: 'Third Item Song',
      artist: 'Third Artist',
      artists: [{ name: 'Third Artist' }],
      duration: 210,
    };
    const artist = makeArtist();
    const catalog = makeCatalog({
      // Out-of-order input also checks release ordering before dedupe.
      releases: [releaseOld, releaseNew, releaseMid],
      tracksByRelease: {
        'third-new': [makeTrack({ id: vid(341), ...shared })],
        'third-mid': [makeTrack({ id: vid(342), ...shared })],
        'third-old': [makeTrack({ id: vid(343), ...shared })],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(341), vid(343)], 'third item ids');
    assertEqual(result.songs.length, 2, 'third item merged');
    assertJson(findSong(result, vid(341)).releaseIds, ['third-new', 'third-mid'], 'third item union');
    assertJson(findSong(result, vid(343)).releaseIds, ['third-old'], 'third item separate release');
  }

  // metadata merge unions releases, adopts thumb/plays/isrc, keeps the primary
  // album and descriptors from catalog metadata.
  {
    const releaseA = makeRelease('union-a', {
      year: '2024',
      typeLabel: 'Album',
      title: 'Union Album',
    });
    const releaseB = makeRelease('union-b', {
      year: '2023',
      typeLabel: 'Single',
      title: 'Union Single',
    });
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [releaseA, releaseB],
      tracksByRelease: {
        'union-a': [
          makeTrack({
            id: vid(361),
            title: 'Union Song',
            artist: 'Union Artist',
            artists: [{ name: 'Union Artist' }],
            duration: 200,
            album: { id: 'union-a', name: 'Union Album' },
            thumb: '',
          }),
        ],
        'union-b': [
          makeTrack({
            id: vid(362),
            title: 'Union Song',
            artist: 'Union Artist',
            artists: [{ name: 'Union Artist' }],
            duration: 200,
            album: { id: 'union-b', name: 'Union Single' },
            thumb: 'https://example.invalid/union-b.jpg',
            plays: 77,
            isrc: 'USAB80808080',
          }),
        ],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(songIds(result), [vid(361)], 'union metadata merge ids');
    const merged = result.songs[0];
    assertJson(merged.releaseIds, ['union-a', 'union-b'], 'union metadata releaseIds');
    assertJson(
      merged.releases,
      [
        { id: 'union-a', title: 'Union Album', typeLabel: 'Album', year: '2024' },
        { id: 'union-b', title: 'Union Single', typeLabel: 'Single', year: '2023' },
      ],
      'union metadata descriptors'
    );
    assertEqual(merged.album && merged.album.name, 'Union Album', 'union metadata primary album');
    assertEqual(merged.thumb, 'https://example.invalid/union-b.jpg', 'union metadata thumb adopted');
    assertEqual(merged.plays, 77, 'union metadata plays adopted');
    assertEqual(merged.isrc, 'USAB80808080', 'union metadata isrc adopted');
    assertReleaseDescriptors(result, 'union metadata');
  }
}

function testAlbumsAndPartition() {
  const releases = [
    makeRelease('rel-t', { year: '2025', typeLabel: 'Album', title: 'Top Release' }),
    makeRelease('rel-other', { year: '2024', typeLabel: 'Single', title: 'Other Release' }),
    makeRelease('rel-u', { year: '2023', typeLabel: 'EP', title: 'Release U' }),
    makeRelease('rel-r5', { year: '2022', typeLabel: 'Album', title: 'Release R5' }),
    makeRelease('rel-r6', { year: '2021', typeLabel: '', title: 'Release R6' }),
    makeRelease('rel-r7', { year: '2020', typeLabel: 'Single', title: 'Release R7' }),
  ];
  const topTracks = [
    makeTrack({
      id: vid(401),
      title: 'Top Album Wins',
      album: { id: 'rel-t', name: 'Top Release' },
      duration: 180,
    }),
    makeTrack({
      id: vid(402),
      title: 'Top Album Null',
      album: null,
      duration: 181,
    }),
  ];
  const artist = makeArtist({ tracks: topTracks });
  const catalog = makeCatalog({
    releases,
    tracksByRelease: {
      'rel-t': [
        makeTrack({
          id: vid(401),
          title: 'Top Album Wins',
          album: { id: 'rel-t', name: 'Top Release' },
          duration: 180,
        }),
        makeTrack({
          id: vid(410),
          title: 'Top Extra T',
          duration: 190,
          album: { id: 'rel-t', name: 'Top Release' },
        }),
      ],
      'rel-other': [
        makeTrack({
          id: vid(401),
          title: 'Top Album Wins',
          album: { id: 'rel-other', name: 'Other Release' },
          duration: 180,
        }),
      ],
      'rel-u': [
        makeTrack({
          id: vid(402),
          title: 'Top Album Null',
          album: { id: 'rel-u', name: 'Release U' },
          duration: 181,
        }),
      ],
      'rel-r5': [
        makeTrack({
          id: vid(403),
          title: 'Album Adopt Song',
          artist: 'Adopt Artist',
          artists: [{ name: 'Adopt Artist' }],
          duration: 220,
          album: null,
        }),
      ],
      'rel-r6': [
        makeTrack({
          id: vid(404),
          title: 'Album Adopt Song',
          artist: 'Adopt Artist',
          artists: [{ name: 'Adopt Artist' }],
          duration: 220,
          album: { id: 'rel-r6', name: 'Release R6' },
        }),
      ],
      'rel-r7': [
        makeTrack({
          id: vid(405),
          title: 'Single Track R7',
          duration: 200,
          album: { id: 'rel-r7', name: 'Release R7' },
        }),
      ],
    },
  });

  const result = buildArtistCatalog({ artist, catalog });

  assertJson(songIds(result), [vid(401), vid(402), vid(410), vid(403), vid(405)], 'partition song order');
  assertJson(result.topSongs.map((song) => song.id), [vid(401), vid(402)], 'partition topSongs');
  assert(result.topSongs[0] === result.songs[0], 'partition top song 1 not shared');
  assert(result.topSongs[1] === result.songs[1], 'partition top song 2 not shared');

  const topWins = findSong(result, vid(401));
  assertJson(topWins.releaseIds, ['rel-t', 'rel-other'], 'primary album top wins releaseIds');
  assertEqual(topWins.album && topWins.album.name, 'Top Release', 'primary album top wins');
  assertJson(
    topWins.releases,
    [
      { id: 'rel-t', title: 'Top Release', typeLabel: 'Album', year: '2025' },
      { id: 'rel-other', title: 'Other Release', typeLabel: 'Single', year: '2024' },
    ],
    'primary album top wins descriptors'
  );

  const topAdopts = findSong(result, vid(402));
  assertJson(topAdopts.releaseIds, ['rel-u'], 'primary album null top adopts releaseIds');
  assertEqual(topAdopts.album && topAdopts.album.name, 'Release U', 'primary album null top adopts');
  assertJson(
    topAdopts.releases,
    [{ id: 'rel-u', title: 'Release U', typeLabel: 'EP', year: '2023' }],
    'primary album null top adopts descriptor'
  );

  const adoptMerge = findSong(result, vid(403));
  assertJson(adoptMerge.releaseIds, ['rel-r5', 'rel-r6'], 'metadata album adopt releaseIds');
  assertEqual(adoptMerge.album && adoptMerge.album.name, 'Release R6', 'metadata album adopt');
  assertJson(
    adoptMerge.releases,
    [
      { id: 'rel-r5', title: 'Release R5', typeLabel: 'Album', year: '2022' },
      { id: 'rel-r6', title: 'Release R6', typeLabel: '', year: '2021' },
    ],
    'metadata album adopt descriptors'
  );

  // All Songs rows expose the primary album name.
  assertEqual(findSong(result, vid(410)).album && findSong(result, vid(410)).album.name, 'Top Release', 'row album 410');
  assertEqual(findSong(result, vid(405)).album && findSong(result, vid(405)).album.name, 'Release R7', 'row album 405');

  // Partition: Albums (Album or unlabelled) vs Singles & EPs (Single or EP).
  assertJson(releaseIdsOf(result.albums), ['rel-t', 'rel-r5', 'rel-r6'], 'partition albums');
  assertJson(releaseIdsOf(result.singlesAndEps), ['rel-other', 'rel-u', 'rel-r7'], 'partition singlesAndEps');
  assertJson(
    releaseIdsOf(result.releases),
    ['rel-t', 'rel-other', 'rel-u', 'rel-r5', 'rel-r6', 'rel-r7'],
    'partition releases order'
  );
  const albumIds = new Set(releaseIdsOf(result.albums));
  const singleIds = new Set(releaseIdsOf(result.singlesAndEps));
  for (const id of releaseIdsOf(result.releases)) {
    const inAlbums = albumIds.has(id);
    const inSingles = singleIds.has(id);
    assert(inAlbums !== inSingles, `partition release ${id} overlap/gap`);
  }
  assertEqual(albumIds.size + singleIds.size, result.releases.length, 'partition union size');
  assertUnique(releaseIdsOf(result.releases), 'partition releases');
  for (const release of result.releases) {
    assertEqual(
      Object.keys(release).sort().join(','),
      'id,thumb,title,typeLabel,year',
      `partition release ${release.id} keys`
    );
  }
  assertReleaseDescriptors(result, 'partition');
}

function testNoCatalogAndFallback() {
  const empty = buildArtistCatalog();
  assertJson(
    Object.keys(empty).sort(),
    [
      'albums',
      'artistId',
      'completion',
      'latestRelease',
      'releases',
      'singlesAndEps',
      'songs',
      'topSongs',
    ],
    'empty result keys'
  );
  assertEqual(empty.artistId, '', 'empty result artistId');
  assertJson(empty.topSongs, [], 'empty result topSongs');
  assertJson(empty.songs, [], 'empty result songs');
  assertJson(empty.releases, [], 'empty result releases');
  assertJson(empty.albums, [], 'empty result albums');
  assertJson(empty.singlesAndEps, [], 'empty result singlesAndEps');
  assertEqual(empty.latestRelease, null, 'empty result latestRelease');
  assertEqual(empty.completion, null, 'empty result completion');

  // no catalog: artist.releases is the release source and no release tracks.
  {
    const artist = makeArtist({
      tracks: [
        makeTrack({
          id: vid(501),
          title: 'Artist Only Song',
          duration: 180,
          album: { id: 'artist-rel-2', name: 'Artist Single' },
        }),
        makeTrack({
          id: vid(502),
          title: 'Unknown Album Song',
          duration: 190,
          album: { id: 'not-in-list', name: 'Mystery Album' },
        }),
      ],
      releases: [
        makeRelease('artist-rel-1', { year: '2020', typeLabel: 'Album', title: 'Artist Album' }),
        makeRelease('artist-rel-2', { year: '2024', typeLabel: 'Single', title: 'Artist Single' }),
        makeRelease('artist-rel-3', { year: '2022', typeLabel: 'EP', title: 'Artist EP' }),
      ],
    });
    const result = buildArtistCatalog({ artist });
    assertJson(result.releases.map((release) => release.id), ['artist-rel-2', 'artist-rel-3', 'artist-rel-1'], 'no-catalog release order');
    assertJson(songIds(result), [vid(501), vid(502)], 'no-catalog song ids');
    assertJson(result.topSongs.map((song) => song.id), [vid(501), vid(502)], 'no-catalog topSongs');
    assertEqual(result.songs.length, result.topSongs.length, 'no-catalog release tracks leaked');
    assertEqual(result.completion, null, 'no-catalog completion null');
    assertJson(
      result.latestRelease,
      {
        id: 'artist-rel-2',
        title: 'Artist Single',
        thumb: 'https://example.invalid/artist-rel-2.jpg',
        typeLabel: 'Single',
        year: '2024',
      },
      'no-catalog latestRelease'
    );
    const known = findSong(result, vid(501));
    assertJson(known.releaseIds, ['artist-rel-2'], 'no-catalog known release id');
    assertJson(
      known.releases,
      [{ id: 'artist-rel-2', title: 'Artist Single', typeLabel: 'Single', year: '2024' }],
      'no-catalog known descriptor'
    );
    const unknown = findSong(result, vid(502));
    assertJson(unknown.releaseIds, ['not-in-list'], 'no-catalog synthetic release id');
    assertJson(
      unknown.releases,
      [{ id: 'not-in-list', title: 'Mystery Album', typeLabel: '', year: '' }],
      'no-catalog synthetic descriptor'
    );
    assertEqual(unknown.album && unknown.album.name, 'Mystery Album', 'no-catalog primary album');
    assertJson(result.singlesAndEps.map((release) => release.id), ['artist-rel-2', 'artist-rel-3'], 'no-catalog singles');
    assertJson(result.albums.map((release) => release.id), ['artist-rel-1'], 'no-catalog albums');
  }

  // catalog.releases present as an array wins over artist.releases even empty.
  {
    const artist = makeArtist({
      releases: [makeRelease('artist-fallback', { year: '2024' })],
    });
    const catalog = makeCatalog({ releases: [], tracksByRelease: {} });
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(result.releases, [], 'empty catalog.releases did not win');
    assertEqual(result.latestRelease, null, 'empty catalog.releases latestRelease');
  }

  // catalog without a releases array falls back to artist.releases.
  {
    const artist = makeArtist({
      releases: [makeRelease('artist-fallback', { year: '2024', title: 'Fallback' })],
    });
    const catalog = makeCatalog({ tracksByRelease: {} });
    delete catalog.releases;
    const result = buildArtistCatalog({ artist, catalog });
    assertJson(result.releases.map((release) => release.id), ['artist-fallback'], 'catalog fallback releases');
    assertEqual(result.artistId, 'UCprobeArtist0000001', 'catalog fallback artistId');
    assertEqual(result.latestRelease && result.latestRelease.id, 'artist-fallback', 'catalog fallback latestRelease');
  }
}

function testFailedReleases() {
  const releases = [
    makeRelease('fail-1', { year: '2025', typeLabel: 'Album', title: 'Failed One' }),
    makeRelease('fail-2', { year: '2024', typeLabel: 'EP', title: 'Failed Two' }),
    makeRelease('fail-3', { year: '2023', typeLabel: 'Single', title: 'Failed Three' }),
  ];
  const artist = makeArtist();
  const catalog = makeCatalog({
    releases,
    failedReleases: ['fail-2', 'fail-3'],
    tracksByRelease: {
      'fail-1': [
        makeTrack({
          id: vid(601),
          title: 'Loaded One',
          duration: 180,
          album: { id: 'fail-1', name: 'Failed One' },
        }),
      ],
      'fail-3': null,
    },
  });
  const result = buildArtistCatalog({ artist, catalog });
  assertJson(songIds(result), [vid(601)], 'failed releases contributed songs');
  assertJson(releaseIdsOf(result.releases), ['fail-1', 'fail-2', 'fail-3'], 'failed releases kept in release list');
  assertJson(releaseIdsOf(result.albums), ['fail-1'], 'failed releases albums partition');
  assertJson(releaseIdsOf(result.singlesAndEps), ['fail-2', 'fail-3'], 'failed releases singles partition');
  assertEqual(result.songs[0].album && result.songs[0].album.name, 'Failed One', 'failed releases song album');

  // catalog without tracksByRelease at all contributes no release tracks.
  const catalogNoTracks = makeCatalog({ releases });
  delete catalogNoTracks.tracksByRelease;
  const noTracksResult = buildArtistCatalog({ artist, catalog: catalogNoTracks });
  assertJson(noTracksResult.songs, [], 'missing tracksByRelease produced songs');
  assertEqual(noTracksResult.releases.length, 3, 'missing tracksByRelease dropped releases');

  // Top Songs still carry releaseIds/releases/album when the catalog release
  // list is known but no tracklist has loaded.
  {
    const artistWithTop = makeArtist({
      tracks: [
        makeTrack({
          id: vid(611),
          title: 'Top Only Song',
          duration: 180,
          album: { id: 'top-only', name: 'Top Only Album' },
        }),
      ],
    });
    const catalogNoTracklists = makeCatalog({
      releases: [makeRelease('top-only', { year: '2025', typeLabel: 'Album', title: 'Top Only Album' })],
      tracksByRelease: {},
    });
    const result = buildArtistCatalog({ artist: artistWithTop, catalog: catalogNoTracklists });
    assertJson(songIds(result), [vid(611)], 'top-only song ids');
    assertJson(result.topSongs.map((song) => song.id), [vid(611)], 'top-only topSongs');
    assertEqual(result.songs.length, result.topSongs.length, 'top-only tracklist leaked');
    const topSong = findSong(result, vid(611));
    assertJson(topSong.releaseIds, ['top-only'], 'top-only releaseIds');
    assertJson(
      topSong.releases,
      [{ id: 'top-only', title: 'Top Only Album', typeLabel: 'Album', year: '2025' }],
      'top-only descriptors'
    );
    assertEqual(topSong.album && topSong.album.name, 'Top Only Album', 'top-only album attached');
    assertReleaseDescriptors(result, 'top-only');
  }
}

function testCompletionComplete() {
  const releases = [
    makeRelease('done-a', { year: '2024', typeLabel: 'Album', title: 'Done Album' }),
    makeRelease('done-b', { year: '2023', typeLabel: 'Single', title: 'Done Single' }),
  ];
  const artist = makeArtist({
    tracks: [
      makeTrack({
        id: vid(801),
        title: 'Done Top Song',
        duration: 180,
        album: { id: 'done-a', name: 'Done Album' },
      }),
    ],
  });
  const catalog = makeCatalog({
    releases,
    tracksByRelease: {
      'done-a': [
        makeTrack({
          id: vid(802),
          title: 'Done Album Song',
          duration: 181,
          album: { id: 'done-a', name: 'Done Album' },
        }),
      ],
      'done-b': [
        makeTrack({
          id: vid(803),
          title: 'Done Single Song',
          duration: 182,
          album: { id: 'done-b', name: 'Done Single' },
        }),
      ],
    },
    failedPages: [],
    failedReleases: [],
    pages: { loaded: 2, total: 2 },
    pagesComplete: true,
    tracklistsComplete: true,
    complete: true,
  });
  const catalogResult = buildArtistCatalog({ artist, catalog });
  const completion = catalogResult.completion;
  const songCount = catalogResult.songs.length;
  assertEqual(songCount, 3, 'complete song count');
  assert(completion && typeof completion === 'object', 'complete completion missing');
  assertJson(
    Object.keys(completion).sort(),
    [
      'complete',
      'failedPages',
      'failedReleases',
      'pagesComplete',
      'retry',
      'retryLabel',
      'sectionNote',
      'status',
      'statusLabel',
      'tracklistsComplete',
      'warning',
    ],
    'complete completion keys'
  );
  assertJson(
    Object.keys(completion.retry).sort(),
    ['failedPages', 'failedReleases', 'needed', 'retryFailed'],
    'complete retry keys'
  );
  assertEqual(completion.pagesComplete, true, 'complete pagesComplete');
  assertEqual(completion.tracklistsComplete, true, 'complete tracklistsComplete');
  assertEqual(completion.complete, true, 'complete flag');
  assertEqual(completion.status, 'complete', 'complete status');
  assertEqual(completion.statusLabel, `${songCount} unique songs`, 'complete statusLabel');
  assertEqual(completion.statusLabel, '3 unique songs', 'complete statusLabel exact');
  assertEqual(completion.warning, '', 'complete warning');
  assertEqual(completion.sectionNote, '', 'complete sectionNote');
  assertJson(completion.failedPages, [], 'complete failedPages');
  assertJson(completion.failedReleases, [], 'complete failedReleases');
  assertEqual(completion.retry.needed, false, 'complete retry needed');
  assertEqual(completion.retry.retryFailed, true, 'complete retry retryFailed');
  assertJson(completion.retry.failedPages, [], 'complete retry failedPages');
  assertJson(completion.retry.failedReleases, [], 'complete retry failedReleases');
  assertEqual(completion.retryLabel, '', 'complete retryLabel');
}

function testCompletionPartialPages() {
  const failedPageEntries = [
    { kind: 'releases', page: 2 },
    { kind: 'releases', page: 3 },
  ];
  const releases = [
    makeRelease('page-a', { year: '2024', title: 'Page Album' }),
    makeRelease('page-b', { year: '2023', typeLabel: 'Single', title: 'Page Single' }),
  ];
  const artist = makeArtist({
    tracks: [
      makeTrack({
        id: vid(811),
        title: 'Page Top Song',
        duration: 185,
        album: { id: 'page-a', name: 'Page Album' },
      }),
    ],
  });
  const catalog = makeCatalog({
    releases,
    tracksByRelease: {
      'page-a': [
        makeTrack({
          id: vid(812),
          title: 'Page Album Song',
          duration: 186,
          album: { id: 'page-a', name: 'Page Album' },
        }),
      ],
      'page-b': [
        makeTrack({
          id: vid(813),
          title: 'Page Single Song',
          duration: 187,
          album: { id: 'page-b', name: 'Page Single' },
        }),
      ],
    },
    failedPages: failedPageEntries,
    failedReleases: [],
    pages: { loaded: 2, total: 5 },
    pagesComplete: false,
    tracklistsComplete: true,
    complete: true,
  });
  const catalogResult = buildArtistCatalog({ artist, catalog });
  const completion = catalogResult.completion;
  const songCount = catalogResult.songs.length;
  assertEqual(songCount, 3, 'pages partial song count');
  assertEqual(completion.pagesComplete, false, 'pages partial pagesComplete');
  assertEqual(completion.tracklistsComplete, true, 'pages partial tracklistsComplete');
  assertEqual(completion.complete, false, 'pages partial complete');
  assertEqual(completion.status, 'partial', 'pages partial status');
  assertEqual(
    completion.statusLabel,
    `${songCount} unique songs \u00b7 partial`,
    'pages partial statusLabel'
  );
  assertEqual(completion.warning, 'Some releases could not be loaded.', 'pages partial warning');
  assertEqual(
    completion.sectionNote,
    'may be incomplete \u2014 2 of 5 pages loaded',
    'pages partial sectionNote'
  );
  assertJson(completion.failedPages, failedPageEntries, 'pages partial failedPages');
  assertJson(completion.failedReleases, [], 'pages partial failedReleases');
  assertEqual(completion.retry.needed, true, 'pages partial retry needed');
  assertEqual(completion.retry.retryFailed, true, 'pages partial retryFailed');
  assertJson(completion.retry.failedPages, failedPageEntries, 'pages partial retry failedPages');
  assertJson(completion.retry.failedReleases, [], 'pages partial retry failedReleases');
  assertEqual(completion.retryLabel, 'Retry Failed Releases', 'pages partial retryLabel');
}

function testCompletionPartialTracklists() {
  const releases = [
    makeRelease('list-a', { year: '2024', title: 'List Album' }),
    makeRelease('list-b', { year: '2023', typeLabel: 'Single', title: 'List Single' }),
    makeRelease('list-c', { year: '2022', typeLabel: 'EP', title: 'List EP' }),
  ];
  const artist = makeArtist({
    tracks: [
      makeTrack({
        id: vid(821),
        title: 'List Top Song',
        duration: 190,
        album: { id: 'list-a', name: 'List Album' },
      }),
    ],
  });
  const albumTracks = [
    makeTrack({
      id: vid(822),
      title: 'List Album Song',
      duration: 191,
      album: { id: 'list-a', name: 'List Album' },
    }),
  ];
  const epTracks = [
    makeTrack({
      id: vid(823),
      title: 'List EP Song',
      duration: 192,
      album: { id: 'list-c', name: 'List EP' },
    }),
  ];

  // Listed failed release: stale tracklistsComplete/complete flags are ignored.
  {
    const catalog = makeCatalog({
      releases,
      tracksByRelease: { 'list-a': albumTracks, 'list-c': epTracks },
      failedPages: [],
      failedReleases: ['list-b'],
      pages: { loaded: 1, total: 1 },
      pagesComplete: true,
      tracklistsComplete: true,
      complete: true,
    });
    const catalogResult = buildArtistCatalog({ artist, catalog });
    const completion = catalogResult.completion;
    const songCount = catalogResult.songs.length;
    assertEqual(songCount, 3, 'tracklist partial honest song count');
    assertEqual(completion.pagesComplete, true, 'tracklist partial pagesComplete');
    assertEqual(completion.tracklistsComplete, false, 'tracklist partial tracklistsComplete');
    assertEqual(completion.complete, false, 'tracklist partial complete');
    assertEqual(completion.status, 'partial', 'tracklist partial status');
    assertEqual(
      completion.statusLabel,
      `${songCount} unique songs \u00b7 partial`,
      'tracklist partial statusLabel'
    );
    assertEqual(completion.warning, 'Some releases could not be loaded.', 'tracklist partial warning');
    assertEqual(completion.sectionNote, '', 'tracklist partial sectionNote');
    assertJson(completion.failedPages, [], 'tracklist partial failedPages');
    assertJson(completion.failedReleases, ['list-b'], 'tracklist partial failedReleases');
    assertEqual(completion.retry.needed, true, 'tracklist partial retry needed');
    assertJson(completion.retry.failedReleases, ['list-b'], 'tracklist partial retry failedReleases');
    assertEqual(completion.retryLabel, 'Retry Failed Releases', 'tracklist partial retryLabel');
  }

  // Missing tracklist arrays without catalog.failedReleases entries: absent
  // and non-array entries both count as failed releases.
  {
    const catalog = makeCatalog({
      releases,
      tracksByRelease: { 'list-a': albumTracks, 'list-c': null },
      failedPages: [],
      failedReleases: [],
      pages: { loaded: 1, total: 1 },
      pagesComplete: true,
      tracklistsComplete: true,
      complete: true,
    });
    const catalogResult = buildArtistCatalog({ artist, catalog });
    const completion = catalogResult.completion;
    assertEqual(catalogResult.songs.length, 2, 'missing tracklist honest song count');
    assertEqual(completion.pagesComplete, true, 'missing tracklist pagesComplete');
    assertEqual(completion.tracklistsComplete, false, 'missing tracklist tracklistsComplete');
    assertEqual(completion.complete, false, 'missing tracklist complete');
    assertEqual(completion.status, 'partial', 'missing tracklist status');
    assertEqual(completion.statusLabel, '2 unique songs \u00b7 partial', 'missing tracklist statusLabel');
    assertEqual(completion.sectionNote, '', 'missing tracklist sectionNote');
    assertJson(completion.failedReleases, ['list-b', 'list-c'], 'missing tracklist failedReleases');
    assertJson(
      completion.retry.failedReleases,
      ['list-b', 'list-c'],
      'missing tracklist retry failedReleases'
    );
  }
}

function testCompletionPartialBoth() {
  const failedPageEntries = [{ kind: 'releases', page: 2 }];
  const releases = [
    makeRelease('both-a', { year: '2024', title: 'Both Album' }),
    makeRelease('both-b', { year: '2023', typeLabel: 'Single', title: 'Both Single' }),
  ];
  const artist = makeArtist({
    tracks: [makeTrack({ id: vid(831), title: 'Both Top Song', duration: 195 })],
  });
  const catalog = makeCatalog({
    releases,
    tracksByRelease: {
      'both-a': [
        makeTrack({
          id: vid(832),
          title: 'Both Album Song',
          duration: 196,
          album: { id: 'both-a', name: 'Both Album' },
        }),
      ],
    },
    failedPages: failedPageEntries,
    failedReleases: ['both-b'],
    pages: { loaded: 1, total: 4 },
    pagesComplete: false,
    tracklistsComplete: false,
    complete: false,
  });
  const catalogResult = buildArtistCatalog({ artist, catalog });
  const completion = catalogResult.completion;
  assertEqual(catalogResult.songs.length, 2, 'both partial song count');
  assertEqual(completion.pagesComplete, false, 'both partial pagesComplete');
  assertEqual(completion.tracklistsComplete, false, 'both partial tracklistsComplete');
  assertEqual(completion.complete, false, 'both partial complete');
  assertEqual(completion.status, 'partial', 'both partial status');
  assertEqual(
    completion.statusLabel,
    '2 unique songs \u00b7 partial',
    'both partial statusLabel'
  );
  assertEqual(
    completion.sectionNote,
    'may be incomplete \u2014 1 of 4 pages loaded',
    'both partial sectionNote'
  );
  assertJson(completion.failedPages, failedPageEntries, 'both partial failedPages');
  assertJson(completion.failedReleases, ['both-b'], 'both partial failedReleases');
  assertJson(completion.retry.failedPages, failedPageEntries, 'both partial retry failedPages');
  assertJson(completion.retry.failedReleases, ['both-b'], 'both partial retry failedReleases');
  assertEqual(completion.retry.needed, true, 'both partial retry needed');
}

function testCompletionSignalIndependence() {
  // Stale complete/tracklistsComplete flags cannot hide a missing tracklist array.
  {
    const releases = [
      makeRelease('signal-a', { year: '2024', title: 'Signal Album' }),
      makeRelease('signal-b', { year: '2023', title: 'Signal Missing' }),
    ];
    const artist = makeArtist({
      tracks: [makeTrack({ id: vid(841), title: 'Signal Top Song', duration: 200 })],
    });
    const catalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-a': [] },
      failedPages: [],
      failedReleases: [],
      pages: { loaded: 1, total: 1 },
      pagesComplete: true,
      tracklistsComplete: true,
      complete: true,
    });
    const completion = buildArtistCatalog({ artist, catalog }).completion;
    assertEqual(completion.pagesComplete, true, 'signal stale flags pagesComplete');
    assertEqual(completion.tracklistsComplete, false, 'signal stale flags tracklistsComplete');
    assertEqual(completion.complete, false, 'signal stale flags complete');
    assertEqual(completion.status, 'partial', 'signal stale flags status');
    assertJson(completion.failedReleases, ['signal-b'], 'signal stale flags failedReleases');
  }

  // pagesComplete flag true with a failed page still counts as incomplete.
  {
    const releases = [makeRelease('signal-c', { year: '2024', title: 'Signal Page' })];
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-c': [] },
      failedPages: [{ kind: 'releases', page: 1 }],
      failedReleases: [],
      pages: { loaded: 2, total: 2 },
      pagesComplete: true,
      complete: true,
    });
    const completion = buildArtistCatalog({ artist, catalog }).completion;
    assertEqual(completion.pagesComplete, false, 'signal failed page overrides flag');
    assertEqual(completion.tracklistsComplete, true, 'signal failed page tracklistsComplete');
    assertEqual(completion.status, 'partial', 'signal failed page status');
    assertEqual(
      completion.sectionNote,
      'may be incomplete \u2014 2 of 2 pages loaded',
      'signal failed page sectionNote'
    );
  }

  // Non-boolean pagesComplete derives from pages loaded === total and failedPages.
  {
    const releases = [makeRelease('signal-d', { year: '2024', title: 'Signal Derive' })];
    const artist = makeArtist();
    const derivedCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [],
      failedReleases: [],
      pages: { loaded: 3, total: 3 },
    });
    delete derivedCatalog.pagesComplete;
    derivedCatalog.complete = true;
    derivedCatalog.tracklistsComplete = true;
    const derived = buildArtistCatalog({ artist, catalog: derivedCatalog }).completion;
    assertEqual(derived.pagesComplete, true, 'derived pagesComplete true');
    assertEqual(derived.complete, true, 'derived complete true');
    assertEqual(derived.status, 'complete', 'derived status complete');
    assertEqual(derived.sectionNote, '', 'derived sectionNote');

    const shortCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [],
      failedReleases: [],
      pages: { loaded: 2, total: 5 },
    });
    delete shortCatalog.pagesComplete;
    const shortCompletion = buildArtistCatalog({ artist, catalog: shortCatalog }).completion;
    assertEqual(shortCompletion.pagesComplete, false, 'derived loaded<total pagesComplete');
    assertEqual(shortCompletion.complete, false, 'derived loaded<total complete');
    assertEqual(shortCompletion.status, 'partial', 'derived loaded<total status');
    assertEqual(
      shortCompletion.sectionNote,
      'may be incomplete \u2014 2 of 5 pages loaded',
      'derived loaded<total sectionNote'
    );

    const failedDerivedCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [{ kind: 'releases', page: 2 }],
      failedReleases: [],
      pages: { loaded: 3, total: 3 },
    });
    delete failedDerivedCatalog.pagesComplete;
    const failedDerived = buildArtistCatalog({ artist, catalog: failedDerivedCatalog }).completion;
    assertEqual(failedDerived.pagesComplete, false, 'derived failedPages pagesComplete');

    const missingPagesCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [],
      failedReleases: [],
      pagesComplete: false,
    });
    delete missingPagesCatalog.pages;
    const missingPages = buildArtistCatalog({ artist, catalog: missingPagesCatalog }).completion;
    assertEqual(missingPages.pagesComplete, false, 'missing pages pagesComplete');
    assertEqual(
      missingPages.sectionNote,
      'may be incomplete \u2014 0 of 0 pages loaded',
      'missing pages sectionNote'
    );

    const missingPagesDerivedCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [],
      failedReleases: [],
    });
    delete missingPagesDerivedCatalog.pages;
    delete missingPagesDerivedCatalog.pagesComplete;
    const missingPagesDerived = buildArtistCatalog({
      artist,
      catalog: missingPagesDerivedCatalog,
    }).completion;
    assertEqual(missingPagesDerived.pagesComplete, false, 'missing pages derived pagesComplete');
    assertEqual(
      missingPagesDerived.sectionNote,
      'may be incomplete \u2014 0 of 0 pages loaded',
      'missing pages derived sectionNote'
    );

    const nonBooleanCatalog = makeCatalog({
      releases,
      tracksByRelease: { 'signal-d': [] },
      failedPages: [],
      failedReleases: [],
      pages: { loaded: 4, total: 4 },
      pagesComplete: 'yes',
      complete: true,
      tracklistsComplete: true,
    });
    const nonBoolean = buildArtistCatalog({ artist, catalog: nonBooleanCatalog }).completion;
    assertEqual(nonBoolean.pagesComplete, true, 'non-boolean pagesComplete derived');
    assertEqual(nonBoolean.complete, true, 'non-boolean complete derived');
  }
}

function testCompletionRetryAndIsolation() {
  const releases = [
    makeRelease('retry-a', { year: '2025', title: 'Retry Loaded A' }),
    makeRelease('retry-b', { year: '2024', title: 'Retry Failed B' }),
    makeRelease('retry-c', { year: '2023', title: 'Retry Missing C' }),
    makeRelease('retry-d', { year: '2022', title: 'Retry Loaded D' }),
  ];
  const artist = makeArtist();
  const failedPages = [
    { kind: 'releases', page: 2 },
    { kind: 'releases', page: 4 },
  ];
  const failedReleases = ['retry-c', 'retry-b', 'retry-c'];
  const catalog = makeCatalog({
    releases,
    tracksByRelease: { 'retry-a': [], 'retry-d': [] },
    failedPages,
    failedReleases,
    pages: { loaded: 2, total: 4 },
    pagesComplete: false,
    tracklistsComplete: false,
    complete: false,
  });
  const catalogResult = buildArtistCatalog({ artist, catalog });
  const completion = catalogResult.completion;
  assertJson(completion.failedPages, failedPages, 'retry failedPages content');
  assertJson(completion.failedReleases, ['retry-c', 'retry-b'], 'retry failedReleases unique order');
  assertJson(completion.retry.failedPages, failedPages, 'retry retry.failedPages content');
  assertJson(completion.retry.failedReleases, ['retry-c', 'retry-b'], 'retry targets only failed');

  assert(completion.failedPages !== failedPages, 'retry failedPages aliases input array');
  assert(completion.failedPages[0] !== failedPages[0], 'retry failedPages entry aliases input');
  assert(completion.retry.failedPages !== completion.failedPages, 'retry page copies alias each other');
  assert(completion.retry.failedPages[0] !== completion.failedPages[0], 'retry page entries alias');
  assert(completion.failedReleases !== failedReleases, 'retry failedReleases aliases input');
  assert(completion.retry.failedReleases !== completion.failedReleases, 'retry release copies alias');

  const completionSnapshot = JSON.stringify(completion);
  failedPages[0].page = 99;
  failedPages.push({ kind: 'releases', page: 9 });
  failedReleases.push('retry-a');
  assertEqual(JSON.stringify(completion), completionSnapshot, 'completion changed through inputs');

  const inputPagesSnapshot = JSON.stringify(failedPages);
  const inputReleasesSnapshot = JSON.stringify(failedReleases);
  completion.failedPages.push({ kind: 'releases', page: 77 });
  completion.failedPages[0].page = 55;
  completion.retry.failedPages.push({ kind: 'releases', page: 88 });
  completion.failedReleases.push('extra');
  completion.retry.failedReleases.push('extra');
  assertEqual(JSON.stringify(failedPages), inputPagesSnapshot, 'input failedPages changed through result');
  assertEqual(JSON.stringify(failedReleases), inputReleasesSnapshot, 'input failedReleases changed through result');
}

function testLatestRelease() {
  // Newest dated release wins over artist.latestRelease and undated input.
  {
    const wrongLatest = makeRelease('wrong-latest', {
      year: '',
      typeLabel: 'Single',
      title: 'Wrong Latest',
      thumb: 'https://example.invalid/wrong.jpg',
    });
    const artist = makeArtist({ latestRelease: wrongLatest });
    const inputReleases = [
      makeRelease('lr-undated', { year: '', title: 'Undated First' }),
      makeRelease('lr-2021', { year: '2021', title: 'Older Dated' }),
      makeRelease('lr-2024', {
        year: '2024',
        typeLabel: 'Album',
        title: 'Newest Dated',
        thumb: 'https://example.invalid/lr-2024.jpg',
      }),
      makeRelease('lr-2023', { year: '2023', title: 'Middle Dated' }),
    ];
    const catalog = makeCatalog({
      releases: inputReleases,
      tracksByRelease: {
        'lr-undated': [],
        'lr-2021': [],
        'lr-2024': [],
        'lr-2023': [],
      },
    });
    const result = buildArtistCatalog({ artist, catalog });
    const latest = result.latestRelease;
    assert(latest && typeof latest === 'object', 'latestRelease missing');
    assertJson(
      Object.keys(latest).sort(),
      ['id', 'thumb', 'title', 'typeLabel', 'year'],
      'latestRelease keys'
    );
    assertEqual(latest.id, 'lr-2024', 'latestRelease newest dated id');
    assertEqual(latest.title, 'Newest Dated', 'latestRelease title');
    assertEqual(latest.thumb, 'https://example.invalid/lr-2024.jpg', 'latestRelease thumb');
    assertEqual(latest.typeLabel, 'Album', 'latestRelease typeLabel');
    assertEqual(latest.year, '2024', 'latestRelease year');
    assert(latest !== inputReleases[2], 'latestRelease aliases input release');
    assert(latest !== artist.latestRelease, 'latestRelease aliases artist.latestRelease');
    assert(latest !== result.releases[0], 'latestRelease aliases result.releases entry');
    const sourceSnapshot = JSON.stringify(inputReleases);
    latest.title = 'Mutated Latest';
    latest.thumb = '';
    assertEqual(JSON.stringify(inputReleases), sourceSnapshot, 'latestRelease mutation changed inputs');
  }

  // Year ties keep source input order.
  {
    const tiedReleases = [
      makeRelease('tie-first', { year: '2024', title: 'Tie First' }),
      makeRelease('tie-second', { year: '2024', title: 'Tie Second' }),
    ];
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: tiedReleases,
      tracksByRelease: { 'tie-first': [], 'tie-second': [] },
    });
    assertEqual(
      buildArtistCatalog({ artist, catalog }).latestRelease.id,
      'tie-first',
      'latestRelease tie source order'
    );
  }

  // Undated-only releases yield null even when artist.latestRelease is set.
  {
    const artist = makeArtist({
      latestRelease: makeRelease('preset-latest', { year: '2025', title: 'Preset Latest' }),
    });
    const catalog = makeCatalog({
      releases: [
        makeRelease('undated-a', { year: '', title: 'Undated A' }),
        makeRelease('undated-b', { year: '   ', title: 'Undated B' }),
      ],
      tracksByRelease: { 'undated-a': [], 'undated-b': [] },
    });
    assertEqual(
      buildArtistCatalog({ artist, catalog }).latestRelease,
      null,
      'undated only latestRelease'
    );
  }

  // Invalid years are not eligible: 5 digits, non-numeric text, empty, numeric number.
  {
    const artist = makeArtist();
    const invalidCatalog = makeCatalog({
      releases: [
        makeRelease('invalid-five', { year: '20266', title: 'Five Digit' }),
        makeRelease('invalid-text', { year: 'abcd', title: 'Text Year' }),
        makeRelease('invalid-empty', { year: '', title: 'Empty Year' }),
        makeRelease('invalid-number', { year: 2026, title: 'Numeric Year' }),
      ],
      tracksByRelease: {
        'invalid-five': [],
        'invalid-text': [],
        'invalid-empty': [],
        'invalid-number': [],
      },
    });
    assertEqual(
      buildArtistCatalog({ artist, catalog: invalidCatalog }).latestRelease,
      null,
      'invalid years latestRelease'
    );

    // An invalid numeric year ordered ahead of a valid string year is skipped.
    const mixedCatalog = makeCatalog({
      releases: [
        makeRelease('mixed-number', { year: 2026, title: 'Numeric Ahead' }),
        makeRelease('mixed-valid', { year: '2021', title: 'Valid String' }),
        makeRelease('mixed-undated', { year: '', title: 'Undated Mixed' }),
      ],
      tracksByRelease: {
        'mixed-number': [],
        'mixed-valid': [],
        'mixed-undated': [],
      },
    });
    assertEqual(
      buildArtistCatalog({ artist, catalog: mixedCatalog }).latestRelease.id,
      'mixed-valid',
      'mixed invalid/valid latestRelease'
    );
  }

  // Mixed dated and undated: newest dated wins.
  {
    const artist = makeArtist();
    const catalog = makeCatalog({
      releases: [
        makeRelease('mixed-undated-first', { year: '', title: 'Undated First' }),
        makeRelease('mixed-dated-2020', { year: '2020', title: 'Dated 2020' }),
        makeRelease('mixed-dated-2023', { year: '2023', title: 'Dated 2023' }),
      ],
      tracksByRelease: {
        'mixed-undated-first': [],
        'mixed-dated-2020': [],
        'mixed-dated-2023': [],
      },
    });
    assertEqual(
      buildArtistCatalog({ artist, catalog }).latestRelease.id,
      'mixed-dated-2023',
      'mixed dated/undated latestRelease'
    );
  }

  // Catalog absent still computes from artist.releases; artist.latestRelease ignored.
  {
    const artist = makeArtist({
      latestRelease: makeRelease('artist-preset', { year: '', title: 'Artist Preset' }),
      releases: [
        makeRelease('artist-undated', { year: '', title: 'Artist Undated' }),
        makeRelease('artist-dated-2022', {
          year: '2022',
          title: 'Artist Dated 2022',
          thumb: 'https://example.invalid/artist-dated-2022.jpg',
        }),
        makeRelease('artist-dated-2024', {
          year: '2024',
          title: 'Artist Dated 2024',
          thumb: 'https://example.invalid/artist-dated-2024.jpg',
        }),
      ],
    });
    const result = buildArtistCatalog({ artist });
    assertEqual(result.completion, null, 'artist-only completion null');
    assertEqual(result.latestRelease && result.latestRelease.id, 'artist-dated-2024', 'artist-only latestRelease id');
    assertEqual(
      result.latestRelease.thumb,
      'https://example.invalid/artist-dated-2024.jpg',
      'artist-only latestRelease thumb'
    );
    assert(result.latestRelease !== artist.releases[2], 'artist-only latestRelease aliases input');
  }
}

function testCompletionAndLatestPurity() {
  const inputReleases = [
    makeRelease('pure-rel-old', {
      year: '2020',
      title: 'Pure Old',
      thumb: 'https://example.invalid/pure-old.jpg',
    }),
    makeRelease('pure-rel-new', {
      year: '2024',
      title: 'Pure New',
      thumb: 'https://example.invalid/pure-new.jpg',
    }),
    makeRelease('pure-rel-undated', { year: '', title: 'Pure Undated' }),
  ];
  const artist = makeArtist({
    tracks: [],
    releases: [],
    latestRelease: makeRelease('pure-preset', { year: '', title: 'Pure Preset' }),
  });
  const catalog = makeCatalog({
    releases: inputReleases,
    tracksByRelease: { 'pure-rel-old': [], 'pure-rel-new': [] },
    failedPages: [{ kind: 'releases', page: 2 }],
    failedReleases: ['pure-rel-undated'],
    pages: { loaded: 1, total: 2 },
    pagesComplete: false,
    tracklistsComplete: true,
    complete: true,
  });
  deepFreeze(artist);
  deepFreeze(catalog);
  const artistSnapshot = JSON.stringify(artist);
  const catalogSnapshot = JSON.stringify(catalog);

  const first = buildArtistCatalog({ artist, catalog });
  const firstJson = JSON.stringify(first);
  const second = buildArtistCatalog({ artist, catalog });
  assertEqual(JSON.stringify(second), firstJson, 'new fields determinism');
  assertJson(second.completion, first.completion, 'new fields completion deep equal');
  assertJson(second.latestRelease, first.latestRelease, 'new fields latestRelease deep equal');
  assertEqual(JSON.stringify(artist), artistSnapshot, 'new fields artist frozen input changed');
  assertEqual(JSON.stringify(catalog), catalogSnapshot, 'new fields catalog frozen input changed');

  assert(first.completion !== second.completion, 'completion shared between calls');
  assert(first.latestRelease !== second.latestRelease, 'latestRelease shared between calls');
  assert(first.completion.failedPages !== catalog.failedPages, 'completion failedPages aliases catalog');
  assert(first.completion.retry.failedPages !== catalog.failedPages, 'retry failedPages aliases catalog');
  assert(first.completion.failedReleases !== catalog.failedReleases, 'completion failedReleases aliases catalog');
  assert(first.completion.failedPages[0] !== catalog.failedPages[0], 'completion failed page entry aliases catalog');
  assert(first.latestRelease !== catalog.releases[1], 'latestRelease aliases catalog release');
  assert(
    first.latestRelease !== first.releases.find((release) => release.id === 'pure-rel-new'),
    'latestRelease aliases result releases entry'
  );

  first.completion.failedPages[0].page = 66;
  first.completion.failedPages.push({ kind: 'releases', page: 9 });
  first.completion.retry.failedPages[0].page = 77;
  first.completion.failedReleases.push('injected');
  first.completion.retry.failedReleases.push('injected');
  first.latestRelease.title = 'Changed Latest';
  assertEqual(JSON.stringify(artist), artistSnapshot, 'frozen artist changed through result');
  assertEqual(JSON.stringify(catalog), catalogSnapshot, 'frozen catalog changed through result');

  const third = buildArtistCatalog({ artist, catalog });
  assertEqual(JSON.stringify(third), firstJson, 'determinism after new field mutation');
}

function testPurityAndDeterminism() {
  const topTrack = makeTrack({
    id: vid(701),
    title: 'Purity Top Song',
    album: { id: 'pure-a', name: 'Pure Album A' },
    plays: 55,
  });
  const trackA = makeTrack({
    id: vid(702),
    title: 'Purity Pair Song',
    artist: 'Pure Artist',
    artists: [{ name: 'Pure Artist', id: 'UCpureArtist00000001' }],
    duration: 222,
    album: { id: 'pure-a', name: 'Pure Album A' },
  });
  const trackB = makeTrack({
    id: vid(703),
    title: 'Purity Pair Song',
    artist: 'Pure Artist',
    artists: [{ name: 'Pure Artist', id: 'UCpureArtist00000001' }],
    duration: 222,
    album: { id: 'pure-b', name: 'Pure Album B' },
  });
  const artist = makeArtist({
    id: 'UCpurityArtist00000001',
    tracks: [topTrack],
    releases: [makeRelease('pure-artist-rel', { year: '2018' })],
  });
  const catalog = makeCatalog({
    artistId: 'UCpurityArtist00000001',
    releases: [
      makeRelease('pure-b', { year: '2023', title: 'Pure Album B' }),
      makeRelease('pure-a', { year: '2024', title: 'Pure Album A' }),
    ],
    tracksByRelease: {
      'pure-a': [trackA],
      'pure-b': [trackB],
    },
  });

  deepFreeze(artist);
  deepFreeze(catalog);
  const artistSnapshot = JSON.stringify(artist);
  const catalogSnapshot = JSON.stringify(catalog);

  const first = buildArtistCatalog({ artist, catalog });
  const firstJson = JSON.stringify(first);
  const second = buildArtistCatalog({ artist, catalog });
  assertEqual(JSON.stringify(second), firstJson, 'determinism mismatch');

  assertEqual(JSON.stringify(artist), artistSnapshot, 'artist input mutated');
  assertEqual(JSON.stringify(catalog), catalogSnapshot, 'catalog input mutated');

  assert(first.releases !== catalog.releases, 'result.releases shares input array');
  assert(first.albums !== catalog.releases, 'result.albums shares input array');
  assert(first.releases[0] !== catalog.releases[1], 'result.releases shares input release object');
  assert(first.albums[0] !== catalog.releases[1], 'result.albums shares input release object');
  assert(first.songs[0].artists !== topTrack.artists, 'song.artists shares input array');
  assert(first.songs[0].artists[0] !== topTrack.artists[0], 'song.artists entry shares input object');
  assert(first.songs[0].album !== topTrack.album, 'song.album shares input object');

  assertJson(songIds(first), [vid(701), vid(702)], 'purity song ids');
  const merged = findSong(first, vid(702));
  assertJson(merged.releaseIds, ['pure-a', 'pure-b'], 'purity merge releaseIds');
  assertEqual(merged.album && merged.album.name, 'Pure Album A', 'purity primary album');

  // Returned objects are independent of the frozen inputs.
  first.songs[0].title = 'Changed Title';
  first.songs[1].releaseIds.push('injected');
  first.songs[1].releases.push({ id: 'injected', title: '', typeLabel: '', year: '' });
  first.releases[0].title = 'Changed Release';
  first.releases.push({ id: 'extra', title: '', thumb: '', typeLabel: '', year: '' });
  assertEqual(JSON.stringify(artist), artistSnapshot, 'artist input mutated through result');
  assertEqual(JSON.stringify(catalog), catalogSnapshot, 'catalog input mutated through result');

  const third = buildArtistCatalog({ artist, catalog });
  assertEqual(JSON.stringify(third), firstJson, 'determinism after result mutation');
}

function testStaticSource(source) {
  assert(typeof source === 'string' && source.length > 0, 'artist-catalog.js source missing');
  const forbidden = [
    'set' + 'Interval',
    ['local', 'Storage'].join(''),
    ['session', 'Storage'].join(''),
    ['document', 'cookie'].join('.'),
    'inner' + 'HTML',
  ];
  for (const text of forbidden) {
    assert(!source.includes(text), `artist-catalog.js source contains forbidden text: ${text}`);
  }
  assert(!/^\s*import\s/m.test(source), 'artist-catalog.js must not contain import statements');
  assert(!/\bfrom\s+['"]/.test(source), 'artist-catalog.js must not contain from-imports');
  assert(!/\brequire\s*\(/.test(source), 'artist-catalog.js must not use require()');

  // The model section (from its constants to end of file) has no timers,
  // network, DOM or dynamic-import escapes; the loader above it may.
  const modelStart = source.indexOf('const CATALOG_TOP_SONGS_LIMIT');
  assert(modelStart > 0, 'artist-catalog.js model section marker missing');
  const modelSource = source.slice(modelStart);
  assert(
    modelSource.includes('export function buildArtistCatalog('),
    'artist-catalog.js model section does not include buildArtistCatalog'
  );
  const modelForbidden = [
    /\bfetch\s*\(/,
    /\bsetTimeout\s*\(/,
    /\bsetInterval\s*\(/,
    /\bglobalThis\b/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bXMLHttpRequest\b/,
    /\bimport\s*\(/,
    /\brequire\s*\(/,
  ];
  for (const pattern of modelForbidden) {
    assert(
      !pattern.test(modelSource),
      `artist-catalog.js model section matches forbidden pattern: ${pattern}`
    );
  }
  assert(
    /export\s+function\s+createArtistCatalogLoader\s*\(/.test(source),
    'createArtistCatalogLoader export missing'
  );
  assert(
    /export\s+function\s+buildArtistCatalog\s*\(/.test(source),
    'buildArtistCatalog export missing'
  );
}

async function main() {
  const moduleSource = fs.readFileSync(MODULE_PATH, 'utf8');
  testStaticSource(moduleSource);

  const loaded = await import(pathToFileURL(MODULE_PATH).href);
  buildArtistCatalog = loaded.buildArtistCatalog;
  assertEqual(typeof buildArtistCatalog, 'function', 'buildArtistCatalog export type');
  assertEqual(typeof loaded.createArtistCatalogLoader, 'function', 'loader export still present');

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error('buildArtistCatalog must not fetch');
  };
  try {
    testOrdering();
    console.log('ordering: Top Songs cap 15 first, release tracks newest first, album track order');
    testIdMerge();
    console.log('id merge: Top Song position kept, release union and plays preserved');
    testIsrcTier();
    console.log('isrc tier: same isrc merges, one-sided falls through, ambiguous stays separate');
    testMetadataTier();
    console.log('metadata tier: normalization, version words, credits, duration/artist guards');
    testMetadataGuards();
    console.log('metadata guards: same-release, ambiguous key, third item, unions/adoptions');
    testAlbumsAndPartition();
    console.log('partition: Albums vs Singles & EPs cover every release id once, primary album');
    testNoCatalogAndFallback();
    console.log('fallback: no catalog, empty catalog releases precedence, artist release source');
    testFailedReleases();
    console.log('failed releases: no tracklist contributes no songs and no throw');
    testCompletionComplete();
    console.log('completion complete: both signals true, complete label, empty warning/note/retry');
    testCompletionPartialPages();
    console.log('completion partial pages: labelled count, warning, section note, retry label');
    testCompletionPartialTracklists();
    console.log('completion partial tracklists: only failed release ids, honest count, no section note');
    testCompletionPartialBoth();
    console.log('completion partial both: both failed sets populated and retried');
    testCompletionSignalIndependence();
    console.log('completion signals: independent pages/tracklists, derived pagesComplete fallback, 0 of 0 scan');
    testCompletionRetryAndIsolation();
    console.log('completion retry: only failed items, copies independent from inputs and each other');
    testLatestRelease();
    console.log('latestRelease: newest dated string year, ties in order, invalid/undated null, clone');
    testCompletionAndLatestPurity();
    console.log('new fields purity: frozen inputs untouched, deterministic, output references independent');
    testPurityAndDeterminism();
    console.log('purity: frozen inputs untouched, deterministic, output references independent');

    assertEqual(fetchCalls, 0, 'buildArtistCatalog fetch calls');
    assert(
      !/\bfetch\s*\(/.test(String(buildArtistCatalog)),
      'buildArtistCatalog source references fetch'
    );
    assert(
      !/\bglobalThis\b/.test(String(buildArtistCatalog)),
      'buildArtistCatalog source references globalThis'
    );
    console.log('safety: zero fetch calls, model has no fetch/globalThis dependency, static guards clean');
    console.log('artist catalog model probe: all checks passed');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((error) => {
  console.error('artist catalog model probe failed:', error.stack || error.message);
  process.exitCode = 1;
});

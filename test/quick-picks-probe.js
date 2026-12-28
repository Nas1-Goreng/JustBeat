'use strict';

// Node-only probe for the daily, history-driven Quick picks model
// (lib/quickpicks.js). No Electron, server or network needed.
// - Local day key, deterministic same-day rotation and different picks on a new day.
// - Play aggregation (dedupe, play counts, listened seconds, newest metadata).
// - Radio seeds: distinct artists, songsOnly filtering, at most two seeds.
// - Mixed picks: played songs ("You play this"), radio discoveries ("More like ..."),
//   fresh candidates, no duplicate ids, fallback when radio fails, songsOnly filtering,
//   empty history, small pools and input immutability.

const assert = require('assert');
const quickpicks = require('../lib/quickpicks');

let passed = 0;
function ok(message) {
  passed += 1;
  console.log('ok', passed, '-', message);
}

const NOW = new Date(2026, 11, 25, 12, 0, 0);
const DAY = '2026-12-25';

function trackId(number) {
  return 'qp' + String(number).padStart(9, '0');
}

function makeTrack(number, artist, extra = {}) {
  return {
    id: trackId(number),
    title: `Song ${number}`,
    artist,
    artists: [{ name: artist, id: `UCprobe${number}` }],
    album: { id: `MPREb_${number}`, name: `Album ${number}` },
    duration: 180 + number,
    thumb: `https://i.ytimg.com/vi/${trackId(number)}/mqdefault.jpg`,
    type: 'song',
    explicit: false,
    ...extra,
  };
}

const ARTISTS = ['Artist Alpha', 'Artist Beta', 'Artist Gamma', 'Artist Delta', 'Artist Epsilon', 'Artist Zeta'];
const TRACKS = [];
for (let number = 1; number <= 12; number += 1) {
  TRACKS.push(makeTrack(number, ARTISTS[(number - 1) % ARTISTS.length]));
}

const HISTORY = [];
let entryNumber = 0;
for (let number = 1; number <= 12; number += 1) {
  const plays = 1 + (number % 4);
  for (let play = 0; play < plays; play += 1) {
    HISTORY.push({
      ...TRACKS[number - 1],
      entryId: `e_${entryNumber}`,
      playedAt: new Date(2026, 11, 25 - ((number + play) % 10), 10, play).toISOString(),
      listenedSeconds: 60 + number * 5,
      source: 'on_this_pc',
    });
    entryNumber += 1;
  }
}

const HOME = {
  quickPicks: Array.from({ length: 4 }, (_, index) => ({
    id: 'tr' + String(index + 1).padStart(9, '0'),
    title: `Trending ${index + 1}`,
    subtitle: 'Song',
    artist: `Trend Artist ${index + 1}`,
    type: 'song',
  })),
  shelves: Array.from({ length: 3 }, (_, shelf) => ({
    title: `Shelf ${shelf}`,
    items: Array.from({ length: 6 }, (_, index) => ({
      id: 'sh' + shelf + String(index + 1).padStart(8, '0'),
      title: `Shelf Song ${shelf}-${index}`,
      artist: `Shelf Artist ${shelf}`,
      type: 'song',
    })),
  })),
};

function radioResultsFor(seeds, count = 12) {
  return seeds.map((seed, seedIndex) => ({
    seed,
    tracks: Array.from({ length: count }, (_, index) => ({
      id: 'rd' + seedIndex + String(index + 1).padStart(8, '0'),
      title: `Related ${seedIndex}-${index}`,
      artist: `Related Artist ${seedIndex}-${index}`,
      artists: [{ name: `Related Artist ${seedIndex}-${index}` }],
      album: null,
      duration: 200,
      thumb: '',
      type: 'song',
      explicit: false,
    })),
  }));
}

function run() {
  // ---- Day key ----
  assert.strictEqual(quickpicks.dayKey(new Date(2026, 11, 25, 23, 59, 59)), '2026-12-25');
  assert.strictEqual(quickpicks.dayKey(new Date(2026, 11, 26, 0, 0, 0)), '2026-12-26');
  assert.strictEqual(quickpicks.dayKey(new Date(2026, 0, 5, 9, 30)), '2026-01-05');
  assert.match(quickpicks.dayKey(new Date('not a date')), /^\d{4}-\d{2}-\d{2}$/);
  ok('dayKey uses the local calendar day and crosses midnight cleanly');

  // ---- Play aggregation ----
  const mergeHistory = [
    {
      ...TRACKS[0],
      title: 'Older title',
      thumb: 'https://i.ytimg.com/vi/old/mqdefault.jpg',
      entryId: 'e_merge_1',
      playedAt: new Date(2026, 11, 20, 9).toISOString(),
      listenedSeconds: 120,
    },
    {
      ...TRACKS[0],
      title: 'Newer title',
      thumb: '',
      entryId: 'e_merge_2',
      playedAt: new Date(2026, 11, 24, 9).toISOString(),
      listenedSeconds: 90,
    },
    { id: 'not-valid', title: 'Ignored', artist: 'Nobody', playedAt: new Date(2026, 11, 24).toISOString() },
  ];
  const aggregates = quickpicks.aggregatePlays(mergeHistory, { now: NOW });
  assert.strictEqual(aggregates.length, 1);
  const merged = aggregates[0];
  assert.strictEqual(merged.track.title, 'Newer title');
  assert.strictEqual(merged.track.thumb, 'https://i.ytimg.com/vi/old/mqdefault.jpg');
  assert.strictEqual(merged.plays, 2);
  assert.strictEqual(merged.listenedSeconds, 210);
  assert.strictEqual(merged.affinity, 12 + 210 / 60 + 4);
  ok('aggregatePlays dedupes plays, sums listened seconds and keeps the latest metadata');

  const fullAggregates = quickpicks.aggregatePlays(HISTORY, { now: NOW });
  assert.strictEqual(fullAggregates.length, 12);
  assert.ok(fullAggregates.every((entry) => entry.plays >= 1 && entry.affinity > 0));
  ok('history fixture aggregates into 12 distinct played songs');

  // ---- Radio seeds ----
  const seedsDay1 = quickpicks.selectRadioSeeds(HISTORY, DAY, 2, { now: NOW });
  assert.strictEqual(seedsDay1.length, 2);
  assert.strictEqual(new Set(seedsDay1.map((seed) => seed.seedLabel)).size, 2);
  assert.ok(seedsDay1.every((seed) => /^[A-Za-z0-9_-]{11}$/.test(seed.id) && seed.seedLabel));
  assert.deepStrictEqual(seedsDay1, quickpicks.selectRadioSeeds(HISTORY, DAY, 2, { now: NOW }));
  const seedVariants = new Set();
  for (let offset = 0; offset < 14; offset += 1) {
    const date = new Date(2026, 11, 20 + offset);
    const key = quickpicks.dayKey(date);
    seedVariants.add(
      quickpicks
        .selectRadioSeeds(HISTORY, key, 2, { now: date })
        .map((seed) => seed.id)
        .join(',')
    );
  }
  assert.ok(seedVariants.size > 1, 'radio seeds should rotate across days');
  ok('selectRadioSeeds picks up to two distinct-artist, deterministic daily seeds');

  const videoHistory = [
    { ...TRACKS[0], id: trackId(99), title: 'Video Song', type: 'video', entryId: 'e_video', playedAt: NOW.toISOString() },
    ...HISTORY.slice(0, 1),
  ];
  const filteredSeeds = quickpicks.selectRadioSeeds(videoHistory, DAY, 2, { now: NOW, songsOnly: true });
  assert.ok(filteredSeeds.every((seed) => seed.type !== 'video'));
  assert.ok(filteredSeeds.length >= 1);
  ok('selectRadioSeeds skips video entries when songsOnly is on');

  // ---- Full personalized mix ----
  const day1Radio = radioResultsFor(seedsDay1);
  const historyBefore = JSON.stringify(HISTORY);
  const homeBefore = JSON.stringify(HOME);
  const radioBefore = JSON.stringify(day1Radio);
  const day1 = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: HISTORY,
    home: HOME,
    radioResults: day1Radio,
    now: NOW,
  });
  assert.strictEqual(day1.day, DAY);
  assert.strictEqual(day1.personalized, true);
  assert.deepStrictEqual(day1.counts, { played: 4, related: 4, fresh: 2 });
  assert.strictEqual(day1.picks.length, 10);
  assert.strictEqual(new Set(day1.picks.map((pick) => pick.id)).size, 10);
  assert.ok(day1.picks.every((pick) => pick.id && pick.title && pick.type));
  const playedIds = new Set(HISTORY.map((entry) => entry.id));
  const day1Played = day1.picks.filter((pick) => pick.quickKicker === 'You play this');
  const day1Related = day1.picks.filter((pick) => String(pick.quickKicker || '').startsWith('More like '));
  const day1Fresh = day1.picks.filter((pick) => !pick.quickKicker);
  assert.strictEqual(day1Played.length, 4);
  assert.strictEqual(day1Related.length, 4);
  assert.strictEqual(day1Fresh.length, 2);
  assert.ok(day1Played.every((pick) => playedIds.has(pick.id)));
  assert.ok(day1Related.every((pick) => !playedIds.has(pick.id)));
  const relatedSeedLabels = [...new Set(seedsDay1.map((seed) => seed.seedLabel))];
  assert.ok(
    day1Related.every((pick) => relatedSeedLabels.some((label) => pick.quickKicker === `More like ${label}`))
  );
  assert.deepStrictEqual(
    day1.picks.slice(0, 3).map((pick) => (pick.quickKicker === 'You play this' ? 'played' : pick.quickKicker ? 'related' : 'fresh')),
    ['played', 'related', 'fresh']
  );
  assert.strictEqual(JSON.stringify(HISTORY), historyBefore);
  assert.strictEqual(JSON.stringify(HOME), homeBefore);
  assert.strictEqual(JSON.stringify(day1Radio), radioBefore);
  ok('buildDailyQuickPicks mixes 4 played, 4 related and 2 fresh picks without mutating inputs');

  const day1Again = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: HISTORY,
    home: HOME,
    radioResults: day1Radio,
    now: NOW,
  });
  const day2 = quickpicks.buildDailyQuickPicks({
    day: '2026-12-26',
    history: HISTORY,
    home: HOME,
    radioResults: day1Radio,
    now: NOW,
  });
  assert.deepStrictEqual(day1Again, day1);
  assert.notStrictEqual(JSON.stringify(day2.picks), JSON.stringify(day1.picks));
  assert.notStrictEqual(
    day2.picks.filter((pick) => pick.quickKicker === 'You play this').map((pick) => pick.id).join(','),
    day1Played.map((pick) => pick.id).join(',')
  );
  assert.notStrictEqual(
    day2.picks.filter((pick) => String(pick.quickKicker || '').startsWith('More like ')).map((pick) => pick.id).join(','),
    day1Related.map((pick) => pick.id).join(',')
  );
  ok('same day is deterministic and a new day rotates played, related and fresh picks');

  // ---- Radio failure fallback ----
  const noRadio = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: HISTORY,
    home: HOME,
    radioResults: [],
    now: NOW,
  });
  assert.strictEqual(noRadio.personalized, true);
  assert.strictEqual(noRadio.picks.length, 10);
  assert.strictEqual(noRadio.counts.related, 0);
  assert.strictEqual(noRadio.counts.played, 6);
  assert.strictEqual(noRadio.counts.fresh, 4);
  assert.strictEqual(new Set(noRadio.picks.map((pick) => pick.id)).size, 10);
  assert.ok(noRadio.picks.every((pick) => !String(pick.quickKicker || '').startsWith('More like ')));
  ok('a failed radio fetch falls back to played songs plus fresh picks');

  // ---- Empty history (fresh daily picks) ----
  const freshDay1 = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: [],
    home: HOME,
    radioResults: [],
    now: NOW,
  });
  const freshDay2 = quickpicks.buildDailyQuickPicks({
    day: '2026-12-26',
    history: [],
    home: HOME,
    radioResults: [],
    now: NOW,
  });
  assert.strictEqual(freshDay1.personalized, false);
  assert.deepStrictEqual(freshDay1.counts, { played: 0, related: 0, fresh: 10 });
  assert.strictEqual(freshDay1.picks.length, 10);
  assert.ok(freshDay1.picks.every((pick) => !pick.quickKicker));
  assert.notStrictEqual(JSON.stringify(freshDay2.picks), JSON.stringify(freshDay1.picks));
  const shelvesOnly = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: [],
    home: { quickPicks: [], shelves: HOME.shelves },
    radioResults: [],
    now: NOW,
  });
  assert.strictEqual(shelvesOnly.picks.length, 10);
  assert.ok(shelvesOnly.picks.every((pick) => pick.id.startsWith('sh')));
  ok('empty history still gets ten daily-rotated fresh picks from trending and shelves');

  // ---- songsOnly and video exclusion ----
  const videoTrack = {
    ...makeTrack(77, 'Video Artist', { type: 'video' }),
    entryId: 'e_vid_1',
    playedAt: NOW.toISOString(),
    listenedSeconds: 200,
  };
  const songsOnlyHome = {
    quickPicks: [
      { id: 'vd' + '0'.repeat(9), title: 'Trending Video', subtitle: 'Video', type: 'video', artist: 'V' },
      ...HOME.quickPicks,
    ],
    shelves: HOME.shelves,
  };
  const songsOnlyRadio = [
    {
      seed: { ...TRACKS[0], seedLabel: 'Artist Alpha' },
      tracks: [
        { ...makeTrack(88, 'Related Video', { type: 'video' }) },
        ...radioResultsFor([TRACKS[0]], 5)[0].tracks,
      ],
    },
  ];
  const songsOnly = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: [videoTrack, ...HISTORY],
    home: songsOnlyHome,
    radioResults: songsOnlyRadio,
    songsOnly: true,
    now: NOW,
  });
  assert.strictEqual(songsOnly.picks.length, 10);
  assert.ok(songsOnly.picks.every((pick) => pick.type !== 'video'));
  assert.ok(!songsOnly.picks.some((pick) => pick.id === videoTrack.id));
  const onlyVideos = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: [videoTrack],
    home: songsOnlyHome,
    radioResults: [],
    songsOnly: true,
    now: NOW,
  });
  assert.strictEqual(onlyVideos.personalized, false);
  assert.strictEqual(onlyVideos.picks.length, 10);
  assert.ok(onlyVideos.picks.every((pick) => pick.type !== 'video'));
  ok('songsOnly drops video plays, radio picks and fresh cards and refills the row');

  // ---- Small pools and malformed input ----
  const tiny = quickpicks.buildDailyQuickPicks({
    day: DAY,
    history: [{ ...TRACKS[0], entryId: 'e_tiny', playedAt: NOW.toISOString() }, { id: 'bad' }],
    home: { quickPicks: [{ id: 'x1', title: 'Only Fresh', type: 'song', subtitle: 'Song' }], shelves: [] },
    radioResults: [],
    now: NOW,
  });
  assert.strictEqual(tiny.picks.length, 2);
  assert.ok(tiny.picks.some((pick) => pick.id === TRACKS[0].id && pick.quickKicker === 'You play this'));
  assert.ok(tiny.picks.some((pick) => pick.id === 'x1'));
  const empty = quickpicks.buildDailyQuickPicks({ day: DAY, history: null, home: null, radioResults: null, now: NOW });
  assert.deepStrictEqual(empty.picks, []);
  assert.strictEqual(empty.personalized, false);
  ok('small pools fill what exists and empty/malformed input returns an empty pick list');

  console.log(`quick picks probe: ${passed} check(s) passed`);
}

try {
  run();
} catch (error) {
  console.error('quick picks probe failed:', error.stack || error.message);
  process.exitCode = 1;
}

'use strict';

// Node-only probe for the real Express GET /api/home route with a temp profile
// and stubbed YouTube Music calls (no network, no Electron):
// - Quick picks are built from local play history: played songs + radio
//   discoveries ("More like ...") + fresh daily picks, all deduped.
// - The day key is returned, same-day responses are cached (home + radio once per
//   seed) and the greeting is computed fresh per request instead of being frozen
//   by the daily home cache.
// - Radio failure falls back to played + fresh picks without failing Home.
// - Clearing play history switches the same cached base feed to unpersonalized
//   fresh picks; songsOnly removes video picks/shelves and video radio seeds.
// - Jump back in keeps one card per song; replaying a song moves it to the left.
// - clearBrowseCaches() clears the daily home and Quick picks radio memos.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const music = require('../lib/ytmusic');
const quickpicks = require('../lib/quickpicks');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const realGreeting = music.greetingForHour;
assert.strictEqual(realGreeting(new Date(2026, 0, 1, 3, 0)), 'Still up?');
assert.strictEqual(realGreeting(new Date(2026, 0, 1, 8, 0)), 'Good morning');
assert.strictEqual(realGreeting(new Date(2026, 0, 1, 14, 0)), 'Good afternoon');
assert.strictEqual(realGreeting(new Date(2026, 0, 1, 20, 0)), 'Good evening');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-quick-picks-api-'));

function trackId(number) {
  return 'ap' + String(number).padStart(9, '0');
}

function makeTrack(number, title, artist, extra = {}) {
  return {
    id: trackId(number),
    title,
    artist,
    artists: [{ name: artist, id: `UCprobe${number}` }],
    album: { id: `MPREb_${number}`, name: `${artist} Album` },
    duration: 190 + number,
    thumb: `https://i.ytimg.com/vi/${trackId(number)}/mqdefault.jpg`,
    type: 'song',
    explicit: false,
    ...extra,
  };
}

const ALPHA_ONE = makeTrack(1, 'Alpha One', 'Artist Alpha');
const ALPHA_TWO = makeTrack(2, 'Alpha Two', 'Artist Alpha');
const BETA_ONE = makeTrack(3, 'Beta One', 'Artist Beta');
const BETA_TWO = makeTrack(4, 'Beta Two', 'Artist Beta');
const GAMMA_ONE = makeTrack(5, 'Gamma One', 'Artist Gamma');
const VIDEO_TRACK = makeTrack(9, 'Played Video', 'Video Artist', { id: 'vd000000009', type: 'video' });

const HOME_FIXTURE = {
  greeting: 'Stale cached greeting',
  quickPicks: [
    { id: 'tr000000001', title: 'Trending One', subtitle: 'Song', artist: 'Trend One', type: 'song', thumb: '' },
    { id: 'tr000000002', title: 'Trending Two', subtitle: 'Song', artist: 'Trend Two', type: 'song', thumb: '' },
    { id: 'tr000000003', title: 'Trending Three', subtitle: 'Song', artist: 'Trend Three', type: 'song', thumb: '' },
    { id: 'tr000000004', title: 'Trending Four', subtitle: 'Song', artist: 'Trend Four', type: 'song', thumb: '' },
    { id: 'vid00000001', title: 'Trending Video', subtitle: 'Video', artist: 'Trend Video', type: 'video', thumb: '' },
  ],
  shelves: [
    {
      title: 'Probe Shelf',
      items: [
        { id: 'sh000000001', title: 'Shelf One', artist: 'Shelf Artist', type: 'song', thumb: '' },
        { id: 'sh000000002', title: 'Shelf Two', artist: 'Shelf Artist', type: 'song', thumb: '' },
        { id: 'sh000000003', title: 'Shelf Three', artist: 'Shelf Artist', type: 'song', thumb: '' },
        { id: 'sh000000004', title: 'Shelf Four', artist: 'Shelf Artist', type: 'song', thumb: '' },
        { id: 'sh000000005', title: 'Shelf Five', artist: 'Shelf Artist', type: 'song', thumb: '' },
        { id: 'vid00000002', title: 'Shelf Video', artist: 'Shelf Artist', type: 'video', thumb: '' },
      ],
    },
  ],
};

const calls = { home: 0, radio: [] };
let radioFailing = false;
let radioSeedNumber = 0;
const radioSeedNumbers = new Map();

music.home = async () => {
  calls.home += 1;
  return JSON.parse(JSON.stringify(HOME_FIXTURE));
};
music.radio = async (seedId) => {
  calls.radio.push(seedId);
  if (radioFailing) throw new Error('radio offline');
  if (!radioSeedNumbers.has(seedId)) {
    radioSeedNumber += 1;
    radioSeedNumbers.set(seedId, radioSeedNumber);
  }
  const suffix = String(radioSeedNumbers.get(seedId));
  return Array.from({ length: 12 }, (_, index) => ({
    id: `rr${suffix}${String(index + 1).padStart(8, '0')}`,
    title: `Related ${suffix}-${index + 1}`,
    artist: `Related Artist ${suffix}-${index + 1}`,
    artists: [{ name: `Related Artist ${suffix}-${index + 1}` }],
    album: null,
    duration: 210,
    thumb: '',
    type: 'song',
    explicit: false,
  }));
};
music.greetingForHour = () => 'Probe fresh greeting';

async function get(base, route) {
  const response = await fetch(base + route);
  const data = await response.json();
  return { status: response.status, data };
}

async function main() {
  const store = new Store(path.join(dir, 'library.json'));
  const seedHistory = (entries) => {
    for (const { track, count, seconds } of entries) {
      for (let index = 0; index < count; index += 1) {
        const entry = store.addHistory(track, { entryId: `probe_${track.id}_${index}_${Date.now()}` });
        if (seconds) store.updateHistoryEntry(entry.entryId, { listenedSeconds: seconds });
      }
    }
  };
  seedHistory([
    { track: ALPHA_ONE, count: 3, seconds: 180 },
    { track: ALPHA_TWO, count: 2, seconds: 120 },
    { track: BETA_ONE, count: 2, seconds: 150 },
    { track: BETA_TWO, count: 1, seconds: 90 },
    { track: GAMMA_ONE, count: 1, seconds: 60 },
  ]);
  const historyIds = new Set(store.data.history.map((entry) => entry.id));
  const artistByHistoryId = new Map(store.data.history.map((entry) => [entry.id, entry.artist]));

  const downloads = { list: () => [], ensureCovers: () => {} };
  const server = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir: path.join(dir, 'covers'),
    audioCacheDir: path.join(dir, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const day = quickpicks.dayKey(new Date());

    // ---- First request: personalized daily Quick picks ----
    const first = await get(base, '/api/home');
    assert.strictEqual(first.status, 200, 'GET /api/home failed');
    assert.strictEqual(first.data.greeting, 'Probe fresh greeting', 'greeting was not computed fresh');
    assert.strictEqual(first.data.quickPicksDay, day, 'quickPicksDay mismatch');
    assert.strictEqual(first.data.quickPicksPersonalized, true, 'history did not personalize Quick picks');
    assert.strictEqual(first.data.shelves.length, 1, 'shelves were not preserved');
    assert.deepStrictEqual(
      first.data.jumpBack.map((item) => item.id),
      [GAMMA_ONE.id, BETA_TWO.id, BETA_ONE.id, ALPHA_TWO.id, ALPHA_ONE.id],
      'jumpBack should keep one card per song, newest play first'
    );
    assert.ok(
      first.data.jumpBack.every((item) => item.type === 'song' && item.subtitle === item.artist),
      'jumpBack metadata incomplete'
    );
    const picks = first.data.quickPicks;
    assert.strictEqual(picks.length, 10, `expected 10 Quick picks, got ${picks.length}`);
    assert.strictEqual(new Set(picks.map((pick) => pick.id)).size, 10, 'Quick picks contain duplicate ids');
    assert.ok(picks.every((pick) => pick.id && pick.title && pick.artist && pick.type), 'pick metadata incomplete');
    const played = picks.filter((pick) => pick.quickKicker === 'You play this');
    const related = picks.filter((pick) => String(pick.quickKicker || '').startsWith('More like '));
    const fresh = picks.filter((pick) => !pick.quickKicker);
    assert.strictEqual(played.length, 4, `expected 4 played picks, got ${played.length}`);
    assert.strictEqual(related.length, 4, `expected 4 related picks, got ${related.length}`);
    assert.strictEqual(fresh.length, 2, `expected 2 fresh picks, got ${fresh.length}`);
    assert.ok(played.every((pick) => historyIds.has(pick.id)), 'played picks are not from history');
    assert.ok(related.every((pick) => !historyIds.has(pick.id)), 'related picks repeat played songs');
    assert.ok(played.every((pick) => pick.artists?.length > 0 && pick.duration > 0), 'played pick metadata missing');
    assert.ok(related.every((pick) => pick.quickKicker.startsWith('More like ')), 'related kicker missing');
    assert.strictEqual(calls.home, 1, `expected one home fetch, got ${calls.home}`);
    assert.strictEqual(calls.radio.length, 2, `expected two radio seeds, got ${calls.radio.length}`);
    assert.strictEqual(new Set(calls.radio).size, 2, 'radio seeds were not distinct');
    assert.ok(calls.radio.every((seedId) => historyIds.has(seedId)), 'radio seed is not a played track');
    assert.strictEqual(
      new Set(calls.radio.map((seedId) => artistByHistoryId.get(seedId))).size,
      2,
      'radio seeds did not use distinct artists'
    );
    console.log('first /api/home:', picks.length, 'picks', JSON.stringify({ played: played.length, related: related.length, fresh: fresh.length }));

    // ---- Second request same day: memos + deterministic picks ----
    const second = await get(base, '/api/home');
    assert.strictEqual(second.status, 200, 'second GET /api/home failed');
    assert.deepStrictEqual(second.data.quickPicks, first.data.quickPicks, 'same-day picks changed');
    assert.strictEqual(second.data.quickPicksDay, day, 'second quickPicksDay mismatch');
    assert.strictEqual(calls.home, 1, `home cache should keep one fetch, got ${calls.home}`);
    assert.strictEqual(calls.radio.length, 2, `radio cache should keep two fetches, got ${calls.radio.length}`);
    console.log('same-day /api/home: cached base + radio, identical picks');

    // ---- Radio outage: still 10 picks, no related, no Home failure ----
    server.clearBrowseCaches();
    radioFailing = true;
    const originalConsoleError = console.error;
    const swallowed = [];
    console.error = (...args) => swallowed.push(args.join(' '));
    let failedRadio;
    try {
      failedRadio = await get(base, '/api/home');
    } finally {
      console.error = originalConsoleError;
    }
    assert.strictEqual(failedRadio.status, 200, 'radio failure broke /api/home');
    assert.strictEqual(failedRadio.data.quickPicksPersonalized, true, 'played picks should survive radio failure');
    assert.strictEqual(failedRadio.data.quickPicks.length, 10, 'radio failure should still fill 10 picks');
    assert.ok(failedRadio.data.quickPicks.every((pick) => !String(pick.quickKicker || '').startsWith('More like ')), 'unexpected related pick');
    assert.ok(failedRadio.data.quickPicks.some((pick) => pick.quickKicker === 'You play this'), 'played picks missing after radio failure');
    assert.strictEqual(failedRadio.data.quickPicks.filter((pick) => pick.quickKicker === 'You play this').length, 5, 'expected all 5 played songs after radio failure');
    assert.strictEqual(failedRadio.data.quickPicks.filter((pick) => !pick.quickKicker).length, 5, 'expected 5 fresh picks to fill the radio gap');
    assert.strictEqual(calls.home, 2, 'clearBrowseCaches should refetch home once');
    assert.strictEqual(calls.radio.length, 4, 'clearBrowseCaches should clear quick-pick radio memo');
    assert.ok(swallowed.some((line) => line.includes('Quick picks radio unavailable')), 'radio failure was not logged safely');
    radioFailing = false;
    console.log('radio outage: 10 picks (played + fresh), no related picks, Home still 200');

    // ---- Empty history on the same cached base: unpersonalized fresh picks ----
    store.data.history = [];
    const freshOnly = await get(base, '/api/home');
    assert.strictEqual(freshOnly.status, 200, 'fresh-only GET /api/home failed');
    assert.strictEqual(freshOnly.data.quickPicksPersonalized, false, 'empty history should not be personalized');
    assert.strictEqual(freshOnly.data.quickPicks.length, 10, 'fresh-only picks should fill 10');
    assert.ok(freshOnly.data.quickPicks.every((pick) => !pick.quickKicker), 'fresh-only picks should have no history kicker');
    assert.strictEqual(calls.home, 2, 'fresh-only request should reuse the cached daily base');
    assert.strictEqual(calls.radio.length, 4, 'no history should not call radio');
    console.log('empty history: fresh daily picks, cached base reused, no radio calls');

    // ---- songsOnly filters video plays, cards, shelves and radio seeds ----
    const videoTrack = { ...VIDEO_TRACK };
    for (let index = 0; index < 5; index += 1) {
      const entry = store.addHistory(videoTrack, { entryId: `probe_video_${index}_${Date.now()}` });
      store.updateHistoryEntry(entry.entryId, { listenedSeconds: 200 });
    }
    store.addHistory(ALPHA_ONE, { entryId: `probe_alpha_only_${Date.now()}` });
    store.data.settings.songsOnly = true;
    const videoSeedCallsBefore = calls.radio.length;
    const songsOnly = await get(base, '/api/home');
    assert.strictEqual(songsOnly.status, 200, 'songsOnly GET /api/home failed');
    assert.ok(songsOnly.data.quickPicks.length === 10, 'songsOnly picks should fill 10');
    assert.ok(songsOnly.data.quickPicks.every((pick) => pick.type !== 'video'), 'video pick leaked with songsOnly');
    assert.ok(
      songsOnly.data.shelves.every((shelf) => shelf.items.every((item) => item.type !== 'video')),
      'video shelf item leaked with songsOnly'
    );
    assert.strictEqual(songsOnly.data.quickPicksPersonalized, true, 'songsOnly should keep playable history personalized');
    assert.ok(
      calls.radio.slice(videoSeedCallsBefore).every((seedId) => seedId !== videoTrack.id),
      'video history track was used as a radio seed with songsOnly'
    );
    assert.ok(!songsOnly.data.quickPicks.some((pick) => pick.id === VIDEO_TRACK.id), 'video pick should be absent');
    assert.deepStrictEqual(
      songsOnly.data.jumpBack.map((item) => item.id),
      [ALPHA_ONE.id],
      'songsOnly jumpBack should skip video entries and keep one card per song'
    );
    console.log('songsOnly: no video picks/shelves and no video radio seed');

    // ---- Jump back in: replaying a song moves it left, never duplicates it ----
    store.addHistory(BETA_ONE, { entryId: `probe_beta_replay_${Date.now()}` });
    store.addHistory(ALPHA_ONE, { entryId: `probe_alpha_replay_${Date.now()}` });
    const replayed = await get(base, '/api/home');
    assert.strictEqual(replayed.status, 200, 'replayed GET /api/home failed');
    assert.deepStrictEqual(
      replayed.data.jumpBack.map((item) => item.id),
      [ALPHA_ONE.id, BETA_ONE.id],
      'replaying a song should move it to the left without adding a duplicate card'
    );
    console.log('jumpBack: one card per song, replay moves the song to the left');

    console.log('quick picks API probe: all checks passed');
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('quick picks API probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

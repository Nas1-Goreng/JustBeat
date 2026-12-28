'use strict';

// Proves listening-history migration, sanitization and backup compatibility
// with the real lib/store.js code; no Electron, server or network.
// - Old library files (numeric playedAt, no entryId/source/listenedSeconds)
//   normalize honestly: real dates become ISO, missing dates stay undated,
//   missing timing stays untimed, legacy source becomes unknown.
// - addHistory/updateHistoryEntry enforce unique ids, cap, monotonic timing.
// - Track metadata (thumb, album id/name/thumb, artists ids, duration,
//   explicit) is sanitized, persisted and round-trips through backups without
//   bloating library.json or accepting unsafe URLs.
// - Old and new backups import/export round-trip without inventing data.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  Store,
  HISTORY_LIMIT,
  HISTORY_SOURCES,
  MAX_LISTENED_SECONDS,
  sanitizeHistory,
  sanitizeTrackMetadata,
  sanitizeSettings,
  sanitizeStats,
  normalizeListenedSeconds,
} = require('../lib/store');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-stats-migration-'));
const libraryFile = path.join(profile, 'library.json');
const ENTRY_ID = /^[A-Za-z0-9_-]{6,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let passed = 0;
function ok(message) {
  passed += 1;
  console.log('ok', passed, '-', message);
}

function track(id, title, artist = 'Test Artist') {
  return {
    id,
    title: title || `Track ${id}`,
    artist,
    artists: [{ name: artist }],
    album: { id: 'ALBUM000001', name: 'Test Album' },
    duration: 200,
    thumb: '',
  };
}

function legacyFile(data) {
  fs.writeFileSync(libraryFile, JSON.stringify(data, null, 2), 'utf8');
  return new Store(libraryFile);
}

// Mirrors app:import-data in main.js: validate shape, sanitize history/stats/
// settings, write atomically, then reload the store.
function importBackup(data) {
  const raw = JSON.parse(JSON.stringify(data));
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !Array.isArray(raw.playlists) ||
    !Array.isArray(raw.liked)
  ) {
    return { success: false, error: 'invalid' };
  }
  raw.settings = sanitizeSettings(raw.settings);
  raw.history = sanitizeHistory(raw.history);
  raw.stats = sanitizeStats(raw.stats);
  const tmp = `${libraryFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
  fs.renameSync(tmp, libraryFile);
  const store = new Store(libraryFile);
  store.reload();
  return { success: true, store };
}

function main() {
  console.log('profile:', profile);

  // 1. Old-format library on disk loads through Store normalization.
  const legacyPlayedMs = Date.UTC(2026, 10, 14, 21, 5, 0);
  const store = legacyFile({
    liked: [],
    playlists: [],
    stats: { plays: 'many', seconds: -4 },
    history: [
      {
        ...track('LegacyDate1', 'Legacy Dated'),
        playedAt: legacyPlayedMs,
      },
      {
        ...track('LegacyUndat', 'Legacy Undated'),
      },
      {
        ...track('LegacyDup01', 'Duplicate One'),
        entryId: 'shared_entry',
        playedAt: '2026-12-01T10:00:00.000Z',
        source: 'cached_streams',
        listenedSeconds: 120,
      },
      {
        ...track('LegacyDup02', 'Duplicate Two'),
        entryId: 'shared_entry',
        playedAt: 'not a real date',
        source: 'carrier_pigeon',
        listenedSeconds: -5,
      },
      {
        id: 'bad',
        title: 'Browse id entry must be dropped',
      },
      {
        ...track('LegacyBadTm', 'Bad Timing Types'),
        playedAt: 5,
        listenedSeconds: '120',
      },
      {
        ...track('LegacyVald1', 'Valid New Shape'),
        entryId: 'valid_entry_1',
        playedAt: '2026-12-10T08:30:00.000Z',
        source: 'offline_downloads',
        listenedSeconds: 0,
      },
      {
        ...track('LegacyClmp1', 'Clamped Timing'),
        playedAt: null,
        source: 'on_this_pc',
        listenedSeconds: 999999999,
      },
    ],
  });

  const history = store.data.history;
  assert.strictEqual(history.length, 7, 'invalid id entry dropped, rest kept');
  assert.strictEqual(sanitizeStats(store.data.stats).plays, 0);
  assert.strictEqual(store.data.stats.plays, 0, 'non-numeric legacy plays goes to 0');
  assert.strictEqual(store.data.stats.seconds, 0, 'negative legacy seconds goes to 0');

  const [dated, undated, dupOne, dupTwo, badTiming, validNew, clamped] = history;
  assert.strictEqual(dated.playedAt, new Date(legacyPlayedMs).toISOString(), 'numeric date -> ISO');
  assert.strictEqual(dated.source, 'unknown', 'missing source -> unknown');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(dated, 'listenedSeconds'), false);
  assert.strictEqual(dated.title, 'Legacy Dated', 'track metadata preserved');
  assert.strictEqual(dated.album.name, 'Test Album');
  assert(ENTRY_ID.test(dated.entryId), 'legacy entry gets a valid entryId');

  assert.strictEqual(Object.prototype.hasOwnProperty.call(undated, 'playedAt'), false, 'stays undated');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(undated, 'listenedSeconds'), false);
  assert.strictEqual(undated.source, 'unknown');
  assert(ENTRY_ID.test(undated.entryId) && undated.entryId !== dated.entryId);

  assert.strictEqual(dupOne.entryId, 'shared_entry', 'first valid unique id kept');
  assert.strictEqual(dupOne.playedAt, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(dupOne.source, 'cached_streams');
  assert.strictEqual(dupOne.listenedSeconds, 120);
  assert(ENTRY_ID.test(dupTwo.entryId) && dupTwo.entryId !== 'shared_entry', 'duplicate id regenerated');
  assert.notStrictEqual(dupTwo.entryId, dupOne.entryId);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(dupTwo, 'playedAt'), false, 'invalid date omitted');
  assert.strictEqual(dupTwo.source, 'unknown', 'invalid source -> unknown');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(dupTwo, 'listenedSeconds'), false, 'negative timing omitted');

  assert.strictEqual(Object.prototype.hasOwnProperty.call(badTiming, 'playedAt'), false, 'numeric 5 is not a real date');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(badTiming, 'listenedSeconds'),
    false,
    'string timing is not coerced'
  );
  assert.strictEqual(validNew.entryId, 'valid_entry_1', 'valid entryId preserved');
  assert.strictEqual(validNew.source, 'offline_downloads');
  assert.strictEqual(validNew.listenedSeconds, 0, 'zero listenedSeconds is a real value');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(clamped, 'playedAt'), false, 'null playedAt omitted');
  assert.strictEqual(clamped.listenedSeconds, MAX_LISTENED_SECONDS, 'timing clamped to 7 days');
  assert.strictEqual(clamped.source, 'on_this_pc');
  assert.strictEqual(new Set(history.map((e) => e.entryId)).size, history.length, 'entryIds unique');
  ok('old-format library normalized without invented dates or timing');

  // 2. sanitizeHistory rejects hostile / non-finite values.
  const direct = sanitizeHistory([
    { ...track('Direct00001'), playedAt: '2026-12-02T03:04:05.000Z', listenedSeconds: NaN, source: 'unknown' },
    { ...track('Direct00002'), listenedSeconds: Infinity },
    { ...track('Direct00003'), listenedSeconds: -0.5 },
    { ...track('Direct00004'), listenedSeconds: 12.9, source: 'bogus' },
    { ...track('Direct00005'), entryId: 'x', source: 42 },
    { ...track('Direct00006'), playedAt: '1999-12-31T23:59:59.000Z' },
    { ...track('Direct00007'), playedAt: '2200-01-01T00:00:00.000Z' },
    null,
    'string-entry',
    [],
  ]);
  assert.strictEqual(direct.length, 7, 'non-object entries dropped');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(direct[0], 'listenedSeconds'), false, 'NaN rejected');
  assert(direct[0].playedAt && ISO.test(direct[0].playedAt));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(direct[1], 'listenedSeconds'), false, 'Infinity rejected');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(direct[2], 'listenedSeconds'), false, 'negative rejected');
  assert.strictEqual(direct[3].listenedSeconds, 12, 'fraction floored');
  assert.strictEqual(direct[3].source, 'unknown', 'unknown source enum rejected');
  assert(ENTRY_ID.test(direct[4].entryId) && direct[4].entryId !== 'x', 'too-short entryId replaced');
  assert.strictEqual(direct[4].source, 'unknown');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(direct[5], 'playedAt'), false, 'year 1999 rejected');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(direct[6], 'playedAt'), false, 'year 2200 rejected');
  assert.deepStrictEqual(sanitizeHistory('nope'), []);
  assert.deepStrictEqual(sanitizeHistory(null), []);
  assert.strictEqual(normalizeListenedSeconds(undefined), null);
  assert.strictEqual(normalizeListenedSeconds(null), null);
  assert.strictEqual(normalizeListenedSeconds('5'), null);
  assert.strictEqual(normalizeListenedSeconds(604800.9), MAX_LISTENED_SECONDS);
  assert.deepStrictEqual(sanitizeStats(null), { plays: 0, seconds: 0 });
  assert.deepStrictEqual(sanitizeStats({ plays: 12, seconds: 34.5 }), { plays: 12, seconds: 34.5 });
  assert.deepStrictEqual(sanitizeStats({ plays: Infinity, seconds: -1 }), { plays: 0, seconds: 0 });
  assert.strictEqual(HISTORY_SOURCES.length, 4);
  assert.strictEqual(HISTORY_LIMIT, 5000);
  ok('sanitizeHistory/sanitizeStats reject bad dates, sources and timing');

  // 3. Cap on load: 5,100 legacy entries become the newest 5,000.
  const many = [];
  for (let i = 0; i < 5100; i += 1) {
    const id = `cap${String(i).padStart(8, '0')}`;
    many.push({ ...track(id, `Cap Track ${i}`), playedAt: '2026-12-01T00:00:00.000Z' });
  }
  const capped = sanitizeHistory(many);
  assert.strictEqual(capped.length, HISTORY_LIMIT);
  assert.strictEqual(capped[0].id, 'cap00000000');
  assert.strictEqual(capped[capped.length - 1].id, 'cap00004999');
  ok('history cap enforced at 5000 on load');

  // 4. addHistory: new fields, unique ids, no dedupe, cap, counters.
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const fresh = legacyFile({
    liked: [],
    playlists: [],
    stats: { plays: 7, seconds: 1234 },
    history: [],
  });
  const beforeAdd = Date.now();
  const first = fresh.addHistory(track('AddTrack001', 'First Play'), {
    entryId: 'client_abc123',
    source: 'offline_downloads',
  });
  const afterAdd = Date.now();
  assert(first && first.entryId === 'client_abc123', 'valid unused client entryId kept');
  assert(ISO.test(first.playedAt));
  const playedMs = Date.parse(first.playedAt);
  assert(playedMs >= beforeAdd - 1000 && playedMs <= afterAdd + 1000, 'playedAt is current ISO time');
  assert.strictEqual(first.source, 'offline_downloads');
  assert.strictEqual(first.listenedSeconds, 0);
  assert.strictEqual(fresh.data.history[0], first, 'prepended');
  assert.strictEqual(fresh.data.stats.plays, 8, 'legacy plays counter incremented, not reset');
  assert.strictEqual(fresh.data.stats.seconds, 1234, 'seconds counter untouched');

  const second = fresh.addHistory(track('AddTrack001', 'First Play'), {
    entryId: 'client_abc123',
    source: 'not_a_source',
  });
  assert(second && second.entryId !== 'client_abc123', 'duplicate requested entryId regenerated');
  assert(ENTRY_ID.test(second.entryId));
  assert.strictEqual(second.source, 'unknown', 'invalid source -> unknown');
  assert.strictEqual(fresh.data.history.length, 2, 'same track id is not deduped');
  assert.strictEqual(fresh.data.history[0].entryId, second.entryId, 'newest play first');
  assert.strictEqual(fresh.data.history[1].entryId, first.entryId);
  assert.strictEqual(first.entryId, fresh.data.history[1].entryId, 'original entryId unchanged');
  assert.strictEqual(fresh.data.stats.plays, 9);

  const third = fresh.addHistory(track('AddTrack002', 'Cached Play'), { source: 'cached_streams' });
  assert(ENTRY_ID.test(third.entryId) && third.entryId !== first.entryId && third.entryId !== second.entryId);
  assert.strictEqual(third.source, 'cached_streams');
  assert.strictEqual(fresh.addHistory({ id: 'short', title: 'Nope' }), null, 'invalid track id rejected');
  assert.strictEqual(fresh.addHistory(null), null);
  assert.strictEqual(fresh.data.history.length, 3);
  ok('addHistory creates unique, undeduped entries with server-tracked state');

  // Fill to the cap and add one more: oldest entry drops, newest stays.
  fresh.data.history = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({
    ...track(`fill${String(i).padStart(7, '0')}`, `Fill ${i}`),
    entryId: `fill_entry_${String(i).padStart(6, '0')}`,
    playedAt: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    source: 'on_this_pc',
    listenedSeconds: 10,
  }));
  const overflow = fresh.addHistory(track('Overflow001', 'Overflow Play'), { source: 'on_this_pc' });
  assert.strictEqual(fresh.data.history.length, HISTORY_LIMIT, 'capped at 5000');
  assert.strictEqual(fresh.data.history[0].entryId, overflow.entryId, 'new play at front');
  assert.strictEqual(
    fresh.data.history.some((e) => e.entryId === 'fill_entry_004999'),
    false,
    'oldest tail entry dropped'
  );
  assert.strictEqual(fresh.data.history[fresh.data.history.length - 1].entryId, 'fill_entry_004998');
  assert.strictEqual(fresh.data.history.filter((e) => e.entryId === overflow.entryId).length, 1);
  ok('addHistory caps history at 5000 entries');

  // 5. updateHistoryEntry: validation, monotonic timing, clamp, persistence.
  assert.strictEqual(fresh.updateHistoryEntry('missing_id_1', { listenedSeconds: 10 }), null);
  assert.strictEqual(fresh.updateHistoryEntry('', { listenedSeconds: 10 }), null);
  assert.strictEqual(fresh.updateHistoryEntry(null, { listenedSeconds: 10 }), null);
  assert.strictEqual(fresh.updateHistoryEntry(overflow.entryId, {}), null, 'missing value rejected');
  assert.strictEqual(fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: -1 }), null);
  assert.strictEqual(fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: NaN }), null);
  assert.strictEqual(fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: Infinity }), null);
  assert.strictEqual(fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: '30' }), null);
  assert.strictEqual(fresh.data.history[0].listenedSeconds, 0, 'rejected patches leave entry untouched');

  const up1 = fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: 30 });
  assert.strictEqual(up1.listenedSeconds, 30);
  const up2 = fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: 12 });
  assert.strictEqual(up2.listenedSeconds, 30, 'lower value cannot reduce recorded time');
  const up3 = fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: 45.9 });
  assert.strictEqual(up3.listenedSeconds, 45, 'fraction floored');
  const up4 = fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: 30 });
  assert.strictEqual(up4.listenedSeconds, 45, 'equal value is a no-op');
  const up5 = fresh.updateHistoryEntry(overflow.entryId, { listenedSeconds: 9e9 });
  assert.strictEqual(up5.listenedSeconds, MAX_LISTENED_SECONDS, 'value clamped to 604800');
  assert.strictEqual(fresh.data.stats.seconds, 1234, 'history timing never mutates stats.seconds');
  assert.strictEqual(fresh.data.stats.plays, 8 + 3, 'addHistory incremented plays only');

  // Untimed legacy entries can receive timing later without inventing one.
  const untimed = fresh.addHistory(track('Untimed0001', 'Untimed Play'), { source: 'on_this_pc' });
  delete untimed.listenedSeconds;
  const timedLater = fresh.updateHistoryEntry(untimed.entryId, { listenedSeconds: 8 });
  assert.strictEqual(timedLater.listenedSeconds, 8);
  ok('updateHistoryEntry is validated, monotonic and clamped');

  // 6. addSeconds keeps its cap and invalid inputs are ignored.
  const beforeSeconds = fresh.data.stats.seconds;
  fresh.addSeconds(500);
  assert.strictEqual(fresh.data.stats.seconds, beforeSeconds + 120, 'per-call cap 120 s');
  fresh.addSeconds(-5);
  fresh.addSeconds(NaN);
  fresh.addSeconds('60');
  assert.strictEqual(fresh.data.stats.seconds, beforeSeconds + 120, 'invalid addSeconds ignored');
  ok('addSeconds cap and validation unchanged');

  // 7. Export includes new fields; reload preserves them.
  fresh.flush();
  const exported = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
  const exportedNewest = exported.history[0];
  assert(ENTRY_ID.test(exportedNewest.entryId));
  assert(ISO.test(exportedNewest.playedAt));
  assert.strictEqual(exportedNewest.source, 'on_this_pc');
  assert.strictEqual(exportedNewest.listenedSeconds, 8);
  const reloaded = new Store(libraryFile);
  assert.strictEqual(reloaded.data.history.length, HISTORY_LIMIT);
  assert.strictEqual(reloaded.data.history[0].entryId, exportedNewest.entryId);
  assert.strictEqual(reloaded.data.history[0].listenedSeconds, 8);
  assert.strictEqual(reloaded.data.stats.seconds, beforeSeconds + 120);
  ok('exported library.json keeps new fields and reloads identically');

  // 8. Backup import compatibility: old backup, new backup, corrupt backup.
  const oldBackup = {
    playlists: [],
    liked: [],
    settings: { volume: 0.42, accent: 'neon' },
    stats: { plays: 321, seconds: 98765 },
    history: [
      { ...track('OldBackup01', 'Old Dated'), playedAt: Date.UTC(2026, 9, 1, 12, 0, 0) },
      { ...track('OldBackup02', 'Old Undated') },
      { ...track('OldBackup03', 'Old With Timing'), playedAt: '2026-10-02T12:00:00.000Z', listenedSeconds: 111 },
    ],
  };
  const importedOld = importBackup(oldBackup);
  assert(importedOld.success);
  const oldStore = importedOld.store;
  assert.strictEqual(oldStore.data.history.length, 3);
  assert.strictEqual(oldStore.data.history[0].playedAt, new Date(Date.UTC(2026, 9, 1, 12, 0, 0)).toISOString());
  assert.strictEqual(oldStore.data.history[0].source, 'unknown');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(oldStore.data.history[0], 'listenedSeconds'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(oldStore.data.history[1], 'playedAt'), false);
  assert.strictEqual(oldStore.data.history[2].listenedSeconds, 111, 'real legacy timing kept');
  assert.strictEqual(oldStore.data.stats.plays, 321, 'legacy counters preserved');
  assert.strictEqual(oldStore.data.stats.seconds, 98765);
  assert.strictEqual(oldStore.data.settings.volume, 0.42);
  assert.strictEqual(oldStore.data.settings.accent, 'dynamic', 'invalid setting fell back');
  const onDiskOld = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
  assert(onDiskOld.history.every((e) => ENTRY_ID.test(e.entryId)), 'import wrote sanitized entryIds');
  ok('old backup import normalizes and preserves real data');

  const newBackup = {
    playlists: [],
    liked: [],
    settings: { volume: 0.7 },
    stats: { plays: 3, seconds: 612 },
    history: [
      {
        ...track('NewBackup01', 'New Dated'),
        entryId: 'new_entry_001',
        playedAt: '2026-12-18T20:15:00.000Z',
        source: 'cached_streams',
        listenedSeconds: 245,
      },
      {
        ...track('NewBackup02', 'New Untimed'),
        entryId: 'new_entry_002',
        playedAt: '2026-12-17T19:00:00.000Z',
        source: 'offline_downloads',
      },
    ],
  };
  const importedNew = importBackup(newBackup);
  assert(importedNew.success);
  const newStore = importedNew.store;
  assert.strictEqual(newStore.data.history.length, 2);
  assert.deepStrictEqual(
    {
      entryId: newStore.data.history[0].entryId,
      playedAt: newStore.data.history[0].playedAt,
      source: newStore.data.history[0].source,
      listenedSeconds: newStore.data.history[0].listenedSeconds,
    },
    {
      entryId: 'new_entry_001',
      playedAt: '2026-12-18T20:15:00.000Z',
      source: 'cached_streams',
      listenedSeconds: 245,
    }
  );
  assert.strictEqual(newStore.data.history[1].source, 'offline_downloads');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(newStore.data.history[1], 'listenedSeconds'),
    false,
    'untimed entry stays untimed'
  );
  assert.strictEqual(newStore.data.stats.plays, 3);
  assert.strictEqual(newStore.data.stats.seconds, 612);
  newStore.flush();
  const reexported = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
  assert.strictEqual(reexported.history[0].listenedSeconds, 245);
  assert.strictEqual(reexported.history[0].entryId, 'new_entry_001');
  assert.strictEqual(reexported.history[0].source, 'cached_streams');
  ok('new backup preserves entryId/playedAt/source/listenedSeconds');

  const corruptBackup = {
    playlists: [],
    liked: [],
    stats: { plays: -5, seconds: 'huge' },
    history: [
      {
        ...track('BadBackup01', 'Corrupt Fields'),
        entryId: 'ok',
        playedAt: 'yesterday-ish',
        source: 'cloud',
        listenedSeconds: 1e12,
      },
    ],
  };
  const importedCorrupt = importBackup(corruptBackup);
  assert(importedCorrupt.success);
  const corruptEntry = importedCorrupt.store.data.history[0];
  assert(ENTRY_ID.test(corruptEntry.entryId) && corruptEntry.entryId !== 'ok');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(corruptEntry, 'playedAt'), false);
  assert.strictEqual(corruptEntry.source, 'unknown');
  assert.strictEqual(corruptEntry.listenedSeconds, MAX_LISTENED_SECONDS);
  assert.deepStrictEqual(importedCorrupt.store.data.stats, { plays: 0, seconds: 0 });
  const rawCorrupt = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
  assert.strictEqual(rawCorrupt.history[0].source, 'unknown', 'raw invalid values never written');
  assert.strictEqual(rawCorrupt.history[0].playedAt, undefined);
  ok('corrupt backup fields are sanitized before hitting disk');

  // Re-importing an old backup after a new one replaces history cleanly.
  const reimportOld = importBackup(oldBackup);
  assert(reimportOld.success);
  assert.strictEqual(reimportOld.store.data.history.length, 3);
  assert.strictEqual(reimportOld.store.data.history.some((e) => e.id === 'NewBackup01'), false);
  assert.strictEqual(reimportOld.store.data.history[2].listenedSeconds, 111);
  ok('old backup re-import after new backup works');

  // Invalid backup shapes are rejected before touching library.json.
  const beforeInvalid = fs.readFileSync(libraryFile, 'utf8');
  assert.strictEqual(importBackup({ liked: [], settings: {} }).success, false);
  assert.strictEqual(importBackup(null).success, false);
  assert.strictEqual(fs.readFileSync(libraryFile, 'utf8'), beforeInvalid, 'invalid import leaves file untouched');
  ok('invalid backup shape rejected');

  // 8b. Track metadata sanitizers: bounded strings, safe thumbs, artists,
  // album shapes, duration clamp and strict explicit flag.
  assert.deepStrictEqual(sanitizeTrackMetadata(null), {});
  assert.deepStrictEqual(sanitizeTrackMetadata('nope'), {});
  assert.deepStrictEqual(sanitizeTrackMetadata([1, 2]), {});
  assert.deepStrictEqual(sanitizeTrackMetadata({ id: 'x', entryId: 'e', playedAt: 'p', extra: 1 }), {}, 'unknown keys not emitted');
  assert.deepStrictEqual(sanitizeTrackMetadata({ title: '  Hello  ' }), { title: 'Hello' });
  assert.deepStrictEqual(
    Object.keys(sanitizeTrackMetadata({ title: 'Only Title' })),
    ['title'],
    'missing metadata keys stay missing'
  );
  const longText = 'x'.repeat(400);
  const cappedText = sanitizeTrackMetadata({ title: longText, artist: longText });
  assert.strictEqual(cappedText.title.length, 300, 'title capped at 300');
  assert.strictEqual(cappedText.artist.length, 300, 'artist capped at 300');
  assert.strictEqual(sanitizeTrackMetadata({ title: 42, artist: ['A'], album: 5 }).title, '', 'non-string title becomes empty');
  assert.strictEqual(sanitizeTrackMetadata({ artist: { name: 'A' } }).artist, '');

  const goodThumb = 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg';
  const apiThumb = '/api/cover/abcdefghijk';
  const proxyThumb = '/api/image?url=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fabcdefghijk%2Fhq.jpg';
  const httpThumb = 'http://example.com/cover.jpg';
  assert.strictEqual(sanitizeTrackMetadata({ thumb: goodThumb }).thumb, goodThumb);
  assert.strictEqual(sanitizeTrackMetadata({ thumb: httpThumb }).thumb, httpThumb);
  assert.strictEqual(sanitizeTrackMetadata({ thumb: apiThumb }).thumb, apiThumb);
  assert.strictEqual(sanitizeTrackMetadata({ thumb: proxyThumb }).thumb, proxyThumb);
  for (const bad of [
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'file:///C:/secret.png',
    'C:\\Users\\me\\cover.jpg',
    '//evil.example/x.jpg',
    'ftp://example.com/x.jpg',
    'not a url',
    '',
    '   ',
  ]) {
    assert.strictEqual(sanitizeTrackMetadata({ thumb: bad }).thumb, '', 'unsafe thumb rejected: ' + bad);
  }
  assert.strictEqual(sanitizeTrackMetadata({ thumb: 123 }).thumb, '');
  const hugeThumb = 'https://example.com/' + 'a'.repeat(4096);
  assert.strictEqual(sanitizeTrackMetadata({ thumb: hugeThumb }).thumb.length, 2048, 'thumb capped at 2048');

  assert.deepStrictEqual(sanitizeTrackMetadata({ artists: 'not-array' }).artists, []);
  assert.deepStrictEqual(sanitizeTrackMetadata({ artists: null }).artists, []);
  const artistsIn = [
    { name: '  Main Artist  ', id: ' UC_main_123 ', thumb: goodThumb, role: 'main' },
    { id: 'UC_only_id' },
    { name: 'Name Only' },
    { name: '', id: '' },
    null,
    'String Artist',
    ['Array Artist'],
    { name: 7, id: 9 },
    { name: 'A'.repeat(400), id: 'I'.repeat(200), thumb: 'javascript:alert(1)' },
    { name: 'Second', thumb: '/api/cover/abcdefghijk' },
    { name: 'Third' },
    { name: 'Fourth' },
    { name: 'Fifth' },
    { name: 'Sixth' },
    { name: 'Seventh' },
    { name: 'Eighth' },
    { name: 'Ninth Dropped' },
  ];
  const artistsOut = sanitizeTrackMetadata({ artists: artistsIn }).artists;
  assert.strictEqual(artistsOut.length, 8, 'max 8 artists stored');
  assert.deepStrictEqual(artistsOut[0], {
    name: 'Main Artist',
    id: 'UC_main_123',
    thumb: goodThumb,
  }, 'artist keeps name/id/thumb only');
  assert.deepStrictEqual(artistsOut[1], { name: '', id: 'UC_only_id' }, 'id-only artist kept without empty thumb');
  assert.deepStrictEqual(artistsOut[2], { name: 'Name Only' }, 'name-only artist has no id/thumb keys');
  assert.deepStrictEqual(artistsOut[3], { name: 'A'.repeat(300), id: 'I'.repeat(128) }, 'artist text capped, unsafe thumb dropped');
  assert.deepStrictEqual(artistsOut[4], { name: 'Second', thumb: '/api/cover/abcdefghijk' });
  assert.strictEqual(artistsOut.some((a) => a.name === 'Ninth Dropped'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(artistsOut[0], 'role'), false);

  assert.deepStrictEqual(sanitizeTrackMetadata({ album: '  Album Name  ' }).album, { id: '', name: 'Album Name' });
  assert.strictEqual(sanitizeTrackMetadata({ album: '   ' }).album, null);
  for (const bad of [null, 5, true, ['Album'], { id: '', name: '', thumb: '', artist: '' }, { id: '  ', name: '  ', thumb: 'javascript:alert(1)' }]) {
    assert.strictEqual(sanitizeTrackMetadata({ album: bad }).album, null, 'empty/invalid album becomes null: ' + JSON.stringify(bad));
  }
  const albumOut = sanitizeTrackMetadata({
    album: {
      id: ' MPREb_album123 ',
      name: '  Album Title  ',
      thumb: goodThumb,
      artist: '  Album Artist  ',
      trackCount: 12,
      extra: { nested: true },
    },
  }).album;
  assert.deepStrictEqual(albumOut, {
    id: 'MPREb_album123',
    name: 'Album Title',
    thumb: goodThumb,
    artist: 'Album Artist',
  }, 'album keeps only id/name/thumb/artist');
  assert.deepStrictEqual(
    sanitizeTrackMetadata({ album: { name: 'No Thumb', thumb: 'data:image/png;base64,AAAA' } }).album,
    { id: '', name: 'No Thumb' },
    'unsafe album thumb omitted'
  );
  assert.deepStrictEqual(
    sanitizeTrackMetadata({ album: { id: 'OnlyIdAlbum' } }).album,
    { id: 'OnlyIdAlbum', name: '' }
  );

  assert.strictEqual(sanitizeTrackMetadata({ duration: 180.6 }).duration, 181, 'duration rounded');
  assert.strictEqual(sanitizeTrackMetadata({ duration: 21600 }).duration, 21600);
  assert.strictEqual(sanitizeTrackMetadata({ duration: 1e9 }).duration, 86400, 'duration clamped to 24h');
  for (const bad of [0, -5, NaN, Infinity, '180', null, undefined, {}]) {
    assert.strictEqual(sanitizeTrackMetadata({ duration: bad }).duration, 0, 'invalid duration -> 0: ' + String(bad));
  }
  assert.strictEqual(sanitizeTrackMetadata({ explicit: true }).explicit, true);
  for (const bad of [false, 'true', 1, 0, null, undefined, {}]) {
    assert.strictEqual(sanitizeTrackMetadata({ explicit: bad }).explicit, false, 'explicit must be boolean true: ' + String(bad));
  }
  const fullMeta = sanitizeTrackMetadata({
    title: 'Full Song',
    artist: 'Full Artist',
    artists: [{ name: 'Full Artist', id: 'UC_full', thumb: goodThumb }],
    album: { id: 'ALBUMFULL01', name: 'Full Album', thumb: goodThumb, artist: 'Full Artist' },
    thumb: apiThumb,
    duration: 245,
    explicit: true,
    displayThumb: '/api/cover/zzzz',
    type: 'song',
  });
  assert.deepStrictEqual(fullMeta, {
    title: 'Full Song',
    artist: 'Full Artist',
    artists: [{ name: 'Full Artist', id: 'UC_full', thumb: goodThumb }],
    album: { id: 'ALBUMFULL01', name: 'Full Album', thumb: goodThumb, artist: 'Full Artist' },
    thumb: apiThumb,
    duration: 245,
    explicit: true,
  }, 'only known metadata survives');
  ok('sanitizeTrackMetadata bounds and validates metadata fields');

  // 8c. sanitizeHistory keeps legacy entries legacy and strips hostile metadata.
  const legacyShaped = sanitizeHistory([
    { id: 'OldShape001', title: 'Old Shape', playedAt: '2026-11-01T10:00:00.000Z' },
    {
      id: 'MetaEntry01',
      title: 'T'.repeat(400),
      artist: 'Artist',
      artists: [{ name: 'Artist', id: 'UC_1', thumb: 'javascript:alert(1)' }],
      album: { id: 'ALB00000001', name: 'Album', thumb: 'data:image/png;base64,AAAA' },
      thumb: 'javascript:alert(1)',
      duration: -4,
      explicit: 'yes',
      playedAt: '2026-11-02T10:00:00.000Z',
      listenedSeconds: 30,
    },
    {
      id: 'MetaEntry02',
      title: 'String Album',
      artist: 'Artist',
      album: 'Plain Album',
      thumb: goodThumb,
      duration: 999999,
      explicit: true,
    },
  ]);
  assert.strictEqual(legacyShaped.length, 3);
  for (const key of ['artists', 'album', 'thumb', 'duration', 'explicit']) {
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(legacyShaped[0], key),
      false,
      'legacy entry does not gain invented ' + key
    );
  }
  assert.strictEqual(legacyShaped[0].title, 'Old Shape');
  assert.strictEqual(legacyShaped[1].title.length, 300);
  assert.deepStrictEqual(legacyShaped[1].artists, [{ name: 'Artist', id: 'UC_1' }], 'hostile artist thumb stripped');
  assert.deepStrictEqual(legacyShaped[1].album, { id: 'ALB00000001', name: 'Album' }, 'hostile album thumb stripped');
  assert.strictEqual(legacyShaped[1].thumb, '', 'hostile track thumb emptied, key kept');
  assert.strictEqual(legacyShaped[1].duration, 0);
  assert.strictEqual(legacyShaped[1].explicit, false);
  assert.strictEqual(legacyShaped[1].listenedSeconds, 30);
  assert.deepStrictEqual(legacyShaped[2].album, { id: '', name: 'Plain Album' }, 'string album normalized');
  assert.strictEqual(legacyShaped[2].thumb, goodThumb);
  assert.strictEqual(legacyShaped[2].duration, 86400, 'clamped duration kept in history');
  assert.strictEqual(legacyShaped[2].explicit, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(legacyShaped[2], 'playedAt'), false, 'still undated');
  ok('sanitizeHistory preserves legacy shape and sanitizes metadata');

  // 8d. addHistory persists sanitized metadata to disk.
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const metaStore = legacyFile({ liked: [], playlists: [], stats: { plays: 0, seconds: 0 }, history: [] });
  const addedMeta = metaStore.addHistory({
    id: 'MetaAdd0001',
    title: '  Added Song  ',
    artist: 'Added Artist',
    artists: [
      { name: 'Added Artist', id: 'UC_added', thumb: goodThumb, extra: 'drop' },
      { name: '', id: '' },
    ],
    album: { id: 'ALBADD00001', name: 'Added Album', thumb: apiThumb, artist: 'Added Artist', extra: 'drop' },
    thumb: goodThumb,
    duration: 201.7,
    explicit: true,
    displayThumb: '/api/cover/ignored',
    type: 'song',
  }, { source: 'on_this_pc' });
  assert(addedMeta);
  assert.strictEqual(addedMeta.title, 'Added Song');
  assert.deepStrictEqual(addedMeta.artists, [{ name: 'Added Artist', id: 'UC_added', thumb: goodThumb }]);
  assert.deepStrictEqual(addedMeta.album, { id: 'ALBADD00001', name: 'Added Album', thumb: apiThumb, artist: 'Added Artist' });
  assert.strictEqual(addedMeta.thumb, goodThumb);
  assert.strictEqual(addedMeta.duration, 202);
  assert.strictEqual(addedMeta.explicit, true);
  const hostileAdded = metaStore.addHistory({
    id: 'MetaAdd0002',
    title: 'T'.repeat(500),
    artist: 'B'.repeat(500),
    artists: Array.from({ length: 12 }, (_, i) => ({ name: `Artist ${i}`, id: `id_${i}`, thumb: 'javascript:alert(1)' })),
    album: { id: 'ALBADD00002', name: 'Hostile Album', thumb: 'javascript:alert(1)' },
    thumb: 'data:image/png;base64,' + 'A'.repeat(5000),
    duration: 1e9,
    explicit: 'true',
  }, { source: 'cached_streams' });
  assert(hostileAdded);
  assert.strictEqual(hostileAdded.title.length, 300);
  assert.strictEqual(hostileAdded.artist.length, 300);
  assert.strictEqual(hostileAdded.artists.length, 8);
  assert(hostileAdded.artists.every((a) => !Object.prototype.hasOwnProperty.call(a, 'thumb')));
  assert.deepStrictEqual(hostileAdded.album, { id: 'ALBADD00002', name: 'Hostile Album' });
  assert.strictEqual(hostileAdded.thumb, '');
  assert.strictEqual(hostileAdded.duration, 86400);
  assert.strictEqual(hostileAdded.explicit, false);
  metaStore.flush();
  const metaOnDisk = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
  const diskRaw = JSON.stringify(metaOnDisk);
  assert(diskRaw.includes('ALBADD00001') && diskRaw.includes('UC_added'), 'metadata persisted to library.json');
  assert(!/javascript:|data:image/i.test(diskRaw), 'unsafe URLs never reach disk');
  const diskFirst = metaOnDisk.history.find((e) => e.id === 'MetaAdd0001');
  assert.strictEqual(diskFirst.title, 'Added Song');
  assert.strictEqual(diskFirst.duration, 202);
  assert.strictEqual(diskFirst.explicit, true);
  const metaReloaded = new Store(libraryFile);
  const reloadedMeta = metaReloaded.data.history.find((e) => e.id === 'MetaAdd0001');
  assert.deepStrictEqual(reloadedMeta.album, { id: 'ALBADD00001', name: 'Added Album', thumb: apiThumb, artist: 'Added Artist' });
  assert.deepStrictEqual(reloadedMeta.artists, [{ name: 'Added Artist', id: 'UC_added', thumb: goodThumb }]);
  assert.strictEqual(reloadedMeta.thumb, goodThumb);
  assert.strictEqual(reloadedMeta.duration, 202);
  assert.strictEqual(reloadedMeta.explicit, true);
  ok('addHistory persists sanitized metadata and survives reload');

  // 8e. Backup round-trip preserves metadata; hostile metadata is sanitized.
  const metaBackup = {
    playlists: [],
    liked: [],
    settings: {},
    stats: { plays: 1, seconds: 60 },
    history: [
      {
        id: 'BackupMeta1',
        title: 'Backup Meta Song',
        artist: 'Backup Artist',
        artists: [{ name: 'Backup Artist', id: 'UC_backup', thumb: goodThumb }],
        album: { id: 'ALBBACKUP01', name: 'Backup Album', thumb: goodThumb, artist: 'Backup Artist' },
        thumb: goodThumb,
        duration: 333,
        explicit: true,
        entryId: 'backup_meta_1',
        playedAt: '2026-12-05T12:00:00.000Z',
        source: 'offline_downloads',
        listenedSeconds: 45,
      },
      {
        id: 'BackupOld01',
        title: 'Old Backup Entry',
        playedAt: '2026-10-01T10:00:00.000Z',
      },
      {
        id: 'BackupMeta2',
        title: 'Hostile Backup',
        artists: [{ name: 'Evil', id: 'UC_evil', thumb: 'javascript:alert(1)' }],
        album: { id: 'ALB', name: 'Evil Album', thumb: 'data:image/png;base64,AAAA' },
        thumb: 'javascript:alert(1)',
        duration: 12,
      },
    ],
  };
  const importedMeta = importBackup(metaBackup);
  assert(importedMeta.success);
  const importedHistory = importedMeta.store.data.history;
  assert.strictEqual(importedHistory.length, 3);
  const roundTrip = importedHistory[0];
  assert.deepStrictEqual(
    {
      title: roundTrip.title,
      artist: roundTrip.artist,
      artists: roundTrip.artists,
      album: roundTrip.album,
      thumb: roundTrip.thumb,
      duration: roundTrip.duration,
      explicit: roundTrip.explicit,
      entryId: roundTrip.entryId,
      playedAt: roundTrip.playedAt,
      source: roundTrip.source,
      listenedSeconds: roundTrip.listenedSeconds,
    },
    {
      title: 'Backup Meta Song',
      artist: 'Backup Artist',
      artists: [{ name: 'Backup Artist', id: 'UC_backup', thumb: goodThumb }],
      album: { id: 'ALBBACKUP01', name: 'Backup Album', thumb: goodThumb, artist: 'Backup Artist' },
      thumb: goodThumb,
      duration: 333,
      explicit: true,
      entryId: 'backup_meta_1',
      playedAt: '2026-12-05T12:00:00.000Z',
      source: 'offline_downloads',
      listenedSeconds: 45,
    },
    'backup preserves full metadata'
  );
  for (const key of ['artists', 'album', 'thumb', 'duration', 'explicit']) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(importedHistory[1], key), false, 'old backup entry gains no ' + key);
  }
  assert.strictEqual(importedHistory[2].thumb, '');
  assert.deepStrictEqual(importedHistory[2].artists, [{ name: 'Evil', id: 'UC_evil' }]);
  assert.deepStrictEqual(importedHistory[2].album, { id: 'ALB', name: 'Evil Album' });
  assert.strictEqual(importedHistory[2].duration, 12);
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(importedHistory[2], 'explicit'),
    false,
    'missing explicit key is not invented'
  );
  const rawMetaDisk = fs.readFileSync(libraryFile, 'utf8');
  assert(rawMetaDisk.includes('ALBBACKUP01') && rawMetaDisk.includes('UC_backup'));
  assert(!/javascript:|data:image/i.test(rawMetaDisk), 'hostile backup metadata sanitized before disk');
  ok('backup import/export preserves metadata and strips hostile values');

  // 9. Corrupt library.json on disk falls back to defaults; history types kept safe.
  fs.writeFileSync(libraryFile, '{ not json', 'utf8');
  const fallback = new Store(libraryFile);
  assert.deepStrictEqual(fallback.data.history, []);
  assert.deepStrictEqual(fallback.data.stats, { plays: 0, seconds: 0 });
  ok('corrupt library.json falls back to empty defaults');

  console.log(`listening stats migration probe: all ${passed} checks passed`);
}

try {
  main();
} catch (error) {
  console.error('listening stats migration probe failed:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
} finally {
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}

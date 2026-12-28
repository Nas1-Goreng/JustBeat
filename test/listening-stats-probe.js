'use strict';

// CDP probe for the Settings > Listening stats dashboard redesign:
// 1. Pure model (renderer/js/stats.js): deterministic history with dated,
//    untimed, undated, future, unknown-source and legacy entries across
//    30 days / 6 months / All time and source filters. Covers totals, delta,
//    daily average, best day, streak, timeline quartiles, clock peak/loudest
//    with untimed weight-1 fallback, top lists, month habits, source shares
//    that ignore the source filter, discoveries, notes, legacy counters,
//    history cap, empty states and share summary text.
// 2. Empty-state UI: structure, header tools, range pills, source select,
//    cards, accessible labels, empty wording, footer, back/breadcrumb focus.
// 3. Populated UI (state injection only, no fake server data): overview,
//    chart buttons with tooltips, timeline cells, streak ring, listening
//    clock labels/notes, top tracks/artists, habits, sources, discoveries,
//    range + source filtering, unknown-source availability and fallback,
//    now-playing row.
// 4. Interactions: keyboard focus retention on range pills and source
//    select, Share clipboard summary + toast, stats menu open/Escape/cancel/
//    confirm clear (server cleared, stats kept, focus + source reset, empty
//    states restored, menu item disabled when history is empty).
// 5. Stats dashboard interactivity: row/play-button playback uses real stats
//    queues (top tracks + on repeat) with next/previous, track `...` menu
//    play/play-next, nested artist/album links do not start playback and
//    navigate by id / pool id / search fallback (plus cached legacy lookup),
//    card clicks and keyboard Enter/Space on rows, cards and links.
// 6. Stats artwork: persisted artist art, lazy /api/artist/:id lookup with
//    bounded cache + fallback, legacy fallback to track/album art, proxied
//    imageSrc URLs, fallback ladder advance + broken-URL failure, live async
//    accentFromImage row accents (distinct mocked artwork, fallback, broken,
//    neutral, null, late resolution after leaving the view), offline covers
//    on rows/albums/queues, and lazy /api/track/:id hydration of old entries
//    (in-memory only, attempt cache, failure left clean).
// 7. Renderer state helpers: recordHistory -> updateHistoryListened FIFO,
//    monotonic timing, unique entryId, no track-id dedupe, clearHistory.
// 8. History API: POST validation/compat/source/duplicate entryId; PATCH
//    validation, flooring, monotonic cap; DELETE keeps legacy stats.
// 9. Responsive layout at 1440x900 (two columns) and 1100x720 (one column)
//    with populated cards: no document/#view/card overflow, square Top album
//    covers with object-fit cover, zero console errors.
//
// Requirements: dev app on --remote-debugging-port=9222 with a throwaway
// profile. The probe clears stored history and resets animations/accent to
// defaults; it writes real test entries only in the state/API phases and
// deletes them afterwards.
// Run from desktop-app/: node test/listening-stats-probe.js
// Optional: JB_CDP_PORT pins the CDP port.
const WebSocket = require('ws');
const zlib = require('zlib');

const PORT = Number(process.env.JB_CDP_PORT || 9222);
const sleepNode = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A tiny solid-colour PNG so the interact/artwork phases can mock remote
// artwork without touching the network. Every mock image succeeds with a
// decodable 320x180 bitmap unless its logical URL is marked broken below.
function crc32(buf) {
  const table = crc32.table || (crc32.table = (() => {
    const values = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      values[n] = c;
    }
    return values;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function solidPng(width, height, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function transparentPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + width * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const ART_PNG_B64 = solidPng(320, 180, [64, 128, 200]).toString('base64');
// Distinct saturated mock artwork for the Listening stats accent sampling
// checks: orange (~24 deg) and blue (~217 deg) hues, a neutral grey whose
// sampled accent is neutral, and a fully transparent image that resolves null.
const ACCENT_MOCKS = {
  orange: solidPng(64, 64, [255, 122, 26]).toString('base64'),
  blue: solidPng(64, 64, [47, 128, 255]).toString('base64'),
  neutral: solidPng(64, 64, [128, 128, 128]).toString('base64'),
  null: transparentPng(64, 64).toString('base64'),
};

const SETUP_RESET = `
(async () => {
  const res = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ animations: true, accent: 'dynamic', motionSpeed: 1 }),
  });
  await fetch('/api/history', { method: 'DELETE' });
  return { status: res.status };
})()
`;

// In-page helpers shared by every phase. Bodies use string concatenation
// instead of backticks so they embed cleanly in String.raw.
function makeScript(body, extra = '') {
  return String.raw`
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const s = await import('/js/state.js');
  const views = await import('/js/views.js');
  const stats = await import('/js/stats.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 15000 && !(state.ready || $('#pbPlay'))) await sleep(120);
  await sleep(300);
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const eq = (name, actual, expected) => check(name, same(actual, expected), { actual, expected });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const waitFor = async (fn, timeout = 6000, step = 35) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (fn()) return true;
      } catch {}
      await sleep(step);
    }
    return false;
  };
  const apiJson = async (method, url, body) => {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { status: res.status, data };
  };
  const serverLibrary = async () => (await apiJson('GET', '/api/library')).data || {};
  const rootEl = () => $('#view .settings-index');
  const detailEl = () => $('#view .settings-detail');
  const openRoot = async () => {
    if (!rootEl()) {
      $('[data-action="nav-settings"]')?.click();
      await waitFor(() => Boolean(rootEl()));
      await sleep(280);
    }
  };
  const openPage = async (page) => {
    await openRoot();
    const title = views.SETTINGS_DETAIL_PAGES[page];
    const trigger = $('#view [data-action="settings-open"][data-page="' + page + '"]');
    if (!trigger) throw new Error('no open trigger for ' + page);
    trigger.click();
    await waitFor(() => Boolean(detailEl()) && $('#settingsDetailTitle')?.textContent === title);
    await sleep(280);
  };
  const click = (sel) => {
    const el = typeof sel === 'string' ? $(sel) : sel;
    if (!el) throw new Error('missing click target ' + sel);
    el.click();
    return el;
  };
  const toastMessages = () => $$('#toastRoot .toast .toast-message').map((n) => n.textContent || '');
  const clearToasts = () => {
    const r = $('#toastRoot');
    if (r) r.innerHTML = '';
  };
  const activePills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.classList.contains('active'))
      .map((b) => b.dataset.value || b.dataset.range || '');
  const pressedPills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.dataset.value || b.dataset.range || '');
  const focusInfo = () => {
    const el = document.activeElement;
    return {
      id: el?.id || '',
      action: el?.dataset?.action || '',
      page: el?.dataset?.page || '',
      range: el?.dataset?.range || '',
      menu: el?.dataset?.menu || '',
      tag: el?.tagName || '',
      source: Boolean(el?.matches?.('[data-stats-source]')),
    };
  };
  const text = (sel) => ($(sel)?.textContent || '').trim();
  const texts = (sel) => $$(sel).map((el) => (el.textContent || '').trim());
  ${extra}
  ${body}
  return { results, failures, pass: failures.length === 0 };
})()
`;
}

/* ---------- shared page data ---------- */

const UI_SEED_HELPER = String.raw`
const uiNow = new Date();
const uiAt = (daysAgo, h, m) =>
  new Date(uiNow.getFullYear(), uiNow.getMonth(), uiNow.getDate() - daysAgo, h, m, 0).toISOString();
const uiAlb = (id, name, artist) => ({ id: id, name: name, artist: artist });
const uiTr = (id, title, artist, album, extra) =>
  Object.assign(
    { id: id, title: title, artist: artist, artists: [{ name: artist }], album: album, duration: 180, thumb: '' },
    extra || {}
  );
const uiSeed = () => [
  uiTr('uiTrack0001', 'Alpha Song', 'Recent Artist', uiAlb('ALBUI000001', 'First Album', 'Recent Artist'), {
    entryId: 'ui_entry_01', playedAt: uiAt(0, 10, 15), source: 'on_this_pc', listenedSeconds: 600,
  }),
  uiTr('uiTrack0002', 'Beta Song', 'Second Artist', uiAlb('ALBUI000002', 'Second Album', 'Second Artist'), {
    entryId: 'ui_entry_02', playedAt: uiAt(0, 11, 20), source: 'offline_downloads', listenedSeconds: 300,
  }),
  uiTr('uiTrack0003', 'Gamma Song', 'Recent Artist', uiAlb('ALBUI000001', 'First Album', 'Recent Artist'), {
    entryId: 'ui_entry_03', playedAt: uiAt(40, 9, 5), source: 'cached_streams', listenedSeconds: 900,
  }),
  uiTr('uiTrack0004', 'Delta Song', 'Third Artist', uiAlb('ALBUI000003', 'Third Album', 'Third Artist'), {
    entryId: 'ui_entry_04', playedAt: uiAt(0, 12, 30), source: 'on_this_pc',
  }),
  uiTr('uiTrack0005', 'Legacy Song', 'Legacy Artist', uiAlb('ALBUI000004', 'Fourth Album', 'Legacy Artist'), {
    entryId: 'ui_entry_05',
  }),
];
const uiUnknownEntry = () =>
  uiTr('uiTrack0006', 'Echo Song', 'Fourth Artist', uiAlb('ALBUI000006', 'Fifth Album', 'Fourth Artist'), {
    entryId: 'ui_entry_06', playedAt: uiAt(0, 8, 0), source: 'unknown', listenedSeconds: 60,
  });
const UI_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const UI_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const UI_WEEKDAY_FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const uiTodayLabel = () => UI_MONTHS[uiNow.getMonth()] + ' ' + uiNow.getDate();
const uiWeekdayLabel = (date) => UI_WEEKDAYS[(date.getDay() + 6) % 7];
const uiWeekdayFull = (date) => UI_WEEKDAY_FULL[(date.getDay() + 6) % 7];
const uiAgo = (daysAgo) => new Date(uiNow.getFullYear(), uiNow.getMonth(), uiNow.getDate() - daysAgo);
const fmtCols = (el) => {
  if (!el) return null;
  const value = getComputedStyle(el).gridTemplateColumns;
  if (!value || value === 'none') return 0;
  return value.split(' ').filter(Boolean).length;
};
`;

/* ---------- phase 1: pure model ---------- */

const MODEL_BODY = String.raw`
const nowDate = new Date(2026, 11, 20, 15, 30, 0);
const now = nowDate.getTime();
const at = (daysAgo, h, m) => new Date(2026, 11, 20 - daysAgo, h, m, 0).toISOString();
const alb = (id, name, artist) => ({ id: id, name: name, artist: artist });
const tr = (id, title, artist, album, extra) =>
  Object.assign(
    { id: id, title: title, artist: artist, artists: [{ name: artist }], album: album, duration: 200, thumb: '' },
    extra || {}
  );

// Constants + formatting helpers.
eq('ranges labels', Object.keys(stats.STATS_RANGES).map((k) => stats.STATS_RANGES[k].label), ['30 days', '6 months', 'All time']);
eq('source keys', Array.from(stats.STATS_SOURCE_KEYS), ['on_this_pc', 'offline_downloads', 'cached_streams', 'unknown']);
eq('source labels', stats.STATS_SOURCE_KEYS.map((k) => stats.STATS_SOURCES[k]), ['On this PC', 'Offline downloads', 'Cached streams', 'Unknown source']);
eq('clock hour labels', stats.CLOCK_HOUR_LABELS.map((entry) => entry[1]), ['12a', '6a', '12p', '6p', '11p']);
eq('history limit/max constants', [stats.STATS_HISTORY_LIMIT, stats.STATS_MAX_LISTENED_SECONDS], [5000, 604800]);
eq('formatListeningDuration', [0, 20, 60, 90, 3600, 3660, 7200, 59.6].map((v) => stats.formatListeningDuration(v)), ['0 min', '<1 min', '1 min', '1 min', '1 h', '1 h 1 min', '2 h', '1 min']);
eq('formatCompactDuration', [0, 20, 60, 120, 900, 3570, 5400, 7200, 3540].map((v) => stats.formatCompactDuration(v)), ['0 min', '<1 min', '1 min', '2 min', '15 min', '1 hr', '1.5 hrs', '2 hrs', '59 min']);
eq('formatHoursBig', [
  stats.formatHoursBig(0, false),
  stats.formatHoursBig(0, true),
  stats.formatHoursBig(20, true),
  stats.formatHoursBig(150, true),
  stats.formatHoursBig(3600, true),
  stats.formatHoursBig(5400, true),
  stats.formatHoursBig(36000, true),
  stats.formatHoursBig(45000, true),
], [
  { value: '—', unit: '', suffix: 'hours' },
  { value: '0', unit: 'minutes', suffix: 'minutes' },
  { value: '<1', unit: 'minute', suffix: 'minute' },
  { value: '3', unit: 'minutes', suffix: 'minutes' },
  { value: '1', unit: 'hour', suffix: 'hour' },
  { value: '1.5', unit: 'hours', suffix: 'hours' },
  { value: '10', unit: 'hours', suffix: 'hours' },
  { value: '13', unit: 'hours', suffix: 'hours' },
]);
eq('pluralize', [stats.pluralize(1, 'play'), stats.pluralize(2, 'play'), stats.pluralize(2, 'day', 'days')], ['1 play', '2 plays', '2 days']);
eq('weekdayMon0', [stats.weekdayMon0(new Date(2026, 11, 14)), stats.weekdayMon0(new Date(2026, 11, 20))], [0, 6]);
check('hueFromName bounds', stats.hueFromName('') === 0 && stats.hueFromName('Beta') >= 0 && stats.hueFromName('Beta') < 360 && stats.hueFromName('Beta') === stats.hueFromName('Beta'), [stats.hueFromName('Beta'), stats.hueFromName('Alpha')]);
eq('primaryArtist', [
  stats.primaryArtist({ artist: ' Direct ' }),
  stats.primaryArtist({ artist: '', artists: [{ name: 'Array Artist' }] }),
  stats.primaryArtist({ subtitle: 'Sub Artist' }),
  stats.primaryArtist({}),
], ['Direct', 'Array Artist', 'Sub Artist', 'Unknown artist']);

const legacyStats = { plays: 15, seconds: 8000 };
const dataset = [
  tr('aaaaaaaaaaa', 'Today Song', 'Alpha', alb('ALB00000001', 'Album One', 'Alpha'), { entryId: 'e_01', playedAt: at(0, 14, 10), source: 'on_this_pc', listenedSeconds: 600 }),
  tr('bbbbbbbbbbb', 'Morning Song', 'Beta', alb('ALB00000002', 'Album Two', 'Beta'), { entryId: 'e_02', playedAt: at(0, 9, 0), source: 'offline_downloads', listenedSeconds: 300 }),
  tr('aaaaaaaaaaa', 'Today Song', 'Alpha', alb('ALB00000001', 'Album One', 'Alpha'), { entryId: 'e_03', playedAt: at(1, 20, 0), source: 'on_this_pc', listenedSeconds: 240 }),
  tr('ggggggggggg', 'Untimed Song', 'Beta', alb('ALB00000002', 'Album Two', 'Beta'), { entryId: 'e_04', playedAt: at(1, 12, 0), source: 'on_this_pc' }),
  tr('ccccccccccc', 'Gamma Song', 'Gamma', alb('ALB00000001', 'Album One', 'Alpha'), { entryId: 'e_05', playedAt: at(3, 18, 30), source: 'cached_streams', listenedSeconds: 120 }),
  tr('fffffffffff', 'Fresh Song', 'Epsilon', alb('ALB00000004', 'Album Four', 'Epsilon'), { entryId: 'e_06', playedAt: at(5, 21, 0), source: 'cached_streams', listenedSeconds: 180 }),
  tr('jjjjjjjjjjj', 'Weekend Song', 'Zeta', alb('ALB00000005', 'Album Five', 'Zeta'), { entryId: 'e_07', playedAt: at(6, 10, 0), source: 'on_this_pc', listenedSeconds: 60 }),
  tr('kkkkkkkkkkk', 'Short Song', 'Eta', alb('ALB00000006', 'Album Six', 'Eta'), { entryId: 'e_08', playedAt: at(7, 22, 0), source: 'offline_downloads', listenedSeconds: 30 }),
  tr('lllllllllll', 'Tiny Song', 'Theta', alb('ALB00000007', 'Album Seven', 'Theta'), { entryId: 'e_09', playedAt: at(8, 8, 0), source: 'on_this_pc', listenedSeconds: 15 }),
  tr('mmmmmmmmmmm', 'Workday Song', 'Iota', alb('ALB00000008', 'Album Eight', 'Iota'), { entryId: 'e_10', playedAt: at(12, 11, 0), source: 'on_this_pc', listenedSeconds: 900 }),
  tr('nnnnnnnnnnn', 'Mid Song', 'Delta', alb('ALB00000003', 'Album Three', 'Delta'), { entryId: 'e_11', playedAt: at(70, 19, 0), source: 'on_this_pc', listenedSeconds: 2000 }),
  tr('ooooooooooo', 'Old Song', 'Alpha', alb('ALB00000009', 'Album Nine', 'Alpha'), { entryId: 'e_12', playedAt: at(300, 13, 0), source: 'unknown', listenedSeconds: 3600 }),
  tr('bbbbbbbbbbb', 'Morning Song', 'Beta', alb('ALB00000002', 'Album Two', 'Beta'), { entryId: 'e_13', playedAt: at(20, 17, 0), source: 'offline_downloads', listenedSeconds: 120 }),
  tr('hhhhhhhhhhh', 'Undated Song', 'Legacy', alb('ALB00000010', 'Album Ten', 'Legacy'), { entryId: 'e_14' }),
  tr('iiiiiiiiiii', 'Future Song', 'Future', alb('ALB00000011', 'Album Eleven', 'Future'), { entryId: 'e_15', playedAt: new Date(now + 5 * 86400000).toISOString(), source: 'on_this_pc', listenedSeconds: 100 }),
];

const m30 = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: '30d', source: 'all', now });
eq('30d eyebrow/range/source', [m30.eyebrow, m30.range, m30.rangeLabel, m30.rangeLong, m30.source, m30.sourceLabel], ['Last 30 days · You listened', '30d', '30 days', 'the last 30 days', 'all', 'All sources']);
eq('30d available sources', Array.from(m30.availableSources), ['on_this_pc', 'offline_downloads', 'cached_streams', 'unknown']);
eq('30d counts', [
  m30.counts.rawCount, m30.counts.historyCount, m30.counts.datedEntries, m30.counts.undatedEntries,
  m30.counts.filteredEntries, m30.counts.timedEntries, m30.counts.untimedEntries, m30.counts.artists, m30.counts.newArtists,
], [15, 15, 13, 2, 11, 10, 1, 8, 7]);
eq('30d overview totals', [
  m30.overview.hasTimed, m30.overview.totalSeconds, m30.overview.hoursValue, m30.overview.hoursUnit,
  m30.overview.dailyAverageDays, m30.overview.dailyAverageLabel, m30.overview.plays, m30.overview.playsLabel,
  m30.overview.artists, m30.overview.currentStreak, m30.overview.bestStreak, m30.overview.newArtists,
], [true, 2565, '43', 'minutes', 30, '1 min', 11, '11 plays', 8, 2, 4, 7]);
eq('30d delta', m30.overview.delta, { kind: 'new', direction: 'up', text: 'New vs last period', percent: null });
eq('30d best day', m30.overview.bestDay, { seconds: 900, dateLabel: 'Dec 20', durationLabel: '15 min' });
eq('30d notes order', m30.overview.notes, [
  'Based on 10 of 11 plays with listening time.',
  '2 undated plays in stored history are excluded from dated charts.',
  '1 of 11 plays in this range have no listening time and are excluded from time totals.',
]);
eq('30d legacy note absent', m30.overview.legacyNote, '');
check('30d flags', m30.hasAnyHistory && m30.hasDatedHistory && m30.hasFilteredPlays);

eq('30d chart shape', [m30.chart.grouping, m30.chart.buckets.length, m30.chart.maxSeconds, m30.chart.hasTimed, m30.chart.periodLabel, m30.chart.maxLabel], ['day', 30, 900, true, 'This week', '15 min']);
eq('30d chart ticks', m30.chart.ticks.map((t) => t.label), ['Nov 21', 'Nov 27', 'Dec 3', 'Dec 8', 'Dec 14', 'Dec 20']);
eq('30d chart bucket keys', [m30.chart.buckets[0].key, m30.chart.buckets[29].key, m30.chart.buckets[23].current, m30.chart.buckets[22].current], ['2026-11-21', '2026-12-20', true, false]);
eq('30d chart zero/peak tooltips', [m30.chart.buckets[0].tip, m30.chart.buckets[0].heightPercent, m30.chart.buckets[17].tip, m30.chart.buckets[28].tip, m30.chart.buckets[29].tip, m30.chart.buckets[29].heightPercent], [
  'Nov 21 · 0 min · 0 plays', 0,
  'Dec 8 · 15 min · 1 play',
  'Dec 19 · 4 min · 2 plays (1 untimed)',
  'Dec 20 · 15 min · 2 plays', 100,
]);
check('30d chart aria matches tip', m30.chart.buckets.every((b) => b.ariaLabel === b.tip));

eq('30d timeline shape', [m30.timeline.cells.length, m30.timeline.current, m30.timeline.best, m30.timeline.note, m30.timeline.ringRatio, m30.timeline.maxSeconds], [70, 2, 4, '2 days in a row · your best is 4', 0.5, 900]);
eq('30d timeline first/last/today', [m30.timeline.cells[0].key, m30.timeline.cells[0].dateLabel, m30.timeline.cells[69].key, m30.timeline.cells[69].today, m30.timeline.cells[69].level, m30.timeline.cells[69].tip, m30.timeline.cells.some((c) => c.future)], ['2026-10-12', 'Mon, Oct 12', '2026-12-20', true, 4, 'Sun, Dec 20 · 15 min', false]);
eq('30d timeline levels', [
  m30.timeline.cells.filter((c) => c.level === 1).length,
  m30.timeline.cells.filter((c) => c.level === 2).length,
  m30.timeline.cells.filter((c) => c.level === 4).length,
  m30.timeline.cells.filter((c) => c.level === 0).length,
], [6, 1, 2, 61]);

eq('30d clock shape', [m30.clock.cells.length, m30.clock.hasData, m30.clock.usesFallback, m30.clock.untimedContributors, m30.clock.maxWeight], [168, true, true, 1, 900]);
eq('30d clock peak/loudest', [m30.clock.peakHour, m30.clock.peakWeight, m30.clock.peakLabel, m30.clock.loudestText, m30.clock.headerNote, m30.clock.untimedNote], [
  11, 900, '11 AM', 'Tue & Sun are your loudest days.', 'You listen most around 11 AM.',
  'Includes 1 play without timing data (weighted as one each).',
]);
eq('30d clock loudest pair', m30.clock.loudestDays.map((row) => [row.weekday, row.weight]), [[1, 1080], [6, 930]]);
eq('30d clock cells', [
  m30.clock.cells[6 * 24 + 14].weight, m30.clock.cells[6 * 24 + 14].tip, m30.clock.cells[6 * 24 + 14].level,
  m30.clock.cells[5 * 24 + 12].weight, m30.clock.cells[5 * 24 + 12].untimedPlays, m30.clock.cells[5 * 24 + 12].tip,
  m30.clock.cells[1 * 24 + 11].weight, m30.clock.cells[1 * 24 + 11].tip, m30.clock.cells[0].tip, m30.clock.cells[0].level,
], [
  600, 'Sun · 2 PM · 10 min', 3,
  1, 1, 'Sat · 12 PM · 1 play (untimed)',
  900, 'Tue · 11 AM · 15 min', 'Mon · 12 AM · No listening', 0,
]);
eq('30d clock hour totals', [m30.clock.hourTotals[11], m30.clock.hourTotals[14], m30.clock.hourTotals[5]], [900, 600, 0]);

eq('30d top tracks', m30.topTracks.map((t) => [t.id, t.title, t.artist, t.plays, t.playsLabel, t.barPercent]), [
  ['bbbbbbbbbbb', 'Morning Song', 'Beta', 2, '2 plays', 100],
  ['aaaaaaaaaaa', 'Today Song', 'Alpha', 2, '2 plays', 100],
  ['fffffffffff', 'Fresh Song', 'Epsilon', 1, '1 play', 50],
  ['ccccccccccc', 'Gamma Song', 'Gamma', 1, '1 play', 50],
  ['kkkkkkkkkkk', 'Short Song', 'Eta', 1, '1 play', 50],
]);
eq('30d top artists', m30.topArtists.map((a) => [a.name, a.plays, a.playsLabel, a.initial, a.barPercent]), [
  ['Beta', 3, '3 plays', 'B', 100],
  ['Alpha', 2, '2 plays', 'A', 67],
  ['Epsilon', 1, '1 play', 'E', 33],
  ['Eta', 1, '1 play', 'E', 33],
  ['Gamma', 1, '1 play', 'G', 33],
  ['Iota', 1, '1 play', 'I', 33],
]);
eq('30d month habits ignore range', [
  m30.month.monthLabel, m30.month.totalPlays, m30.month.totalPlaysLabel,
  m30.month.onRepeat.map((t) => [t.title, t.artist, t.plays, t.playsLabel]),
  m30.month.topAlbums.map((a) => [a.name, a.artist, a.plays, a.rank, a.playsLabel]),
], [
  'December 2026', 10, '10 plays total',
  [['Today Song', 'Alpha', 2, '2 plays'], ['Fresh Song', 'Epsilon', 1, '1 play'], ['Gamma Song', 'Gamma', 1, '1 play'], ['Morning Song', 'Beta', 1, '1 play']],
  [['Album One', 'Alpha', 3, 1, '3 plays'], ['Album Two', 'Beta', 2, 2, '2 plays'], ['Album Eight', 'Iota', 1, 3, '1 play']],
]);
eq('30d sources ignore source filter', [m30.sources.total, m30.sources.hasData, m30.sources.items.map((i) => [i.key, i.label, i.plays, i.playsLabel, i.percent, i.widthPercent, i.active])], [11, true, [
  ['on_this_pc', 'On this PC', 6, '6 plays', 55, 54.55, false],
  ['offline_downloads', 'Offline downloads', 3, '3 plays', 27, 27.27, false],
  ['cached_streams', 'Cached streams', 2, '2 plays', 18, 18.18, false],
]]);
eq('30d discoveries', [m30.discoveries.count, m30.discoveries.hasData, m30.discoveries.items.map((d) => [d.name, d.plays, d.playsLabel, d.firstPlayedLabel, d.initial])], [6, true, [
  ['Epsilon', 1, '1 play', 'First played Dec 15', 'E'],
  ['Eta', 1, '1 play', 'First played Dec 13', 'E'],
  ['Gamma', 1, '1 play', 'First played Dec 17', 'G'],
]]);
eq('30d footer', [m30.footer.updatedRelative, m30.footer.updatedLabel, m30.footer.localTimeLabel, m30.footer.updatedAtMs], ['1 h ago', 'Updated 1 h ago', '3:30 PM local time', new Date(at(0, 14, 10)).getTime()]);
eq('30d summary', stats.listeningStatsSummary(m30), 'Just Beat listening summary\nRange: 30 days | Source: All sources\nListening time: 43 minutes (based on 10 of 11 plays)\nPlays: 11\nTop artist: Beta (3 plays)\nTop track: Morning Song (2 plays)');

const m6 = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: '6m', source: 'all', now });
eq('6m eyebrow', m6.eyebrow, 'Last 6 months · You listened');
eq('6m counts', [m6.counts.filteredEntries, m6.counts.timedEntries, m6.counts.untimedEntries, m6.counts.artists, m6.counts.newArtists], [12, 11, 1, 9, 8]);
eq('6m overview', [m6.overview.totalSeconds, m6.overview.hoursValue, m6.overview.hoursUnit, m6.overview.dailyAverageDays, m6.overview.dailyAverageLabel, m6.overview.plays, m6.overview.artists, m6.overview.bestDay.seconds, m6.overview.bestDay.dateLabel, m6.overview.bestDay.durationLabel], [4565, '1.3', 'hours', 182, '<1 min', 12, 9, 2000, 'Oct 11', '33 min']);
eq('6m delta', m6.overview.delta, { kind: 'percent', direction: 'up', text: '27% vs last period', percent: 27 });
eq('6m chart', [m6.chart.grouping, m6.chart.buckets.length, m6.chart.maxSeconds, m6.chart.periodLabel, m6.chart.maxLabel, m6.chart.ticks.map((t) => t.label)], ['week', 26, 2000, 'This week', '33 min', ['Jun 22', 'Jul 27', 'Aug 31', 'Oct 5', 'Nov 9', 'Dec 14']]);
eq('6m chart tips', [m6.chart.buckets[15].tip, m6.chart.buckets[19].tip, m6.chart.buckets[23].tip, m6.chart.buckets[24].tip, m6.chart.buckets[25].tip, m6.chart.buckets[25].current], [
  'Oct 5–11 · 33 min · 1 play',
  'Nov 2–8 · 0 min · 0 plays',
  'Nov 30–Dec 6 · 2 min · 1 play',
  'Dec 7–13 · 15 min · 3 plays',
  'Dec 14–20 · 25 min · 7 plays (1 untimed)',
  true,
]);
eq('6m clock peak', [m6.clock.peakHour, m6.clock.peakWeight, m6.clock.peakLabel, m6.clock.loudestText, m6.clock.headerNote], [19, 2000, '7 PM', 'Sun & Tue are your loudest days.', 'You listen most around 7 PM.']);
eq('6m top tracks', m6.topTracks.map((t) => t.id), ['bbbbbbbbbbb', 'aaaaaaaaaaa', 'fffffffffff', 'ccccccccccc', 'nnnnnnnnnnn']);
eq('6m top artists', m6.topArtists.map((a) => a.name), ['Beta', 'Alpha', 'Delta', 'Epsilon', 'Eta', 'Gamma']);
eq('6m sources', m6.sources.items.map((i) => [i.key, i.plays, i.percent, i.widthPercent]), [['on_this_pc', 7, 58, 58.33], ['offline_downloads', 3, 25, 25], ['cached_streams', 2, 17, 16.67]]);
eq('6m month habits unchanged', [m6.month.totalPlays, m6.month.onRepeat.map((t) => t.title), m6.month.topAlbums.map((a) => a.name)], [10, ['Today Song', 'Fresh Song', 'Gamma Song', 'Morning Song'], ['Album One', 'Album Two', 'Album Eight']]);
eq('6m summary', stats.listeningStatsSummary(m6), 'Just Beat listening summary\nRange: 6 months | Source: All sources\nListening time: 1.3 hours (based on 11 of 12 plays)\nPlays: 12\nTop artist: Beta (3 plays)\nTop track: Morning Song (2 plays)');

const mAll = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: 'all', source: 'all', now });
eq('all eyebrow', mAll.eyebrow, 'All time · You listened');
eq('all counts', [mAll.counts.filteredEntries, mAll.counts.timedEntries, mAll.counts.untimedEntries, mAll.counts.artists, mAll.counts.newArtists], [13, 12, 1, 9, 9]);
eq('all overview', [mAll.overview.totalSeconds, mAll.overview.hoursValue, mAll.overview.hoursUnit, mAll.overview.delta, mAll.overview.dailyAverageDays, mAll.overview.dailyAverageLabel, mAll.overview.plays, mAll.overview.bestDay.seconds, mAll.overview.bestDay.dateLabel, mAll.overview.bestDay.durationLabel], [8165, '2.3', 'hours', null, 301, '<1 min', 13, 3600, 'Feb 23', '1 hr']);
eq('all chart', [mAll.chart.grouping, mAll.chart.buckets.length, mAll.chart.maxSeconds, mAll.chart.periodLabel, mAll.chart.maxLabel], ['month', 11, 3600, 'This month', '1 h']);
eq('all chart ticks', mAll.chart.ticks.map((t) => t.label), ['Feb', 'Apr', 'Jun', 'Aug', 'Oct', 'Dec']);
eq('all chart tips', [mAll.chart.buckets[0].tip, mAll.chart.buckets[8].tip, mAll.chart.buckets[9].tip, mAll.chart.buckets[10].tip, mAll.chart.buckets[10].current], [
  'February 2026 · 1 h · 1 play',
  'October 2026 · 33 min · 1 play',
  'November 2026 · 2 min · 1 play',
  'December 2026 · 40 min · 10 plays (1 untimed)',
  true,
]);
eq('all clock peak', [mAll.clock.peakHour, mAll.clock.peakWeight, mAll.clock.peakLabel, mAll.clock.loudestText, mAll.clock.headerNote], [13, 3600, '1 PM', 'Mon & Sun are your loudest days.', 'You listen most around 1 PM.']);
eq('all top artists', mAll.topArtists.map((a) => [a.name, a.plays, a.barPercent]), [['Alpha', 3, 100], ['Beta', 3, 100], ['Delta', 1, 33], ['Epsilon', 1, 33], ['Eta', 1, 33], ['Gamma', 1, 33]]);
eq('all sources include unknown', mAll.sources.items.map((i) => [i.key, i.label, i.plays, i.playsLabel, i.percent, i.widthPercent, i.active]), [
  ['on_this_pc', 'On this PC', 7, '7 plays', 54, 53.85, false],
  ['offline_downloads', 'Offline downloads', 3, '3 plays', 23, 23.08, false],
  ['cached_streams', 'Cached streams', 2, '2 plays', 15, 15.38, false],
  ['unknown', 'Unknown source', 1, '1 play', 8, 7.69, false],
]);
eq('all summary', stats.listeningStatsSummary(mAll), 'Just Beat listening summary\nRange: All time | Source: All sources\nListening time: 2.3 hours (based on 12 of 13 plays)\nPlays: 13\nTop artist: Alpha (3 plays)\nTop track: Morning Song (2 plays)');

const mOffline = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: '30d', source: 'offline_downloads', now });
eq('offline source label', [mOffline.source, mOffline.sourceLabel], ['offline_downloads', 'Offline downloads']);
eq('offline counts/overview', [mOffline.counts.filteredEntries, mOffline.counts.timedEntries, mOffline.counts.untimedEntries, mOffline.counts.artists, mOffline.counts.newArtists, mOffline.overview.totalSeconds, mOffline.overview.hoursValue, mOffline.overview.hoursUnit, mOffline.overview.dailyAverageLabel, mOffline.overview.bestDay.seconds, mOffline.overview.bestDay.dateLabel, mOffline.overview.currentStreak, mOffline.overview.bestStreak], [3, 3, 0, 2, 2, 450, '8', 'minutes', '<1 min', 300, 'Dec 20', 1, 1]);
eq('offline notes', mOffline.overview.notes, ['2 undated plays in stored history are excluded from dated charts.']);
eq('offline timeline', [mOffline.timeline.current, mOffline.timeline.best, mOffline.timeline.ringRatio, mOffline.timeline.note, mOffline.timeline.cells.filter((c) => c.level > 0).map((c) => [c.key, c.level, c.seconds])], [1, 1, 1, '1 day in a row · your best is 1', [['2026-11-30', 2, 120], ['2026-12-13', 1, 30], ['2026-12-20', 4, 300]]]);
eq('offline clock', [mOffline.clock.usesFallback, mOffline.clock.peakHour, mOffline.clock.peakLabel, mOffline.clock.loudestText, mOffline.clock.headerNote, mOffline.clock.maxWeight], [false, 9, '9 AM', 'Sun & Mon are your loudest days.', 'You listen most around 9 AM.', 300]);
eq('offline top lists', [mOffline.topTracks.map((t) => [t.id, t.plays]), mOffline.topArtists.map((a) => [a.name, a.plays])], [[['bbbbbbbbbbb', 2], ['kkkkkkkkkkk', 1]], [['Beta', 2], ['Eta', 1]]]);
eq('offline month habits filter source', [mOffline.month.totalPlays, mOffline.month.totalPlaysLabel, mOffline.month.onRepeat.map((t) => t.title), mOffline.month.topAlbums.map((a) => a.name)], [2, '2 plays total', ['Morning Song', 'Short Song'], ['Album Six', 'Album Two']]);
eq('offline sources keep all + active flag', [mOffline.sources.total, mOffline.sources.items.map((i) => [i.key, i.plays, i.active])], [11, [['on_this_pc', 6, false], ['offline_downloads', 3, true], ['cached_streams', 2, false]]]);
eq('offline discoveries', [mOffline.discoveries.count, mOffline.discoveries.items.map((d) => d.name)], [1, ['Eta']]);
eq('offline summary', stats.listeningStatsSummary(mOffline), 'Just Beat listening summary\nRange: 30 days | Source: Offline downloads\nListening time: 8 minutes\nPlays: 3\nTop artist: Beta (2 plays)\nTop track: Morning Song (2 plays)');

const mUnknown30 = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: '30d', source: 'unknown', now });
eq('unknown source 30d empty range', [mUnknown30.source, mUnknown30.counts.filteredEntries, mUnknown30.overview.hoursValue, mUnknown30.overview.plays, mUnknown30.overview.delta], ['unknown', 0, '—', 0, { kind: 'none', direction: 'flat', text: 'No timed listening yet', percent: null }]);
eq('unknown source 30d summary', stats.listeningStatsSummary(mUnknown30), 'Just Beat listening summary\nRange: 30 days | Source: Unknown source\nNo dated plays in this range.');
check('unknown source 30d still lists where you play', mUnknown30.sources.items.length === 3);
const mAllOnPc = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: 'all', source: 'on_this_pc', now });
eq('all source filter keeps all-source rows + active', [mAllOnPc.sources.total, mAllOnPc.sources.items.map((i) => [i.key, i.active])], [13, [['on_this_pc', true], ['offline_downloads', false], ['cached_streams', false], ['unknown', false]]]);

const mEmpty = stats.listeningStatsModel({ history: [], stats: { plays: 0, seconds: 0 }, range: '30d', source: 'all', now });
eq('empty available sources (no unknown option)', Array.from(mEmpty.availableSources), ['on_this_pc', 'offline_downloads', 'cached_streams']);
eq('empty overview', [mEmpty.overview.hasTimed, mEmpty.overview.totalSeconds, mEmpty.overview.hoursValue, mEmpty.overview.hoursUnit, mEmpty.overview.dailyAverageLabel, mEmpty.overview.plays, mEmpty.overview.artists, mEmpty.overview.currentStreak, mEmpty.overview.bestStreak, mEmpty.overview.newArtists, mEmpty.overview.bestDay, mEmpty.overview.legacyNote, mEmpty.overview.notes, mEmpty.overview.delta.text], [false, 0, '—', '', '—', 0, 0, 0, 0, 0, null, '', [], 'No timed listening yet']);
eq('empty cards data', [mEmpty.chart.hasTimed, mEmpty.chart.maxLabel, mEmpty.chart.buckets.length, mEmpty.timeline.cells.length, mEmpty.timeline.current, mEmpty.timeline.best, mEmpty.timeline.note, mEmpty.clock.hasData, mEmpty.clock.peakLabel, mEmpty.clock.loudestText, mEmpty.clock.headerNote, mEmpty.topTracks.length, mEmpty.topArtists.length, mEmpty.month.totalPlays, mEmpty.sources.total, mEmpty.sources.hasData, mEmpty.sources.items.length, mEmpty.discoveries.hasData], [false, '', 30, 70, 0, 0, 'No timed listening yet', false, '—', 'No loudest days yet.', 'No listening data in this range yet.', 0, 0, 0, 0, false, 3, false]);
eq('empty footer', [mEmpty.footer.updatedRelative, mEmpty.footer.updatedLabel, mEmpty.footer.localTimeLabel, mEmpty.footer.updatedAtMs], ['', 'No plays recorded yet', '3:30 PM local time', null]);
eq('empty summary', stats.listeningStatsSummary(mEmpty), 'Just Beat listening summary\nRange: 30 days | Source: All sources\nNo dated plays in this range.');

const legacyOnly = [tr('zzzzzzzzzzz', 'Old', 'Old Artist', null)];
const mLegacy = stats.listeningStatsModel({ history: legacyOnly, stats: { plays: 42, seconds: 9999 }, range: 'all', source: 'all', now });
eq('legacy-only honest flags/notes', [mLegacy.hasAnyHistory, mLegacy.hasDatedHistory, mLegacy.hasFilteredPlays, mLegacy.counts.datedEntries, mLegacy.counts.undatedEntries, mLegacy.counts.rawCount, mLegacy.overview.hoursValue, mLegacy.overview.delta, mLegacy.overview.notes, mLegacy.overview.legacyNote], [true, false, false, 0, 1, 1, '—', null, ['1 undated play in stored history is excluded from dated charts.'], 'Earlier all-time counter kept on this PC: 2 h 46 min · 42 plays (not split by date or source).']);
eq('legacy-only cards', [mLegacy.timeline.cells.length, mLegacy.timeline.cells.every((c) => c.level === 0), mLegacy.timeline.note, mLegacy.clock.hasData, mLegacy.clock.headerNote, mLegacy.clock.peakLabel, mLegacy.clock.loudestText, mLegacy.topTracks.length, mLegacy.month.totalPlays, mLegacy.sources.items.map((i) => i.key), mLegacy.discoveries.hasData, mLegacy.footer.updatedLabel], [70, true, 'No timed listening yet', false, 'No listening data in this range yet.', '—', 'No loudest days yet.', 0, 0, ['on_this_pc', 'offline_downloads', 'cached_streams'], false, 'No plays recorded yet']);
eq('legacy summary honest', stats.listeningStatsSummary(mLegacy), 'Just Beat listening summary\nRange: All time | Source: All sources\nNo dated plays in this range.');
check('legacy note only all-time all-source', stats.listeningStatsModel({ history: legacyOnly, stats: { plays: 42, seconds: 9999 }, range: '30d', source: 'all', now }).overview.legacyNote === '' && stats.listeningStatsModel({ history: legacyOnly, stats: { plays: 42, seconds: 9999 }, range: 'all', source: 'offline_downloads', now }).overview.legacyNote === '');
check('legacy note hidden when history already covers counters', mAll.overview.legacyNote === '' && m30.overview.legacyNote === '');

const unknownUndated = stats.listeningStatsModel({ history: [tr('aaaaaaaaaaa', 'X', 'Y', null, { source: 'unknown' })], stats: {}, range: '30d', source: 'all', now });
eq('undated unknown source does not add unknown option', Array.from(unknownUndated.availableSources), ['on_this_pc', 'offline_downloads', 'cached_streams']);

const mUntimed = stats.listeningStatsModel({
  history: [tr('aaaaaaaaaaa', 'Alpha', 'Art', alb('ALB00000020', 'Album U', 'Art'), { entryId: 'untimed_1', playedAt: at(0, 14, 0), source: 'on_this_pc' })],
  stats: {},
  range: '30d',
  source: 'all',
  now,
});
eq('untimed-only overview', [mUntimed.overview.hasTimed, mUntimed.overview.hoursValue, mUntimed.overview.hoursUnit, mUntimed.overview.plays, mUntimed.overview.dailyAverageLabel, mUntimed.overview.bestDay, mUntimed.overview.notes], [false, '—', '', 1, '—', null, ["Listening time wasn't recorded for these plays."]]);
eq('untimed-only clock fallback', [mUntimed.clock.hasData, mUntimed.clock.usesFallback, mUntimed.clock.untimedContributors, mUntimed.clock.maxWeight, mUntimed.clock.peakHour, mUntimed.clock.peakLabel, mUntimed.clock.loudestText, mUntimed.clock.headerNote, mUntimed.clock.untimedNote], [true, true, 1, 1, 14, '2 PM', 'Sunday is your loudest day.', 'You listen most around 2 PM.', 'Includes 1 play without timing data (weighted as one each).']);
eq('untimed-only chart tooltip', [mUntimed.chart.hasTimed, mUntimed.chart.buckets[29].plays, mUntimed.chart.buckets[29].untimed, mUntimed.chart.buckets[29].tip], [false, 1, 1, 'Dec 20 · 0 min · 1 play']);
eq('untimed-only summary', stats.listeningStatsSummary(mUntimed), 'Just Beat listening summary\nRange: 30 days | Source: All sources\nListening time: not recorded yet\nPlays: 1\nTop artist: Art (1 play)\nTop track: Alpha (1 play)');

const oneSong = (id, daysAgo, seconds) =>
  tr(id, 'Song ' + id, 'Artist ' + id, null, {
    entryId: 'st_' + id + '_' + daysAgo,
    playedAt: at(daysAgo, 12, 0),
    source: 'on_this_pc',
    listenedSeconds: seconds,
  });
const streakToday = stats.listeningStatsModel({ history: [oneSong('aaaaaaaaaaa', 0, 60)], stats: {}, range: '30d', source: 'all', now });
eq('streak today', [streakToday.timeline.current, streakToday.timeline.best, streakToday.timeline.note, streakToday.timeline.ringRatio], [1, 1, '1 day in a row · your best is 1', 1]);
const streakYest = stats.listeningStatsModel({ history: [oneSong('aaaaaaaaaaa', 1, 60), oneSong('bbbbbbbbbbb', 2, 60)], stats: {}, range: '30d', source: 'all', now });
eq('streak ending yesterday still active', [streakYest.timeline.current, streakYest.timeline.best, streakYest.timeline.note], [2, 2, '2 days in a row · your best is 2']);
const streakBroken = stats.listeningStatsModel({ history: [oneSong('aaaaaaaaaaa', 4, 60), oneSong('bbbbbbbbbbb', 5, 60)], stats: {}, range: '30d', source: 'all', now });
eq('broken streak', [streakBroken.timeline.current, streakBroken.timeline.best, streakBroken.timeline.note, streakBroken.timeline.ringRatio], [0, 2, 'No active streak · your best is 2', 0]);
const zeroTimed = stats.listeningStatsModel({ history: [oneSong('aaaaaaaaaaa', 0, 0)], stats: {}, range: '30d', source: 'all', now });
eq('zero-second play is timed but no streak', [zeroTimed.overview.hasTimed, zeroTimed.overview.totalSeconds, zeroTimed.overview.hoursValue, zeroTimed.timeline.current, zeroTimed.timeline.best, zeroTimed.timeline.note], [true, 0, '0', 0, 0, 'No timed listening yet']);

const capHistory = [];
for (let i = 0; i < 5000; i += 1) {
  capHistory.push({ id: 'capTrack001', title: 'Cap', artist: 'Cap Artist', entryId: 'cap_' + i, playedAt: at(1, 12, 0), source: 'on_this_pc', listenedSeconds: 1 });
}
const mCap = stats.listeningStatsModel({ history: capHistory, stats: { plays: 5000, seconds: 5000 }, range: '30d', source: 'all', now });
check('cap note appears at 5000 stored plays', mCap.overview.notes.includes('Showing the most recent 5,000 plays stored on this PC.'), mCap.overview.notes);
eq('cap counts', [mCap.counts.historyCount, mCap.overview.plays], [5000, 5000]);

const mIso = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: '30d', source: 'all', now: nowDate.toISOString() });
eq('ISO now input matches numeric now', [mIso.overview.totalSeconds, mIso.overview.plays, mIso.chart.buckets.length], [m30.overview.totalSeconds, m30.overview.plays, m30.chart.buckets.length]);
const mFallback = stats.listeningStatsModel({ history: dataset, stats: legacyStats, range: 'nope', source: 'nope', now });
eq('invalid range/source fallback', [mFallback.range, mFallback.rangeLabel, mFallback.source, mFallback.sourceLabel], ['30d', '30 days', 'all', 'All sources']);
const mNowPlaying = stats.listeningStatsModel({ history: [], stats: {}, now, nowPlaying: { title: ' Live Song ', artist: 'Live Artist' } });
eq('nowPlaying label', mNowPlaying.overview.nowPlaying, { title: 'Live Song', artist: 'Live Artist', label: 'Now playing · Live Song – Live Artist' });
check('nowPlaying empty title ignored', stats.listeningStatsModel({ history: [], stats: {}, now, nowPlaying: { title: '   ' } }).overview.nowPlaying === null);
const mMidnight = stats.listeningStatsModel({ history: [], stats: {}, now: new Date(2026, 11, 20, 0, 5, 0).getTime() });
const mNoon = stats.listeningStatsModel({ history: [], stats: {}, now: new Date(2026, 11, 20, 12, 0, 0).getTime() });
eq('local time formatting', [mMidnight.footer.localTimeLabel, mNoon.footer.localTimeLabel], ['12:05 AM local time', '12:00 PM local time']);

// -- safe accent helpers (pure model assertions) --
// Distinct sampled hues >=30 degrees apart yield accents whose hues differ by >=20 degrees
const c1 = { hex: '#ff5722', rgb: '255, 87, 34' }; // hue ~30
const c2 = { hex: '#42a5f5', rgb: '66, 165, 245' }; // hue ~210 (180 deg apart)
 // Actually, just check the hue values directly
const t1 = stats.safeTrackAccent(c1);
const t2 = stats.safeTrackAccent(c2);
eq('track accent 1 has hex', t1.hex, '#ff5722');
eq('track accent 2 has hex', t2.hex, '#42a5f5');
check('distinct track accent hues >=20 deg when sources >=30 deg apart',
  Math.abs(t1.hue - t2.hue) >= 20, Math.abs(t1.hue - t2.hue));

// null/unusable/low-contrast track accents fall back to default
check('track accent null falls back to default',
  stats.safeTrackAccent(null).hex === '#f2c46d' && stats.safeTrackAccent(null).rgb === '242, 196, 109',
  stats.safeTrackAccent(null).hex + ' / ' + stats.safeTrackAccent(null).rgb);

check('track accent neutral falls back to default',
  stats.safeTrackAccent({ hex: '#f0f0f0', rgb: '240, 240, 240' }).hex === '#f2c46d',
  stats.safeTrackAccent({ hex: '#f0f0f0', rgb: '240, 240, 240' }).hex);

// track accent deterministic (same input twice deep-equals)
const t1a = stats.safeTrackAccent(c1);
const t1b = stats.safeTrackAccent(c1);
check('track accent deterministic', t1a.hex === t1b.hex && t1a.rgb === t1b.rgb, t1a.hex + ' / ' + t1a.rgb + ' === ' + t1b.hex + ' / ' + t1b.rgb);

// safeArtistAccent falls back to name-hash hue for null/unusable
const a1 = stats.safeArtistAccent(null, 'Test Artist');
check('artist accent null has hue', typeof a1.hue === 'number');
check('artist accent null hex is not empty', a1.hex !== '');
check('artist accent null hex is not null', a1.hex !== null);

const a2 = stats.safeArtistAccent({ hex: '#f0f0f0', rgb: '240, 240, 240' }, 'Test Artist');
check('artist accent neutral falls back to hue', typeof a2.hue === 'number');

// safeArtistAccent deterministic (same input twice deep-equals)
const a1a = stats.safeArtistAccent(c1, 'Artist Name');
const a1b = stats.safeArtistAccent(c1, 'Artist Name');
check('artist accent deterministic', a1a.hue === a1b.hue && a1a.hex === a1b.hex);

// fallback never yields empty or blank colour
check('track accent not empty', stats.safeTrackAccent(null).hex !== '' && stats.safeTrackAccent(null).hex !== null);
check('artist accent not empty', stats.safeArtistAccent(null, 'Test Artist').hex !== '' && stats.safeArtistAccent(null, 'Test Artist').hex !== null);

// both helpers meet >=3:1 contrast against stats-card surface #161518 = RGB 22,21,24
const BG_R = 22, BG_G = 21, BG_B = 24;
const tNull = stats.safeTrackAccent(null);
const aNull = stats.safeArtistAccent(null, 'Contrast Test');
check('track default accent >=3:1 contrast', stats.contrastRatio(...tNull.rgb.split(',').map(Number), BG_R, BG_G, BG_B) >= 3, '>=3:1');
check('artist default accent >=3:1 contrast', stats.contrastRatio(...aNull.rgb.split(',').map(Number), BG_R, BG_G, BG_B) >= 3, '>=3:1');

// distinct source hues >=30 apart yield distinct row hues >=20 apart
const s1 = { hex: '#ff5722', rgb: '255, 87, 34' }; // hue ~30
const s2 = { hex: '#42a5f5', rgb: '66, 165, 245' }; // hue ~210 (180 deg apart)
const sa1 = stats.safeArtistAccent(s1, 'Artist One');
const sa2 = stats.safeArtistAccent(s2, 'Artist Two');
check('artist distinct hues >=20 deg when sources >=30 deg apart',
  Math.abs(sa1.hue - sa2.hue) >= 20, Math.abs(sa1.hue - sa2.hue));

results.model = { checks: 'model assertions executed', m30Total: m30.overview.totalSeconds, mAllTotal: mAll.overview.totalSeconds };
// -- Task 1.1 amended contract assertions (pure model) --
{
  const acC1 = { hex: '#ff5722', rgb: '255, 87, 34' };
  const acC2 = { hex: '#42a5f5', rgb: '66, 165, 245' };
  const acT1 = stats.safeTrackAccent(acC1);
  const acT2 = stats.safeTrackAccent(acC2);
  const acSA1 = stats.safeArtistAccent(acC1, 'Artist One');
  const acSA2 = stats.safeArtistAccent(acC2, 'Artist Two');
  const AC_BG_R = 22, AC_BG_G = 21, AC_BG_B = 24;

  const hueOfHex = (hex) => {
    const v = hex.replace('#', '');
    const r = parseInt(v.slice(0, 2), 16) / 255, g = parseInt(v.slice(2, 4), 16) / 255, b = parseInt(v.slice(4, 6), 16) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (!d) return 0;
    let h;
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return ((h * 60) % 360 + 360) % 360;
  };
  const circDist = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
  const crOf = (a) => stats.contrastRatio(...a.rgb.split(',').map(Number), AC_BG_R, AC_BG_G, AC_BG_B);
  const shapeOk = (a) => /^#[0-9a-f]{6}$/.test(a.hex) && a.rgb.split(',').map(Number).every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && Number.isInteger(a.hue) && a.hue >= 0 && a.hue <= 359;

  const lowT1 = stats.safeTrackAccent({ hex: '#2b2b6e', rgb: '43, 43, 110' });
  const lowT2 = stats.safeTrackAccent({ hex: '#6e2b2b', rgb: '110, 43, 43' });
  check('track low-contrast chromatic adjusted not defaulted', lowT1.hex !== '#f2c46d' && lowT2.hex !== '#f2c46d', lowT1.hex + ' / ' + lowT2.hex);
  check('track low-contrast chromatic contrast >=3', crOf(lowT1) >= 3 && crOf(lowT2) >= 3, crOf(lowT1).toFixed(2) + ' / ' + crOf(lowT2).toFixed(2));
  check('track low-contrast hue preserved within 5 deg', circDist(lowT1.hue, 240) <= 5 && circDist(lowT2.hue, 0) <= 5, lowT1.hue + ' / ' + lowT2.hue);
  check('track low-contrast pair hues >=20 deg apart', circDist(lowT1.hue, lowT2.hue) >= 20, circDist(lowT1.hue, lowT2.hue));

  const paleT = stats.safeTrackAccent({ hex: '#fffafa', rgb: '255, 250, 250' });
  check('track pale chromatic adjusted not defaulted', paleT.hex !== '#f2c46d' && crOf(paleT) >= 3, paleT.hex);

  const aHue227 = stats.safeArtistAccent(null, 'Artist Two');
  check('artist null hue equals hueFromName(Artist Two) === 227', aHue227.hue === stats.hueFromName('Artist Two') && aHue227.hue === 227, aHue227.hue);
  const aLowT = stats.safeArtistAccent({ hex: '#2b2b6e', rgb: '43, 43, 110' }, 'Artist Two');
  check('artist low-contrast chromatic preserves source hue ~240 not name hash', circDist(aLowT.hue, 240) <= 5 && aLowT.hue !== 227 && crOf(aLowT) >= 3, aLowT.hue + ' / contrast ' + crOf(aLowT).toFixed(2));

  const acSamples = [stats.safeTrackAccent(null), acT1, acT2, lowT1, lowT2, paleT, stats.safeArtistAccent(null, 'Artist Two'), acSA1, acSA2, aLowT];
  check('all helper results have valid {hex, rgb, hue} shape', acSamples.every(shapeOk), acSamples.filter((s) => !shapeOk(s)));
  check('all helper results meet >=3:1 contrast', acSamples.every((s) => crOf(s) >= 3), acSamples.map((s) => crOf(s).toFixed(2)));
  check('track source hue preserved on direct colour', circDist(acT1.hue, hueOfHex('#ff5722')) <= 5 && circDist(acT2.hue, hueOfHex('#42a5f5')) <= 5, acT1.hue + ' / ' + acT2.hue);
  check('artist source hue preserved on direct colour', circDist(acSA1.hue, hueOfHex('#ff5722')) <= 5 && circDist(acSA2.hue, hueOfHex('#42a5f5')) <= 5, acSA1.hue + ' / ' + acSA2.hue);
}
`;

/* ---------- phase 2: empty UI structure, focus and navigation ---------- */

const UI_EMPTY_BODY = String.raw`
await openPage('stats');
check('empty h1 focus on open', focusInfo().id === 'settingsDetailTitle', focusInfo());
eq('title', text('#settingsDetailTitle'), 'Listening stats');
eq('breadcrumb', ($('.settings-breadcrumb')?.innerText || '').replace(/\n/g, ' ').trim(), 'Settings / Listening stats');
check('back button present', Boolean($('#view .settings-back-btn')));
check('no SAMPLE text', !/\bSAMPLE\b/.test($('#view').innerText));

const head = $('#view .stats-overview-head');
check('overview head label + tools wrapper', Boolean(head) && $('.settings-group-label', head)?.textContent.trim() === 'Overview' && Boolean($('.stats-tools', head)));
check('tools are not inside detail head', !$('#view .settings-detail-head .stats-tools'));
eq('section labels', texts('#view .settings-group-label'), ['Overview', 'Rhythm · when you listen', 'Top listening · All sources', 'Habits · this month', 'Sources & discoveries']);
eq('nine cards', $$('#view .settings-card').length, 9);
for (const cls of ['stats-overview-card', 'stats-timeline-card', 'stats-clock-card', 'stats-top-tracks-card', 'stats-top-artists-card', 'stats-repeat-card', 'stats-albums-card', 'stats-where-card', 'stats-discoveries-card']) {
  check('card present ' + cls, $$('#view .' + cls).length === 1);
}

const pills = $$('#view [data-action="stats-range"]');
eq('range pills', pills.map((b) => [b.dataset.range, b.textContent.trim(), b.getAttribute('aria-pressed'), b.classList.contains('active')]), [
  ['30d', '30 days', 'true', true],
  ['6m', '6 months', 'false', false],
  ['all', 'All time', 'false', false],
]);
eq('default range active', activePills('stats-range'), ['30d']);
const select = $('#view [data-stats-source]');
eq('default source options', $$('option', select).map((o) => [o.value, o.textContent.trim()]), [
  ['all', 'All sources'],
  ['on_this_pc', 'On this PC'],
  ['offline_downloads', 'Offline downloads'],
  ['cached_streams', 'Cached streams'],
]);
eq('default source value/aria', [select?.value, select?.getAttribute('aria-label')], ['all', 'Source']);
const shareBtn = $('#view [data-action="stats-share"]');
eq('share button label', (shareBtn?.textContent || '').trim(), 'Share');
const menuBtn = $('#view [data-action="stats-menu-toggle"]');
eq('menu button attrs', [menuBtn?.tagName, menuBtn?.getAttribute('aria-haspopup'), menuBtn?.getAttribute('aria-expanded'), menuBtn?.getAttribute('aria-label'), menuBtn?.getAttribute('title')], ['BUTTON', 'menu', 'false', 'More listening stats actions', 'More actions']);

// Empty overview.
eq('empty overview number', [text('.stats-overview-number'), Boolean($('.stats-overview-unit'))], ['—', false]);
eq('empty overview tiles', $$('.stats-overview-tile').map((t) => [(t.querySelector('strong')?.textContent || '').trim(), (t.querySelector('span')?.textContent || '').trim()]), [['0', 'Plays'], ['0', 'Artists'], ['0', 'Day streak'], ['0', 'New artists']]);
eq('empty best day', text('.stats-best-day'), 'Best day · —');
eq('empty delta pill', [text('.stats-delta-pill'), $('.stats-delta-pill')?.classList.contains('none')], ['No timed listening yet', true]);
eq('empty daily average', text('.stats-overview-avg'), 'Daily average · —');
check('empty overview chart message', ($('.stats-overview-side .stats-empty')?.textContent || '').includes('No timed listening in this range yet.'));
check('empty chart has no bars', $$('.stats-bar-col').length === 0);

// Timeline + streak ring always render.
const grid = $('#view .stats-timeline-grid');
eq('timeline a11y roles', [grid?.getAttribute('role'), grid?.getAttribute('aria-label')], ['group', 'Daily listening over the last 10 weeks']);
const tlCells = $$('#view .stats-timeline-cell');
eq('timeline 70 empty cells', [tlCells.length, tlCells.filter((c) => c.classList.contains('level-0')).length, tlCells.filter((c) => c.classList.contains('is-today')).length, tlCells.filter((c) => c.getAttribute('role') === 'img').length, tlCells.every((c) => Boolean(c.getAttribute('aria-label')) && Boolean(c.getAttribute('title')))], [70, 70, 1, 70, true]);
eq('timeline weekday initials', texts('.stats-timeline-day'), ['M', 'T', 'W', 'T', 'F', 'S', 'S']);
eq('empty streak ring', [$$('.stats-streak-ring circle').length, text('.stats-streak-value'), text('.stats-streak-unit'), text('.stats-streak-best'), text('.stats-streak-footer'), text('.stats-timeline-note')], [2, '0', 'days', 'Best: 0 days', 'Current 0 · Best 0', 'No timed listening yet']);
check('streak ring has aria label', /Current streak 0 days\. Best 0 days\./.test($('.stats-streak-ring')?.getAttribute('aria-label') || ''));

// Empty clock.
check('empty clock message', ($('.stats-clock-card .stats-empty')?.textContent || '').includes('No listening data in this range yet.'), text('.stats-clock-card .stats-empty'));
eq('empty clock cells/meta', [$$('.stats-clock-cell').length, text('.stats-clock-meta'), text('.stats-peak-box strong'), text('.stats-loudest-label'), text('.stats-loudest p'), Boolean($('.stats-clock-note'))], [0, 'No listening data in this range yet.', '—', 'Loudest days', 'No loudest days yet.', false]);

// Empty lists.
eq('empty top tracks', [$$('.stats-top-tracks-card .stats-track-item').length, text('.stats-top-tracks-card .stats-empty')], [0, 'No dated plays in this range yet.']);
eq('empty top artists', [$$('.stats-top-artists-card .stats-artist-item').length, text('.stats-top-artists-card .stats-empty')], [0, 'No dated plays in this range yet.']);
eq('empty habits', [$$('.stats-repeat-item').length, text('.stats-repeat-card .stats-empty'), $$('.stats-album-card').length, text('.stats-albums-card .stats-empty'), text('.stats-repeat-card .stats-card-meta')], [0, 'No plays recorded this month yet.', 0, 'No albums played this month yet.', '0 plays total']);
eq('empty sources', [$$('.stats-source-row').length, text('.stats-where-card .stats-empty'), $$('.stats-source-seg').length], [0, 'No dated plays in this range yet.', 0]);
eq('empty discoveries', [$$('.stats-discovery-item').length, text('.stats-discoveries-card .stats-empty')], [0, 'No new artists discovered this month yet.']);
eq('empty sources text areas', texts('.stats-card-head h2'), ['Timeline', 'Listening clock', 'Top tracks', 'Top artists', 'On repeat', 'Top albums', 'Where you play', 'Discoveries']);

// Footer privacy + local time (no fabricated numbers).
const footerLeft = ($('.stats-footer-left')?.textContent || '').trim();
const footerRight = $('.stats-footer-right');
check('footer privacy note', footerLeft.includes('Listening stats are stored on this PC and never uploaded.'), footerLeft);
eq('footer empty meta', [($$('.stats-footer-right > span')[0]?.textContent || '').trim(), ($$('.stats-footer-right > span')[1]?.textContent || '').trim(), Boolean($('.stats-footer-sep'))], ['No plays recorded yet', /^\d{1,2}:\d{2} (AM|PM) local time$/.test(($$('.stats-footer-right > span')[1]?.textContent || '').trim()) ? ($$('.stats-footer-right > span')[1]?.textContent || '').trim() : 'bad', true]);
check('footer right present', Boolean(footerRight));

// All buttons labelled, no dead links.
const deadButtons = $$('#view button').filter((b) => {
  const label = (b.textContent || '').trim() || b.getAttribute('aria-label') || b.getAttribute('title') || '';
  return !label || b.hasAttribute('disabled');
});
check('no empty/disabled buttons on empty stats', deadButtons.length === 0, deadButtons.slice(0, 3).map((b) => b.outerHTML.slice(0, 100)));
check('no dead links on stats', $$('#view a').filter((a) => !a.getAttribute('href') || a.getAttribute('href') === '#').length === 0);

// Focus restoration: back button and breadcrumb return to the stats card.
click('#view .settings-back-btn');
await waitFor(() => Boolean(rootEl()) && state.route.name === 'settings' && !state.route.params?.page);
await sleep(260);
check('back returns to settings root', Boolean(rootEl()) && !detailEl());
check('back restores focus to stats launch card', focusInfo().page === 'stats', focusInfo());
click('#view [data-action="settings-open"][data-page="stats"]');
await waitFor(() => Boolean(detailEl()) && $('#settingsDetailTitle')?.textContent === 'Listening stats');
await sleep(260);
check('reopen lands h1 focus', focusInfo().id === 'settingsDetailTitle', focusInfo());
click('#view .settings-crumb-link');
await waitFor(() => Boolean(rootEl()) && !detailEl());
await sleep(260);
check('breadcrumb returns to root restoring stats card focus', focusInfo().page === 'stats', focusInfo());
results.empty = { cards: 9, timelineCells: 70, footer: footerLeft };
`;

/* ---------- phase 3: populated rendering, ranges, sources, now playing ---------- */

const UI_RICH_BODY = String.raw`
${UI_SEED_HELPER}
const origStats = state.stats;
await openRoot();
state.library.history = uiSeed();
state.stats = { plays: 4, seconds: 1800 };
await openPage('stats');
const todayLabel = uiTodayLabel();
// Day buckets inside the current calendar week share the accent highlight.
const expectedCurrentBars = ((uiNow.getDay() + 6) % 7) + 1;
const todayTimelineTip = uiWeekdayLabel(uiNow) + ', ' + todayLabel + ' · 15 min';
eq('rich default 30d active', activePills('stats-range'), ['30d']);
eq('rich eyebrow', text('.stats-overview-eyebrow'), 'Last 30 days · You listened');

// Overview 30d.
eq('rich 30d number/unit', [text('.stats-overview-number'), text('.stats-overview-unit')], ['15', 'minutes']);
eq('rich 30d delta', [text('.stats-delta-pill'), $('.stats-delta-pill')?.classList.contains('percent'), $('.stats-delta-pill')?.classList.contains('flat')], ['0% vs last period', false, true]);
eq('rich 30d avg', text('.stats-overview-avg'), 'Daily average · <1 min');
eq('rich 30d tiles', $$('.stats-overview-tile').map((t) => [(t.querySelector('strong')?.textContent || '').trim(), (t.querySelector('span')?.textContent || '').trim()]), [['3', 'Plays'], ['3', 'Artists'], ['1', 'Day streak'], ['2', 'New artists']]);
eq('rich 30d best day', text('.stats-best-day'), 'Best day · 15 min · ' + todayLabel);
eq('rich 30d notes', $$('.stats-overview-note').map((p) => p.textContent.trim()), [
  'Based on 2 of 3 plays with listening time.',
  '1 undated play in stored history is excluded from dated charts.',
  '1 of 3 plays in this range have no listening time and are excluded from time totals.',
]);
check('rich 30d no legacy note', $$('.stats-overview-note.legacy').length === 0);

// Chart buttons + tooltips.
const bars = $$('#view .stats-bar-col');
eq('rich 30d 30 bar buttons', bars.length, 30);
check('rich bars are native buttons with tooltips', bars.every((b) => b.tagName === 'BUTTON' && b.type === 'button' && Boolean(b.dataset.tip) && b.title === b.dataset.tip && b.getAttribute('aria-label') === b.dataset.tip && /^\d+%$/.test(b.style.getPropertyValue('--h'))));
eq('rich 30d bar states', [bars[0].classList.contains('is-zero'), bars[0].style.getPropertyValue('--h'), bars[29].classList.contains('is-current'), bars[29].style.getPropertyValue('--h'), $$('#view .stats-bar-col.is-current').length, bars[29].dataset.tip], [true, '0%', true, '100%', expectedCurrentBars, todayLabel + ' · 15 min · 3 plays (1 untimed)']);
eq('rich 30d chart chrome', [text('.stats-chart-max'), $('.stats-chart-bars')?.style.getPropertyValue('--cols'), $$('.stats-chart-axis span').length, $$('.stats-chart-axis span').filter((s) => s.textContent.trim()).length, texts('.stats-chart-legend span').join('|')], ['15 min', '30', 30, 6, 'Earlier|This week']);

// Timeline + ring.
const richTl = $$('#view .stats-timeline-cell');
const richFutureCells = 6 - ((uiNow.getDay() + 6) % 7);
eq('rich timeline levels', [richTl.length, $$('#view .stats-timeline-cell.level-4').length, $$('#view .stats-timeline-cell.level-0').length, $$('#view .stats-timeline-cell.is-today').length, $$('#view .stats-timeline-cell.is-future').length], [70, 2, 68, 1, richFutureCells]);
eq('rich timeline today tooltip', [$('#view .stats-timeline-cell.is-today')?.getAttribute('title'), $('#view .stats-timeline-cell.is-today')?.getAttribute('aria-label')], [todayTimelineTip, todayTimelineTip]);
eq('rich streak', [text('.stats-streak-value'), text('.stats-streak-unit'), text('.stats-streak-best'), text('.stats-streak-footer'), text('.stats-timeline-note'), $('.stats-streak-fill')?.getAttribute('stroke-dashoffset')], ['1', 'day', 'Best: 1 day', 'Current 1 · Best 1', '1 day in a row · your best is 1', '0.00']);
check('rich streak ring aria', /Current streak 1 day\. Best 1 day\./.test($('.stats-streak-ring')?.getAttribute('aria-label') || ''));

// Listening clock.
const clockCells = $$('#view .stats-clock-cell');
eq('rich clock cells', [clockCells.length, $$('#view .stats-clock-cell.has-data').length, $$('#view .stats-clock-cell.level-4').length, $$('#view .stats-clock-cell.level-3').length, $$('#view .stats-clock-cell.level-2').length, $$('#view .stats-clock-cell.level-1').length], [168, 3, 1, 0, 1, 1]);
eq('rich clock day/hour labels', [texts('.stats-clock-day').join(','), texts('.stats-clock-hour').filter(Boolean).join(','), $$('.stats-clock-hour').length], ['Mon,Tue,Wed,Thu,Fri,Sat,Sun', '12a,6a,12p,6p,11p', 24]);
const todayClockIndex = ((uiNow.getDay() + 6) % 7) * 24 + 10;
check('rich clock today 10am cell', clockCells[todayClockIndex]?.classList.contains('has-data') && /10 AM/.test(clockCells[todayClockIndex]?.getAttribute('aria-label') || '') && /10 min/.test(clockCells[todayClockIndex]?.getAttribute('title') || ''), clockCells[todayClockIndex]?.getAttribute('title'));
eq('rich clock meta/peak/loudest/note', [text('.stats-clock-meta'), text('.stats-peak-box strong'), text('.stats-loudest p'), text('.stats-clock-note')], ['You listen most around 10 AM.', '10 AM', uiWeekdayFull(uiNow) + ' is your loudest day.', 'Includes 1 play without timing data (weighted as one each).']);
check('rich clock a11y roles', $('.stats-clock-grid')?.getAttribute('role') === 'group' && clockCells.every((c) => c.getAttribute('role') === 'img' && Boolean(c.getAttribute('aria-label'))));

// Top listening.
eq('rich 30d top label', texts('#view .settings-group-label')[2], 'Top listening · All sources');
const trackRows = () => $$('#view .stats-top-tracks-card .stats-track-item').map((row) => [(row.querySelector('.stats-track-title')?.textContent || '').trim(), (row.querySelector('.stats-track-plays')?.textContent || '').trim(), row.querySelector('.stats-track-bar i')?.style.width || '']);
const artistRows = () => $$('#view .stats-top-artists-card .stats-artist-item').map((row) => [(row.querySelector('.stats-artist-name')?.textContent || '').trim(), (row.querySelector('.stats-track-plays')?.textContent || '').trim(), row.querySelector('.stats-artist-bar i')?.style.width || '', (row.querySelector('.stats-avatar')?.textContent || '').trim()]);
eq('rich 30d top tracks', trackRows(), [['Alpha Song', '1 play', '100%'], ['Beta Song', '1 play', '100%'], ['Delta Song', '1 play', '100%']]);
eq('rich 30d top artists', artistRows(), [['Recent Artist', '1 play', '100%', 'R'], ['Second Artist', '1 play', '100%', 'S'], ['Third Artist', '1 play', '100%', 'T']]);

// Habits, sources, discoveries, footer.
eq('rich 30d habits', [
  $$('.stats-repeat-item').map((r) => (r.querySelector('.stats-track-title')?.textContent || '').trim()),
  $$('.stats-album-card').map((c) => [(c.querySelector('.stats-album-name')?.textContent || '').trim(), (c.querySelector('.stats-album-artist')?.textContent || '').trim(), (c.querySelector('.stats-album-plays')?.textContent || '').trim(), (c.querySelector('.stats-album-rank')?.textContent || '').trim()]),
  text('.stats-repeat-card .stats-card-meta'),
], [['Alpha Song', 'Beta Song', 'Delta Song'], [['First Album', 'Recent Artist', '1 play', '1'], ['Second Album', 'Second Artist', '1 play', '2'], ['Third Album', 'Third Artist', '1 play', '3']], '3 plays total']);
eq('rich 30d sources', $$('.stats-source-row').map((r) => [r.dataset.source, (r.querySelector('.stats-source-label')?.textContent || '').trim(), (r.querySelector('.stats-source-percent')?.textContent || '').trim(), (r.querySelector('.stats-source-plays')?.textContent || '').trim(), r.classList.contains('active'), r.querySelector('.stats-source-mini i')?.style.width || '']), [
  ['on_this_pc', 'On this PC', '67%', '2 plays', false, '66.67%'],
  ['offline_downloads', 'Offline downloads', '33%', '1 play', false, '33.33%'],
  ['cached_streams', 'Cached streams', '0%', '0 plays', false, '0%'],
]);
eq('rich 30d source stack', $$('.stats-source-seg').map((seg) => [seg.className.match(/src-\w+/)?.[0], seg.style.width]), [['src-on_this_pc', '66.67%'], ['src-offline_downloads', '33.33%']]);
eq('rich 30d discoveries', [text('.stats-discoveries-number'), text('.stats-discoveries-caption'), $$('.stats-discovery-item').map((d) => [(d.querySelector('.stats-discovery-name')?.textContent || '').trim(), (d.querySelector('.stats-discovery-date')?.textContent || '').trim(), (d.querySelector('.stats-discovery-plays')?.textContent || '').trim()])], ['2', 'new artists discovered this month', [['Second Artist', 'First played ' + todayLabel, '1 play'], ['Third Artist', 'First played ' + todayLabel, '1 play']]]);
const footerSpans = texts('.stats-footer-right > span');
check('rich footer', $('.stats-footer-left')?.textContent.includes('Listening stats are stored on this PC and never uploaded.') && /^Updated (just now|\d+ min ago|\d+ h ago|\d+ days ago)$/.test(footerSpans[0] || '') && /^\d{1,2}:\d{2} (AM|PM) local time$/.test(footerSpans[1] || ''), footerSpans);
check('rich no SAMPLE text', !/\bSAMPLE\b/.test($('#view').innerText));

// 6 months.
click('#view [data-action="stats-range"][data-range="6m"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'Last 6 months · You listened');
await sleep(220);
eq('rich 6m focus retained', [focusInfo().range, activePills('stats-range'), pressedPills('stats-range')], ['6m', ['6m'], ['6m']]);
eq('rich 6m overview', [text('.stats-overview-eyebrow'), text('.stats-overview-number'), text('.stats-overview-unit'), text('.stats-delta-pill'), $('.stats-delta-pill')?.classList.contains('new'), text('.stats-overview-avg')], ['Last 6 months · You listened', '30', 'minutes', 'New vs last period', true, 'Daily average · <1 min']);
eq('rich 6m tiles', $$('.stats-overview-tile strong').map((n) => n.textContent.trim()), ['4', '3', '1', '3']);
eq('rich 6m chart', [$$('#view .stats-bar-col').length, $$('#view .stats-bar-col:not(.is-zero)').length, text('.stats-chart-max'), $('.stats-chart-bars')?.style.getPropertyValue('--cols'), $$('#view .stats-bar-col.is-current').length], [26, 2, '15 min', '26', 1]);
eq('rich 6m top tracks', trackRows(), [['Alpha Song', '1 play', '100%'], ['Beta Song', '1 play', '100%'], ['Delta Song', '1 play', '100%'], ['Gamma Song', '1 play', '100%']]);
eq('rich 6m top artists', artistRows(), [['Recent Artist', '2 plays', '100%', 'R'], ['Second Artist', '1 play', '50%', 'S'], ['Third Artist', '1 play', '50%', 'T']]);
eq('rich 6m sources', $$('.stats-source-row').map((r) => [(r.querySelector('.stats-source-label')?.textContent || '').trim(), (r.querySelector('.stats-source-percent')?.textContent || '').trim(), (r.querySelector('.stats-source-plays')?.textContent || '').trim()]), [['On this PC', '50%', '2 plays'], ['Offline downloads', '25%', '1 play'], ['Cached streams', '25%', '1 play']]);
eq('rich 6m month habits still this month', [text('.stats-repeat-card .stats-card-meta'), $$('.stats-repeat-item').length, $$('.stats-album-card').length], ['3 plays total', 3, 3]);

// All time.
click('#view [data-action="stats-range"][data-range="all"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'All time · You listened');
await sleep(220);
eq('rich all focus retained', [focusInfo().range, activePills('stats-range')], ['all', ['all']]);
eq('rich all overview', [text('.stats-overview-number'), text('.stats-overview-unit'), Boolean($('.stats-delta-pill')), text('.stats-overview-avg')], ['30', 'minutes', false, 'Daily average · <1 min']);
eq('rich all tiles', $$('.stats-overview-tile strong').map((n) => n.textContent.trim()), ['4', '3', '1', '3']);
const allBars = $$('#view .stats-bar-col');
check('rich all chart weekly buttons', allBars.length >= 6 && allBars.length <= 7 && allBars.every((b) => b.tagName === 'BUTTON') && allBars[allBars.length - 1].classList.contains('is-current') && allBars.filter((b) => !b.classList.contains('is-zero')).length === 2 && text('.stats-chart-max') === '15 min' && $('.stats-chart-bars')?.style.getPropertyValue('--cols') === String(allBars.length), { bars: allBars.length, max: text('.stats-chart-max') });
eq('rich all top tracks', trackRows().map((r) => [r[0], r[1]]), [['Alpha Song', '1 play'], ['Beta Song', '1 play'], ['Delta Song', '1 play'], ['Gamma Song', '1 play']]);

// Source filter at 30 days.
click('#view [data-action="stats-range"][data-range="30d"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'Last 30 days · You listened');
await sleep(220);
const setSource = (value) => {
  const el = $('#view [data-stats-source]');
  if (!el) throw new Error('missing source select');
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
setSource('offline_downloads');
await waitFor(() => texts('#view .settings-group-label')[2] === 'Top listening · Offline downloads');
await sleep(220);
eq('rich source filter focus + value', [focusInfo().source, $('#view [data-stats-source]')?.value], [true, 'offline_downloads']);
eq('rich offline overview', [text('.stats-overview-number'), text('.stats-overview-unit'), text('.stats-delta-pill'), $('.stats-delta-pill')?.classList.contains('new'), text('.stats-overview-avg')], ['5', 'minutes', 'New vs last period', true, 'Daily average · <1 min']);
eq('rich offline tiles', $$('.stats-overview-tile strong').map((n) => n.textContent.trim()), ['1', '1', '1', '1']);
eq('rich offline notes', $$('.stats-overview-note').map((p) => p.textContent.trim()), ['1 undated play in stored history is excluded from dated charts.']);
eq('rich offline top rows', [trackRows(), artistRows()], [[['Beta Song', '1 play', '100%']], [['Second Artist', '1 play', '100%', 'S']]]);
eq('rich offline chart/timeline', [$$('#view .stats-bar-col').length, $$('#view .stats-bar-col:not(.is-zero)').length, text('.stats-chart-max'), $$('#view .stats-timeline-cell.level-4').length, text('.stats-streak-value'), text('.stats-timeline-note')], [30, 1, '5 min', 1, '1', '1 day in a row · your best is 1']);
eq('rich offline clock', [text('.stats-clock-meta'), text('.stats-peak-box strong'), text('.stats-loudest p'), Boolean($('.stats-clock-note'))], ['You listen most around 11 AM.', '11 AM', uiWeekdayFull(uiNow) + ' is your loudest day.', false]);
eq('rich offline sources keep all rows + active', $$('.stats-source-row').map((r) => [r.dataset.source, r.classList.contains('active'), (r.querySelector('.stats-source-percent')?.textContent || '').trim()]), [['on_this_pc', false, '67%'], ['offline_downloads', true, '33%'], ['cached_streams', false, '0%']]);
eq('rich offline habits/discoveries', [text('.stats-repeat-card .stats-card-meta'), $$('.stats-repeat-item').length, $$('.stats-album-card').length, text('.stats-discoveries-number'), $$('.stats-discovery-item').length], ['1 play total', 1, 1, '1', 1]);

// Back to all sources.
setSource('all');
await waitFor(() => texts('#view .settings-group-label')[2] === 'Top listening · All sources');
await sleep(200);
eq('rich back to all sources', [focusInfo().source, $('#view [data-stats-source]')?.value, text('.stats-overview-number'), text('.stats-overview-unit'), $$('.stats-source-row.active').length], [true, 'all', '15', 'minutes', 0]);

// Unknown source appears only when dated unknown history exists, then falls
// back to All sources when that data disappears.
state.library.history = state.library.history.concat([uiUnknownEntry()]);
click('#view [data-action="stats-range"][data-range="30d"]');
await waitFor(() => $$('#view [data-stats-source] option').length === 5);
await sleep(200);
eq('unknown option added with dated unknown entry', $$('#view [data-stats-source] option').map((o) => [o.value, o.textContent.trim()]), [['all', 'All sources'], ['on_this_pc', 'On this PC'], ['offline_downloads', 'Offline downloads'], ['cached_streams', 'Cached streams'], ['unknown', 'Unknown source']]);
setSource('unknown');
await waitFor(() => texts('#view .settings-group-label')[2] === 'Top listening · Unknown source');
await sleep(200);
eq('unknown source view', [focusInfo().source, $('#view [data-stats-source]')?.value, text('.stats-overview-number'), text('.stats-overview-unit'), text('.stats-overview-tiles .stats-overview-tile strong'), $$('.stats-source-row').length], [true, 'unknown', '1', 'minute', '1', 4]);
eq('unknown source rows + active', $$('.stats-source-row').map((r) => [r.dataset.source, r.classList.contains('active'), (r.querySelector('.stats-source-percent')?.textContent || '').trim()]), [['on_this_pc', false, '50%'], ['offline_downloads', false, '25%'], ['cached_streams', false, '0%'], ['unknown', true, '25%']]);
eq('unknown source top list', trackRows(), [['Echo Song', '1 play', '100%']]);
state.library.history = state.library.history.filter((entry) => entry.entryId !== 'ui_entry_06');
click('#view [data-action="stats-range"][data-range="30d"]');
await waitFor(() => $('#view [data-stats-source]')?.value === 'all' && $$('#view [data-stats-source] option').length === 4);
await sleep(200);
eq('disappearing source falls back to all', [$('#view [data-stats-source]')?.value, texts('#view .settings-group-label')[2], $$('.stats-source-row').length, text('.stats-overview-number'), text('.stats-overview-unit')], ['all', 'Top listening · All sources', 3, '15', 'minutes']);

// Now playing row reflects state.player.current without fake data.
const savedCurrent = state.player.current;
state.player.current = { id: 'uiTrack0009', title: 'Live Song', artist: 'Live Artist', artists: [{ name: 'Live Artist' }], album: { id: 'ALBUI000009', name: 'Live Album', artist: 'Live Artist' } };
click('#view [data-action="stats-range"][data-range="6m"]');
await waitFor(() => Boolean($('.stats-now-playing')));
await sleep(160);
eq('now playing row', [text('.stats-now-label'), text('.stats-now-track')], ['Now playing', 'Live Song – Live Artist']);
state.player.current = savedCurrent;
if (!savedCurrent) {
  click('#view [data-action="stats-range"][data-range="30d"]');
  await waitFor(() => !$('.stats-now-playing'));
  check('now playing row absent when idle', !$('.stats-now-playing'));
}

// Restore injected state (nothing was written to the server here).
state.player.current = savedCurrent;
state.stats = origStats;
state.library.history = [];
results.rich = { range: '30d/6m/all', sources: 'all/offline/unknown fallback' };
`;

/* ---------- phase 4: focus, share, menu, clear history flow ---------- */

const UI_FLOW_BODY = String.raw`
${UI_SEED_HELPER}
const origStats = state.stats;
await openRoot();
state.library.history = uiSeed();
state.stats = { plays: 4, seconds: 1800 };
await openPage('stats');
check('flow starts on h1', focusInfo().id === 'settingsDetailTitle', focusInfo());

// Keyboard focus retention across range pills.
click('#view [data-action="stats-range"][data-range="6m"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'Last 6 months · You listened');
await sleep(180);
eq('focus retained on 6m pill', [focusInfo().action, focusInfo().range, activePills('stats-range'), text('.stats-overview-number')], ['stats-range', '6m', ['6m'], '30']);
click('#view [data-action="stats-range"][data-range="all"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'All time · You listened');
await sleep(180);
eq('focus retained on all pill', [focusInfo().action, focusInfo().range, activePills('stats-range')], ['stats-range', 'all', ['all']]);
click('#view [data-action="stats-range"][data-range="30d"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'Last 30 days · You listened');
await sleep(180);
eq('focus retained on 30d pill', [focusInfo().action, focusInfo().range, activePills('stats-range'), text('.stats-overview-number')], ['stats-range', '30d', ['30d'], '15']);

// Share copies the same concise summary the view model produces.
click('#view [data-action="stats-range"][data-range="6m"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'Last 6 months · You listened');
await sleep(180);
const shareState = { copied: '', error: '' };
try {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value) => { shareState.copied = String(value); } },
  });
} catch (error) {
  shareState.error = String(error);
}
if (!navigator.clipboard) {
  try {
    Object.defineProperty(Object.getPrototypeOf(navigator), 'clipboard', {
      configurable: true,
      value: { writeText: async (value) => { shareState.copied = String(value); } },
    });
  } catch (error) {
    shareState.error = String(error);
  }
}
clearToasts();
click('#view [data-action="stats-share"]');
await waitFor(() => toastMessages().some((m) => /copied/i.test(m)), 3000);
await sleep(180);
const expectedSummary = views.listeningStatsSummary('6m', 'all');
eq('share copies 6m summary', [shareState.copied, expectedSummary], [expectedSummary, 'Just Beat listening summary\nRange: 6 months | Source: All sources\nListening time: 30 minutes (based on 3 of 4 plays)\nPlays: 4\nTop artist: Recent Artist (2 plays)\nTop track: Alpha Song (1 play)']);
check('share summary is concise + honest', expectedSummary.includes('Plays: 4') && expectedSummary.includes('Top artist: Recent Artist (2 plays)') && expectedSummary.includes('Top track: Alpha Song (1 play)'));
check('share toasts success', toastMessages().includes('Listening summary copied'), toastMessages());

// Source filter set before the clear flow so we can verify reset to all.
const setSource = (value) => {
  const el = $('#view [data-stats-source]');
  if (!el) throw new Error('missing source select');
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
setSource('offline_downloads');
await waitFor(() => texts('#view .settings-group-label')[2] === 'Top listening · Offline downloads');
await sleep(180);
eq('flow source filter applied', [focusInfo().source, $('#view [data-stats-source]')?.value, text('.stats-overview-number'), text('.stats-overview-unit')], [true, 'offline_downloads', '5', 'minutes']);

// Menu open + Escape.
const menuToggle = () => $('#view [data-action="stats-menu-toggle"]');
const menuItem = () => $('#menuRoot .context-menu [data-menu="stats-clear-history"]');
eq('menu toggle starts collapsed', menuToggle()?.getAttribute('aria-expanded'), 'false');
click(menuToggle());
await waitFor(() => Boolean(menuItem()));
await sleep(180);
const menuRect = $('.context-menu')?.getBoundingClientRect();
eq('stats menu open state', [Boolean(menuItem()), menuItem()?.disabled, menuItem()?.textContent.trim(), menuToggle()?.getAttribute('aria-expanded'), $('#menuRoot')?.classList.contains('open'), focusInfo().menu], [true, false, 'Clear listening history', 'true', true, 'stats-clear-history']);
check('stats menu stays inside viewport', Boolean(menuRect) && menuRect.left >= 0 && menuRect.top >= 0 && menuRect.right <= innerWidth + 1 && menuRect.bottom <= innerHeight + 1, menuRect && { left: menuRect.left, top: menuRect.top, right: menuRect.right, bottom: menuRect.bottom, w: innerWidth, h: innerHeight });
document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
await waitFor(() => !$('#menuRoot')?.classList.contains('open'));
await sleep(420);
eq('Escape closes stats menu', [$('#menuRoot')?.classList.contains('open'), menuToggle()?.getAttribute('aria-expanded'), menuItem() === null || !menuItem(), state.library.history.length], [false, 'false', true, 5]);

// Menu item opens confirm; cancel keeps history and restores focus.
click(menuToggle());
await waitFor(() => Boolean(menuItem()));
await sleep(140);
click(menuItem());
await waitFor(() => Boolean($('#modalRoot [data-modal="confirm"]')), 3000);
await sleep(180);
const modalText = $('#modalRoot')?.innerText || '';
eq('clear confirm dialog', [$('#modalRoot h2')?.textContent.trim(), modalText.includes('Your recent plays will be removed.'), $('#modalRoot [data-modal="confirm"]')?.textContent.trim(), $('#menuRoot')?.classList.contains('open'), menuToggle()?.getAttribute('aria-expanded')], ['Clear listening history?', true, 'Clear', false, 'false']);
clearToasts();
click('#modalRoot [data-modal="cancel"]');
await waitFor(() => !$('#modalRoot [data-modal="confirm"]'), 3000);
await sleep(360);
eq('cancel keeps history + focus fallback', [state.library.history.length, focusInfo().action, toastMessages().includes('History cleared'), $$('.stats-empty').length], [5, 'stats-menu-toggle', false, 0]);

// Confirm clears history + server, keeps legacy stats, resets source, shows empty states.
click(menuToggle());
await waitFor(() => Boolean(menuItem()));
await sleep(140);
click(menuItem());
await waitFor(() => Boolean($('#modalRoot [data-modal="confirm"]')), 3000);
await sleep(140);
clearToasts();
click('#modalRoot [data-modal="confirm"]');
await waitFor(() => state.library.history.length === 0, 5000);
await waitFor(() => toastMessages().includes('History cleared'), 3000);
await sleep(360);
const libraryAfter = await serverLibrary();
eq('confirm clears history state + server', [state.library.history.length, (libraryAfter.history || []).length], [0, 0]);
eq('clear keeps legacy stats', [state.stats.plays, state.stats.seconds], [4, 1800]);
eq('clear keeps range, resets source to all', [activePills('stats-range'), $('#view [data-stats-source]')?.value, texts('#view .settings-group-label')[2], $$('#view [data-stats-source] option').map((o) => o.value).join(',')], [['6m'], 'all', 'Top listening · All sources', 'all,on_this_pc,offline_downloads,cached_streams']);
eq('clear re-renders honest empty dashboard', [text('.stats-overview-number'), Boolean($('.stats-overview-unit')), $$('.stats-overview-tile strong').map((n) => n.textContent.trim()).join(','), $$('.stats-bar-col').length, $$('.stats-empty').length, $$('.stats-track-item').length, $$('.stats-artist-item').length, $$('.stats-repeat-item').length, $$('.stats-album-card').length, $$('.stats-source-row').length, $$('.stats-discovery-item').length], ['—', false, '0,0,0,0', 0, 8, 0, 0, 0, 0, 0, 0]);
const emptyMessages = texts('.stats-empty');
for (const msg of ['No timed listening in this range yet.', 'No listening data in this range yet.', 'No dated plays in this range yet.', 'No plays recorded this month yet.', 'No albums played this month yet.', 'No new artists discovered this month yet.']) {
  check('empty message shown: ' + msg, emptyMessages.includes(msg), emptyMessages);
}
eq('clear toast + focus h1 + collapsed menu', [toastMessages().includes('History cleared'), focusInfo().id, menuToggle()?.getAttribute('aria-expanded')], [true, 'settingsDetailTitle', 'false']);

// Empty history disables the menu item.
click(menuToggle());
await waitFor(() => Boolean(menuItem()));
await sleep(140);
eq('empty history disables clear menu item', [menuItem()?.disabled, menuToggle()?.getAttribute('aria-expanded')], [true, 'true']);
document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
await waitFor(() => !$('#menuRoot')?.classList.contains('open'));
await sleep(380);
check('empty menu closes with Escape', menuToggle()?.getAttribute('aria-expanded') === 'false');

state.stats = origStats;
state.library.history = [];
results.flow = { share: 'copied', cleared: true };
`;

/* ---------- phase 5: renderer state helpers (real API, cleaned up) ---------- */

const STATE_BODY = String.raw`
const beforeLibrary = await serverLibrary();
const beforePlays = beforeLibrary.stats?.plays || 0;
const beforeLocalPlays = state.stats.plays || 0;
check('empty history before state phase', (beforeLibrary.history || []).length === 0 && state.library.history.length === 0, { server: (beforeLibrary.history || []).length, local: state.library.history.length });

const trk = (id, title, artist) => ({ id: id, title: title, artist: artist, artists: [{ name: artist }], album: { id: 'ALBSTATE001', name: 'State Album', artist: artist }, duration: 180, thumb: '' });
const track1 = trk('stateTrk001', 'State Track One', 'State Artist');
const track2 = trk('stateTrk002', 'State Track Two', 'State Artist');

const entry = s.recordHistory(track1, { entryId: 'state_entry_01' });
check('recordHistory returns optimistic entry', Boolean(entry) && entry.entryId === 'state_entry_01' && entry.source === 'on_this_pc' && entry.listenedSeconds === 0 && Number.isFinite(Date.parse(entry.playedAt)) && state.library.history[0] === entry && state.stats.plays === beforeLocalPlays + 1, entry);
const patchPromise = s.updateHistoryListened('state_entry_01', 25);
const patchResult = await patchPromise;
await sleep(120);
eq('FIFO patch after post', [patchResult?.ok, patchResult?.entryId, patchResult?.listenedSeconds, entry.listenedSeconds, state.library.history[0]?.listenedSeconds], [true, 'state_entry_01', 25, 25, 25]);
let serverHistory = (await serverLibrary()).history || [];
const serverEntry = () => serverHistory.find((item) => item.entryId === 'state_entry_01');
eq('server registration + patch', [serverHistory.length, serverEntry()?.id, serverEntry()?.title, serverEntry()?.source, serverEntry()?.listenedSeconds, serverEntry()?.playedAt, (await serverLibrary()).stats?.plays], [1, 'stateTrk001', 'State Track One', 'on_this_pc', 25, entry.playedAt, beforePlays + 1]);

const lower = await s.updateHistoryListened('state_entry_01', 10);
serverHistory = (await serverLibrary()).history || [];
eq('renderer timing stays monotonic', [lower?.listenedSeconds, entry.listenedSeconds, serverEntry()?.listenedSeconds], [25, 25, 25]);
const higher = await s.updateHistoryListened('state_entry_01', 40);
serverHistory = (await serverLibrary()).history || [];
eq('renderer timing increases to server', [higher?.listenedSeconds, entry.listenedSeconds, serverEntry()?.listenedSeconds], [40, 40, 40]);

eq('invalid entry id ignored', await s.updateHistoryListened('bad', 50), null);
eq('missing entry id returns null', await s.updateHistoryListened('missing_entry_1', 50), null);
eq('untimed history entry can gain timing', entry.listenedSeconds, 40);

const dup = s.recordHistory(track2, { entryId: 'state_entry_01' });
await sleep(350);
serverHistory = (await serverLibrary()).history || [];
check('duplicate entryId regenerated locally + server keeps unique ids', Boolean(dup) && dup.entryId !== 'state_entry_01' && /^[A-Za-z0-9_-]{6,64}$/.test(dup.entryId) && serverHistory.length === 2 && new Set(serverHistory.map((e) => e.entryId)).size === 2 && serverHistory.some((e) => e.id === 'stateTrk002'), { dup: dup?.entryId, ids: serverHistory.map((e) => e.entryId) });
eq('second play is not deduped by track id', [state.library.history.length, state.stats.plays], [2, beforeLocalPlays + 2]);

const again = s.recordHistory(track1, { entryId: 'state_entry_03' });
const autoId = s.recordHistory(track1, { entryId: 'bad' });
await sleep(400);
serverHistory = (await serverLibrary()).history || [];
check('same track records again with unique ids', Boolean(again) && Boolean(autoId) && autoId.entryId !== 'bad' && /^[A-Za-z0-9_-]{6,64}$/.test(autoId.entryId) && state.library.history.length === 4 && serverHistory.length === 4 && serverHistory.filter((e) => e.id === 'stateTrk001').length === 3, { server: serverHistory.map((e) => e.entryId), local: state.library.history.map((e) => e.entryId) });
const statsAfterPosts = await serverLibrary();
eq('stats.plays counts every registered play', [statsAfterPosts.stats?.plays, state.stats.plays], [beforePlays + 4, beforeLocalPlays + 4]);

eq('invalid track ignored by recordHistory', s.recordHistory({ id: 'bad' }), null);
eq('recordHistory does not change plays for invalid track', state.stats.plays, beforeLocalPlays + 4);

await s.clearHistory();
await sleep(120);
const afterClear = await serverLibrary();
eq('clearHistory empties local + server, keeps stats', [state.library.history.length, (afterClear.history || []).length, afterClear.stats?.plays], [0, 0, beforePlays + 4]);
results.state = { posts: 4, serverPlays: afterClear.stats?.plays };
`;

/* ---------- phase 6: history API contract (cleaned up) ---------- */

const API_BODY = String.raw`
const beforeLibrary = await serverLibrary();
const beforeHistory = (beforeLibrary.history || []).length;
const beforeStats = { plays: beforeLibrary.stats?.plays || 0, seconds: beforeLibrary.stats?.seconds || 0 };
check('history empty before API phase', beforeHistory === 0, beforeHistory);
const trk = (id, title, artist) => ({ id: id, title: title, artist: artist, artists: [{ name: artist }], album: { id: 'ALBAPI00001', name: 'API Album', artist: artist }, duration: 180, thumb: '' });
const apiTrack = trk('apitest0001', 'API Track One', 'API Artist');

// POST validation.
for (const [label, body] of [
  ['missing track', {}],
  ['short id', { track: { id: 'bad' } }],
  ['browse id', { track: { id: 'MPREb_1234567890' } }],
  ['invalid id chars', { track: { id: 'abc$defghij' } }],
]) {
  const res = await apiJson('POST', '/api/history', body);
  check('POST /api/history rejects ' + label, res.status === 400 && typeof res.data?.error === 'string', res);
}
eq('rejected posts do not add history', ((await serverLibrary()).history || []).length, 0);

// Legacy body { track } still works; server adds entryId, playedAt, source.
const recentIso = new Date().toISOString();
const legacyPost = await apiJson('POST', '/api/history', { track: apiTrack, seconds: 2 });
const legacyId = legacyPost.data?.entryId || '';
const legacyPlayedAt = legacyPost.data?.playedAt || '';
check('legacy POST returns ok/entryId/playedAt/source', legacyPost.status === 200 && legacyPost.data?.ok === true && /^[A-Za-z0-9_-]{6,64}$/.test(legacyId) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(legacyPlayedAt) && Math.abs(Date.parse(legacyPlayedAt) - Date.parse(recentIso)) < 60000 && legacyPost.data?.source === 'on_this_pc', legacyPost);
let library = await serverLibrary();
let serverEntry = library.history.find((e) => e.entryId === legacyId);
check('legacy POST stored full new shape', Boolean(serverEntry) && serverEntry.id === 'apitest0001' && serverEntry.title === 'API Track One' && serverEntry.source === 'on_this_pc' && serverEntry.listenedSeconds === 0 && serverEntry.playedAt === legacyPlayedAt, serverEntry);
eq('legacy POST seconds compatibility + plays counter', [library.stats?.plays, library.stats?.seconds, (library.history || []).length], [beforeStats.plays + 1, beforeStats.seconds + 2, 1]);

// Client entryId preserved; duplicate regenerated; invalid client id ignored.
const c1 = await apiJson('POST', '/api/history', { track: trk('apitest0002', 'API Track Two', 'API Artist'), entryId: 'client_entry_1' });
const c2 = await apiJson('POST', '/api/history', { track: trk('apitest0003', 'API Track Three', 'API Artist'), entryId: 'client_entry_1' });
const c3 = await apiJson('POST', '/api/history', { track: trk('apitest0004', 'API Track Four', 'API Artist'), entryId: 'x' });
check('POST entryId rules', c1.status === 200 && c1.data?.entryId === 'client_entry_1' && c2.status === 200 && /^[A-Za-z0-9_-]{6,64}$/.test(c2.data?.entryId || '') && c2.data?.entryId !== 'client_entry_1' && c3.status === 200 && /^[A-Za-z0-9_-]{6,64}$/.test(c3.data?.entryId || '') && c3.data?.entryId !== 'x' && c3.data?.source === 'on_this_pc', { c1: c1.data, c2: c2.data, c3: c3.data });
library = await serverLibrary();
const playsAfterPosts = library.stats?.plays;
eq('POST counts: 4 entries + 4 plays', [(library.history || []).length, playsAfterPosts, new Set(library.history.map((e) => e.entryId)).size], [4, beforeStats.plays + 4, 4]);

// PATCH validation.
const patchCases = [
  ['invalid id', '/api/history/bad', { listenedSeconds: 5 }, 404],
  ['missing id', '/api/history/missing_entry_1', { listenedSeconds: 5 }, 404],
  ['missing value', '/api/history/' + encodeURIComponent(legacyId), {}, 400],
  ['negative', '/api/history/' + encodeURIComponent(legacyId), { listenedSeconds: -1 }, 400],
  ['string', '/api/history/' + encodeURIComponent(legacyId), { listenedSeconds: '120' }, 400],
  ['null', '/api/history/' + encodeURIComponent(legacyId), { listenedSeconds: null }, 400],
  ['boolean', '/api/history/' + encodeURIComponent(legacyId), { listenedSeconds: true }, 400],
  ['object', '/api/history/' + encodeURIComponent(legacyId), { listenedSeconds: { s: 1 } }, 400],
];
for (const [label, url, body, status] of patchCases) {
  const res = await apiJson('PATCH', url, body);
  check('PATCH rejects ' + label, res.status === status && typeof res.data?.error === 'string', res);
}
library = await serverLibrary();
eq('rejected patches leave entry untouched', library.history.find((e) => e.entryId === legacyId)?.listenedSeconds, 0);

// PATCH valid: floor, monotonic, clamp to 604800.
const patchUrl = '/api/history/' + encodeURIComponent(legacyId);
const p1 = await apiJson('PATCH', patchUrl, { listenedSeconds: 12.9 });
library = await serverLibrary();
eq('PATCH floors float', [p1.status, p1.data, library.history.find((e) => e.entryId === legacyId)?.listenedSeconds], [200, { ok: true, entryId: legacyId, listenedSeconds: 12, source: 'on_this_pc' }, 12]);
const p2 = await apiJson('PATCH', patchUrl, { listenedSeconds: 5 });
library = await serverLibrary();
eq('PATCH is monotonic (lower ignored)', [p2.status, p2.data?.listenedSeconds, library.history.find((e) => e.entryId === legacyId)?.listenedSeconds], [200, 12, 12]);
const p3 = await apiJson('PATCH', patchUrl, { listenedSeconds: 30 });
library = await serverLibrary();
eq('PATCH raises total', [p3.data?.listenedSeconds, library.history.find((e) => e.entryId === legacyId)?.listenedSeconds], [30, 30]);
const p4 = await apiJson('PATCH', patchUrl, { listenedSeconds: 999999999 });
library = await serverLibrary();
const clampedEntry = library.history.find((e) => e.entryId === legacyId);
eq('PATCH clamps at 604800', [p4.status, p4.data?.listenedSeconds, clampedEntry?.listenedSeconds], [200, 604800, 604800]);
const p5 = await apiJson('PATCH', patchUrl, { listenedSeconds: 100 });
library = await serverLibrary();
eq('PATCH stays clamped after lower request', [p5.data?.listenedSeconds, library.history.find((e) => e.entryId === legacyId)?.listenedSeconds], [604800, 604800]);
eq('PATCH preserves entry identity + counters', [clampedEntry?.id, clampedEntry?.title, clampedEntry?.source, clampedEntry?.playedAt, library.stats?.plays, library.stats?.seconds], ['apitest0001', 'API Track One', 'on_this_pc', legacyPlayedAt, playsAfterPosts, beforeStats.seconds + 2]);

// PATCH on the duplicate-generated entry works too.
const otherId = c2.data.entryId;
const pOther = await apiJson('PATCH', '/api/history/' + encodeURIComponent(otherId), { listenedSeconds: 7 });
eq('PATCH works on generated id', [pOther.status, pOther.data?.entryId, pOther.data?.listenedSeconds], [200, otherId, 7]);

// DELETE clears history only.
const del = await apiJson('DELETE', '/api/history');
library = await serverLibrary();
eq('DELETE clears history and keeps stats', [del.status, del.data, (library.history || []).length, library.stats?.plays, library.stats?.seconds], [200, { cleared: true }, 0, playsAfterPosts, beforeStats.seconds + 2]);
results.api = { posts: 4, patched: legacyId, deleted: true };
`;

/* ---------- phase 5: dashboard interactivity + real stats queues ---------- */

const UI_INTERACT_BODY = String.raw`
// Media stubs keep playback state-machine-only (no audio device, no stream).
const mediaProto = HTMLMediaElement.prototype;
mediaProto.load = function () {};
mediaProto.play = function () { return Promise.resolve(); };
mediaProto.pause = function () {};
try {
  Object.defineProperty(mediaProto, 'src', {
    configurable: true,
    get() { return this.__probeSrc || ''; },
    set(v) { this.__probeSrc = v; },
  });
} catch {}
try {
  Object.defineProperty(mediaProto, 'currentTime', {
    configurable: true,
    get() { return Number(this.__probeTime) || 0; },
    set(v) { this.__probeTime = Number(v) || 0; },
  });
} catch {}

// Fetch router: every network side effect of playback/navigation is answered
// in-page so the server history stays empty for the later state/API phases.
const realFetch = window.fetch.bind(window);
const netLog = [];
const jsonRes = (data, status) =>
  new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
const artistPage = (id, title) => ({
  id: id, title: title || 'Artist', subtitle: '', description: '', meta: '',
  thumb: '', tracks: [], shelves: [],
});
const albumPage = (id) => ({
  id: id, title: 'Album ' + id, subtitle: '', description: '', meta: '',
  thumb: '', artist: '', artistId: '', tracks: [], shelves: [],
});
window.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = String((init && init.method) || 'GET').toUpperCase();
  let body = null;
  if (init && typeof init.body === 'string') {
    try { body = JSON.parse(init.body); } catch { body = init.body; }
  }
  netLog.push({ method: method, url: url, body: body });
  const path = url.replace(/^https?:\/\/[^/]+/, '');
  if (method === 'POST' && path === '/api/history') {
    const eid = body && typeof body.entryId === 'string' ? body.entryId : '';
    return Promise.resolve(jsonRes({
      ok: true, entryId: eid, playedAt: new Date().toISOString(), source: 'on_this_pc',
    }));
  }
  if (method === 'PATCH' && path.startsWith('/api/history/')) {
    return Promise.resolve(jsonRes({
      ok: true,
      entryId: decodeURIComponent(path.split('/').pop()),
      listenedSeconds: (body && body.listenedSeconds) || 0,
    }));
  }
  if (method === 'POST' && path === '/api/stats') return Promise.resolve(jsonRes({ ok: true }));
  if (path.startsWith('/api/lyrics')) return Promise.resolve(jsonRes({ found: false, synced: [], plain: '' }));
  if (path.startsWith('/api/radio/')) return Promise.resolve(jsonRes([]));
  if (path.startsWith('/api/cache/audio')) return Promise.resolve(jsonRes({ ok: true }));
  if (/^\/api\/track\/[^/]+$/.test(path)) {
    const id = decodeURIComponent(path.slice('/api/track/'.length).split('?')[0]);
    return Promise.resolve(jsonRes({ id: id }));
  }
  if (path.startsWith('/api/artist/')) {
    const id = decodeURIComponent(path.slice('/api/artist/'.length).split('?')[0]);
    return Promise.resolve(jsonRes(artistPage(id, 'Artist ' + id)));
  }
  if (path.startsWith('/api/album/')) {
    const id = decodeURIComponent(path.slice('/api/album/'.length).split('?')[0]);
    return Promise.resolve(jsonRes(albumPage(id)));
  }
  if (path.startsWith('/api/search')) {
    let q = '';
    try { q = new URL(url, location.origin).searchParams.get('q') || ''; } catch {}
    const artists = q === 'Legacy Artist'
      ? [{ type: 'artist', id: 'UCLegacy0003', title: 'Legacy Artist', name: 'Legacy Artist', thumb: '' }]
      : [];
    return Promise.resolve(jsonRes({
      query: q, top: null, songs: [], albums: [], artists: artists, playlists: [], all: [],
    }));
  }
  return realFetch(input, init);
};

const ixNow = new Date();
const ixAt = (h, m) => new Date(ixNow.getFullYear(), ixNow.getMonth(), ixNow.getDate(), h, m, 0).toISOString();
const ixTr = (id, title, artist, artists, album, extra) =>
  Object.assign({
    id: id, title: title, artist: artist, artists: artists || [], album: album || null,
    thumb: '', duration: 200, explicit: false, type: 'song',
  }, extra || {});
const ixBase = () => {
  const novaArtists = [{ name: 'Nova', id: 'UCnova000001', thumb: '' }];
  const orbitArtists = [{ name: 'Orbit', id: 'UCorbit00002', thumb: '' }];
  const novaAlbum = { id: 'ALBUMNova01', name: 'Nova Album', artist: 'Nova', thumb: '' };
  const orbitAlbum = { id: 'ALBUMOrbit1', name: 'Orbit Album', artist: 'Orbit', thumb: '' };
  const ghostAlbum = { id: '', name: 'Zeta Album', artist: 'Ghost Artist', thumb: '' };
  const legacyAlbum = { id: '', name: 'Legacy Album', artist: 'Legacy Artist', thumb: '' };
  return [
    ixTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, { entryId: 'ix_n1', playedAt: ixAt(10, 10), source: 'on_this_pc', listenedSeconds: 180 }),
    ixTr('orbitTrack1', 'Orbit Song', 'Orbit', orbitArtists, orbitAlbum, { entryId: 'ix_o1', playedAt: ixAt(10, 12), source: 'on_this_pc', listenedSeconds: 180 }),
    ixTr('ghostTrack1', 'Ghost Song', 'Ghost Artist', [], ghostAlbum, { entryId: 'ix_g1', playedAt: ixAt(10, 14), source: 'on_this_pc', listenedSeconds: 120 }),
    ixTr('legacyTrack', 'Legacy Song', 'Legacy Artist', [], legacyAlbum, { entryId: 'ix_l1', playedAt: ixAt(10, 16), source: 'on_this_pc', listenedSeconds: 90 }),
    ixTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, { entryId: 'ix_n2', playedAt: ixAt(11, 10), source: 'on_this_pc', listenedSeconds: 180 }),
    ixTr('orbitTrack1', 'Orbit Song', 'Orbit', orbitArtists, orbitAlbum, { entryId: 'ix_o2', playedAt: ixAt(11, 12), source: 'cached_streams', listenedSeconds: 180 }),
    ixTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, { entryId: 'ix_n3', playedAt: ixAt(11, 14), source: 'on_this_pc', listenedSeconds: 180 }),
  ];
};
const resetPlayer = () => {
  state.player.queue = [];
  state.player.index = -1;
  state.player.current = null;
  state.player.detachedCurrent = false;
  state.player.context = null;
  state.player.related = [];
  state.player.time = 0;
  state.player.playing = false;
  state.player.loading = false;
};
const freshStats = async () => {
  state.library.history = ixBase();
  state.library.liked = [];
  resetPlayer();
  await openRoot();
  const trigger = $('#view [data-action="settings-open"][data-page="stats"]');
  if (!trigger) throw new Error('stats trigger missing');
  trigger.click();
  await waitFor(() => Boolean($('#view .stats-page')));
  await sleep(90);
};
const qIds = () => state.player.queue.map((t) => t.id);
const route = () => ({
  name: state.route.name,
  id: String(state.route.params && state.route.params.id || ''),
  q: String(state.route.params && state.route.params.q || ''),
});
const press = (el, key, code) => {
  if (!el) return false;
  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: key, code: code, bubbles: true, cancelable: true }));
  return true;
};
const topIds = ['novaTrack01', 'orbitTrack1', 'ghostTrack1', 'legacyTrack'];
const report = {};

// ---- A. row click + play button + next/prev + repeat rows ----
await freshStats();
eq('interact top rows rendered', $$('#view .stats-track-item').map((r) => r.dataset.id), topIds);
eq('interact repeat rows rendered', $$('#view .stats-repeat-item').map((r) => r.dataset.id), topIds);
const novaRow = $('.stats-track-item[data-id="novaTrack01"]');
check('interact nova row exists', Boolean(novaRow));
if (novaRow) novaRow.click();
await sleep(60);
eq('row click queue order', qIds(), topIds);
eq('row click index/current/context', [state.player.index, state.player.current && state.player.current.id, state.player.context], [0, 'novaTrack01', { type: 'stats-top-tracks' }]);
check('row click updates player bar', ($('#pbTitle')?.textContent || '').includes('Nova Song'), $('#pbTitle')?.textContent || '');
const orbitRowPlay = $('.stats-track-item[data-id="orbitTrack1"] .stats-row-play');
click(orbitRowPlay);
await sleep(60);
eq('play button starts row queue', [qIds(), state.player.index, state.player.current && state.player.current.id, state.player.context], [topIds, 1, 'orbitTrack1', { type: 'stats-top-tracks' }]);
click('#pbNext');
await sleep(60);
eq('stats queue next', [state.player.index, state.player.current && state.player.current.id, qIds()], [2, 'ghostTrack1', topIds]);
click('#pbPrev');
await sleep(60);
eq('stats queue previous', [state.player.index, state.player.current && state.player.current.id, qIds()], [1, 'orbitTrack1', topIds]);
const repeatOrbit = $('.stats-repeat-item[data-id="orbitTrack1"]');
check('repeat orbit row exists', Boolean(repeatOrbit));
if (repeatOrbit) repeatOrbit.click();
await sleep(60);
eq('repeat row uses repeat queue', [qIds(), state.player.index, state.player.current && state.player.current.id, state.player.context], [topIds, 1, 'orbitTrack1', { type: 'stats-repeat' }]);
// Clicking a row records history synchronously; the snapshot queue keeps the
// displayed order instead of jumping to the freshly prepended entry.
eq('queue snapshot survives history prepend', qIds(), topIds);
report.playback = { queue: qIds(), context: state.player.context };

// ---- B. track menu: items, Escape, play + play-next ----
await freshStats();
const menuBtn = $('.stats-track-item[data-id="novaTrack01"] .stats-row-menu');
click(menuBtn);
await sleep(40);
const menuOpen = Boolean($('#menuRoot.open .context-menu'));
check('row menu opens', menuOpen);
eq('row menu items', $$('#menuRoot .context-menu [data-menu]').map((b) => b.dataset.menu), ['play', 'next', 'queue', 'like', 'playlist', 'download', 'artist', 'album', 'copy']);
check('row menu did not start playback', state.player.current === null && state.player.queue.length === 0);
document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
await waitFor(() => !$('#menuRoot.open'));
check('row menu closes on Escape', !$('#menuRoot.open'));
eq('menu button starts no playback', [state.player.queue.length, state.player.current], [0, null]);
click($('.stats-track-item[data-id="orbitTrack1"] .stats-row-menu'));
await sleep(40);
const menuPlay = $('#menuRoot .context-menu [data-menu="play"]');
check('menu play item exists', Boolean(menuPlay));
if (menuPlay) menuPlay.click();
await sleep(60);
eq('menu play uses stats queue', [qIds(), state.player.index, state.player.current && state.player.current.id, state.player.context], [topIds, 1, 'orbitTrack1', { type: 'stats-top-tracks' }]);
click($('.stats-track-item[data-id="novaTrack01"] .stats-row-menu'));
await sleep(40);
const menuNext = $('#menuRoot .context-menu [data-menu="next"]');
if (menuNext) menuNext.click();
await sleep(40);
eq('menu play next inserts after current', qIds(), ['novaTrack01', 'orbitTrack1', 'novaTrack01', 'ghostTrack1', 'legacyTrack']);
report.menu = { items: 9, escape: true, play: true, next: true };

// ---- C. nested artist/album links: no row play, id -> pool -> search ----
await freshStats();
const beforeC = qIds();
const beforeCurC = state.player.current;
const novaArtistLink = $('.stats-track-item[data-id="novaTrack01"] .artist-link');
check('nested artist link exists', Boolean(novaArtistLink));
if (novaArtistLink) novaArtistLink.click();
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCnova000001');
eq('nested artist id navigates', route(), { name: 'artist', id: 'UCnova000001', q: '' });
check('nested artist click does not play', same(qIds(), beforeC) && state.player.current === beforeCurC, { q: qIds(), cur: state.player.current && state.player.current.id });

await freshStats();
const beforeOrbitCur = state.player.current;
const orbitAlbumLink = $('.stats-track-item[data-id="orbitTrack1"] .album-link');
check('nested album link exists', Boolean(orbitAlbumLink));
if (orbitAlbumLink) orbitAlbumLink.click();
await waitFor(() => state.route.name === 'album' && state.route.params.id === 'ALBUMOrbit1');
eq('nested album id navigates', route(), { name: 'album', id: 'ALBUMOrbit1', q: '' });
check('nested album click does not play', state.player.queue.length === 0 && state.player.current === beforeOrbitCur);

await freshStats();
state.library.liked = [{
  id: 'legacyTrack', title: 'Legacy Song', artist: 'Legacy Artist',
  artists: [{ name: 'Legacy Artist', id: '' }],
  album: { id: 'ALBLiked0001', name: 'Legacy Album', artist: 'Legacy Artist' }, thumb: '', type: 'song',
}];
const legacyAlbumLink = $('.stats-track-item[data-id="legacyTrack"] .album-link');
check('legacy album link exists', Boolean(legacyAlbumLink));
if (legacyAlbumLink) legacyAlbumLink.click();
await waitFor(() => state.route.name === 'album' && state.route.params.id === 'ALBLiked0001');
eq('legacy album resolves pool track id', route(), { name: 'album', id: 'ALBLiked0001', q: '' });

await freshStats();
const legacyAlbumLink2 = $('.stats-track-item[data-id="legacyTrack"] .album-link');
if (legacyAlbumLink2) legacyAlbumLink2.click();
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Legacy Artist Legacy Album');
eq('legacy album falls back to search', route(), { name: 'search', id: '', q: 'Legacy Artist Legacy Album' });

await freshStats();
const beforeLegacyCur = state.player.current;
const legacyArtistLink = $('.stats-track-item[data-id="legacyTrack"] .artist-link');
check('legacy artist link exists', Boolean(legacyArtistLink));
if (legacyArtistLink) legacyArtistLink.click();
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCLegacy0003', 4000);
eq('legacy artist resolved through search', route(), { name: 'artist', id: 'UCLegacy0003', q: '' });
check('legacy artist click does not play', state.player.queue.length === 0 && state.player.current === beforeLegacyCur);

await freshStats();
const ghostArtistLink = $('.stats-track-item[data-id="ghostTrack1"] .artist-link');
if (ghostArtistLink) ghostArtistLink.click();
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Ghost Artist', 4000);
eq('unresolved artist falls back to search', route(), { name: 'search', id: '', q: 'Ghost Artist' });
report.links = { artistId: true, albumId: true, poolAlbum: true, searchFallback: true };

// ---- D. cards: top artists, discoveries, top albums ----
await freshStats();
click($('.stats-artist-item[data-id="UCnova000001"]'));
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCnova000001');
eq('top artist card id navigates', route(), { name: 'artist', id: 'UCnova000001', q: '' });

await freshStats();
const ghostCard = $('.stats-artist-item[data-name="Ghost Artist"]');
check('ghost artist card exists', Boolean(ghostCard));
if (ghostCard) ghostCard.click();
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Ghost Artist', 4000);
eq('top artist card search fallback', route(), { name: 'search', id: '', q: 'Ghost Artist' });

await freshStats();
click($('.stats-artist-item[data-name="Legacy Artist"]'));
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCLegacy0003');
eq('top artist card cached lookup navigates', route(), { name: 'artist', id: 'UCLegacy0003', q: '' });

await freshStats();
click($('.stats-discovery-item[data-id="UCorbit00002"]'));
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCorbit00002');
eq('discovery card id navigates', route(), { name: 'artist', id: 'UCorbit00002', q: '' });

await freshStats();
const ghostDiscovery = $('.stats-discovery-item[data-name="Ghost Artist"]');
check('ghost discovery card exists', Boolean(ghostDiscovery));
if (ghostDiscovery) ghostDiscovery.click();
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Ghost Artist', 4000);
eq('discovery card search fallback', route(), { name: 'search', id: '', q: 'Ghost Artist' });

await freshStats();
click($('.stats-album-card[data-id="ALBUMNova01"]'));
await waitFor(() => state.route.name === 'album' && state.route.params.id === 'ALBUMNova01');
eq('album card id navigates', route(), { name: 'album', id: 'ALBUMNova01', q: '' });

await freshStats();
state.library.liked = [{
  id: 'legacyTrack', title: 'Legacy Song', artist: 'Legacy Artist',
  artists: [{ name: 'Legacy Artist', id: '' }],
  album: { id: 'ALBLiked0001', name: 'Legacy Album', artist: 'Legacy Artist' }, thumb: '', type: 'song',
}];
const legacyAlbumCard = $('.stats-album-card[data-name="Legacy Album"]');
check('legacy album card exists', Boolean(legacyAlbumCard));
if (legacyAlbumCard) legacyAlbumCard.click();
await waitFor(() => state.route.name === 'album' && state.route.params.id === 'ALBLiked0001');
eq('legacy album card resolves pool id', route(), { name: 'album', id: 'ALBLiked0001', q: '' });

await freshStats();
const legacyAlbumCard2 = $('.stats-album-card[data-name="Legacy Album"]');
if (legacyAlbumCard2) legacyAlbumCard2.click();
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Legacy Artist Legacy Album');
eq('legacy album card falls back to search', route(), { name: 'search', id: '', q: 'Legacy Artist Legacy Album' });
report.cards = { artists: true, discoveries: true, albums: true };

// ---- E. keyboard + pointer affordances ----
await freshStats();
const affordances = [
  ['.stats-track-item', 'button'],
  ['.stats-repeat-item', 'button'],
  ['.stats-artist-item', 'button'],
  ['.stats-album-card', 'button'],
  ['.stats-discovery-item', 'button'],
];
for (const [sel, role] of affordances) {
  const el = $(sel);
  eq('pointer affordance ' + sel, {
    role: el ? el.getAttribute('role') : '',
    tabindex: el ? el.getAttribute('tabindex') : '',
    cursor: el ? getComputedStyle(el).cursor : '',
  }, { role: role, tabindex: '0', cursor: 'pointer' });
}
for (const sel of ['.artist-link', '.album-link']) {
  const el = $(sel);
  eq('link affordance ' + sel, {
    role: el ? el.getAttribute('role') : '',
    tabindex: el ? el.getAttribute('tabindex') : '',
    cursor: el ? getComputedStyle(el).cursor : '',
  }, { role: 'link', tabindex: '0', cursor: 'pointer' });
}
check('row buttons are native buttons with labels', $$('.stats-track-item .stats-row-play, .stats-track-item .stats-row-menu').every((b) => b.tagName === 'BUTTON' && b.type === 'button' && Boolean(b.getAttribute('aria-label'))));

await freshStats();
press($('.stats-track-item[data-id="novaTrack01"]'), 'Enter', 'Enter');
await sleep(60);
eq('row Enter plays stats queue', [qIds(), state.player.index, state.player.current && state.player.current.id, state.player.context], [topIds, 0, 'novaTrack01', { type: 'stats-top-tracks' }]);

await freshStats();
press($('.stats-repeat-item[data-id="orbitTrack1"]'), ' ', 'Space');
await sleep(60);
eq('repeat row Space plays repeat queue', [qIds(), state.player.index, state.player.current && state.player.current.id, state.player.context], [topIds, 1, 'orbitTrack1', { type: 'stats-repeat' }]);

await freshStats();
const innerPlay = $('.stats-track-item[data-id="novaTrack01"] .stats-row-play');
press(innerPlay, 'Enter', 'Enter');
press(innerPlay, ' ', 'Space');
press($('.stats-track-item[data-id="novaTrack01"] .stats-row-menu'), 'Enter', 'Enter');
await sleep(50);
eq('inner buttons do not trigger row playback', [state.player.queue.length, state.player.current, Boolean($('#menuRoot.open'))], [0, null, false]);

await freshStats();
press($('.stats-album-card[data-id="ALBUMNova01"]'), 'Enter', 'Enter');
await waitFor(() => state.route.name === 'album' && state.route.params.id === 'ALBUMNova01');
eq('album card Enter navigates', route(), { name: 'album', id: 'ALBUMNova01', q: '' });

await freshStats();
const spaceLink = $('.stats-track-item[data-id="novaTrack01"] .artist-link');
press(spaceLink, ' ', 'Space');
await waitFor(() => state.route.name === 'artist' && state.route.params.id === 'UCnova000001');
eq('artist link Space navigates without playing', [route().name, route().id, state.player.queue.length, state.player.current], ['artist', 'UCnova000001', 0, null]);

await freshStats();
const ghostDiscoveryBtn = $('.stats-discovery-item[data-name="Ghost Artist"]');
press(ghostDiscoveryBtn, ' ', 'Space');
await waitFor(() => state.route.name === 'search' && state.route.params.q === 'Ghost Artist', 4000);
eq('discovery card Space activates', route(), { name: 'search', id: '', q: 'Ghost Artist' });
report.keyboard = { enter: true, space: true, innerButtons: true };

report.netCalls = netLog.length;
const historyPosts = netLog.filter((c) => c.method === 'POST' && c.url === '/api/history').length;
check('playback queued history writes through the stubbed router', historyPosts >= 1, historyPosts);
state.library.history = [];
state.library.liked = [];
resetPlayer();
results.interact = report;
`;

/* ---------- phase 6: stats artwork + lazy metadata hydration ---------- */

const UI_ARTWORK_BODY = String.raw`
const mediaProto = HTMLMediaElement.prototype;
mediaProto.load = function () {};
mediaProto.play = function () { return Promise.resolve(); };
mediaProto.pause = function () {};
try {
  Object.defineProperty(mediaProto, 'src', {
    configurable: true,
    get() { return this.__probeSrc || ''; },
    set(v) { this.__probeSrc = v; },
  });
} catch {}
try {
  Object.defineProperty(mediaProto, 'currentTime', {
    configurable: true,
    get() { return Number(this.__probeTime) || 0; },
    set(v) { this.__probeTime = Number(v) || 0; },
  });
} catch {}

const realFetch = window.fetch.bind(window);
const artLog = [];
// pollDownloads() refreshes /api/downloads every 2.5 s; keep the injected
// offline entry authoritative while the offline-cover checks run.
let artDownloadsOverride = null;
const jsonRes = (data, status) =>
  new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
const artistPages = {
  UCorbit00002: {
    id: 'UCorbit00002', title: 'Orbit', subtitle: '', description: '', meta: '',
    thumb: 'https://example.test/orbit-artist.jpg', tracks: [], shelves: [],
  },
  UCFailArtist09: {
    id: 'UCFailArtist09', title: 'Fail Artist', subtitle: '', description: '', meta: '',
    thumb: '', tracks: [], shelves: [],
  },
};
const trackPages = {
  ghostTrack1: {
    id: 'ghostTrack1', title: 'Ghost Song', artist: 'Ghost Artist',
    artists: [{ name: 'Ghost Artist', id: 'UCGhost00004', thumb: '' }],
    album: { id: 'ALBGHOST001', name: 'Ghost Album', artist: 'Ghost Artist', thumb: 'https://example.test/ghost-album.jpg' },
    thumb: 'https://example.test/ghost-track.jpg', duration: 200, explicit: false,
  },
};
window.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const method = String((init && init.method) || 'GET').toUpperCase();
  let body = null;
  if (init && typeof init.body === 'string') {
    try { body = JSON.parse(init.body); } catch { body = init.body; }
  }
  artLog.push({ method: method, url: url, body: body });
  const path = url.replace(/^https?:\/\/[^/]+/, '');
  if (method === 'POST' && path === '/api/history') {
    return Promise.resolve(jsonRes({
      ok: true, entryId: (body && body.entryId) || '', playedAt: new Date().toISOString(), source: 'on_this_pc',
    }));
  }
  if (method === 'PATCH' && path.startsWith('/api/history/')) {
    return Promise.resolve(jsonRes({ ok: true, listenedSeconds: (body && body.listenedSeconds) || 0 }));
  }
  if (method === 'POST' && path === '/api/stats') return Promise.resolve(jsonRes({ ok: true }));
  if (method === 'GET' && path === '/api/downloads' && artDownloadsOverride) {
    return Promise.resolve(jsonRes(artDownloadsOverride));
  }
  if (path.startsWith('/api/lyrics')) return Promise.resolve(jsonRes({ found: false, synced: [], plain: '' }));
  if (path.startsWith('/api/radio/')) return Promise.resolve(jsonRes([]));
  if (path.startsWith('/api/cache/audio')) return Promise.resolve(jsonRes({ ok: true }));
  if (path.startsWith('/api/artist/')) {
    const id = decodeURIComponent(path.slice('/api/artist/'.length).split('?')[0]);
    const page = artistPages[id];
    if (page) return Promise.resolve(jsonRes(page));
    return Promise.resolve(jsonRes({ error: 'not found' }, 404));
  }
  if (path.startsWith('/api/track/')) {
    const id = decodeURIComponent(path.slice('/api/track/'.length).split('?')[0]);
    if (trackPages[id]) return Promise.resolve(jsonRes(trackPages[id]));
    return Promise.resolve(jsonRes({ id: id }));
  }
  return realFetch(input, init);
};

const artNow = new Date();
const artAt = (h, m) => new Date(artNow.getFullYear(), artNow.getMonth(), artNow.getDate(), h, m, 0).toISOString();
const artTr = (id, title, artist, artists, album, thumb, extra) =>
  Object.assign({
    id: id, title: title, artist: artist, artists: artists || [], album: album || null,
    thumb: thumb || '', duration: 200, explicit: false, type: 'song',
  }, extra || {});
const artSeed = () => {
  const novaArtists = [{ name: 'Nova', id: 'UCnova000001', thumb: 'https://example.test/nova-artist.jpg' }];
  const orbitArtists = [{ name: 'Orbit', id: 'UCorbit00002', thumb: '' }];
  const failArtists = [{ name: 'Fail Artist', id: 'UCFailArtist09', thumb: '' }];
  const novaAlbum = { id: 'ALBARTNova1', name: 'Nova Album', artist: 'Nova', thumb: 'https://example.test/nova-album.jpg' };
  const orbitAlbum = { id: 'ALBARTOrbit', name: 'Orbit Album', artist: 'Orbit', thumb: '' };
  const failAlbum = { id: 'ALBARTFail1', name: 'Fail Album', artist: 'Fail Artist', thumb: 'https://missing.example.test/fail-cover.jpg' };
  const ghostAlbum = { id: '', name: 'Ghost Album', artist: 'Ghost Artist', thumb: '' };
  const legacyAlbum = { id: '', name: 'Legacy Album', artist: 'Legacy Artist', thumb: 'https://example.test/legacy-album.jpg' };
  return [
    artTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, 'https://example.test/nova-track.jpg', { entryId: 'ar_n1', playedAt: artAt(9, 0), source: 'on_this_pc', listenedSeconds: 180 }),
    artTr('orbitTrack1', 'Orbit Song', 'Orbit', orbitArtists, orbitAlbum, '', { entryId: 'ar_o1', playedAt: artAt(9, 10), source: 'on_this_pc', listenedSeconds: 180 }),
    artTr('orbitTrack1', 'Orbit Song', 'Orbit', orbitArtists, orbitAlbum, '', { entryId: 'ar_o2', playedAt: artAt(9, 20), source: 'on_this_pc', listenedSeconds: 180 }),
    artTr('badTrack001', 'Fail Song', 'Fail Artist', failArtists, failAlbum, '', { entryId: 'ar_f1', playedAt: artAt(9, 30), source: 'on_this_pc', listenedSeconds: 90 }),
    artTr('ghostTrack1', 'Ghost Song', 'Ghost Artist', [], ghostAlbum, '', { entryId: 'ar_g1', playedAt: artAt(9, 40), source: 'on_this_pc', listenedSeconds: 90 }),
    artTr('legacyTrack', 'Legacy Song', 'Legacy Artist', [], legacyAlbum, '', { entryId: 'ar_l1', playedAt: artAt(9, 50), source: 'on_this_pc', listenedSeconds: 90 }),
    artTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, 'https://example.test/nova-track.jpg', { entryId: 'ar_n2', playedAt: artAt(10, 0), source: 'on_this_pc', listenedSeconds: 180 }),
    artTr('novaTrack01', 'Nova Song', 'Nova', novaArtists, novaAlbum, 'https://example.test/nova-track.jpg', { entryId: 'ar_n3', playedAt: artAt(10, 10), source: 'on_this_pc', listenedSeconds: 180 }),
  ];
};
const countCalls = (method, part) =>
  artLog.filter((c) => c.method === method && c.url.includes(part)).length;
// The stats page is taller than the viewport; force deferred lazy images to
// load now so the probe observes the real ladder without scrolling each card.
const eagerAll = () => $$('#view img.art').forEach((img) => { img.loading = 'eager'; });
const imgOf = (sel) => $(sel + ' img.art');
const imgSrcIs = (img, logical) => {
  if (!img) return false;
  const src = img.getAttribute('src') || '';
  return src === '/api/image?url=' + encodeURIComponent(logical) || src === logical;
};
const avatarOf = (sel) => $(sel + ' .stats-avatar');
const waitLoaded = (img, timeout) => waitFor(() => Boolean(img) && img.classList.contains('is-loaded'), timeout || 4000);

const report = {};

// ---- Task 1.2: row accent custom properties in synthetic models ----
// This block only exercises the views + CSS layer; the live async
// accentFromImage sampling end-to-end assertions follow below.
const hueOfRgb = (color) => {
  const r = color[0] / 255, g = color[1] / 255, b = color[2] / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (!d) return 0;
  let h;
  if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return ((h * 60) % 360 + 360) % 360;
};
const hueDist = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const rgbOfHex = (hex) => {
  const v = String(hex || '').replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
};
const parseCssRgb = (value) => {
  const text = String(value || '');
  const m = text.match(/rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)/i);
  if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2])), Math.round(Number(m[3]))];
  const srgb = text.match(/color\(srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/i);
  if (srgb) return [Math.round(Number(srgb[1]) * 255), Math.round(Number(srgb[2]) * 255), Math.round(Number(srgb[3]) * 255)];
  return null;
};
const lastCssRgb = (value) => {
  const m = String(value || '').match(/rgba?\([^)]*\)|color\(srgb[^)]*\)/gi);
  if (!m || !m.length) return null;
  return parseCssRgb(m[m.length - 1]);
};
const contrastOnCard = (rgb) => stats.contrastRatio(rgb[0], rgb[1], rgb[2], 22, 21, 24);
const hslToRgbTriple = (h, s, l) => {
  const hh = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((hh / 60) % 2 - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (hh < 60) { r = c; g = x; }
  else if (hh < 120) { r = x; g = c; }
  else if (hh < 180) { g = c; b = x; }
  else if (hh < 240) { g = x; b = c; }
  else if (hh < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
};
const nearRgb = (a, b, tol = 2) => Boolean(a) && Boolean(b) && a.every((v, i) => Math.abs(v - b[i]) <= tol);
const normalizedValue = (value) => String(value || '').trim().replace(/\s+/g, ' ');

const accOrange = { hex: '#ff5722', rgb: '255, 87, 34' };
const accBlue = { hex: '#42a5f5', rgb: '66, 165, 245' };
const synthTrackModel = (extra) => {
  const id = extra && extra.id ? extra.id : 'synthTrack1';
  const row = {
    id: id,
    title: 'Synth Track',
    artist: 'Synth Artist',
    playsLabel: '3 plays',
    barPercent: 64,
    track: {
      id: id,
      title: 'Synth Track',
      artist: 'Synth Artist',
      artists: [{ name: 'Synth Artist', id: '' }],
      album: { id: '', name: 'Synth Album', artist: 'Synth Artist', thumb: '' },
      thumb: '', duration: 180, explicit: false, type: 'song',
    },
  };
  return Object.assign(row, extra || {});
};
const synthArtistModel = (extra) => Object.assign({
  name: 'Synth Artist',
  artistId: '',
  initial: 'S',
  hue: 123,
  barPercent: 55,
  playsLabel: '2 plays',
}, extra || {});
const renderCard = (html) => new DOMParser().parseFromString(html, 'text/html').body;
const trackRowFrom = (html) => renderCard(html).querySelector('.stats-track-item');
const artistRowFrom = (html) => renderCard(html).querySelector('.stats-artist-item');

const plainTrackRow = trackRowFrom(views.statsTopTracksCard({ topTracks: [synthTrackModel()] }));
const plainTrackBar = plainTrackRow ? plainTrackRow.querySelector('.stats-track-bar i') : null;
check('synthetic track row renders', Boolean(plainTrackRow));
check('track row without accent emits no --row-accent/-rgb',
  Boolean(plainTrackRow) &&
  plainTrackRow.style.getPropertyValue('--row-accent').trim() === '' &&
  plainTrackRow.style.getPropertyValue('--row-accent-rgb').trim() === '',
  plainTrackRow && plainTrackRow.getAttribute('style'));
check('track row without accent preserves bar width',
  Boolean(plainTrackBar) && plainTrackBar.style.width === '64%',
  plainTrackBar && plainTrackBar.style.width);

const orangeSafe = stats.safeTrackAccent(accOrange);
const blueSafe = stats.safeTrackAccent(accBlue);
const accTrackRow = trackRowFrom(views.statsTopTracksCard({
  topTracks: [synthTrackModel({ id: 'synthTrackAcc', accent: accOrange, barPercent: 72 })],
}));
const accTrackBar = accTrackRow ? accTrackRow.querySelector('.stats-track-bar i') : null;
check('track row with accent emits safe helper hex + rgb on the row',
  Boolean(accTrackRow) &&
  accTrackRow.style.getPropertyValue('--row-accent').trim() === orangeSafe.hex &&
  normalizedValue(accTrackRow.style.getPropertyValue('--row-accent-rgb')) === orangeSafe.rgb,
  accTrackRow && accTrackRow.getAttribute('style'));
check('track row with accent keeps non-zero bar width and row chrome',
  Boolean(accTrackBar) && parseFloat(accTrackBar.style.width) > 0 &&
  accTrackBar.style.width === '72%' &&
  Boolean(accTrackRow) && accTrackRow.classList.contains('stats-track-item') &&
  accTrackRow.getAttribute('role') === 'button' &&
  accTrackRow.getAttribute('data-action') === 'play-track' &&
  accTrackRow.getAttribute('data-context') === 'stats-top-tracks' &&
  accTrackRow.querySelectorAll('button.stats-row-play, button.stats-row-menu').length === 2,
  accTrackRow && accTrackRow.getAttribute('style'));
check('two chromatic track accents produce hues >=20 deg apart',
  hueDist(orangeSafe.hue, blueSafe.hue) >= 20, [orangeSafe.hue, blueSafe.hue]);

const plainArtistRow = artistRowFrom(views.statsTopArtistsCard({ topArtists: [synthArtistModel()] }));
const plainArtistBar = plainArtistRow ? plainArtistRow.querySelector('.stats-artist-bar i') : null;
check('artist row without accent keeps --hue only, no row vars',
  Boolean(plainArtistRow) &&
  plainArtistRow.style.getPropertyValue('--hue').trim() === '123' &&
  plainArtistRow.style.getPropertyValue('--row-hue').trim() === '' &&
  plainArtistRow.style.getPropertyValue('--row-accent').trim() === '' &&
  plainArtistRow.style.getPropertyValue('--row-accent-rgb').trim() === '',
  plainArtistRow && plainArtistRow.getAttribute('style'));
check('artist row without accent preserves bar width',
  Boolean(plainArtistBar) && plainArtistBar.style.width === '55%',
  plainArtistBar && plainArtistBar.style.width);

const artistSafeBlue = stats.safeArtistAccent(accBlue, 'Synth Artist');
const artistSafeOrange = stats.safeArtistAccent(accOrange, 'Synth Artist');
const accArtistRow = artistRowFrom(views.statsTopArtistsCard({
  topArtists: [synthArtistModel({ accent: accBlue, barPercent: 61 })],
}));
const accArtistBar = accArtistRow ? accArtistRow.querySelector('.stats-artist-bar i') : null;
check('artist row with accent emits existing --hue plus safe row hue/accent',
  Boolean(accArtistRow) &&
  accArtistRow.style.getPropertyValue('--hue').trim() === '123' &&
  accArtistRow.style.getPropertyValue('--row-hue').trim() === String(artistSafeBlue.hue) &&
  accArtistRow.style.getPropertyValue('--row-accent').trim() === artistSafeBlue.hex &&
  normalizedValue(accArtistRow.style.getPropertyValue('--row-accent-rgb')) === artistSafeBlue.rgb,
  accArtistRow && accArtistRow.getAttribute('style'));
check('artist row with accent keeps bar width, data attrs and avatar',
  Boolean(accArtistBar) && accArtistBar.style.width === '61%' &&
  Boolean(accArtistRow) &&
  accArtistRow.getAttribute('data-action') === 'open-artist' &&
  accArtistRow.getAttribute('data-id') === '' &&
  accArtistRow.getAttribute('data-name') === 'Synth Artist' &&
  Boolean(accArtistRow.querySelector('.stats-avatar')),
  accArtistRow && accArtistRow.getAttribute('style'));
check('two distinct artist accents yield hues >=20 deg apart',
  hueDist(artistSafeOrange.hue, artistSafeBlue.hue) >= 20,
  [artistSafeOrange.hue, artistSafeBlue.hue]);
check('artist safe accents meet >=3:1 contrast vs #161518',
  contrastOnCard(rgbOfHex(artistSafeOrange.hex)) >= 3 &&
  contrastOnCard(rgbOfHex(artistSafeBlue.hex)) >= 3,
  [contrastOnCard(rgbOfHex(artistSafeOrange.hex)).toFixed(2), contrastOnCard(rgbOfHex(artistSafeBlue.hex)).toFixed(2)]);
report.rowAccentsSynthetic = {
  trackHues: [orangeSafe.hue, blueSafe.hue],
  artistHues: [artistSafeOrange.hue, artistSafeBlue.hue],
};

const prevDownloads = state.downloads;
const prevHistory = state.library.history;
state.downloads = [];
state.library.history = artSeed();
state.player.queue = [];
state.player.index = -1;
state.player.current = null;
state.player.context = null;
state.player.related = [];
await openRoot();
click($('#view [data-action="settings-open"][data-page="stats"]'));
await waitFor(() => Boolean($('#view .stats-page')));
await sleep(100);
eagerAll();

// ---- persisted artwork renders immediately ----
const novaAvatar = avatarOf('.stats-artist-item[data-id="UCnova000001"]');
const novaAvatarImg = novaAvatar ? novaAvatar.querySelector('img.art') : null;
check('persisted artist thumb renders as proxied img', imgSrcIs(novaAvatarImg, 'https://example.test/nova-artist.jpg'), novaAvatarImg && novaAvatarImg.getAttribute('src'));
check('persisted artist avatar marked has-art', Boolean(novaAvatar && novaAvatar.classList.contains('has-art')));
await waitLoaded(novaAvatarImg);
check('persisted artist image loads', Boolean(novaAvatarImg && novaAvatarImg.classList.contains('is-loaded')));
const novaRowImg = imgOf('.stats-track-item[data-id="novaTrack01"]');
check('persisted track thumb renders via imageSrc', imgSrcIs(novaRowImg, 'https://example.test/nova-track.jpg'), novaRowImg && novaRowImg.getAttribute('src'));
const novaAlbumImg = imgOf('.stats-album-card[data-track-id="novaTrack01"]');
check('persisted album thumb renders via imageSrc', imgSrcIs(novaAlbumImg, 'https://example.test/nova-album.jpg'), novaAlbumImg && novaAlbumImg.getAttribute('src'));
check('persisted artist skips artist page lookup', countCalls('GET', '/api/artist/UCnova000001') === 0);

// ---- lazy artist thumbnail lookup + bounded cache ----
const orbitAvatarSel = '.stats-artist-item[data-id="UCorbit00002"]';
const orbitBefore = avatarOf(orbitAvatarSel);
await waitFor(() => {
  const av = avatarOf(orbitAvatarSel);
  return Boolean(av && av.querySelector('img.art'));
}, 4000);
const orbitAvatar = avatarOf(orbitAvatarSel);
const orbitImg = orbitAvatar ? orbitAvatar.querySelector('img.art') : null;
check('lazy artist lookup patches avatar art', imgSrcIs(orbitImg, 'https://example.test/orbit-artist.jpg'), orbitImg && orbitImg.getAttribute('src'));
await waitLoaded(orbitImg);
check('lazy artist image marks avatar loaded', Boolean(orbitImg && orbitImg.classList.contains('is-loaded')));
check('artist lookup deduped across cards', countCalls('GET', '/api/artist/UCorbit00002') === 1, countCalls('GET', '/api/artist/UCorbit00002'));
check('artist thumb cached by id', s.hasArtistThumb('UCorbit00002') && s.artistThumb('UCorbit00002') === 'https://example.test/orbit-artist.jpg', s.artistThumb('UCorbit00002'));
check('discovery avatar shares resolved art', Boolean($$('.stats-discovery-item[data-id="UCorbit00002"] .stats-avatar img.art').length));
report.persisted = true;
report.lazyArtist = { calls: countCalls('GET', '/api/artist/UCorbit00002'), cached: true };

// ---- legacy entry without artist id falls back to album artwork ----
const legacyAvatar = avatarOf('.stats-artist-item[data-name="Legacy Artist"]');
const legacyAvatarImg = legacyAvatar ? legacyAvatar.querySelector('img.art') : null;
check('legacy avatar falls back to album art', imgSrcIs(legacyAvatarImg, 'https://example.test/legacy-album.jpg'), legacyAvatarImg && legacyAvatarImg.getAttribute('src'));
await waitLoaded(legacyAvatarImg);
check('legacy album fallback image loads', Boolean(legacyAvatarImg && legacyAvatarImg.classList.contains('is-loaded')));
check('legacy entry with album thumb skips track lookup', countCalls('GET', '/api/track/legacyTrack') === 0);

// ---- failed artist lookup caches miss and uses fallback artwork ----
const failAvatarSel = '.stats-artist-item[data-id="UCFailArtist09"]';
await waitFor(() => countCalls('GET', '/api/artist/UCFailArtist09') >= 1 && s.hasArtistThumb('UCFailArtist09'), 4000);
await waitFor(() => Boolean($(failAvatarSel + ' .stats-avatar img.art')), 3000);
const failAvatar = avatarOf(failAvatarSel);
const failAvatarImg = failAvatar ? failAvatar.querySelector('img.art') : null;
check('failed artist lookup falls back to album art', imgSrcIs(failAvatarImg, 'https://missing.example.test/fail-cover.jpg'), failAvatarImg && failAvatarImg.getAttribute('src'));
check('failed artist lookup cached as miss', s.hasArtistThumb('UCFailArtist09') && s.artistThumb('UCFailArtist09') === '');
check('failed artist lookup called once', countCalls('GET', '/api/artist/UCFailArtist09') === 1, countCalls('GET', '/api/artist/UCFailArtist09'));
await waitFor(() => Boolean(failAvatarImg && failAvatarImg.classList.contains('is-failed')), 5000);
check('broken fallback image hides behind initial', Boolean(failAvatarImg && failAvatarImg.classList.contains('is-failed') && !failAvatarImg.classList.contains('is-loaded')));
report.failedArtist = { calls: countCalls('GET', '/api/artist/UCFailArtist09'), missCached: true };

// ---- broken track/album artwork advances the ladder then fails cleanly ----
const badRowImg = imgOf('.stats-track-item[data-id="badTrack001"]');
const badAlbumImg = imgOf('.stats-album-card[data-track-id="badTrack001"]');
check('broken track uses album thumb as first candidate', Boolean(badRowImg) && (badRowImg.dataset.artOriginal || '').includes('fail-cover.jpg'), badRowImg && badRowImg.dataset.artOriginal);
check('broken album card candidate is the album thumb', Boolean(badAlbumImg) && (badAlbumImg.dataset.artOriginal || '').includes('fail-cover.jpg'), badAlbumImg && badAlbumImg.dataset.artOriginal);
await waitFor(() => Boolean(badRowImg && badRowImg.classList.contains('is-failed')), 6000);
await waitFor(() => Boolean(badAlbumImg && badAlbumImg.classList.contains('is-failed')), 6000);
check('broken track art ends failed after retry', Boolean(badRowImg && badRowImg.classList.contains('is-failed') && badRowImg.dataset.artRetried === '1' && !badRowImg.classList.contains('is-loaded')), badRowImg && { cls: badRowImg.className, retried: badRowImg.dataset.artRetried });
check('broken album art ends failed after retry', Boolean(badAlbumImg && badAlbumImg.classList.contains('is-failed') && badAlbumImg.dataset.artRetried === '1' && !badAlbumImg.classList.contains('is-loaded')), badAlbumImg && { cls: badAlbumImg.className, retried: badAlbumImg.dataset.artRetried });
check('broken art keeps its fallback element', Boolean($('.stats-track-item[data-id="badTrack001"] .stats-art .art-fallback')) && Boolean($('.stats-album-card[data-track-id="badTrack001"] .stats-album-art .art-fallback')));

// ---- ytimg id ladder: step 0 fails, step 1 loads (ghostTrack1 mqdefault 404) ----
const ghostRowImg = imgOf('.stats-track-item[data-id="ghostTrack1"]');
check('missing thumb builds ytimg ladder', Boolean(ghostRowImg) && (ghostRowImg.dataset.artOriginal || '').includes('i.ytimg.com/vi/ghostTrack1/mqdefault.jpg'), ghostRowImg && ghostRowImg.dataset.artOriginal);
await waitFor(() => Boolean(ghostRowImg && ghostRowImg.classList.contains('is-loaded') && ghostRowImg.dataset.artStep === '1'), 5000);
check('ladder advances to second candidate and loads', Boolean(ghostRowImg && ghostRowImg.classList.contains('is-loaded') && ghostRowImg.dataset.artStep === '1' && !ghostRowImg.classList.contains('is-failed')), ghostRowImg && { cls: ghostRowImg.className, step: ghostRowImg.dataset.artStep });
report.ladder = { original: ghostRowImg && ghostRowImg.dataset.artOriginal, step: ghostRowImg && ghostRowImg.dataset.artStep };

// ---- lazy /api/track/:id hydration: in-memory only, one call per id ----
await waitFor(() => {
  const entry = state.library.history.find((e) => e.id === 'ghostTrack1');
  return Boolean(entry && entry.album && entry.album.id === 'ALBGHOST001');
}, 5000);
const ghostEntry = state.library.history.find((e) => e.id === 'ghostTrack1');
eq('hydration patches history album + thumb in memory', [ghostEntry && ghostEntry.album && ghostEntry.album.id, ghostEntry && ghostEntry.thumb], ['ALBGHOST001', 'https://example.test/ghost-track.jpg']);
check('hydration patches album link data-id', $('.stats-track-item[data-id="ghostTrack1"] .album-link')?.dataset.id === 'ALBGHOST001', $('.stats-track-item[data-id="ghostTrack1"] .album-link')?.dataset.id || '');
eq('hydration call counts', [countCalls('GET', '/api/track/orbitTrack1'), countCalls('GET', '/api/track/ghostTrack1'), countCalls('GET', '/api/track/legacyTrack')], [1, 1, 0]);
eq('hydration never writes history', [countCalls('POST', '/api/history'), countCalls('PATCH', '/api/history')], [0, 0]);
const ghostAvatar = avatarOf('.stats-artist-item[data-name="Ghost Artist"]');
check('legacy entry with no art keeps initial only', Boolean(ghostAvatar) && !ghostAvatar.querySelector('img.art') && (ghostAvatar.textContent || '').trim() === 'G', ghostAvatar && ghostAvatar.textContent);
check('ghost artist missing until next render', countCalls('GET', '/api/artist/UCGhost00004') === 0);
report.hydration = { orbit: countCalls('GET', '/api/track/orbitTrack1'), ghost: countCalls('GET', '/api/track/ghostTrack1'), writes: 0 };

// ---- Task 1.2: live fallback bars, row-variable plumbing and clean broken states ----
// This block exercises only the views + CSS layer on the real rendered stats
// page; the Task 1.3 block below drives the real accentFromImage path with
// mocked artwork. New console errors from the artwork phase are caught by the
// driver's global client.errors check.
const barComputedColor = (bar) => {
  if (!bar) return null;
  const cs = getComputedStyle(bar);
  const fromGradient = lastCssRgb(cs.backgroundImage);
  return fromGradient || parseCssRgb(cs.backgroundColor);
};
const rowVisible = (row) => {
  if (!row || row.closest('[hidden]')) return false;
  const rect = row.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const cs = getComputedStyle(row);
  return cs.display !== 'none' && cs.visibility !== 'hidden';
};
const liveTrackRows = $$('.stats-top-tracks-card .stats-track-item');
const liveArtistRows = $$('.stats-top-artists-card .stats-artist-item');
check('live stats top rows exist for artwork fallback checks',
  liveTrackRows.length > 0 && liveArtistRows.length > 0,
  [liveTrackRows.length, liveArtistRows.length]);

const visibleTrackRows = liveTrackRows.filter(rowVisible);
const trackFallback = visibleTrackRows.map((row) => {
  const bar = row.querySelector('.stats-track-bar i');
  const cs = bar ? getComputedStyle(bar) : null;
  const color = barComputedColor(bar);
  return {
    id: row.getAttribute('data-id') || '',
    inlineWidth: bar ? bar.style.width : '',
    nonZeroWidth: Boolean(bar) && parseFloat(bar.style.width) > 0,
    visibleColor: Boolean(cs) && cs.backgroundImage !== 'none' && Boolean(color) && parseFloat(cs.opacity) > 0,
    contrast: color ? contrastOnCard(color) : 0,
  };
});
check('every visible track row has non-zero inline bar width and a visible colour',
  trackFallback.length > 0 && trackFallback.every((r) => r.nonZeroWidth && r.visibleColor),
  trackFallback);
check('track fallback bar colours stay >=3:1 against #161518',
  trackFallback.every((r) => r.contrast >= 3),
  trackFallback.map((r) => [r.id, r.contrast.toFixed(2)]));
const fallbackTrackRows = visibleTrackRows.filter((row) =>
  ['orbitTrack1', 'badTrack001', 'ghostTrack1'].includes(row.getAttribute('data-id') || '')
);
check('rows with absent/failed artwork keep non-blank fallback bars',
  fallbackTrackRows.length >= 2 && fallbackTrackRows.every((row) => {
    const bar = row.querySelector('.stats-track-bar i');
    const color = barComputedColor(bar);
    return Boolean(bar) && parseFloat(bar.style.width) > 0 && Boolean(color) && contrastOnCard(color) >= 3;
  }),
  fallbackTrackRows.map((row) => row.getAttribute('data-id')));

const visibleArtistRows = liveArtistRows.filter(rowVisible);
const artistFallback = visibleArtistRows.map((row) => {
  const bar = row.querySelector('.stats-artist-bar i');
  const barCs = bar ? getComputedStyle(bar) : null;
  const barColor = bar ? parseCssRgb(barCs.backgroundColor) : null;
  const av = row.querySelector('.stats-avatar');
  const avCs = av ? getComputedStyle(av) : null;
  const avColor = avCs ? parseCssRgb(avCs.color) : null;
  const avBorder = avCs ? parseCssRgb(avCs.borderTopColor) : null;
  const avBg = avCs ? parseCssRgb(avCs.backgroundColor) : null;
  return {
    name: row.getAttribute('data-name') || '',
    inlineWidth: bar ? bar.style.width : '',
    nonZeroWidth: Boolean(bar) && parseFloat(bar.style.width) > 0,
    visibleBar: Boolean(barCs) && Boolean(barColor) && parseFloat(barCs.opacity) > 0,
    contrast: barColor ? contrastOnCard(barColor) : 0,
    avatarColours: Boolean(avColor && avBorder && avBg),
    avatarContrast: avColor ? contrastOnCard(avColor) : 0,
  };
});
check('every visible artist row has non-zero inline bar width and a visible bar colour',
  artistFallback.length > 0 && artistFallback.every((r) => r.nonZeroWidth && r.visibleBar),
  artistFallback);
check('artist fallback bar colours stay >=3:1 against #161518',
  artistFallback.every((r) => r.contrast >= 3),
  artistFallback.map((r) => [r.name, r.contrast.toFixed(2)]));
check('artist avatar fallback border/background/foreground resolve cleanly',
  artistFallback.every((r) => r.avatarColours),
  artistFallback.map((r) => [r.name, r.avatarColours]));
check('artist avatar fallback foreground colours stay >=3:1 against #161518',
  artistFallback.every((r) => r.avatarContrast >= 3),
  artistFallback.map((r) => [r.name, r.avatarContrast.toFixed(2)]));

const visibleBrokenImages = $$('#view img.art').filter((img) => {
  const cs = getComputedStyle(img);
  const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
  if (!visible) return false;
  if (img.classList.contains('is-failed')) return true;
  return img.complete && img.naturalWidth === 0;
});
check('no broken image is visible in the stats artwork fallback states',
  visibleBrokenImages.length === 0,
  visibleBrokenImages.map((img) => img.getAttribute('src') || ''));
const knownBrokenSelectors = [
  '.stats-artist-item[data-id="UCFailArtist09"] .stats-avatar img.art',
  '.stats-track-item[data-id="badTrack001"] .stats-art img.art',
];
const knownBrokenVisible = knownBrokenSelectors.filter((sel) => {
  const img = $(sel);
  if (!img) return false;
  const cs = getComputedStyle(img);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
});
check('failed artwork stays hidden behind its fallback element',
  knownBrokenVisible.length === 0 && knownBrokenSelectors.every((sel) => Boolean($(sel))),
  { visible: knownBrokenVisible, present: knownBrokenSelectors.map((sel) => Boolean($(sel))) });

// CSS row-variable plumbing on real rendered rows: live async sampling is wired
// in Task 1.3, so temporarily set row variables and confirm computed styles.
const trackPlumbRows = visibleTrackRows.slice(0, 2);
check('two live track rows available for row-variable plumbing', trackPlumbRows.length === 2, trackPlumbRows.length);
if (trackPlumbRows.length === 2) {
  const bars = trackPlumbRows.map((row) => row.querySelector('.stats-track-bar i'));
  const beforeImages = bars.map((bar) => getComputedStyle(bar).backgroundImage);
  const savedTrackVars = trackPlumbRows.map((row) => ({
    accent: row.style.getPropertyValue('--row-accent'),
    rgb: row.style.getPropertyValue('--row-accent-rgb'),
  }));
  trackPlumbRows[0].style.setProperty('--row-accent', accOrange.hex);
  trackPlumbRows[0].style.setProperty('--row-accent-rgb', accOrange.rgb);
  trackPlumbRows[1].style.setProperty('--row-accent', accBlue.hex);
  trackPlumbRows[1].style.setProperty('--row-accent-rgb', accBlue.rgb);
  const tempImages = bars.map((bar) => getComputedStyle(bar).backgroundImage);
  const tempColors = bars.map((bar) => barComputedColor(bar));
  check('live track rows pipe temporary --row-accent/-rgb into the bar gradient',
    Boolean(tempColors[0] && tempColors[1]) &&
    tempImages.every((img) => img !== 'none') &&
    tempColors[0].join(',') === rgbOfHex(accOrange.hex).join(',') &&
    tempColors[1].join(',') === rgbOfHex(accBlue.hex).join(','),
    tempImages);
  check('two distinct row accents give live track bar hues >=20 deg apart',
    Boolean(tempColors[0] && tempColors[1]) &&
    hueDist(hueOfRgb(tempColors[0]), hueOfRgb(tempColors[1])) >= 20,
    tempColors.map((c) => (c ? hueOfRgb(c).toFixed(1) : 'none')));
  check('temporary track row accents meet >=3:1 contrast vs #161518',
    Boolean(tempColors[0] && tempColors[1]) &&
    contrastOnCard(tempColors[0]) >= 3 && contrastOnCard(tempColors[1]) >= 3,
    tempColors.map((c) => (c ? contrastOnCard(c).toFixed(2) : 'none')));
  trackPlumbRows.forEach((row, i) => {
    if (savedTrackVars[i].accent) row.style.setProperty('--row-accent', savedTrackVars[i].accent);
    else row.style.removeProperty('--row-accent');
    if (savedTrackVars[i].rgb) row.style.setProperty('--row-accent-rgb', savedTrackVars[i].rgb);
    else row.style.removeProperty('--row-accent-rgb');
  });
  const restoredImages = bars.map((bar) => getComputedStyle(bar).backgroundImage);
  check('track rows return to fallback bar colours after removing temporary row vars',
    restoredImages[0] === beforeImages[0] && restoredImages[1] === beforeImages[1],
    { before: beforeImages, restored: restoredImages });
}

const artistPlumbRows = visibleArtistRows.slice(0, 2);
check('two live artist rows available for row-variable plumbing', artistPlumbRows.length === 2, artistPlumbRows.length);
if (artistPlumbRows.length === 2) {
  const readArtistRow = (row) => {
    const bar = row.querySelector('.stats-artist-bar i');
    const av = row.querySelector('.stats-avatar');
    const barCs = getComputedStyle(bar);
    const avCs = getComputedStyle(av);
    return {
      barBg: barCs.backgroundColor,
      barRgb: parseCssRgb(barCs.backgroundColor),
      borderRgb: parseCssRgb(avCs.borderTopColor),
      bgRgb: parseCssRgb(avCs.backgroundColor),
      colorRgb: parseCssRgb(avCs.color),
    };
  };
  const artistBefore = artistPlumbRows.map(readArtistRow);
  const savedArtistVars = artistPlumbRows.map((row) => ({
    hue: row.style.getPropertyValue('--row-hue'),
    accent: row.style.getPropertyValue('--row-accent'),
  }));
  artistPlumbRows[0].style.setProperty('--row-hue', '14');
  artistPlumbRows[0].style.setProperty('--row-accent', accOrange.hex);
  artistPlumbRows[1].style.setProperty('--row-hue', '207');
  artistPlumbRows[1].style.setProperty('--row-accent', accBlue.hex);
  const artistTemp = artistPlumbRows.map(readArtistRow);
  check('live artist rows pipe temporary --row-accent into the bar background',
    Boolean(artistTemp[0].barRgb && artistTemp[1].barRgb) &&
    artistTemp[0].barRgb.join(',') === rgbOfHex(accOrange.hex).join(',') &&
    artistTemp[1].barRgb.join(',') === rgbOfHex(accBlue.hex).join(','),
    artistTemp.map((t) => t.barBg));
  check('live artist avatars resolve border/background/foreground from temporary --row-hue',
    nearRgb(artistTemp[0].borderRgb, hslToRgbTriple(14, 0.65, 0.65)) &&
    nearRgb(artistTemp[1].borderRgb, hslToRgbTriple(207, 0.65, 0.65)) &&
    nearRgb(artistTemp[0].bgRgb, hslToRgbTriple(14, 0.55, 0.55)) &&
    nearRgb(artistTemp[1].bgRgb, hslToRgbTriple(207, 0.55, 0.55)) &&
    nearRgb(artistTemp[0].colorRgb, hslToRgbTriple(14, 0.85, 0.80)) &&
    nearRgb(artistTemp[1].colorRgb, hslToRgbTriple(207, 0.85, 0.80)),
    artistTemp);
  check('live artist rows show distinct bar and avatar colours for the two row accents',
    Boolean(
      artistTemp[0].colorRgb && artistTemp[1].colorRgb &&
      artistTemp[0].borderRgb && artistTemp[1].borderRgb &&
      artistTemp[0].bgRgb && artistTemp[1].bgRgb &&
      artistTemp[0].barRgb && artistTemp[1].barRgb
    ) &&
    hueDist(hueOfRgb(artistTemp[0].colorRgb), hueOfRgb(artistTemp[1].colorRgb)) >= 20 &&
    artistTemp[0].borderRgb.join(',') !== artistTemp[1].borderRgb.join(',') &&
    artistTemp[0].bgRgb.join(',') !== artistTemp[1].bgRgb.join(',') &&
    artistTemp[0].barRgb.join(',') !== artistTemp[1].barRgb.join(','),
    artistTemp);
  artistPlumbRows.forEach((row, i) => {
    if (savedArtistVars[i].hue) row.style.setProperty('--row-hue', savedArtistVars[i].hue);
    else row.style.removeProperty('--row-hue');
    if (savedArtistVars[i].accent) row.style.setProperty('--row-accent', savedArtistVars[i].accent);
    else row.style.removeProperty('--row-accent');
  });
  const artistRestored = artistPlumbRows.map(readArtistRow);
  check('artist rows return to fallback colours after removing temporary row vars',
    artistRestored.every((r, i) =>
      r.barBg === artistBefore[i].barBg &&
      Boolean(r.borderRgb && artistBefore[i].borderRgb) && r.borderRgb.join(',') === artistBefore[i].borderRgb.join(',') &&
      Boolean(r.bgRgb && artistBefore[i].bgRgb) && r.bgRgb.join(',') === artistBefore[i].bgRgb.join(',') &&
      Boolean(r.colorRgb && artistBefore[i].colorRgb) && r.colorRgb.join(',') === artistBefore[i].colorRgb.join(',')
    ),
    { before: artistBefore, restored: artistRestored });
}
report.fallbackBars = {
  tracks: trackFallback.map((r) => r.id),
  artists: artistFallback.map((r) => r.name),
};

// ---- Task 1.3: live async accentFromImage sampling end-to-end ----
// Mock artwork URLs tagged accent-orange / accent-blue are answered with
// distinct saturated PNGs after a delay (see the CDP Fetch handler), so the
// rows are observed on the fallback first and update in place once the real
// accentFromImage -> safe*Accent -> row custom property -> CSS path resolves.
const accentProp = (row, prop) => (row ? row.style.getPropertyValue(prop).trim() : '');
const accentNormalize = (value) => String(value || '').trim().replace(/\s+/g, ' ');
const accentTrackBarEl = (row) => (row ? row.querySelector('.stats-track-bar i') : null);
const accentArtistBarEl = (row) => (row ? row.querySelector('.stats-artist-bar i') : null);
const accentArtistBarColor = (row) => {
  const bar = accentArtistBarEl(row);
  return bar ? parseCssRgb(getComputedStyle(bar).backgroundColor) : null;
};
const accentAvatarColors = (row) => {
  const avatar = row ? row.querySelector('.stats-avatar') : null;
  if (!avatar) return null;
  const cs = getComputedStyle(avatar);
  return {
    border: parseCssRgb(cs.borderTopColor),
    bg: parseCssRgb(cs.backgroundColor),
    color: parseCssRgb(cs.color),
  };
};
const accentBrokenVisible = (row) => {
  if (!row) return [];
  return $$('img.art', row).filter((img) => {
    const cs = getComputedStyle(img);
    const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
    if (!visible) return false;
    return img.classList.contains('is-failed') || (img.complete && img.naturalWidth === 0);
  });
};
const accentSeedRows = () => {
  const orangeArtist = [{ name: 'Amber Artist', id: 'UCAmber00001', thumb: 'https://example.test/accent-orange-artist.jpg' }];
  const blueArtist = [{ name: 'Cobalt Artist', id: 'UCCobalt0001', thumb: 'https://example.test/accent-blue-artist.jpg' }];
  const brokenArtist = [{ name: 'Broken Accent Artist', id: 'UCBroken0001', thumb: 'https://missing.example.test/broken-accent-artist.jpg' }];
  const neutralArtist = [{ name: 'Grey Artist', id: 'UCGrey000001', thumb: 'https://example.test/accent-neutral-artist.jpg' }];
  const nullArtist = [{ name: 'Null Artist', id: 'UCNull000001', thumb: 'https://example.test/accent-null-artist.jpg' }];
  const rows = [];
  let tick = 0;
  const add = (count, id, title, artist, artists, thumb) => {
    for (let i = 0; i < count; i += 1) {
      tick += 1;
      rows.push(artTr(id, title, artist, artists, null, thumb, {
        entryId: 'ar_acc_' + id + '_' + i,
        playedAt: artAt(11, tick),
        source: 'on_this_pc',
        listenedSeconds: 120,
      }));
    }
  };
  add(5, 'accOrange01', 'Orange Song', 'Amber Artist', orangeArtist, 'https://example.test/accent-orange-cover.jpg');
  add(4, 'accBlue0001', 'Blue Song', 'Cobalt Artist', blueArtist, 'https://example.test/accent-blue-cover.jpg');
  add(3, 'accBroken01', 'Broken Song', 'Broken Accent Artist', brokenArtist, 'https://missing.example.test/broken-accent-cover.jpg');
  add(2, 'accNeutral1', 'Neutral Song', 'Grey Artist', neutralArtist, 'https://example.test/accent-neutral-cover.jpg');
  add(1, 'accPlain001', 'Plain Song', 'Null Artist', nullArtist, '');
  return rows;
};
const accentRowsOf = () => ({
  tracks: {
    orange: $('.stats-top-tracks-card .stats-track-item[data-id="accOrange01"]'),
    blue: $('.stats-top-tracks-card .stats-track-item[data-id="accBlue0001"]'),
    broken: $('.stats-top-tracks-card .stats-track-item[data-id="accBroken01"]'),
    neutral: $('.stats-top-tracks-card .stats-track-item[data-id="accNeutral1"]'),
    plain: $('.stats-top-tracks-card .stats-track-item[data-id="accPlain001"]'),
  },
  artists: {
    amber: $('.stats-top-artists-card .stats-artist-item[data-id="UCAmber00001"]'),
    cobalt: $('.stats-top-artists-card .stats-artist-item[data-id="UCCobalt0001"]'),
    broken: $('.stats-top-artists-card .stats-artist-item[data-id="UCBroken0001"]'),
    grey: $('.stats-top-artists-card .stats-artist-item[data-id="UCGrey000001"]'),
    none: $('.stats-top-artists-card .stats-artist-item[data-id="UCNull000001"]'),
  },
});

state.library.history = accentSeedRows();
state.player.queue = [];
state.player.index = -1;
state.player.current = null;
state.player.context = null;
state.player.related = [];
window.__probeAccentLate = 0;
await openPage('stats');
eagerAll();
const accentPageRoot = $('#view .stats-page');
const accRows = accentRowsOf();
const accTracks = accRows.tracks;
const accArtists = accRows.artists;
const initialAccentProps = {
  trackOrange: [accentProp(accTracks.orange, '--row-accent'), accentProp(accTracks.orange, '--row-accent-rgb')],
  trackBlue: [accentProp(accTracks.blue, '--row-accent'), accentProp(accTracks.blue, '--row-accent-rgb')],
  artistAmber: [
    accentProp(accArtists.amber, '--row-hue'),
    accentProp(accArtists.amber, '--row-accent'),
    accentProp(accArtists.amber, '--row-accent-rgb'),
  ],
  artistCobalt: [
    accentProp(accArtists.cobalt, '--row-hue'),
    accentProp(accArtists.cobalt, '--row-accent'),
    accentProp(accArtists.cobalt, '--row-accent-rgb'),
  ],
};
check('accent target rows exist before sampling resolves',
  Boolean(accTracks.orange && accTracks.blue && accArtists.amber && accArtists.cobalt));
check('accent target rows start on the fallback with no row accent vars',
  Object.values(initialAccentProps).every((list) => list.every((v) => v === '')),
  initialAccentProps);

const accentResolved = await waitFor(() =>
  Boolean(accentProp(accTracks.orange, '--row-accent')) &&
  Boolean(accentProp(accTracks.orange, '--row-accent-rgb')) &&
  Boolean(accentProp(accTracks.blue, '--row-accent')) &&
  Boolean(accentProp(accTracks.blue, '--row-accent-rgb')) &&
  Boolean(accentProp(accArtists.amber, '--row-hue')) &&
  Boolean(accentProp(accArtists.amber, '--row-accent')) &&
  Boolean(accentProp(accArtists.cobalt, '--row-hue')) &&
  Boolean(accentProp(accArtists.cobalt, '--row-accent')), 6000);
check('mocked artwork sampling resolves through accentFromImage for tracks and artists', accentResolved, {
  track: [accentProp(accTracks.orange, '--row-accent'), accentProp(accTracks.blue, '--row-accent')],
  artist: [accentProp(accArtists.amber, '--row-hue'), accentProp(accArtists.cobalt, '--row-hue')],
});

const sourceOrangeHue = hueOfRgb([255, 122, 26]);
const sourceBlueHue = hueOfRgb([47, 128, 255]);
check('mocked source artwork hues are >=30 deg apart',
  hueDist(sourceOrangeHue, sourceBlueHue) >= 30,
  [sourceOrangeHue, sourceBlueHue]);
if (accentResolved) {
  const orangeHex = accentProp(accTracks.orange, '--row-accent');
  const blueHex = accentProp(accTracks.blue, '--row-accent');
  const orangeBar = barComputedColor(accentTrackBarEl(accTracks.orange));
  const blueBar = barComputedColor(accentTrackBarEl(accTracks.blue));
  const orangeHue = orangeBar ? hueOfRgb(orangeBar) : null;
  const blueHue = blueBar ? hueOfRgb(blueBar) : null;
  check('accent rows update in place without a re-render',
    accentPageRoot === $('#view .stats-page') &&
    Boolean(accTracks.orange && accTracks.orange.isConnected &&
      accTracks.orange === $('.stats-top-tracks-card .stats-track-item[data-id="accOrange01"]')) &&
    Boolean(accTracks.blue && accTracks.blue.isConnected &&
      accTracks.blue === $('.stats-top-tracks-card .stats-track-item[data-id="accBlue0001"]')) &&
    Boolean(accArtists.amber && accArtists.amber.isConnected &&
      accArtists.amber === $('.stats-top-artists-card .stats-artist-item[data-id="UCAmber00001"]')) &&
    Boolean(accArtists.cobalt && accArtists.cobalt.isConnected &&
      accArtists.cobalt === $('.stats-top-artists-card .stats-artist-item[data-id="UCCobalt0001"]')));
  check('sampled track row accents feed the live bar gradient',
    Boolean(orangeBar && blueBar) &&
    orangeBar.join(',') === rgbOfHex(orangeHex).join(',') &&
    blueBar.join(',') === rgbOfHex(blueHex).join(','),
    { orange: orangeBar, orangeHex: orangeHex, blue: blueBar, blueHex: blueHex });
  check('two mocked artworks >=30 deg apart render track bar hues >=20 deg apart',
    orangeHue !== null && blueHue !== null && hueDist(orangeHue, blueHue) >= 20,
    [orangeHue, blueHue]);
  check('sampled track hues follow their own source artwork hues',
    orangeHue !== null && blueHue !== null &&
    hueDist(orangeHue, sourceOrangeHue) <= 20 &&
    hueDist(blueHue, sourceBlueHue) <= 20,
    { observed: [orangeHue, blueHue], source: [sourceOrangeHue, sourceBlueHue] });
  check('sampled track bar colours meet >=3:1 contrast vs #161518',
    Boolean(orangeBar && blueBar) &&
    contrastOnCard(orangeBar) >= 3 && contrastOnCard(blueBar) >= 3,
    [orangeBar && contrastOnCard(orangeBar).toFixed(2), blueBar && contrastOnCard(blueBar).toFixed(2)]);

  const amberBar = accentArtistBarColor(accArtists.amber);
  const cobaltBar = accentArtistBarColor(accArtists.cobalt);
  const amberHue = amberBar ? hueOfRgb(amberBar) : null;
  const cobaltHue = cobaltBar ? hueOfRgb(cobaltBar) : null;
  check('sampled artist row accents feed the live bar background',
    Boolean(amberBar && cobaltBar) &&
    amberBar.join(',') === rgbOfHex(accentProp(accArtists.amber, '--row-accent')).join(',') &&
    cobaltBar.join(',') === rgbOfHex(accentProp(accArtists.cobalt, '--row-accent')).join(','),
    {
      amber: amberBar,
      amberHex: accentProp(accArtists.amber, '--row-accent'),
      cobalt: cobaltBar,
      cobaltHex: accentProp(accArtists.cobalt, '--row-accent'),
    });
  check('two mocked artworks >=30 deg apart render artist bar hues >=20 deg apart',
    amberHue !== null && cobaltHue !== null && hueDist(amberHue, cobaltHue) >= 20,
    [amberHue, cobaltHue]);
  check('sampled artist hues follow their own source artwork hues',
    amberHue !== null && cobaltHue !== null &&
    hueDist(amberHue, sourceOrangeHue) <= 20 &&
    hueDist(cobaltHue, sourceBlueHue) <= 20,
    { observed: [amberHue, cobaltHue], source: [sourceOrangeHue, sourceBlueHue] });
  check('sampled artist bar colours meet >=3:1 contrast vs #161518',
    Boolean(amberBar && cobaltBar) &&
    contrastOnCard(amberBar) >= 3 && contrastOnCard(cobaltBar) >= 3,
    [amberBar && contrastOnCard(amberBar).toFixed(2), cobaltBar && contrastOnCard(cobaltBar).toFixed(2)]);
  const amberAvatar = accentAvatarColors(accArtists.amber);
  const cobaltAvatar = accentAvatarColors(accArtists.cobalt);
  check('sampled artist avatars resolve distinct legible border/background/foreground colours',
    Boolean(amberAvatar && cobaltAvatar) &&
    Boolean(amberAvatar.border && amberAvatar.bg && amberAvatar.color) &&
    Boolean(cobaltAvatar.border && cobaltAvatar.bg && cobaltAvatar.color) &&
    hueDist(hueOfRgb(amberAvatar.color), hueOfRgb(cobaltAvatar.color)) >= 20 &&
    amberAvatar.border.join(',') !== cobaltAvatar.border.join(',') &&
    amberAvatar.bg.join(',') !== cobaltAvatar.bg.join(',') &&
    contrastOnCard(amberAvatar.color) >= 3 && contrastOnCard(cobaltAvatar.color) >= 3,
    { amber: amberAvatar, cobalt: cobaltAvatar });
  check('sampled artist avatar foreground hues follow their own source artwork hues',
    Boolean(amberAvatar && cobaltAvatar && amberAvatar.color && cobaltAvatar.color) &&
    hueDist(hueOfRgb(amberAvatar.color), sourceOrangeHue) <= 20 &&
    hueDist(hueOfRgb(cobaltAvatar.color), sourceBlueHue) <= 20,
    {
      observed: [
        amberAvatar && amberAvatar.color ? hueOfRgb(amberAvatar.color) : null,
        cobaltAvatar && cobaltAvatar.color ? hueOfRgb(cobaltAvatar.color) : null,
      ],
      source: [sourceOrangeHue, sourceBlueHue],
    });
  report.accentSampling = {
    sourceHues: [sourceOrangeHue, sourceBlueHue],
    trackHues: [orangeHue, blueHue],
    artistHues: [amberHue, cobaltHue],
    trackBars: [orangeBar, blueBar],
    artistBars: [amberBar, cobaltBar],
  };
}

// Broken artwork keeps the fallback (no row vars, non-zero bar, legible).
const brokenTrackImg = accTracks.broken ? accTracks.broken.querySelector('img.art') : null;
const brokenArtistImg = accArtists.broken ? accArtists.broken.querySelector('.stats-avatar img.art') : null;
await waitFor(() => Boolean(brokenTrackImg && brokenTrackImg.classList.contains('is-failed')), 5000);
await waitFor(() => Boolean(brokenArtistImg && brokenArtistImg.classList.contains('is-failed')), 5000);
const brokenTrackColor = barComputedColor(accentTrackBarEl(accTracks.broken));
const brokenArtistColor = accentArtistBarColor(accArtists.broken);
const brokenTrackBar = accentTrackBarEl(accTracks.broken);
const brokenArtistBar = accentArtistBarEl(accArtists.broken);
check('broken artwork rows keep the fallback with no row accent vars',
  Boolean(accTracks.broken && accArtists.broken) &&
  accentProp(accTracks.broken, '--row-accent') === '' &&
  accentProp(accTracks.broken, '--row-accent-rgb') === '' &&
  accentProp(accArtists.broken, '--row-hue') === '' &&
  accentProp(accArtists.broken, '--row-accent') === '' &&
  accentProp(accArtists.broken, '--row-accent-rgb') === '',
  {
    track: accTracks.broken && accTracks.broken.getAttribute('style'),
    artist: accArtists.broken && accArtists.broken.getAttribute('style'),
  });
check('broken artwork rows keep non-zero bars and legible fallback colours',
  Boolean(brokenTrackBar && brokenArtistBar) &&
  parseFloat(brokenTrackBar.style.width) > 0 && parseFloat(brokenArtistBar.style.width) > 0 &&
  Boolean(brokenTrackColor && brokenArtistColor) &&
  contrastOnCard(brokenTrackColor) >= 3 && contrastOnCard(brokenArtistColor) >= 3,
  {
    track: brokenTrackColor && contrastOnCard(brokenTrackColor).toFixed(2),
    artist: brokenArtistColor && contrastOnCard(brokenArtistColor).toFixed(2),
  });
const brokenVisible = [...accentBrokenVisible(accTracks.broken), ...accentBrokenVisible(accArtists.broken)];
check('broken artwork images stay hidden behind their fallbacks',
  brokenVisible.length === 0,
  brokenVisible.map((img) => img.getAttribute('src') || ''));

// Neutral (grey) track artwork falls back to the default accent; neutral
// artist artwork keeps the name-hash hue.
await waitFor(() => Boolean(accentProp(accTracks.neutral, '--row-accent')), 4000);
const neutralAccent = accentProp(accTracks.neutral, '--row-accent');
const neutralAccentRgb = accentNormalize(accentProp(accTracks.neutral, '--row-accent-rgb'));
const neutralBar = barComputedColor(accentTrackBarEl(accTracks.neutral));
check('neutral track artwork keeps the default accent fallback',
  neutralAccent === '#f2c46d' && neutralAccentRgb === '242, 196, 109' &&
  Boolean(neutralBar) && neutralBar.join(',') === '242,196,109' &&
  contrastOnCard(neutralBar) >= 3,
  { accent: neutralAccent, rgb: neutralAccentRgb, bar: neutralBar });

await waitFor(() => Boolean(accentProp(accArtists.grey, '--row-hue')), 4000);
const greyHue = Number(accentProp(accArtists.grey, '--row-hue'));
const greyExpectedHue = stats.hueFromName('Grey Artist');
const greyBar = accentArtistBarColor(accArtists.grey);
check('neutral artist artwork keeps the name-hash fallback hue',
  Number.isFinite(greyHue) && greyHue === greyExpectedHue &&
  Boolean(greyBar) && hueDist(hueOfRgb(greyBar), greyExpectedHue) <= 6 &&
  contrastOnCard(greyBar) >= 3,
  {
    hue: greyHue,
    expected: greyExpectedHue,
    barHue: greyBar && hueOfRgb(greyBar),
    contrast: greyBar && contrastOnCard(greyBar).toFixed(2),
  });

// Null sampling (fully transparent image) leaves no row props so the CSS
// fallback applies untouched.
const nullAvatarImg = accArtists.none ? accArtists.none.querySelector('.stats-avatar img.art') : null;
await waitFor(() => Boolean(nullAvatarImg && (nullAvatarImg.classList.contains('is-loaded') || nullAvatarImg.complete)), 4000);
await sleep(240);
const nullExpectedHue = stats.hueFromName('Null Artist');
const nullBar = accentArtistBarColor(accArtists.none);
const nullAvatar = accentAvatarColors(accArtists.none);
check('null artwork sampling leaves the artist row on the fallback with no row vars',
  Boolean(accArtists.none) &&
  accentProp(accArtists.none, '--row-hue') === '' &&
  accentProp(accArtists.none, '--row-accent') === '' &&
  accentProp(accArtists.none, '--row-accent-rgb') === '',
  accArtists.none && accArtists.none.getAttribute('style'));
check('null artwork artist bar and avatar resolve to the name-hash fallback',
  Boolean(nullBar && nullAvatar) &&
  nearRgb(nullBar, hslToRgbTriple(nullExpectedHue, 0.62, 0.58), 3) &&
  contrastOnCard(nullBar) >= 3 &&
  Boolean(nullAvatar.border && nullAvatar.bg && nullAvatar.color) &&
  contrastOnCard(nullAvatar.color) >= 3,
  { bar: nullBar, expected: hslToRgbTriple(nullExpectedHue, 0.62, 0.58), avatar: nullAvatar });

// Missing artwork (no cover URL at all) keeps the fallback bar.
const plainRow = accTracks.plain;
const plainBar = accentTrackBarEl(plainRow);
const plainColor = barComputedColor(plainBar);
check('track row without any cover URL keeps the fallback and no row accent vars',
  Boolean(plainRow) && String(plainRow.dataset.thumb || '') === '' &&
  accentProp(plainRow, '--row-accent') === '' &&
  accentProp(plainRow, '--row-accent-rgb') === '' &&
  Boolean(plainBar) && parseFloat(plainBar.style.width) > 0 &&
  Boolean(plainColor) && contrastOnCard(plainColor) >= 3,
  plainRow && { thumb: plainRow.dataset.thumb, style: plainRow.getAttribute('style'), bar: plainColor });
eq('accent sampling never writes history',
  [countCalls('POST', '/api/history'), countCalls('PATCH', '/api/history')],
  [0, 0]);

// Late resolution after leaving the view: sampling is paused by the CDP
// handler; navigate away before it resolves and confirm no mutation/errors.
const lateSeedRows = () => {
  const lateArtist = [{ name: 'Late Artist', id: 'UCLate00001', thumb: 'https://example.test/accent-late-artist.jpg' }];
  return [
    artTr(
      'accLate0001',
      'Late Song',
      'Late Artist',
      lateArtist,
      { id: 'ALBLATE0001', name: 'Late Album', artist: 'Late Artist', thumb: 'https://example.test/accent-late-cover.jpg' },
      'https://example.test/accent-late-cover.jpg',
      { entryId: 'ar_late_1', playedAt: artAt(11, 20), source: 'on_this_pc', listenedSeconds: 120 }
    ),
  ];
};
state.library.history = lateSeedRows();
window.__probeAccentLate = 0;
await openPage('stats');
const latePaused = await waitFor(() => (Number(window.__probeAccentLate) || 0) > 0, 4000);
const lateTrackRow = $('.stats-top-tracks-card .stats-track-item[data-id="accLate0001"]');
const lateArtistRow = $('.stats-top-artists-card .stats-artist-item[data-id="UCLate00001"]');
const lateTrackStyleBefore = lateTrackRow ? (lateTrackRow.getAttribute('style') || '') : '';
const lateArtistStyleBefore = lateArtistRow ? (lateArtistRow.getAttribute('style') || '') : '';
let lateTrackMutations = 0;
let lateArtistMutations = 0;
const lateTrackObserver = lateTrackRow
  ? new MutationObserver(() => { lateTrackMutations += 1; })
  : null;
const lateArtistObserver = lateArtistRow
  ? new MutationObserver(() => { lateArtistMutations += 1; })
  : null;
if (lateTrackObserver) lateTrackObserver.observe(lateTrackRow, { attributes: true, attributeFilter: ['style'] });
if (lateArtistObserver) lateArtistObserver.observe(lateArtistRow, { attributes: true, attributeFilter: ['style'] });
click('#view [data-action="settings-back"]');
const leftStats = await waitFor(() => !$('#view .stats-page') && Boolean($('#view .settings-index')), 3000);
await sleep(3400);
if (lateTrackObserver) lateTrackObserver.disconnect();
if (lateArtistObserver) lateArtistObserver.disconnect();
const lateTrackStyleAfter = lateTrackRow ? (lateTrackRow.getAttribute('style') || '') : '';
const lateArtistStyleAfter = lateArtistRow ? (lateArtistRow.getAttribute('style') || '') : '';
check('late accent sampling request started before leaving the stats view', Boolean(latePaused), Boolean(latePaused));
check('leaving the stats view detaches the sampled rows',
  Boolean(leftStats) && Boolean(lateTrackRow) && !lateTrackRow.isConnected &&
  Boolean(lateArtistRow) && !lateArtistRow.isConnected);
check('late accent resolution never mutates the removed track row',
  lateTrackStyleAfter === lateTrackStyleBefore && lateTrackMutations === 0 &&
  accentProp(lateTrackRow, '--row-accent') === '',
  { before: lateTrackStyleBefore, after: lateTrackStyleAfter, mutations: lateTrackMutations });
check('late accent resolution never mutates the removed artist row',
  lateArtistStyleAfter === lateArtistStyleBefore && lateArtistMutations === 0 &&
  accentProp(lateArtistRow, '--row-accent') === '' && accentProp(lateArtistRow, '--row-hue') === '',
  { before: lateArtistStyleBefore, after: lateArtistStyleAfter, mutations: lateArtistMutations });
report.accentLate = {
  paused: Boolean(latePaused),
  left: Boolean(leftStats),
  mutations: [lateTrackMutations, lateArtistMutations],
};

// ---- offline cover wins over remote/broken artwork ----
const offlineDownloads = [{
  id: 'badTrack001', title: 'Fail Song', artist: 'Fail Artist', status: 'completed', exists: true,
  cover: '/api/cover/badTrack001', thumb: '', progress: 100, size: 1024,
}];
artDownloadsOverride = offlineDownloads;
state.library.history = artSeed();
state.downloads = offlineDownloads;
await openPage('stats');
await sleep(120);
eagerAll();
const offlineRowImg = imgOf('.stats-track-item[data-id="badTrack001"]');
const offlineAlbumImg = imgOf('.stats-album-card[data-track-id="badTrack001"]');
check('offline cover first on row art', Boolean(offlineRowImg) && offlineRowImg.getAttribute('src') === '/api/cover/badTrack001', offlineRowImg && offlineRowImg.getAttribute('src'));
check('offline cover first on album card', Boolean(offlineAlbumImg) && offlineAlbumImg.getAttribute('src') === '/api/cover/badTrack001', offlineAlbumImg && offlineAlbumImg.getAttribute('src'));
await waitLoaded(offlineRowImg);
await waitLoaded(offlineAlbumImg);
check('offline cover images load and hide fallback', Boolean(offlineRowImg && offlineRowImg.classList.contains('is-loaded')) && Boolean(offlineAlbumImg && offlineAlbumImg.classList.contains('is-loaded')));
const offlineRow = $('.stats-track-item[data-id="badTrack001"]');
if (offlineRow) offlineRow.click();
await sleep(80);
const offlineQueued = state.player.queue.find((t) => t.id === 'badTrack001');
eq('stats queue carries offline cover', [
  offlineQueued && offlineQueued.displayThumb,
  state.player.current && state.player.current.displayThumb,
  state.player.context,
], ['/api/cover/badTrack001', '/api/cover/badTrack001', { type: 'stats-top-tracks' }]);
report.offlineCover = { row: true, album: true, queue: true };

artDownloadsOverride = null;
state.downloads = prevDownloads && Array.isArray(prevDownloads) ? prevDownloads : [];
state.library.history = prevHistory && Array.isArray(prevHistory) ? prevHistory : [];
state.player.queue = [];
state.player.index = -1;
state.player.current = null;
state.player.context = null;
state.player.related = [];
results.artwork = report;
`;

/* ---------- phase 7: responsive layout with populated cards ---------- */

const layoutBody = (width) => String.raw`
${UI_SEED_HELPER}
await openRoot();
state.library.history = uiSeed();
state.stats = { plays: 4, seconds: 1800 };
await openPage('stats');
await sleep(180);
const overflowEls = (scope) =>
  $$(scope + ' .settings-card, ' + scope + ' .stats-tools > *, ' + scope + ' .stats-timeline-grid, ' + scope + ' .stats-clock-grid, ' + scope + ' .stats-chart-bars').filter((el) => {
    if (el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (r.right > innerWidth + 1 || r.left < -1) return true;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    return false;
  }).slice(0, 5).map((el) => el.tagName + '.' + String(el.className.baseVal ?? el.className).slice(0, 48));
const gridInnerOverflow = (sel) => {
  const el = $(sel);
  return el ? el.scrollWidth > el.clientWidth + 1 : false;
};
const albumSquare = () => $$('#view .stats-album-art').map((el) => {
  const r = el.getBoundingClientRect();
  const img = el.querySelector('img.art');
  const ir = img ? img.getBoundingClientRect() : null;
  const style = getComputedStyle(el);
  const imgStyle = img ? getComputedStyle(img) : null;
  return {
    w: Math.round(r.width),
    h: Math.round(r.height),
    square: Math.abs(r.width - r.height) <= 1,
    pad: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].some((v) => parseFloat(v) > 0.01),
    radius: parseFloat(style.borderTopLeftRadius) || 0,
    objectFit: imgStyle ? imgStyle.objectFit : '',
    imgW: ir ? Math.round(ir.width) : 0,
    imgH: ir ? Math.round(ir.height) : 0,
    imgInside: ir ? ir.width <= r.width + 1 && ir.height <= r.height + 1 && ir.left >= r.left - 1 && ir.top >= r.top - 1 && ir.right <= r.right + 1 && ir.bottom <= r.bottom + 1 : false,
    overflow: style.overflow,
    inViewportX: r.left >= -1 && r.right <= innerWidth + 1,
  };
});
const measure = () => {
  const view = $('#view');
  const page = $('.settings-page');
  return {
    docWidth: document.documentElement.scrollWidth,
    winWidth: innerWidth,
    viewClient: view.clientWidth,
    viewScroll: view.scrollWidth,
    pageWidth: Math.round(page?.getBoundingClientRect().width || 0),
    overviewCols: fmtCols($('.stats-overview-card')),
    rhythmCols: fmtCols($('.stats-rhythm-grid')),
    topCols: fmtCols($('.stats-top-grid')),
    habitsCols: fmtCols($('.stats-habits-grid')),
    sourcesCols: fmtCols($('.stats-sources-grid')),
    detailCols: fmtCols($('.settings-detail-grid')),
    bars: $$('#view .stats-bar-col').length,
    barsButton: $$('#view .stats-bar-col').every((b) => b.tagName === 'BUTTON'),
    timelineCells: $$('#view .stats-timeline-cell').length,
    clockCells: $$('#view .stats-clock-cell').length,
    cards: $$('#view .settings-card').length,
    albumCards: $$('#view .stats-album-card').length,
    albumArt: albumSquare(),
    albumOverflow: gridInnerOverflow('.stats-album-grid'),
    chartOverflow: gridInnerOverflow('.stats-chart-bars'),
    timelineOverflow: gridInnerOverflow('.stats-timeline-grid'),
    clockOverflow: gridInnerOverflow('.stats-clock-grid'),
    overflow: overflowEls('#view'),
  };
};
const report = {};
report.range30 = measure();
click('#view [data-action="stats-range"][data-range="all"]');
await waitFor(() => text('.stats-overview-eyebrow') === 'All time · You listened');
await sleep(180);
report.rangeAll = measure();
results.layout = report;
for (const [name, m] of Object.entries(report)) {
  check('no document overflow ' + name + ' at ${width}', m.docWidth <= m.winWidth, { doc: m.docWidth, win: m.winWidth });
  check('no #view overflow ' + name + ' at ${width}', m.viewScroll <= m.viewClient, { scroll: m.viewScroll, client: m.viewClient });
  check('no element outside viewport ' + name + ' at ${width}', m.overflow.length === 0, m.overflow);
  check('page fits view at ${width} ' + name, m.pageWidth > 0 && m.pageWidth <= m.viewClient, { page: m.pageWidth, view: m.viewClient });
  check('populated stats grids fit ' + name + ' at ${width}', m.bars > 0 && m.barsButton && m.timelineCells === 70 && m.clockCells === 168 && m.cards === 9 && !m.chartOverflow && !m.timelineOverflow && !m.clockOverflow, m);
  const expectCols = ${Number(width) >= 1400 ? 2 : 1};
  check('overview ' + expectCols + ' cols ' + name + ' at ${width}', m.overviewCols === expectCols, m.overviewCols);
  check('rhythm ' + expectCols + ' cols ' + name + ' at ${width}', m.rhythmCols === expectCols, m.rhythmCols);
  check('top ' + expectCols + ' cols ' + name + ' at ${width}', m.topCols === expectCols, m.topCols);
  check('habits ' + expectCols + ' cols ' + name + ' at ${width}', m.habitsCols === expectCols, m.habitsCols);
  check('sources ' + expectCols + ' cols ' + name + ' at ${width}', m.sourcesCols === expectCols, m.sourcesCols);
  check('detail grid ' + expectCols + ' cols ' + name + ' at ${width}', m.detailCols === expectCols, m.detailCols);
  check('top albums rendered square ' + name + ' at ${width}', m.albumCards === 3 && m.albumArt.length === 3 && !m.albumOverflow, { cards: m.albumCards, art: m.albumArt.length, overflow: m.albumOverflow });
  check('top album covers square, cover-fit, padded-free, inside ' + name + ' at ${width}', m.albumArt.length > 0 && m.albumArt.every((a) => a.square && a.objectFit === 'cover' && !a.pad && a.imgInside && a.inViewportX && (a.overflow === 'hidden' || a.overflow === 'clip')), m.albumArt);
}
state.stats = { plays: state.stats.plays, seconds: state.stats.seconds };
state.library.history = [];
`;

/* ---------- node driver ---------- */

async function waitForPage(timeoutMs = 40000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await sleepNode(400);
  }
  throw new Error('renderer page target not found');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const errors = [];
    const handlers = new Map();
    const send = (method, params) => {
      id += 1;
      const current = id;
      return new Promise((res, rej) => {
        pending.set(current, { res, rej });
        ws.send(JSON.stringify({ id: current, method, params }));
      });
    };
    const on = (method, fn) => {
      const list = handlers.get(method) || [];
      list.push(fn);
      handlers.set(method, list);
    };
    ws.on('open', () => resolve({ errors, send, on, close() { ws.close(); } }));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
        return;
      }
      for (const fn of handlers.get(msg.method) || []) {
        try {
          fn(msg.params);
        } catch {}
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        errors.push(d.exception?.description || d.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
      }
    });
    ws.on('error', reject);
  });
}

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

  // Artwork interception for the interact/artwork phases: every /api/image and
  // /api/cover request is answered in-process. URLs containing broken/missing/
  // fail return 404; the first ladder candidate for ghostTrack1 also 404s so
  // the probe can watch data-art-step advance to the second candidate. The
  // retry URL adds ?_r=... but keeps the logical URL intact. Logical URLs
  // tagged accent-* return distinct solid colours (with deliberate delays for
  // orange/blue/late so the probe can observe fallback -> sampled transitions).
  const fulfillArt = (requestId, body) =>
    client
      .send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'image/png' },
          { name: 'Cache-Control', value: 'no-store' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
        body,
      })
      .catch(() => {});
  client.on('Fetch.requestPaused', ({ requestId, request }) => {
    const rawUrl = request?.url || '';
    let logical = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      const proxied = parsed.searchParams.get('url');
      if (proxied) logical = proxied;
    } catch {}
    const broken =
      /broken|missing|fail/i.test(logical) ||
      /broken|missing|fail/i.test(rawUrl) ||
      logical.includes('ghostTrack1/mqdefault');
    if (broken) {
      client
        .send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 404,
          responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }],
          body: Buffer.from('not found').toString('base64'),
        })
        .catch(() => {});
      return;
    }
    const joined = `${logical} ${rawUrl}`;
    if (/accent-late/i.test(joined)) {
      client
        .send('Runtime.evaluate', {
          expression: 'window.__probeAccentLate = (Number(window.__probeAccentLate) || 0) + 1',
        })
        .catch(() => {});
      setTimeout(() => fulfillArt(requestId, ACCENT_MOCKS.orange), 2600);
      return;
    }
    if (/accent-orange/i.test(joined)) {
      setTimeout(() => fulfillArt(requestId, ACCENT_MOCKS.orange), 1800);
      return;
    }
    if (/accent-blue/i.test(joined)) {
      setTimeout(() => fulfillArt(requestId, ACCENT_MOCKS.blue), 1800);
      return;
    }
    if (/accent-neutral/i.test(joined)) {
      fulfillArt(requestId, ACCENT_MOCKS.neutral);
      return;
    }
    if (/accent-null/i.test(joined)) {
      fulfillArt(requestId, ACCENT_MOCKS.null);
      return;
    }
    fulfillArt(requestId, ART_PNG_B64);
  });
  const enableImageMocks = async () => {
    await client.send('Network.enable').catch(() => {});
    await client.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
    await client
      .send('Fetch.enable', {
        patterns: [
          { urlPattern: '*/api/image*', resourceType: 'Image' },
          { urlPattern: '*/api/cover*', resourceType: 'Image' },
        ],
      })
      .catch(() => {});
  };
  const disableImageMocks = async () => {
    await client.send('Fetch.disable').catch(() => {});
    await client.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
  };

  const evaluate = async (expression) => {
    const result = await client.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || '')
      );
    }
    return result.result.value;
  };
  const setViewport = async (width, height) => {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleepNode(320);
  };
  const reload = async () => {
    await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await sleepNode(3400);
    await client.send('Page.bringToFront').catch(() => {});
    await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  };

  await setViewport(1440, 900);
  await reload();
  await evaluate(SETUP_RESET);
  await reload();
  client.errors.length = 0;

  const phases = {};
  const phaseFailures = [];
  const runPhase = async (name, body, extra = '') => {
    try {
      const res = await evaluate(makeScript(body, extra));
      phases[name] = res.results || {};
      (res.failures || []).forEach((f) => phaseFailures.push({ ...f, phase: name }));
      if (!res.pass) phases[name].failed = (res.failures || []).length;
    } catch (error) {
      phases[name] = { error: error.message };
      phaseFailures.push({ phase: name, name: 'phase threw', detail: error.message });
    }
  };

  await runPhase('model', MODEL_BODY);
  await reload();
  await runPhase('empty', UI_EMPTY_BODY);
  await reload();
  await runPhase('rich', UI_RICH_BODY);
  await reload();
  await runPhase('flow', UI_FLOW_BODY);
  await reload();
  await enableImageMocks();
  await runPhase('interact', UI_INTERACT_BODY);
  await reload();
  await runPhase('artwork', UI_ARTWORK_BODY);
  await disableImageMocks();
  await reload();
  await runPhase('state', STATE_BODY);
  await reload();
  await runPhase('api', API_BODY);
  await reload();

  const layout = {};
  for (const [label, width, height] of [
    ['1440x900', 1440, 900],
    ['1100x720', 1100, 720],
  ]) {
    await setViewport(width, height);
    try {
      const res = await evaluate(makeScript(layoutBody(width)));
      layout[label] = res.results?.layout || {};
      (res.failures || []).forEach((f) => phaseFailures.push({ ...f, phase: 'layout-' + label }));
    } catch (error) {
      layout[label] = { error: error.message };
      phaseFailures.push({ phase: 'layout-' + label, name: 'layout threw', detail: error.message });
    }
  }
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await reload();
  await setViewport(1440, 900);

  if (client.errors.length) {
    phaseFailures.push({ phase: 'console', name: 'console errors', detail: client.errors.slice() });
  }

  const output = {
    phases,
    layout,
    failures: phaseFailures,
    pass: phaseFailures.length === 0,
    errors: client.errors,
  };
  console.log(JSON.stringify(output, null, 2));
  client.close();
  process.exit(output.pass ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

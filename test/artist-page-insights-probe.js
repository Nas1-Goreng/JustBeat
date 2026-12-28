'use strict';

// Proves the compact Artist page and the dedicated Artist Songs page in the
// real Electron renderer plus pure view/model checks:
//  - Main Artist page keeps the header + actions, Latest Release, Top Songs
//    (max 5) and the original artist shelves (Singles & EPs, Videos, ...)
//    straight from the page payload. The custom inline Albums / Singles & EPs
//    blocks, their skeletons, progress/partial copy, trigger/slot and
//    Discovery error UI are gone (original shelves stay untouched).
//  - Top Songs links through a subtle See all button to /artist-songs; the
//    dedicated page renders Back + artist thumb/title, the full deduped
//    catalog song list sorted most-played first with plays, release, duration
//    and like/menu controls, fixed-height skeleton rows while loading, and a
//    calm Retry state on total failure. The header keeps an empty tools slot.
//  - Catalog auto-loads for both artist routes through the shared loader
//    cache: artist <-> artist-songs transitions make zero extra /api/artist or
//    catalog requests, revisiting a cached artist reuses cache without
//    duplicate network calls, and switching artists aborts/resets cleanly.
//  - Partial results and transient 403/429 tracklist failures retry silently
//    and render as normal content; total failure falls back to page tracks and
//    latest release on the main Artist page (no inline error UI), while
//    artist-songs shows a calm Retry state and never auto-retries on route
//    switches until Retry is clicked.
//  - Clicking a song row plays it with the full current-sort list as the
//    queue; track menus, Appears on releases, the Latest Release card, native
//    Enter/Space activation and Back scroll/focus restoration work.
//  - Layout fits 1440x900 and 1100x720 without horizontal overflow, keeps the
//    Plays/Release columns and aligned 8-column grid visible, keeps 60px row
//    and skeleton heights stable, and body.no-animations stops skeleton
//    shimmer.
// /api/artist, /api/artist/:id/releases, /api/release/:id/tracks, /api/album
// and cover/image calls are stubbed; playback history/cache/like writes are
// the only allowed non-GET calls. Uses a throwaway profile and APPDATA.
// Run from desktop-app/: node test/artist-page-insights-probe.js

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9362;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-artist-songs-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, APPDATA: profile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

async function targets() {
  for (let i = 0; i < 160; i += 1) {
    try {
      return await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  throw new Error('DevTools endpoint did not appear');
}

async function appTarget() {
  for (let i = 0; i < 160; i += 1) {
    const list = await targets();
    const page = list.find((entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:'));
    if (page) return page;
    await sleep(250);
  }
  throw new Error('App target did not appear');
}

function connect(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = message.params;
      if (/\/api\/(cover|image)(?:\b|\/|\?)/.test(request.url)) {
        send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
          body: PNG_1X1,
        }).catch(() => {});
      } else if (/\/api\/(stream|local)(?:\b|\/|\?)/.test(request.url)) {
        // Leave audio requests paused so row clicks never hit the real stream
        // endpoint or raise an audio error.
      } else {
        send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value || a.description || '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails?.text || 'exception');
    }
  };
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { ws, ready, send, evaluate, consoleErrors };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const util = await import('/js/util.js');
  const views = await import('/js/views.js');
  const catalogModel = await import('/js/artist-catalog.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const textOf = (el) => (el ? el.textContent.trim() : null);
  const waitFor = async (fn, timeout = 8000, step = 25) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (fn()) return true; } catch {}
      await sleep(step);
    }
    return false;
  };
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const jsonRes = (data, status) => new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const pngBytes = () => {
    const bin = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };
  const parseHtml = (html) =>
    new DOMParser().parseFromString('<!doctype html><html><body>' + html + '</body></html>', 'text/html').body;
  const sectionByTitle = (root, title) =>
    $$('.section', root).find((section) => textOf(section.querySelector('.section-head h2')) === title) || null;
  const customDiscographyInfoIn = (root) => {
    const all = (sel) => Array.from(root.querySelectorAll(sel));
    return {
      host: Boolean(root.querySelector('#artistDiscography')),
      sections: all('.artist-albums, .artist-singles-eps, .artist-catalog-section').length,
      releaseCards: all('.release-card, .release-grid').length,
      skeleton: all('.artist-discography-skeleton, .artist-catalog-skeleton, .artist-skeleton-card').length > 0,
      skeletonCards: all('.artist-skeleton-card').length,
      stateEls: all('.artist-catalog-state').length,
      retry: all('[data-action="artist-catalog-retry"]').length,
    };
  };
  const shelvesInfoIn = (root) => Array.from(root.querySelectorAll('.section'))
    .filter((section) => Boolean(section.querySelector('.shelf-row')))
    .map((section) => ({
      title: textOf(section.querySelector('.section-head h2')),
      cards: section.querySelectorAll('.shelf-row .card').length,
      shelfRow: true,
    }));
  const noCustomDiscography = (info) => !info.host && info.sections === 0 && info.releaseCards === 0 &&
    !info.skeleton && info.skeletonCards === 0 && info.stateEls === 0 && info.retry === 0;

  // -----------------------------------------------------------------------
  // Fixtures
  // -----------------------------------------------------------------------
  const artistPage = (id, title, extra = {}) => ({
    kind: 'artist', id, channelId: id, subscribed: false, title, subtitle: 'Artist',
    description: '', meta: '', thumb: '', tracks: [], releases: [], latestRelease: null,
    shelves: [], ...extra,
  });
  const catalogTrack = (id, title, releaseId, releaseTitle, artist, duration = 200) => ({
    id, type: 'song', title, artist, duration, thumb: '',
    album: { id: releaseId, name: releaseTitle },
  });

  const ARTISTS = {
    UCPROBEFULL001: artistPage('UCPROBEFULL001', 'Probe Full Artist', {
      thumb: '/api/cover/full-artist',
      tracks: [
        { id: 'prbtrack001', type: 'song', title: 'Million Song', artist: 'Probe Full Artist', duration: 212, thumb: '/api/cover/track-one', plays: '1.4M plays', album: { id: 'REL-2026', name: 'Newest Album' } },
        { id: 'prbtrack002', type: 'song', title: 'Kilo Views', artist: 'Probe Full Artist', duration: 198, thumb: '', plays: '527K views', album: { id: 'REL-2025S', name: 'Mid Single' } },
        { id: 'prbtrack003', type: 'song', title: 'Comma Song', artist: 'Probe Full Artist', duration: 180, thumb: '', plays: '1,234 plays', album: { id: 'REL-2020', name: 'Oldest Single' } },
        { id: 'prbtrack004', type: 'song', title: 'No Count Song', artist: 'Probe Full Artist', duration: 205, thumb: '' },
        { id: 'prbtrack005', type: 'song', title: 'Blank Count Song', artist: 'Probe Full Artist', duration: 190, thumb: '', plays: '' },
      ],
      releases: [
        { id: 'REL-2024', title: 'Old EP', typeLabel: 'EP', year: '2024', thumb: '/api/cover/rel-2024' },
        { id: 'REL-2026', title: 'Newest Album', typeLabel: 'Album', year: '2026', thumb: '/api/cover/rel-2026' },
        { id: 'REL-2025S', title: 'Mid Single', typeLabel: 'Single', year: '2025', thumb: '/api/cover/rel-2025s' },
        { id: 'REL-2023', title: 'Older Album', typeLabel: 'Album', year: '2023', thumb: '' },
        { id: 'REL-2025E', title: 'Mid EP', typeLabel: 'EP', year: '2025', thumb: '/api/cover/rel-2025e' },
        { id: 'REL-2020', title: 'Oldest Single', typeLabel: 'Single', year: '2020', thumb: '/api/cover/rel-2020' },
      ],
      // Deliberately stale: the catalog's newest release must replace it once
      // the shared catalog resolves (and repaint immediately from cache).
      latestRelease: { id: 'REL-2020', title: 'Oldest Single', typeLabel: 'Single', year: '2020', thumb: '/api/cover/rel-2020' },
      shelves: [
        {
          title: 'Singles & EPs',
          items: [
            { id: 'REL-2026', type: 'album', title: 'Newest Album', subtitle: 'Probe Full Artist', thumb: '/api/cover/rel-2026' },
            { id: 'REL-2025S', type: 'album', title: 'Mid Single', subtitle: 'Probe Full Artist', thumb: '/api/cover/rel-2025s' },
            { id: 'REL-2024', type: 'album', title: 'Old EP', subtitle: 'Probe Full Artist', thumb: '/api/cover/rel-2024' },
          ],
        },
        {
          title: 'Videos',
          items: [
            { id: 'fullvid0001', type: 'video', title: 'Newest Album - Video', subtitle: 'Probe Full Artist • 1.2M views', thumb: '/api/cover/full-video' },
          ],
        },
        {
          title: 'Fans also like',
          items: [{ id: 'shelfitem01', type: 'playlist', title: 'Shelf Playlist One', subtitle: 'Playlist' }],
        },
      ],
    }),
    UCSORTPAGE1: artistPage('UCSORTPAGE1', 'Probe Sort Artist', {
      tracks: [
        { id: 'sortplay001', type: 'song', title: 'Bravo Plays', artist: 'Probe Sort Artist', duration: 200, thumb: '', plays: '1,200 plays' },
        { id: 'sortplay002', type: 'song', title: 'Alpha Plays', artist: 'Probe Sort Artist', duration: 202, thumb: '', plays: '1.2K plays' },
        { id: 'sortnone001', type: 'song', title: 'No Plays One', artist: 'Probe Sort Artist', duration: 203, thumb: '' },
        { id: 'sortnone002', type: 'song', title: 'No Plays Two', artist: 'Probe Sort Artist', duration: 204, thumb: '', plays: '' },
        { id: 'sortplay003', type: 'song', title: 'Top Five Extra', artist: 'Probe Sort Artist', duration: 205, thumb: '', plays: '10 plays', album: { id: 'SORTREL2026', name: 'Sort Newest Album', year: '2026' } },
        { id: 'sortplay004', type: 'song', title: 'Top Six Hidden', artist: 'Probe Sort Artist', duration: 206, thumb: '', plays: '5 plays', album: { id: 'SORTREL2026', name: 'Sort Newest Album', year: '2026' } },
      ],
      releases: [
        { id: 'SORTREL2023', title: 'Sort Slow Album', typeLabel: 'Album', year: '2023', thumb: '' },
        { id: 'SORTREL2026', title: 'Sort Newest Album', typeLabel: 'Album', year: '2026', thumb: '/api/cover/sort-2026' },
        { id: 'SORTREL2024S', title: 'Sort 2024 Single', typeLabel: 'Single', year: '2024', thumb: '' },
        { id: 'SORTREL2025E', title: 'Sort 2025 EP', typeLabel: 'EP', year: '2025', thumb: '' },
      ],
      // Deliberately stale latest release on the page payload: the catalog's
      // newest dated release must win once it loads.
      latestRelease: { id: 'SORTREL2023', title: 'Sort Slow Album', typeLabel: 'Album', year: '2023', thumb: '' },
    }),
    UCFAILART01: artistPage('UCFAILART01', 'Probe Failure Artist', {
      tracks: [
        { id: 'failtop0001', type: 'song', title: 'Failure Top One', artist: 'Probe Failure Artist', duration: 211, thumb: '', plays: '600 plays' },
        { id: 'failtop0002', type: 'song', title: 'Failure Top Two', artist: 'Probe Failure Artist', duration: 212, thumb: '', plays: '' },
      ],
      releases: [
        { id: 'FAILREL2026', title: 'Failure Album', typeLabel: 'Album', year: '2026', thumb: '' },
        { id: 'FAILREL2023', title: 'Failure EP', typeLabel: 'EP', year: '2023', thumb: '' },
      ],
      latestRelease: { id: 'FAILREL2026', title: 'Failure Album', typeLabel: 'Album', year: '2026', thumb: '' },
    }),
    UCTRANSART1: artistPage('UCTRANSART1', 'Probe Transient Artist', {
      tracks: [
        { id: 'transtop001', type: 'song', title: 'Transient Top One', artist: 'Probe Transient Artist', duration: 201, thumb: '', plays: '250 plays' },
      ],
      releases: [
        { id: 'TRANSREL2026', title: 'Transient Album', typeLabel: 'Album', year: '2026', thumb: '' },
        { id: 'TRANSREL2024', title: 'Transient Single', typeLabel: 'Single', year: '2024', thumb: '' },
      ],
      // Stale again: the catalog's newest release (Transient Album) must win
      // after the silent 403/429 retries.
      latestRelease: { id: 'TRANSREL2024', title: 'Transient Single', typeLabel: 'Single', year: '2024', thumb: '' },
    }),
    UCABORTART1: artistPage('UCABORTART1', 'Probe Hold Artist', {
      tracks: [
        { id: 'holdtop0001', type: 'song', title: 'Hold Top One', artist: 'Probe Hold Artist', duration: 201, thumb: '', plays: '42 plays' },
      ],
      releases: [
        { id: 'HOLDREL2026', title: 'Hold Album', typeLabel: 'Album', year: '2026', thumb: '' },
        { id: 'HOLDREL2024', title: 'Hold Single', typeLabel: 'Single', year: '2024', thumb: '' },
      ],
      latestRelease: { id: 'HOLDREL2024', title: 'Hold Single', typeLabel: 'Single', year: '2024', thumb: '' },
    }),
    UCABORTART2: artistPage('UCABORTART2', 'Probe Abort Artist', {
      tracks: [
        { id: 'abort2top01', type: 'song', title: 'Abort Top One', artist: 'Probe Abort Artist', duration: 205, thumb: '', plays: '77 plays' },
      ],
      releases: [
        { id: 'ABORT2REL26', title: 'Abort Album Two', typeLabel: 'Album', year: '2026', thumb: '' },
        { id: 'ABORT2REL25', title: 'Abort Single Two', typeLabel: 'Single', year: '2025', thumb: '' },
      ],
      latestRelease: { id: 'ABORT2REL26', title: 'Abort Album Two', typeLabel: 'Album', year: '2026', thumb: '' },
    }),
  };

  const catalogFixtures = {};
  const addCatalogFixture = (artistId, releases, tracksByRelease, extra = {}) => {
    const fixture = {
      artistId,
      releases,
      tracksByRelease,
      envelope: { pages: { loaded: 1, total: 1 }, failedPages: [], complete: true },
      retryEnvelope: null,
      failReleases: false,
      failTracklists: new Set(),
      transientTrackStatuses: {},
      transientServed: [],
      failedReleases: [],
      holdReleaseList: false,
      holdTracklists: false,
      pendingReleases: [],
      pendingTracklists: [],
      startedTracklists: 0,
      resolvedTracklists: 0,
      openTracklists: 0,
      maxInFlightTracklists: 0,
      ...extra,
    };
    catalogFixtures[artistId] = fixture;
    return fixture;
  };

  addCatalogFixture(
    'UCPROBEFULL001',
    ARTISTS.UCPROBEFULL001.releases,
    {
      'REL-2024': [catalogTrack('fullr240001', 'Old EP Track', 'REL-2024', 'Old EP', 'Probe Full Artist')],
      'REL-2026': [catalogTrack('fullr260001', 'Newest Album Track', 'REL-2026', 'Newest Album', 'Probe Full Artist')],
      'REL-2025S': [catalogTrack('fullr250001', 'Mid Single Track', 'REL-2025S', 'Mid Single', 'Probe Full Artist')],
      'REL-2023': [catalogTrack('fullr230001', 'Older Album Track', 'REL-2023', 'Older Album', 'Probe Full Artist')],
      'REL-2025E': [catalogTrack('fullr255001', 'Mid EP Track', 'REL-2025E', 'Mid EP', 'Probe Full Artist')],
      'REL-2020': [catalogTrack('fullr200001', 'Oldest Single Track', 'REL-2020', 'Oldest Single', 'Probe Full Artist')],
    }
  );

  addCatalogFixture(
    'UCSORTPAGE1',
    ARTISTS.UCSORTPAGE1.releases,
    {
      SORTREL2026: [
        { id: 'sortdup0001', type: 'song', title: 'Zed Duplicate', artist: 'Probe Sort Artist', duration: 215, thumb: '', album: { id: 'SORTREL2026', name: 'Sort Newest Album' } },
        { id: 'sortrel2602', type: 'song', title: 'Year Song', artist: 'Probe Sort Artist', duration: 216, thumb: '', album: { id: 'SORTREL2026', name: 'Sort Newest Album' } },
        { id: 'sortplay001', type: 'song', title: 'Bravo Plays', artist: 'Probe Sort Artist', duration: 200, thumb: '', album: { id: 'SORTREL2026', name: 'Sort Newest Album' } },
      ],
      SORTREL2025E: [
        { id: 'sortrel2501', type: 'song', title: 'EP Song', artist: 'Probe Sort Artist', duration: 205, thumb: '', album: { id: 'SORTREL2025E', name: 'Sort 2025 EP' } },
      ],
      SORTREL2024S: [
        { id: 'sortdup0001', type: 'song', title: 'Zed Duplicate', artist: 'Probe Sort Artist', duration: 215, thumb: '', album: { id: 'SORTREL2024S', name: 'Sort 2024 Single' } },
        { id: 'sortrel2401', type: 'song', title: 'Single Song', artist: 'Probe Sort Artist', duration: 207, thumb: '', album: { id: 'SORTREL2024S', name: 'Sort 2024 Single' } },
      ],
      SORTREL2023: [
        { id: 'sortfail001', type: 'song', title: 'Never Loaded Song', artist: 'Probe Sort Artist', duration: 208, thumb: '', album: { id: 'SORTREL2023', name: 'Sort Slow Album' } },
      ],
    },
    { failTracklists: new Set(['SORTREL2023']) }
  );

  addCatalogFixture(
    'UCFAILART01',
    ARTISTS.UCFAILART01.releases,
    {
      FAILREL2026: [catalogTrack('failrel2601', 'Failure Album Track', 'FAILREL2026', 'Failure Album', 'Probe Failure Artist')],
      FAILREL2023: [catalogTrack('failrel2301', 'Failure EP Track', 'FAILREL2023', 'Failure EP', 'Probe Failure Artist')],
    },
    { failReleases: true }
  );

  addCatalogFixture(
    'UCTRANSART1',
    ARTISTS.UCTRANSART1.releases,
    {
      TRANSREL2026: [catalogTrack('transr26001', 'Transient Album Track', 'TRANSREL2026', 'Transient Album', 'Probe Transient Artist')],
      TRANSREL2024: [catalogTrack('transr24001', 'Transient Single Track', 'TRANSREL2024', 'Transient Single', 'Probe Transient Artist')],
    },
    { transientTrackStatuses: { TRANSREL2024: [403, 429] } }
  );

  addCatalogFixture(
    'UCABORTART1',
    ARTISTS.UCABORTART1.releases,
    {
      HOLDREL2026: [catalogTrack('holdr260001', 'Hold Album Track', 'HOLDREL2026', 'Hold Album', 'Probe Hold Artist', 210)],
      HOLDREL2024: [catalogTrack('holdr240001', 'Hold Single Track', 'HOLDREL2024', 'Hold Single', 'Probe Hold Artist', 195)],
    },
    { holdReleaseList: true, holdTracklists: true }
  );

  addCatalogFixture(
    'UCABORTART2',
    ARTISTS.UCABORTART2.releases,
    {
      ABORT2REL26: [catalogTrack('abort2r2601', 'Abort Album Track', 'ABORT2REL26', 'Abort Album Two', 'Probe Abort Artist')],
      ABORT2REL25: [catalogTrack('abort2r2501', 'Abort Single Track', 'ABORT2REL25', 'Abort Single Two', 'Probe Abort Artist')],
    },
    { holdReleaseList: true, holdTracklists: true }
  );

  const realFetch = window.fetch.bind(window);
  const apiCalls = { writes: [] };
  const catalogRequests = [];
  const albumRequests = [];
  const artistHits = [];
  const findRelease = (releaseId) => {
    for (const fixture of Object.values(catalogFixtures)) {
      const release = fixture.releases.find((entry) => entry.id === releaseId);
      if (release) return { fixture, release };
    }
    return null;
  };
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || 'GET').toUpperCase();
    const rawPath = url.replace(/^https?:\/\/[^/]+/, '');
    const pathOnly = rawPath.split('?')[0];
    const query = rawPath.includes('?') ? rawPath.slice(rawPath.indexOf('?') + 1) : '';
    if (method === 'GET' && /^\/api\/artist\/[^/]+\/releases$/.test(pathOnly)) {
      const artistId = decodeURIComponent(pathOnly.slice('/api/artist/'.length, -'/releases'.length));
      const retry = query.split('&').includes('retry=failed');
      const fixture = catalogFixtures[artistId];
      catalogRequests.push({ kind: 'releases', artistId, retry, url: rawPath });
      if (!fixture) return Promise.resolve(jsonRes({ error: 'missing catalog' }, 404));
      const releaseRespond = () => {
        const shape = retry && fixture.retryEnvelope ? fixture.retryEnvelope : fixture.envelope;
        return jsonRes({
          artistId,
          releases: fixture.releases.map((release) => ({ ...release })),
          pages: { ...shape.pages },
          failedPages: (shape.failedPages || []).map((page) => ({ ...page })),
          complete: shape.complete === true,
        });
      };
      if (fixture.failReleases) return Promise.resolve(jsonRes({ error: 'release list offline' }, 500));
      if (fixture.holdReleaseList) {
        return new Promise((resolve) => {
          fixture.pendingReleases.push(() => resolve(releaseRespond()));
        });
      }
      return Promise.resolve(releaseRespond());
    }
    if (method === 'GET' && /^\/api\/release\/[^/]+\/tracks$/.test(pathOnly)) {
      const releaseId = decodeURIComponent(pathOnly.slice('/api/release/'.length, -'/tracks'.length));
      const found = findRelease(releaseId);
      const fixture = found ? found.fixture : null;
      catalogRequests.push({ kind: 'tracks', releaseId, artistId: fixture ? fixture.artistId : '', url: rawPath });
      if (!fixture) return Promise.resolve(jsonRes({ error: 'missing release tracks' }, 404));
      fixture.startedTracklists += 1;
      fixture.openTracklists += 1;
      if (fixture.openTracklists > fixture.maxInFlightTracklists) {
        fixture.maxInFlightTracklists = fixture.openTracklists;
      }
      const trackRespond = () => {
        fixture.openTracklists = Math.max(0, fixture.openTracklists - 1);
        fixture.resolvedTracklists += 1;
        if (Array.isArray(fixture.transientTrackStatuses[releaseId]) && fixture.transientTrackStatuses[releaseId].length) {
          const status = fixture.transientTrackStatuses[releaseId].shift();
          fixture.transientServed.push({ releaseId, status });
          const headers = { 'Content-Type': 'application/json' };
          if (status === 429) headers['Retry-After'] = '0';
          return new Response(JSON.stringify({ error: 'transient status ' + status }), { status, headers });
        }
        if (fixture.failTracklists.has(releaseId)) {
          return jsonRes({ error: 'tracklist offline' }, 500);
        }
        const release = found.release;
        return jsonRes({
          artistId: fixture.artistId,
          releaseId,
          title: release ? release.title : '',
          tracks: (fixture.tracksByRelease[releaseId] || []).map((track) => ({ ...track })),
        });
      };
      if (fixture.holdTracklists) {
        return new Promise((resolve) => {
          fixture.pendingTracklists.push(() => resolve(trackRespond()));
        });
      }
      return Promise.resolve(trackRespond());
    }
    if (method === 'GET' && pathOnly.startsWith('/api/artist/')) {
      const id = decodeURIComponent(pathOnly.slice('/api/artist/'.length));
      artistHits.push(id);
      if (ARTISTS[id]) return Promise.resolve(jsonRes(ARTISTS[id]));
      return Promise.resolve(jsonRes({ error: 'missing artist' }, 404));
    }
    if (method === 'GET' && pathOnly.startsWith('/api/album/')) {
      const id = decodeURIComponent(pathOnly.slice('/api/album/'.length));
      albumRequests.push(id);
      const found = findRelease(id);
      if (!found) return Promise.resolve(jsonRes({ error: 'missing album' }, 404));
      const artist = ARTISTS[found.fixture.artistId];
      return Promise.resolve(jsonRes({
        kind: 'album', id, playlistId: '', title: found.release.title, subtitle: artist ? artist.title : '',
        description: '', meta: '', artist: artist ? artist.title : '', artistId: found.fixture.artistId, thumb: '',
        tracks: (found.fixture.tracksByRelease[id] || []).map((track) => ({ ...track })),
        shelves: [],
      }));
    }
    if (method === 'GET' && pathOnly === '/api/home') {
      return Promise.resolve(jsonRes({ quickPicks: [], jumpBack: [], shelves: [] }));
    }
    if (method === 'GET' && (pathOnly.startsWith('/api/cover') || pathOnly.startsWith('/api/image'))) {
      return Promise.resolve(new Response(pngBytes(), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    }
    if (
      pathOnly.startsWith('/api/stream/') ||
      pathOnly.startsWith('/api/local/') ||
      pathOnly.startsWith('/api/history') ||
      pathOnly.startsWith('/api/track/') ||
      pathOnly.startsWith('/api/lyrics') ||
      pathOnly.startsWith('/api/radio/') ||
      pathOnly.startsWith('/api/stream-status/') ||
      pathOnly.startsWith('/api/cache/audio/')
    ) {
      if (method !== 'GET') apiCalls.writes.push(method + ' ' + pathOnly);
      if (pathOnly.startsWith('/api/radio/')) return Promise.resolve(jsonRes([]));
      if (pathOnly.startsWith('/api/stream-status/')) return Promise.resolve(jsonRes({ ok: false, message: 'probe stub' }));
      return Promise.resolve(jsonRes({}));
    }
    if (method !== 'GET' && pathOnly.startsWith('/api/')) {
      apiCalls.writes.push(method + ' ' + pathOnly);
      return Promise.resolve(jsonRes({}));
    }
    return realFetch(input, init);
  };

  const unexpectedWrites = () => apiCalls.writes.filter((entry) => !(
    /^(POST|PATCH|PUT|DELETE) \/api\/history(?:\/|$)/.test(entry) ||
    /^POST \/api\/cache\/audio\//.test(entry) ||
    /^POST \/api\/like$/.test(entry) ||
    /^POST \/api\/stats$/.test(entry)
  ));
  const clickOpenArtist = (id) => {
    const meta = ARTISTS[id];
    const btn = document.createElement('button');
    btn.dataset.action = 'open-artist';
    btn.dataset.id = id;
    btn.dataset.name = meta.title;
    btn.style.display = 'none';
    document.body.appendChild(btn);
    btn.click();
    btn.remove();
  };
  const clickNavHome = () => {
    const btn = $('.nav-item[data-action="nav-home"]');
    if (btn) btn.click();
  };
  const waitArtistPage = (id, timeout = 9000) =>
    waitFor(() => state.route.name === 'artist' && state.route.params.id === id && !state.pageLoading &&
      state.page && state.page.id === id && Boolean($('#view .artist-page')) &&
      textOf($('#view .hero-info h1')) === ARTISTS[id].title, timeout);
  const waitArtistCatalogLatest = (id, latestTitle, timeout = 9000) =>
    waitFor(() => state.route.name === 'artist' && state.page && state.page.id === id &&
      textOf($('#view .artist-page .latest-release-title')) === latestTitle, timeout);
  const waitReleaseAttempts = (id, count, timeout = 9000) =>
    waitFor(() => catalogRequests.filter((req) => req.artistId === id && req.kind === 'releases').length === count, timeout);
  const waitSongsPage = (id, timeout = 9000) =>
    waitFor(() => state.route.name === 'artist-songs' && state.route.params.id === id &&
      Boolean($('#view .artist-songs-page')) && Boolean($('#artistSongsTitle')), timeout);
  const waitSongsLoaded = (id, timeout = 9000) =>
    waitFor(() => state.route.name === 'artist-songs' && state.page && state.page.id === id &&
      Boolean($('#artistSongsBody .artist-songs-list') || $('#artistSongsBody .artist-songs-error') ||
        $('#artistSongsBody .artist-songs-empty')), timeout);
  const waitSongsSkeleton = (id, timeout = 6000) =>
    waitFor(() => state.route.name === 'artist-songs' && state.page && state.page.id === id &&
      Boolean($('#artistSongsBody .artist-songs-skeleton')), timeout);
  const waitMenuIdle = () => waitFor(() => {
    const root = $('#menuRoot');
    return !root || (!root.classList.contains('open') && !root.classList.contains('closing'));
  }, 2000);

  // -----------------------------------------------------------------------
  // Pure checks: helpers, sorting, compact Artist view, Artist Songs view
  // -----------------------------------------------------------------------
  check('formatPlayCount normalises plays/views/commas and blanks',
    util.formatPlayCount('1.4M plays') === '1.4M plays' &&
    util.formatPlayCount('527K views') === '527K plays' &&
    util.formatPlayCount('1,234 plays') === '1.2K plays' &&
    util.formatPlayCount('') === '' &&
    util.formatPlayCount(undefined) === '',
    [util.formatPlayCount('1.4M plays'), util.formatPlayCount('527K views'), util.formatPlayCount('1,234 plays')]
  );
  check('parsePlayCount rejects durations and non-counts',
    util.parsePlayCount('1.4M plays') === 1400000 &&
    util.parsePlayCount(500000) === 500000 &&
    util.parsePlayCount('1,234') === 1234 &&
    util.parsePlayCount('4:10') === null &&
    util.parsePlayCount('') === null &&
    util.parsePlayCount('lots') === null,
    { m: util.parsePlayCount('1.4M plays'), num: util.parsePlayCount(500000), bad: util.parsePlayCount('4:10') }
  );

  const sortInput = [
    { id: 's1', title: 'High', plays: '2M plays', releases: [{ year: '2019' }] },
    { id: 's2', title: 'Mid', plays: 500000, releaseYear: '2021' },
    { id: 's3', title: 'Tie Old', plays: '1K plays', album: { year: '2021' } },
    { id: 's4', title: 'Tie New', plays: '1000', releases: [{ year: '2024' }] },
    { id: 's5', title: 'Zeta', plays: '1K', releases: [{ year: '2024' }] },
    { id: 's6', title: 'Beta', plays: '1K', releases: [{ year: '2024' }] },
    { id: 's7', title: 'Same', plays: '1K', releases: [{ year: '2024' }] },
    { id: 's8', title: 'Same', plays: '1K', releases: [{ year: '2024' }] },
    { id: 's9', title: 'Dated Missing', releases: [{ year: '2025' }] },
    { id: 's10', title: 'Alpha Missing', plays: '', releaseYear: '2027' },
    { id: 's11', title: 'Undated Missing' },
    { id: 's12', title: 'Bad Missing', plays: '4:10' },
  ];
  const sortSnapshot = JSON.stringify(sortInput);
  const sortedPure = views.sortArtistCatalogSongs(sortInput);
  const sortedIds = sortedPure.map((song) => song.id);
  const expectedSortIds = ['s1', 's2', 's6', 's7', 's8', 's4', 's5', 's3', 's10', 's9', 's12', 's11'];
  check('sortArtistCatalogSongs orders plays desc, ties by year/title/index, missing last',
    JSON.stringify(sortedIds) === JSON.stringify(expectedSortIds), sortedIds);
  check('sortArtistCatalogSongs copies without mutating input songs',
    JSON.stringify(sortInput) === sortSnapshot && sortedPure !== sortInput &&
    sortedPure.every((song, index) => sortInput.includes(song)) &&
    views.sortArtistCatalogSongs(null).length === 0 && views.sortArtistCatalogSongs(undefined).length === 0,
    { mutated: JSON.stringify(sortInput) !== sortSnapshot, distinct: sortedPure !== sortInput }
  );

  const PURE_PAGE = artistPage('UCPUREEXPL01', 'Probe Pure Artist', {
    thumb: '/api/cover/pure-artist',
    tracks: [
      { id: 'puretop0001', type: 'song', title: 'Million Song', artist: 'Probe Pure Artist', duration: 201, thumb: '', plays: '1.4M plays' },
      { id: 'puretop0002', type: 'song', title: 'Top Two No Plays', artist: 'Probe Pure Artist', duration: 202, thumb: '' },
      { id: 'puretop0003', type: 'song', title: 'Top Three No Plays', artist: 'Probe Pure Artist', duration: 203, thumb: '', plays: '' },
      { id: 'puretop0004', type: 'song', title: 'Tiny Plays', artist: 'Probe Pure Artist', duration: 204, thumb: '', plays: '2 plays' },
      { id: 'puretop0005', type: 'song', title: 'Hidden Top Five', artist: 'Probe Pure Artist', duration: 205, thumb: '', plays: '3 plays' },
      { id: 'puretop0006', type: 'song', title: 'Top Six Hidden', artist: 'Probe Pure Artist', duration: 206, thumb: '', plays: '4 plays' },
      { id: 'puretop0007', type: 'song', title: 'Top Seven Hidden', artist: 'Probe Pure Artist', duration: 207, thumb: '', plays: '5 plays' },
      { id: 'puretop0008', type: 'song', title: 'Top Eight Hidden', artist: 'Probe Pure Artist', duration: 208, thumb: '', plays: '6 plays' },
    ],
    releases: [
      { id: 'PUREUNDATED', title: 'Undated EP', typeLabel: 'EP', year: '', thumb: '' },
      { id: 'PURE2020', title: 'Oldest Single', typeLabel: 'Single', year: '2020', thumb: '' },
      { id: 'PUREALB2026', title: 'Newest Album', typeLabel: 'Album', year: '2026', thumb: '/api/cover/pure-alb-2026' },
      { id: 'PURE2023', title: 'Older Album', typeLabel: 'Album', year: '2023', thumb: '' },
      { id: 'PURE2025E', title: 'Mid EP', typeLabel: 'EP', year: '2025', thumb: '' },
      { id: 'PURE2025S', title: 'Mid Single', typeLabel: 'Single', year: '2025', thumb: '' },
    ],
    latestRelease: { id: 'PURE2020', title: 'Oldest Single', typeLabel: 'Single', year: '2020', thumb: '' },
    shelves: [
      {
        title: 'Singles & EPs',
        items: [
          { id: 'PURE2025S', type: 'album', title: 'Mid Single', subtitle: 'Probe Pure Artist', thumb: '' },
          { id: 'PURE2023', type: 'album', title: 'Older Album', subtitle: 'Probe Pure Artist', thumb: '' },
        ],
      },
      {
        title: 'Videos',
        items: [
          { id: 'purevid0001', type: 'video', title: 'Million Song (Live)', subtitle: 'Probe Pure Artist • 2M views', thumb: '' },
        ],
      },
      { title: 'Fans also like', items: [{ id: 'shelfitem01', type: 'playlist', title: 'Shelf Playlist One', subtitle: 'Playlist' }] },
    ],
  });
  const PURE_TRACKS_BY_RELEASE = {
    PUREALB2026: [
      catalogTrack('puredup0001', 'Duplicate Song', 'PUREALB2026', 'Newest Album', 'Probe Pure Artist', 203),
      catalogTrack('purealb0002', 'Album Track Two', 'PUREALB2026', 'Newest Album', 'Probe Pure Artist', 210),
    ],
    PURE2025S: [
      { id: 'puretop0001', type: 'song', title: 'Million Song', artist: 'Probe Pure Artist', duration: 201, thumb: '' },
      catalogTrack('puredup0001', 'Duplicate Song', 'PURE2025S', 'Mid Single', 'Probe Pure Artist', 203),
    ],
    PURE2025E: [catalogTrack('pureep00001', 'Mid EP Song', 'PURE2025E', 'Mid EP', 'Probe Pure Artist', 188)],
    PURE2023: [catalogTrack('pureold0001', 'Older Album Song', 'PURE2023', 'Older Album', 'Probe Pure Artist', 230)],
    PURE2020: [catalogTrack('pureols0001', 'Oldest Single Song', 'PURE2020', 'Oldest Single', 'Probe Pure Artist', 175)],
    PUREUNDATED: [catalogTrack('pureund0001', 'Undated EP Song', 'PUREUNDATED', 'Undated EP', 'Probe Pure Artist', 205)],
  };
  const pureModel = catalogModel.buildArtistCatalog({
    artist: PURE_PAGE,
    catalog: {
      artistId: 'UCPUREEXPL01',
      releases: PURE_PAGE.releases,
      pages: { loaded: 2, total: 2 },
      pagesComplete: true,
      failedPages: [],
      failedReleases: [],
      tracksByRelease: PURE_TRACKS_BY_RELEASE,
    },
  });
  results.pureModel = {
    topSongs: pureModel.topSongs.length,
    songs: pureModel.songs.length,
    albums: pureModel.albums.map((release) => release.id),
    singles: pureModel.singlesAndEps.map((release) => release.id),
    latest: pureModel.latestRelease && pureModel.latestRelease.id,
    complete: pureModel.completion && pureModel.completion.complete,
  };
  check('pure model has 8 top songs, 14 unique songs, newest release and Albums/Singles split',
    pureModel.topSongs.length === 8 && pureModel.songs.length === 14 &&
    JSON.stringify(results.pureModel.albums) === JSON.stringify(['PUREALB2026', 'PURE2023']) &&
    JSON.stringify(results.pureModel.singles) === JSON.stringify(['PURE2025E', 'PURE2025S', 'PURE2020', 'PUREUNDATED']) &&
    pureModel.latestRelease && pureModel.latestRelease.id === 'PUREALB2026' &&
    results.pureModel.complete === true, results.pureModel);

  // --- Pure viewArtist (loaded catalog) ---
  const artistBody = parseHtml(views.viewArtist(PURE_PAGE, { catalog: pureModel, catalogLoading: false, catalogError: '' }));
  const topSection = sectionByTitle(artistBody, 'Top Songs');
  const topRowsEls = $$('.artist-top-songs-body .track-row', artistBody);
  const seeAll = artistBody.querySelector('[data-action="artist-songs-open"]');
  const latestCard = artistBody.querySelector('.artist-latest-release-host .latest-release');
  const artistCustom = customDiscographyInfoIn(artistBody);
  const artistShelves = shelvesInfoIn(artistBody);
  const legacyText = artistBody.textContent;
  results.pureArtist = {
    topRows: topRowsEls.length,
    seeAllTag: seeAll ? seeAll.tagName : null,
    seeAllClass: seeAll ? seeAll.className : null,
    seeAllLabel: seeAll ? seeAll.getAttribute('aria-label') : null,
    latestTitle: textOf(latestCard && latestCard.querySelector('.latest-release-title')),
    custom: artistCustom,
    shelves: artistShelves,
    sections: $$('.section-head h2', artistBody).map((h) => h.textContent.trim()),
    heroActions: $$('.page-hero [data-action]', artistBody).map((btn) => btn.dataset.action),
  };
  check('compact artist Top Songs renders max 5 rows from catalog.topSongs',
    topRowsEls.length === 5 &&
    topRowsEls.map((row) => textOf(row.querySelector('.track-title'))).join('|') ===
      'Million Song|Top Two No Plays|Top Three No Plays|Tiny Plays|Hidden Top Five' &&
    topRowsEls.every((row) => row.dataset.context === 'page' && row.dataset.action === 'play-track' &&
      !row.querySelector('.track-album') && Boolean(row.querySelector('.track-plays')) &&
      Boolean(row.querySelector('.track-like')) && Boolean(row.querySelector('[data-action="track-menu"]'))),
    results.pureArtist);
  check('See all is a subtle native button inside the Top Songs header',
    Boolean(seeAll) && seeAll.tagName === 'BUTTON' && seeAll.getAttribute('type') === 'button' &&
    seeAll.classList.contains('artist-see-all') && seeAll.dataset.id === 'UCPUREEXPL01' &&
    /See all/.test(seeAll.textContent) && Boolean(seeAll.querySelector('svg')) &&
    seeAll.getAttribute('aria-label') === 'See all songs by Probe Pure Artist' &&
    Boolean(topSection) && topSection.querySelector('.section-head').contains(seeAll),
    results.pureArtist);
  check('latest release host follows catalog.latestRelease (not stale page.latestRelease)',
    Boolean(latestCard) && results.pureArtist.latestTitle === 'Newest Album', results.pureArtist);
  check('custom Albums and Singles & EPs blocks are gone; original artist shelves stay intact',
    noCustomDiscography(artistCustom) &&
    JSON.stringify(artistShelves.map((shelf) => shelf.title)) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    JSON.stringify(artistShelves.map((shelf) => shelf.cards)) === JSON.stringify([2, 1, 1]) &&
    artistShelves.every((shelf) => shelf.shelfRow) &&
    !artistBody.querySelector('#artistDiscography') &&
    !artistBody.querySelector('.release-grid, .artist-skeleton-card, .artist-catalog-unavailable') &&
    !artistBody.querySelector('[data-action="artist-catalog-toggle"]') &&
    !artistBody.querySelector('#artistCatalogSlot') &&
    !artistBody.querySelector('.artist-catalog-trigger') &&
    !/Explore discography|Show discography|Hide discography|All Songs|Retry Failed Releases|No albums available|No singles or EPs available|partial/i.test(legacyText),
    { custom: artistCustom, shelves: artistShelves });
  const pureSinglesShelf = sectionByTitle(artistBody, 'Singles & EPs');
  const pureVideosShelf = sectionByTitle(artistBody, 'Videos');
  const pureFansShelf = sectionByTitle(artistBody, 'Fans also like');
  check('hero actions, original shelves and Top Songs placement are preserved',
    JSON.stringify(results.pureArtist.heroActions) === JSON.stringify(['play-page', 'shuffle-page', 'save-artist']) &&
    Boolean(pureSinglesShelf) && Boolean(pureVideosShelf) && Boolean(pureFansShelf) &&
    Boolean(latestCard) && artistBody.querySelector('.page-hero').compareDocumentPosition(latestCard) > 0 &&
    latestCard.compareDocumentPosition(topSection) > 0 &&
    topSection.compareDocumentPosition(pureSinglesShelf) > 0 &&
    pureSinglesShelf.compareDocumentPosition(pureVideosShelf) > 0 &&
    pureVideosShelf.compareDocumentPosition(pureFansShelf) > 0,
    results.pureArtist);

  // --- Pure viewArtist loading / error / empty states ---
  const loadingBody = parseHtml(views.viewArtist(PURE_PAGE, { catalog: null, catalogLoading: true, catalogError: '' }));
  const loadingTopRows = $$('.artist-top-songs-body .track-row', loadingBody);
  results.pureArtistLoading = {
    topRows: loadingTopRows.length,
    topTitles: loadingTopRows.map((row) => textOf(row.querySelector('.track-title'))),
    latest: textOf(loadingBody.querySelector('.artist-latest-release-host .latest-release-title')),
    custom: customDiscographyInfoIn(loadingBody),
    shelves: shelvesInfoIn(loadingBody).map((shelf) => shelf.title),
    announcer: Boolean(loadingBody.querySelector('.artist-catalog-announcer')),
  };
  check('catalog loading keeps page-track Top Songs (max 5), Latest Release and shelves with no custom skeleton',
    loadingTopRows.length === 5 &&
    JSON.stringify(results.pureArtistLoading.topTitles) ===
      JSON.stringify(['Million Song', 'Top Two No Plays', 'Top Three No Plays', 'Tiny Plays', 'Hidden Top Five']) &&
    results.pureArtistLoading.latest === 'Oldest Single' &&
    noCustomDiscography(results.pureArtistLoading.custom) &&
    JSON.stringify(results.pureArtistLoading.shelves) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    !results.pureArtistLoading.announcer,
    results.pureArtistLoading);

  const errorBody = parseHtml(views.viewArtist(PURE_PAGE, { catalog: null, catalogLoading: false, catalogError: 'boom' }));
  const errorTopRows = $$('.artist-top-songs-body .track-row', errorBody);
  results.pureArtistError = {
    custom: customDiscographyInfoIn(errorBody),
    rows: errorTopRows.length,
    topTitles: errorTopRows.map((row) => textOf(row.querySelector('.track-title'))),
    latest: textOf(errorBody.querySelector('.artist-latest-release-host .latest-release-title')),
    shelves: shelvesInfoIn(errorBody).map((shelf) => shelf.title),
    partialCopy: /partial|Retry Failed Releases|Some releases|Discography unavailable/i.test(errorBody.textContent),
  };
  check('total catalog failure falls back to page Top Songs/Latest with no inline error UI or skeleton',
    results.pureArtistError.rows === 5 &&
    results.pureArtistError.latest === 'Oldest Single' &&
    noCustomDiscography(results.pureArtistError.custom) &&
    JSON.stringify(results.pureArtistError.shelves) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    !results.pureArtistError.partialCopy,
    results.pureArtistError);

  const nullLatestBody = parseHtml(views.viewArtist(PURE_PAGE, {
    catalog: { ...pureModel, latestRelease: null }, catalogLoading: false, catalogError: '',
  }));
  const emptyCatalogBody = parseHtml(views.viewArtist(PURE_PAGE, {
    catalog: { ...pureModel, topSongs: [], albums: [], singlesAndEps: [] }, catalogLoading: false, catalogError: '',
  }));
  results.pureArtistEmpty = {
    nullLatestCard: Boolean(nullLatestBody.querySelector('.artist-latest-release-host .latest-release')),
    topEmpty: /No songs here yet/.test(textOf(emptyCatalogBody.querySelector('.artist-top-songs-body'))),
    custom: customDiscographyInfoIn(emptyCatalogBody),
    shelves: shelvesInfoIn(emptyCatalogBody).map((shelf) => shelf.title),
  };
  check('catalog with null latestRelease hides the card; empty catalog keeps honest Top Songs and shelves',
    results.pureArtistEmpty.nullLatestCard === false && results.pureArtistEmpty.topEmpty === true &&
    noCustomDiscography(results.pureArtistEmpty.custom) &&
    JSON.stringify(results.pureArtistEmpty.shelves) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']),
    results.pureArtistEmpty);

  // --- Pure viewArtistSongs states ---
  const sortedSongs = views.sortArtistCatalogSongs(pureModel.songs);
  const songsLoadingBody = parseHtml(views.viewArtistSongs(PURE_PAGE, { catalog: null, catalogLoading: true, catalogError: '' }));
  const skeletonRows = $$('.artist-songs-skeleton-row', songsLoadingBody);
  const loadingHeadSpans = $$('.artist-songs-head-row span', songsLoadingBody).map((span) => span.textContent.trim());
  results.pureSongsLoading = {
    title: textOf(songsLoadingBody.querySelector('#artistSongsTitle')),
    eyebrow: Boolean(songsLoadingBody.querySelector('.artist-songs-heading .eyebrow')),
    headingIcons: $$('.artist-songs-heading svg', songsLoadingBody).length,
    headingText: textOf(songsLoadingBody.querySelector('.artist-songs-heading')),
    back: Boolean(songsLoadingBody.querySelector('.artist-songs-back[data-action="artist-songs-back"][data-id="UCPUREEXPL01"]')),
    backLabel: songsLoadingBody.querySelector('.artist-songs-back')?.getAttribute('aria-label') || null,
    thumb: Boolean(songsLoadingBody.querySelector('.artist-songs-thumb')),
    toolsSlot: Boolean(songsLoadingBody.querySelector('.artist-songs-tools[data-artist-songs-slot]')) &&
      songsLoadingBody.querySelector('.artist-songs-tools').children.length === 0,
    headSpans: loadingHeadSpans,
    skeletonRows: skeletonRows.length,
    skeletonBlock: Boolean(songsLoadingBody.querySelector('.artist-songs-skeleton')),
    announcer: textOf(songsLoadingBody.querySelector('.artist-catalog-announcer')),
    rows: $$('.track-row', songsLoadingBody).length,
    sectionLabel: songsLoadingBody.querySelector('.artist-songs-section')?.getAttribute('aria-label') || null,
  };
  check('artist-songs loading shows Back/thumb/title only (no All songs eyebrow/icon), 8-col head and 10 skeleton rows',
    results.pureSongsLoading.title === 'Probe Pure Artist' &&
    !results.pureSongsLoading.eyebrow && results.pureSongsLoading.headingIcons === 0 &&
    results.pureSongsLoading.headingText === 'Probe Pure Artist' &&
    results.pureSongsLoading.back &&
    results.pureSongsLoading.backLabel === 'Back to Probe Pure Artist' && results.pureSongsLoading.thumb &&
    results.pureSongsLoading.toolsSlot &&
    JSON.stringify(loadingHeadSpans) === JSON.stringify(['#', '', 'Title', 'Plays', 'Release', 'Time', '', '']) &&
    results.pureSongsLoading.skeletonRows === 10 && results.pureSongsLoading.skeletonBlock &&
    results.pureSongsLoading.announcer === 'Loading songs' && results.pureSongsLoading.rows === 0 &&
    results.pureSongsLoading.sectionLabel === 'All songs',
    results.pureSongsLoading);

  const songsLoadedBody = parseHtml(views.viewArtistSongs(PURE_PAGE, { catalog: pureModel, catalogLoading: false, catalogError: '' }));
  const loadedRows = $$('.artist-songs-list .track-row', songsLoadedBody);
  const rowShape = (row) => Array.from(row.children).map((child) => {
    if (child.classList.contains('track-num')) return 'num';
    if (child.classList.contains('track-art')) return 'art';
    if (child.classList.contains('track-main')) return 'main';
    if (child.classList.contains('track-plays')) return 'plays';
    if (child.classList.contains('track-album')) return 'album';
    if (child.classList.contains('track-duration')) return 'duration';
    if (child.classList.contains('track-like')) return 'like';
    if (child.dataset.action === 'track-menu') return 'menu';
    return child.className || child.tagName;
  }).join(',');
  const rowInfo = loadedRows.map((row) => ({
    id: row.dataset.id,
    index: row.dataset.index,
    context: row.dataset.context,
    shape: rowShape(row),
    title: textOf(row.querySelector('.track-title')),
    sub: textOf(row.querySelector('.track-sub')),
    plays: textOf(row.querySelector('.track-plays')),
    album: textOf(row.querySelector('.track-album')),
    duration: textOf(row.querySelector('.track-duration')),
    menuContext: row.querySelector('[data-action="track-menu"]')?.dataset.context || null,
    menuIndex: row.querySelector('[data-action="track-menu"]')?.dataset.index || null,
    hasDownload: Boolean(row.querySelector('.track-download')),
  }));
  results.pureSongs = {
    count: loadedRows.length,
    ids: rowInfo.map((row) => row.id),
    expectedIds: sortedSongs.map((song) => song.id),
    first: rowInfo[0],
    duplicate: rowInfo.find((row) => row.id === 'puredup0001'),
    undated: rowInfo.find((row) => row.id === 'pureund0001'),
    noRelease: rowInfo.find((row) => row.id === 'puretop0002'),
    allEight: rowInfo.every((row) => row.shape === 'num,art,main,plays,album,duration,like,menu'),
    contexts: rowInfo.every((row, index) => row.context === 'artist-songs' && row.index === String(index) &&
      row.menuContext === 'artist-songs' && row.menuIndex === String(index) && !row.hasDownload),
    tableHead: $$('.artist-songs-head-row span', songsLoadedBody).length,
  };
  check('artist-songs renders every deduped song sorted most-played first with 8-column rows',
    results.pureSongs.count === 14 && results.pureSongs.allEight && results.pureSongs.contexts &&
    results.pureSongs.tableHead === 8 &&
    JSON.stringify(results.pureSongs.ids) === JSON.stringify(results.pureSongs.expectedIds) &&
    results.pureSongs.ids[0] === 'puretop0001' && results.pureSongs.ids[13] === 'pureund0001' &&
    results.pureSongs.ids.filter((id) => id === 'puredup0001').length === 1,
    { ids: results.pureSongs.ids, expected: results.pureSongs.expectedIds, first: results.pureSongs.first });
  check('artist-songs rows show plays/release fallback, duration, like and menu data',
    results.pureSongs.first.title === 'Million Song' &&
    results.pureSongs.first.plays === '1.4M plays' &&
    results.pureSongs.first.album === 'Mid Single' &&
    results.pureSongs.first.duration === util.fmtTime(201) &&
    /Probe Pure Artist/.test(results.pureSongs.first.sub) &&
    results.pureSongs.duplicate.plays === '\u2014' &&
    results.pureSongs.duplicate.album === 'Newest Album' &&
    results.pureSongs.undated.plays === '\u2014' &&
    results.pureSongs.undated.album === 'Undated EP' &&
    results.pureSongs.noRelease.album === '' && results.pureSongs.noRelease.plays === '\u2014',
    { first: results.pureSongs.first, dup: results.pureSongs.duplicate, undated: results.pureSongs.undated, none: results.pureSongs.noRelease });

  const songsEmptyBody = parseHtml(views.viewArtistSongs(PURE_PAGE, {
    catalog: { ...pureModel, songs: [] }, catalogLoading: false, catalogError: '',
  }));
  const songsErrorBody = parseHtml(views.viewArtistSongs(PURE_PAGE, { catalog: null, catalogLoading: false, catalogError: 'boom' }));
  const songsErrorCard = songsErrorBody.querySelector('.artist-songs-error .artist-catalog-state');
  results.pureSongsStates = {
    empty: textOf(songsEmptyBody.querySelector('.artist-songs-empty')),
    errorTitle: textOf(songsErrorCard && songsErrorCard.querySelector('.artist-catalog-state-title')),
    errorText: textOf(songsErrorCard && songsErrorCard.querySelector('.artist-catalog-state-text')),
    retry: Boolean(songsErrorCard && songsErrorCard.querySelector('[data-action="artist-catalog-retry"]')),
    errorRows: $$('.artist-songs-list .track-row', songsErrorBody).length,
    errorSkeleton: Boolean(songsErrorBody.querySelector('.artist-songs-skeleton')),
    errorBack: Boolean(songsErrorBody.querySelector('.artist-songs-back')),
    partialCopy: /partial|Retry Failed Releases|Some releases/i.test(songsErrorBody.textContent),
  };
  check('artist-songs empty and calm error states are honest (no skeleton/partial UI)',
    /No songs available for this artist yet/.test(results.pureSongsStates.empty || '') &&
    results.pureSongsStates.errorTitle === 'Songs unavailable' &&
    results.pureSongsStates.errorText === "We couldn't load this artist's songs. Check your connection and try again." &&
    results.pureSongsStates.retry && results.pureSongsStates.errorRows === 0 &&
    !results.pureSongsStates.errorSkeleton && results.pureSongsStates.errorBack &&
    !results.pureSongsStates.partialCopy,
    results.pureSongsStates);

  // --- trackRows option coverage (album rows unchanged) ---
  const defaultRows = parseHtml(views.trackRows(PURE_PAGE.tracks.slice(0, 2), { context: 'page' }));
  const defaultRowEls = $$('.track-row', defaultRows);
  const defaultShape = Array.from(defaultRowEls[0]?.children || []).map((child) => child.className).join('|');
  const customRows = parseHtml(views.trackRows(PURE_PAGE.tracks.slice(0, 2), {
    context: 'artist-songs', showDownload: false, showPlays: true, showAlbum: true, playsFallback: '\u2014', startIndex: 5,
  }));
  const customRowEls = $$('.track-row', customRows);
  const customShape = Array.from(customRowEls[0]?.children || []).map((child) => child.className).join('|');
  results.trackRowsOptions = {
    defaultShape,
    defaultHasDownload: Boolean(defaultRowEls[0]?.querySelector('.track-download')),
    defaultHasAlbum: Boolean(defaultRowEls[0]?.querySelector('.track-album')),
    customShape,
    customIndex: customRowEls.map((row) => row.dataset.index),
    customFallback: textOf(customRowEls[1]?.querySelector('.track-plays')),
  };
  check('trackRows default rows keep download + album cells; option rows swap to plays/release',
    results.trackRowsOptions.defaultHasDownload && results.trackRowsOptions.defaultHasAlbum &&
    defaultRowEls.length === 2 && customRowEls.length === 2 &&
    !customRowEls[0].querySelector('.track-download') &&
    Boolean(customRowEls[0].querySelector('.track-plays')) &&
    JSON.stringify(results.trackRowsOptions.customIndex) === JSON.stringify(['5', '6']) &&
    results.trackRowsOptions.customFallback === '\u2014',
    results.trackRowsOptions);

  // -----------------------------------------------------------------------
  // Live 1: full Artist auto-load, See all, artist-songs, Back, cache revisit
  // -----------------------------------------------------------------------
  const resetCounters = () => {
    artistHits.length = 0;
    catalogRequests.length = 0;
    albumRequests.length = 0;
  };
  const catalogReqsFor = (id) => catalogRequests.filter((req) => req.artistId === id);
  const artistPageRoot = () => $('#view .artist-page') || document.createElement('div');
  const customDiscographyInfo = () => customDiscographyInfoIn(artistPageRoot());
  const shelvesInfo = () => shelvesInfoIn(artistPageRoot());
  const topRowsInfo = () => $$('#view .artist-top-songs .track-row').map((row) => ({
    id: row.dataset.id,
    index: row.dataset.index,
    context: row.dataset.context,
    title: textOf(row.querySelector('.track-title')),
    plays: textOf(row.querySelector('.track-plays')),
    hasAlbum: Boolean(row.querySelector('.track-album')),
    hasLike: Boolean(row.querySelector('.track-like')),
    hasMenu: Boolean(row.querySelector('[data-action="track-menu"]')),
  }));
  const songsRowsInfo = () => $$('#artistSongsBody .artist-songs-list .track-row').map((row) => ({
    id: row.dataset.id,
    index: row.dataset.index,
    context: row.dataset.context,
    title: textOf(row.querySelector('.track-title')),
    sub: textOf(row.querySelector('.track-sub')),
    plays: textOf(row.querySelector('.track-plays')),
    album: textOf(row.querySelector('.track-album')),
    duration: textOf(row.querySelector('.track-duration')),
    shape: Array.from(row.children).map((child) => {
      if (child.classList.contains('track-num')) return 'num';
      if (child.classList.contains('track-art')) return 'art';
      if (child.classList.contains('track-main')) return 'main';
      if (child.classList.contains('track-plays')) return 'plays';
      if (child.classList.contains('track-album')) return 'album';
      if (child.classList.contains('track-duration')) return 'duration';
      if (child.classList.contains('track-like')) return 'like';
      if (child.dataset.action === 'track-menu') return 'menu';
      return child.className || child.tagName;
    }).join(','),
    likeId: row.querySelector('.track-like')?.dataset.id || null,
    menuId: row.querySelector('[data-action="track-menu"]')?.dataset.id || null,
    menuIndex: row.querySelector('[data-action="track-menu"]')?.dataset.index || null,
    hasDownload: Boolean(row.querySelector('.track-download')),
  }));
  const playerSnapshot = () => ({
    currentId: state.player.current ? state.player.current.id : null,
    queueIds: (state.player.queue || []).map((track) => track && track.id),
    index: state.player.index,
    context: state.player.context,
    shuffle: Boolean(state.player.shuffle),
    playing: Boolean(state.player.playing),
  });
  const fullSortedIds = [
    'prbtrack001', 'prbtrack002', 'prbtrack003',
    'fullr260001', 'fullr255001', 'fullr250001', 'fullr240001', 'fullr230001', 'fullr200001',
    'prbtrack005', 'prbtrack004',
  ];

  resetCounters();
  clickOpenArtist('UCPROBEFULL001');
  check('full artist route loads hero page', await waitArtistPage('UCPROBEFULL001'), state.route);
  check('artist page auto-loads catalog into Latest Release and Top Songs',
    await waitArtistCatalogLatest('UCPROBEFULL001', 'Newest Album'), customDiscographyInfo());
  await sleep(60);
  const fullCustom = customDiscographyInfo();
  const fullShelves = shelvesInfo();
  const fullTop = topRowsInfo();
  const fullHeroActions = $$('#view .page-hero [data-action]').map((btn) => btn.dataset.action);
  const fullLatestCard = $('#view .latest-release');
  const fullSeeAll = $('#view .artist-top-songs [data-action="artist-songs-open"]');
  const fullPageText = textOf($('#view .artist-page')) || '';
  results.fullArtist = {
    hits: artistHits.slice(),
    releasesReqs: catalogRequests.filter((req) => req.kind === 'releases').map((req) => ({ artistId: req.artistId, retry: req.retry })),
    trackReqs: catalogRequests.filter((req) => req.kind === 'tracks').length,
    heroActions: fullHeroActions,
    latestTitle: textOf(fullLatestCard?.querySelector('.latest-release-title')),
    latestLabel: textOf(fullLatestCard?.querySelector('.latest-release-label')),
    latestMeta: textOf(fullLatestCard?.querySelector('.latest-release-meta')),
    seeAll: fullSeeAll ? { tag: fullSeeAll.tagName, type: fullSeeAll.getAttribute('type'), label: fullSeeAll.getAttribute('aria-label'), inHeader: Boolean(fullSeeAll.closest('.artist-top-songs .section-head')) } : null,
    top: fullTop,
    custom: fullCustom,
    shelves: fullShelves,
    slot: Boolean($('#artistCatalogSlot')),
    trigger: $$('#view [data-action="artist-catalog-toggle"], #view .artist-catalog-trigger').length,
    legacyCopy: /Explore discography|Show discography|Hide discography|All Songs|Retry Failed Releases|partial/i.test(fullPageText),
    writes: apiCalls.writes.slice(),
  };
  check('catalog requests hit only the artist releases + 6 tracklists once (no retryFailed)',
    results.fullArtist.hits.filter((id) => id === 'UCPROBEFULL001').length === 1 &&
    results.fullArtist.releasesReqs.length === 1 && results.fullArtist.releasesReqs[0].artistId === 'UCPROBEFULL001' &&
    results.fullArtist.releasesReqs[0].retry === false && results.fullArtist.trackReqs === 6 &&
    catalogRequests.every((req) => req.artistId === 'UCPROBEFULL001'),
    results.fullArtist);
  check('hero preserves Play/Shuffle/Follow actions',
    JSON.stringify(fullHeroActions) === JSON.stringify(['play-page', 'shuffle-page', 'save-artist']), fullHeroActions);
  check('Latest Release card renders catalog newest release',
    results.fullArtist.latestTitle === 'Newest Album' && results.fullArtist.latestLabel === 'LATEST RELEASE' &&
    /Album/.test(results.fullArtist.latestMeta || '') && /2026/.test(results.fullArtist.latestMeta || ''),
    results.fullArtist);
  check('Top Songs is compact: 5 catalog rows without album column, with plays/like/menu',
    fullTop.length === 5 &&
    JSON.stringify(fullTop.map((row) => row.title)) === JSON.stringify(['Million Song', 'Kilo Views', 'Comma Song', 'No Count Song', 'Blank Count Song']) &&
    JSON.stringify(fullTop.map((row) => row.plays)) === JSON.stringify(['1.4M plays', '527K plays', '1.2K plays', '', '']) &&
    fullTop.every((row, index) => row.index === String(index) && row.context === 'page' &&
      !row.hasAlbum && row.hasLike && row.hasMenu),
    fullTop);
  check('See all button sits in Top Songs header and links to artist-songs',
    Boolean(results.fullArtist.seeAll) && results.fullArtist.seeAll.tag === 'BUTTON' &&
    results.fullArtist.seeAll.type === 'button' && results.fullArtist.seeAll.inHeader &&
    results.fullArtist.seeAll.label === 'See all songs by Probe Full Artist' &&
    Boolean(fullSeeAll && fullSeeAll.querySelector('svg')) && /See all/.test(textOf(fullSeeAll)),
    results.fullArtist.seeAll);
  check('custom Albums and Singles & EPs blocks are gone from the artist page',
    noCustomDiscography(fullCustom) &&
    !results.fullArtist.slot && results.fullArtist.trigger === 0 && !results.fullArtist.legacyCopy &&
    results.fullArtist.writes.length === 0,
    results.fullArtist.custom);
  check('original artist shelves (Singles & EPs, Videos, Fans also like) render untouched',
    JSON.stringify(fullShelves.map((shelf) => shelf.title)) ===
      JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    JSON.stringify(fullShelves.map((shelf) => shelf.cards)) === JSON.stringify([3, 1, 1]) &&
    fullShelves.every((shelf) => shelf.shelfRow),
    fullShelves);

  // Focus + scroll to verify restoration when returning from artist-songs.
  const fullView = $('#view');
  fullView.scrollTop = 90;
  await sleep(40);
  const fullScrollBefore = fullView.scrollTop;
  fullSeeAll.focus();
  const fullHitsBefore = artistHits.length;
  const fullCatBefore = catalogRequests.length;
  fullSeeAll.click();
  check('See all navigates to dedicated artist-songs page', await waitSongsPage('UCPROBEFULL001'), state.route);
  check('artist-songs renders full sorted catalog list', await waitSongsLoaded('UCPROBEFULL001'), songsRowsInfo().length);
  await sleep(60);
  const fullSongsRows = songsRowsInfo();
  const fullSongsHead = {
    page: Boolean($('#view .artist-songs-page')),
    title: textOf($('#artistSongsTitle')),
    eyebrow: Boolean($('#view .artist-songs-heading .eyebrow')),
    headingIcons: $$('#view .artist-songs-heading svg').length,
    headingText: textOf($('#view .artist-songs-heading')),
    backTag: $('.artist-songs-back')?.tagName,
    backType: $('.artist-songs-back')?.getAttribute('type'),
    backLabel: $('.artist-songs-back')?.getAttribute('aria-label'),
    backId: $('.artist-songs-back')?.dataset.id,
    backChevron: Boolean($('.artist-songs-back svg')),
    thumb: Boolean($('.artist-songs-thumb')),
    toolsSlot: Boolean($('.artist-songs-tools[data-artist-songs-slot]')),
    toolsChildren: $('.artist-songs-tools')?.children.length,
    headSpans: $$('.artist-songs-head-row span').map((span) => span.textContent.trim()),
    bodyTitle: document.title,
  };
  results.fullSongs = {
    head: fullSongsHead,
    ids: fullSongsRows.map((row) => row.id),
    count: fullSongsRows.length,
    allShape: fullSongsRows.every((row) => row.shape === 'num,art,main,plays,album,duration,like,menu' && !row.hasDownload),
    allContext: fullSongsRows.every((row, index) => row.context === 'artist-songs' && row.index === String(index) &&
      row.menuId === row.id && row.menuIndex === String(index) && row.likeId === row.id),
    first: fullSongsRows[0],
    second: fullSongsRows[1],
    third: fullSongsRows[2],
    fourth: fullSongsRows[3],
    error: Boolean($('#artistSongsBody .artist-catalog-state')),
    skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    newHits: artistHits.length - fullHitsBefore,
    newCatalogRequests: catalogRequests.length - fullCatBefore,
  };
  check('artist-songs header shows only Back, artist thumb and name, plus an empty tools slot',
    Boolean(fullSongsHead.page) && fullSongsHead.title === 'Probe Full Artist' &&
    !fullSongsHead.eyebrow && fullSongsHead.headingIcons === 0 &&
    fullSongsHead.headingText === 'Probe Full Artist' && fullSongsHead.backTag === 'BUTTON' &&
    fullSongsHead.backType === 'button' && fullSongsHead.backLabel === 'Back to Probe Full Artist' &&
    fullSongsHead.backId === 'UCPROBEFULL001' && fullSongsHead.backChevron && fullSongsHead.thumb &&
    fullSongsHead.toolsSlot && fullSongsHead.toolsChildren === 0 &&
    JSON.stringify(fullSongsHead.headSpans) === JSON.stringify(['#', '', 'Title', 'Plays', 'Release', 'Time', '', '']),
    fullSongsHead);
  check('artist-songs lists all 11 unique songs sorted most-played first',
    results.fullSongs.count === 11 && results.fullSongs.allShape && results.fullSongs.allContext &&
    JSON.stringify(results.fullSongs.ids) === JSON.stringify(fullSortedIds) && !results.fullSongs.error && !results.fullSongs.skeleton,
    { ids: results.fullSongs.ids, shape: results.fullSongs.allShape, ctx: results.fullSongs.allContext });
  check('artist-songs rows show plays, release, duration and artist',
    results.fullSongs.first.title === 'Million Song' && results.fullSongs.first.plays === '1.4M plays' &&
    results.fullSongs.first.album === 'Newest Album' && results.fullSongs.first.duration === util.fmtTime(212) &&
    /Probe Full Artist/.test(results.fullSongs.first.sub || '') &&
    results.fullSongs.second.title === 'Kilo Views' && results.fullSongs.second.plays === '527K plays' &&
    results.fullSongs.second.album === 'Mid Single' &&
    results.fullSongs.third.title === 'Comma Song' && results.fullSongs.third.plays === '1.2K plays' &&
    results.fullSongs.third.album === 'Oldest Single' &&
    results.fullSongs.fourth.plays === '\u2014' && results.fullSongs.fourth.album === 'Newest Album',
    { first: results.fullSongs.first, second: results.fullSongs.second, third: results.fullSongs.third, fourth: results.fullSongs.fourth });
  check('artist page -> artist-songs makes zero extra artist/catalog requests',
    results.fullSongs.newHits === 0 && results.fullSongs.newCatalogRequests === 0,
    { hits: results.fullSongs.newHits, catalog: results.fullSongs.newCatalogRequests });

  // Like button on a catalog-only row resolves the full merged song even
  // before any playback queue exists (the button carries only the track id).
  const fullLikeBtn = $('#artistSongsBody .artist-songs-list .track-row[data-index="3"] .track-like');
  const writesBeforeLike = apiCalls.writes.length;
  fullLikeBtn.click();
  const likedCatalogOnly = await waitFor(() => state.likedIds.has('fullr260001'), 2500);
  await sleep(80);
  const likedEntry = state.library.liked.find((entry) => entry.id === 'fullr260001');
  const likedEntryCopy = likedEntry
    ? { title: likedEntry.title, artist: likedEntry.artist, duration: likedEntry.duration, album: likedEntry.album, releases: likedEntry.releases }
    : null;
  fullLikeBtn.click();
  const unlikedCatalogOnly = await waitFor(() => !state.likedIds.has('fullr260001'), 2500);
  await sleep(80);
  results.fullLike = {
    liked: likedCatalogOnly,
    unliked: unlikedCatalogOnly,
    entry: likedEntryCopy,
    writes: apiCalls.writes.slice(writesBeforeLike),
    likedAfter: state.likedIds.has('fullr260001'),
  };
  check('like on a catalog-only artist-songs row resolves full song metadata and toggles cleanly',
    likedCatalogOnly && unlikedCatalogOnly && !results.fullLike.likedAfter &&
    results.fullLike.entry && results.fullLike.entry.title === 'Newest Album Track' &&
    results.fullLike.entry.artist === 'Probe Full Artist' &&
    results.fullLike.entry.duration === 200 &&
    results.fullLike.entry.album && results.fullLike.entry.album.name === 'Newest Album' &&
    Array.isArray(results.fullLike.entry.releases) && results.fullLike.entry.releases.length === 1 &&
    results.fullLike.entry.releases[0].id === 'REL-2026' &&
    results.fullLike.writes.length === 2 &&
    results.fullLike.writes.every((entry) => entry === 'POST /api/like'),
    results.fullLike);

  // Row click plays the clicked song with the full sorted catalog as queue.
  state.player.shuffle = false;
  const writesBeforePlay = apiCalls.writes.length;
  const playRow = $('#artistSongsBody .artist-songs-list .track-row[data-index="4"]');
  check('artist-songs target row exists for click playback', Boolean(playRow), null);
  playRow.click();
  check('clicking an artist-songs row starts that track', await waitFor(() => state.player.current?.id === 'fullr255001', 4000), playerSnapshot());
  const fullPlayback = playerSnapshot();
  results.fullPlayback = { playback: fullPlayback, writesBefore: writesBeforePlay, writesAfter: apiCalls.writes.slice() };
  check('artist-songs playback queue is the full current-sort list with artist-songs context',
    JSON.stringify(fullPlayback.queueIds) === JSON.stringify(fullSortedIds) &&
    fullPlayback.currentId === 'fullr255001' && fullPlayback.index === 4 &&
    JSON.stringify(fullPlayback.context) === JSON.stringify({ type: 'artist-songs' }) &&
    fullPlayback.shuffle === false && writesBeforePlay === 2,
    results.fullPlayback);

  // Dedicated Back restores scroll + focus and never refetches.
  $('.artist-songs-back').click();
  check('Back button returns to the compact artist page', await waitArtistPage('UCPROBEFULL001'), state.route);
  await sleep(60);
  const fullAfterBack = {
    scrollTop: $('#view').scrollTop,
    scrollExpected: fullScrollBefore,
    activeAction: document.activeElement?.dataset?.action || '',
    activeClass: document.activeElement?.className || '',
    activeIsSeeAll: document.activeElement === $('#view .artist-see-all'),
    custom: customDiscographyInfo(),
    latest: textOf($('#view .latest-release-title')),
    shelves: shelvesInfo().map((shelf) => shelf.title),
    hits: artistHits.length,
    catalog: catalogRequests.length,
  };
  results.fullBack = fullAfterBack;
  check('Back restores artist scroll position and focus on See all without refetching',
    Math.abs(fullAfterBack.scrollTop - fullScrollBefore) <= 1 && fullAfterBack.activeIsSeeAll &&
    noCustomDiscography(fullAfterBack.custom) && fullAfterBack.latest === 'Newest Album' &&
    JSON.stringify(fullAfterBack.shelves) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    fullAfterBack.hits === fullHitsBefore && fullAfterBack.catalog === fullCatBefore &&
    topRowsInfo().length === 5,
    fullAfterBack);

  // Cache revisit: leave the artist flow, come back, and reuse cached catalog.
  clickNavHome();
  check('navigating home leaves the artist flow', await waitFor(() => state.route.name === 'home', 4000), state.route);
  await sleep(180);
  const hitsAtHome = artistHits.length;
  const catAtHome = catalogRequests.length;
  clickOpenArtist('UCPROBEFULL001');
  check('cached artist revisits immediately', await waitArtistPage('UCPROBEFULL001'), state.route);
  const revisitImmediate = {
    custom: customDiscographyInfo(),
    topRows: $$('#view .artist-top-songs .track-row').length,
    latest: textOf($('#view .latest-release-title')),
    shelves: shelvesInfo().map((shelf) => shelf.title),
  };
  await sleep(220);
  results.cacheRevisit = {
    immediate: revisitImmediate,
    newHits: artistHits.length - hitsAtHome,
    newCatalogRequests: catalogRequests.length - catAtHome,
    topTitles: topRowsInfo().map((row) => row.title),
    error: Boolean($('#view .artist-page .artist-catalog-state')),
  };
  check('revisiting a cached artist paints loaded content with zero duplicate requests',
    noCustomDiscography(revisitImmediate.custom) && revisitImmediate.topRows === 5 &&
    revisitImmediate.latest === 'Newest Album' &&
    JSON.stringify(revisitImmediate.shelves) === JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
    results.cacheRevisit.newHits === 0 && results.cacheRevisit.newCatalogRequests === 0 &&
    JSON.stringify(results.cacheRevisit.topTitles) === JSON.stringify(['Million Song', 'Kilo Views', 'Comma Song', 'No Count Song', 'Blank Count Song']) &&
    !results.cacheRevisit.error,
    results.cacheRevisit);

  // -----------------------------------------------------------------------
  // Live 2: sorted artist-songs, silent partial failures, queue/menu/like/Back
  // -----------------------------------------------------------------------
  const sortExpectedIds = [
    'sortplay001', 'sortplay002', 'sortplay003', 'sortplay004',
    'sortrel2602', 'sortdup0001', 'sortrel2501', 'sortrel2401', 'sortnone001', 'sortnone002',
  ];
  const sortWritesBeforeLoad = apiCalls.writes.length;
  const sortUnexpectedBefore = unexpectedWrites().length;
  resetCounters();
  clickOpenArtist('UCSORTPAGE1');
  check('sort artist page loads', await waitArtistPage('UCSORTPAGE1'), state.route);
  check('sort artist catalog settles despite one failed tracklist',
    await waitArtistCatalogLatest('UCSORTPAGE1', 'Sort Newest Album', 11000), customDiscographyInfo());
  await sleep(80);
  const sortCustom = customDiscographyInfo();
  const sortTop = topRowsInfo();
  const sortPageText = textOf($('#view .artist-page')) || '';
  const sortTrackAttempts = {};
  for (const req of catalogRequests.filter((entry) => entry.kind === 'tracks')) {
    sortTrackAttempts[req.releaseId] = (sortTrackAttempts[req.releaseId] || 0) + 1;
  }
  results.sortArtistPage = {
    top: sortTop,
    latest: textOf($('#view .latest-release-title')),
    custom: sortCustom,
    releasesReqs: catalogRequests.filter((entry) => entry.kind === 'releases').map((entry) => ({ retry: entry.retry })),
    trackAttempts: sortTrackAttempts,
    partialCopy: /partial|Retry Failed Releases|Some releases|could not/i.test(sortPageText),
    stateEls: $$('#view .artist-page .artist-catalog-state').length,
    writesDelta: apiCalls.writes.length - sortWritesBeforeLoad,
    unexpectedDelta: unexpectedWrites().length - sortUnexpectedBefore,
  };
  check('partial catalog renders silently via Top Songs/Latest with no custom Albums/Singles UI',
    noCustomDiscography(sortCustom) &&
    results.sortArtistPage.latest === 'Sort Newest Album' &&
    !results.sortArtistPage.partialCopy && results.sortArtistPage.stateEls === 0,
    results.sortArtistPage);
  check('compact Top Songs caps the 6 top tracks at 5 in catalog order',
    sortTop.length === 5 &&
    JSON.stringify(sortTop.map((row) => row.title)) === JSON.stringify(['Bravo Plays', 'Alpha Plays', 'No Plays One', 'No Plays Two', 'Top Five Extra']) &&
    JSON.stringify(sortTop.map((row) => row.plays)) === JSON.stringify(['1.2K plays', '1.2K plays', '', '', '10 plays']) &&
    !sortTop.some((row) => row.id === 'sortplay004'),
    sortTop);
  check('failed tracklist retried twice silently; healthy tracklists fetched once',
    JSON.stringify(results.sortArtistPage.releasesReqs) === JSON.stringify([{ retry: false }]) &&
    sortTrackAttempts.SORTREL2026 === 1 && sortTrackAttempts.SORTREL2025E === 1 &&
    sortTrackAttempts.SORTREL2024S === 1 && sortTrackAttempts.SORTREL2023 === 3 &&
    Object.keys(sortTrackAttempts).length === 4 && results.sortArtistPage.unexpectedDelta === 0,
    results.sortArtistPage);

  const sortView = $('#view');
  sortView.scrollTop = 140;
  await sleep(40);
  const sortScrollBefore = sortView.scrollTop;
  const sortSeeAll = $('#view .artist-see-all');
  sortSeeAll.focus();
  const sortNavBefore = state.navIndex;
  const sortHitsBefore = artistHits.length;
  const sortCatBefore = catalogRequests.length;
  sortSeeAll.click();
  check('See all opens sort artist-songs page', await waitSongsPage('UCSORTPAGE1'), state.route);
  check('sort artist-songs list renders from shared catalog', await waitSongsLoaded('UCSORTPAGE1', 5000), songsRowsInfo().length);
  await sleep(60);
  const sortSongsRows = songsRowsInfo();
  const sortSongHead = {
    title: textOf($('#artistSongsTitle')),
    backLabel: $('.artist-songs-back')?.getAttribute('aria-label'),
    toolsChildren: $('.artist-songs-tools')?.children.length,
    tableHead: $$('.artist-songs-head-row span').map((span) => span.textContent.trim()),
    error: Boolean($('#artistSongsBody .artist-catalog-state')),
    skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    empty: Boolean($('#artistSongsBody .artist-songs-empty')),
  };
  const rowByIndex = sortSongsRows;
  results.sortSongs = {
    head: sortSongHead,
    ids: sortSongsRows.map((row) => row.id),
    count: sortSongsRows.length,
    shapes: Array.from(new Set(sortSongsRows.map((row) => row.shape))),
    contextsOk: sortSongsRows.every((row, index) => row.context === 'artist-songs' && row.index === String(index) &&
      row.menuId === row.id && row.menuIndex === String(index) && row.likeId === row.id && !row.hasDownload),
    rows: sortSongsRows.map((row) => ({ title: row.title, plays: row.plays, album: row.album, duration: row.duration })),
    newHits: artistHits.length - sortHitsBefore,
    newCatalog: catalogRequests.length - sortCatBefore,
    navAdvanced: state.navIndex - sortNavBefore,
  };
  check('artist-songs lists the full deduped catalog sorted by plays/year/title',
    results.sortSongs.count === 10 &&
    JSON.stringify(results.sortSongs.shapes) === JSON.stringify(['num,art,main,plays,album,duration,like,menu']) &&
    results.sortSongs.contextsOk &&
    JSON.stringify(results.sortSongs.ids) === JSON.stringify(sortExpectedIds) &&
    !sortSongHead.error && !sortSongHead.skeleton && !sortSongHead.empty &&
    sortSongHead.title === 'Probe Sort Artist' && sortSongHead.backLabel === 'Back to Probe Sort Artist' &&
    sortSongHead.toolsChildren === 0 &&
    JSON.stringify(sortSongHead.tableHead) === JSON.stringify(['#', '', 'Title', 'Plays', 'Release', 'Time', '', '']),
    results.sortSongs);
  check('sorted rows show play counts, em-dash fallback, merged release and durations',
    rowByIndex[0].title === 'Bravo Plays' && rowByIndex[0].plays === '1.2K plays' && rowByIndex[0].album === 'Sort Newest Album' &&
    rowByIndex[1].title === 'Alpha Plays' && rowByIndex[1].plays === '1.2K plays' && rowByIndex[1].album === '' &&
    rowByIndex[2].title === 'Top Five Extra' && rowByIndex[2].plays === '10 plays' && rowByIndex[2].album === 'Sort Newest Album' &&
    rowByIndex[3].title === 'Top Six Hidden' && rowByIndex[3].plays === '5 plays' && rowByIndex[3].album === 'Sort Newest Album' &&
    rowByIndex[4].title === 'Year Song' && rowByIndex[4].plays === '\u2014' && rowByIndex[4].album === 'Sort Newest Album' &&
    rowByIndex[5].title === 'Zed Duplicate' && rowByIndex[5].plays === '\u2014' && rowByIndex[5].album === 'Sort Newest Album' &&
    rowByIndex[6].title === 'EP Song' && rowByIndex[6].plays === '\u2014' && rowByIndex[6].album === 'Sort 2025 EP' &&
    rowByIndex[7].title === 'Single Song' && rowByIndex[7].plays === '\u2014' && rowByIndex[7].album === 'Sort 2024 Single' &&
    rowByIndex[8].title === 'No Plays One' && rowByIndex[8].plays === '\u2014' && rowByIndex[8].album === '' &&
    rowByIndex[9].title === 'No Plays Two' && rowByIndex[9].plays === '\u2014' && rowByIndex[9].album === '' &&
    rowByIndex[0].duration === util.fmtTime(200) && rowByIndex[5].duration === util.fmtTime(215),
    results.sortSongs.rows);
  check('artist page -> sort artist-songs reuses page/catalog with zero extra requests',
    results.sortSongs.newHits === 0 && results.sortSongs.newCatalog === 0 && results.sortSongs.navAdvanced === 1,
    { hits: results.sortSongs.newHits, catalog: results.sortSongs.newCatalog, nav: results.sortSongs.navAdvanced });

  // Clicking a sorted row builds the queue from the full sorted list.
  state.player.shuffle = false;
  const writesBeforeSortPlay = apiCalls.writes.length;
  $('#artistSongsBody .artist-songs-list .track-row[data-index="2"]').click();
  check('clicking a sorted row starts Top Five Extra', await waitFor(() => state.player.current?.id === 'sortplay003', 4000), playerSnapshot());
  const sortPlayback = playerSnapshot();
  results.sortPlayback = { playback: sortPlayback, newWrites: apiCalls.writes.slice(writesBeforeSortPlay) };
  check('artist-songs row click queues the full sorted list in order',
    sortPlayback.currentId === 'sortplay003' && sortPlayback.index === 2 &&
    JSON.stringify(sortPlayback.queueIds) === JSON.stringify(sortExpectedIds) &&
    JSON.stringify(sortPlayback.context) === JSON.stringify({ type: 'artist-songs' }),
    results.sortPlayback);

  // Track menu on the merged song lists both releases under Appears on.
  const mergedRow = $('#artistSongsBody .artist-songs-list .track-row[data-id="sortdup0001"]');
  mergedRow.querySelector('[data-action="track-menu"]').click();
  check('track menu opens from artist-songs rows', await waitFor(() => $('#menuRoot')?.classList.contains('open'), 2000), null);
  await sleep(40);
  const menuButtons = $$('#menuRoot .context-menu button');
  const menuLabels = menuButtons.map((button) => button.textContent.trim());
  const menuReleaseButtons = $$('#menuRoot [data-menu="release"]').map((button) => ({
    id: button.dataset.id, name: button.dataset.name, label: textOf(button),
  }));
  const menuLabelEls = $$('#menuRoot .menu-label').map((el) => textOf(el));
  results.sortMenu = { labels: menuLabels, appearsOn: menuLabelEls, releases: menuReleaseButtons };
  check('artist-songs track menu keeps track actions and Appears on merged releases',
    menuLabels.some((label) => /Play now/i.test(label)) &&
    menuLabels.some((label) => /Play next/i.test(label)) &&
    menuLabels.some((label) => /Add to queue/i.test(label)) &&
    menuLabels.some((label) => /Go to artist/i.test(label)) &&
    menuLabels.some((label) => /Go to album/i.test(label)) &&
    menuLabelEls.includes('Appears on') &&
    JSON.stringify(menuReleaseButtons.map((button) => button.id)) === JSON.stringify(['SORTREL2026', 'SORTREL2024S']) &&
    JSON.stringify(menuReleaseButtons.map((button) => button.name)) === JSON.stringify(['Sort Newest Album', 'Sort 2024 Single']),
    results.sortMenu);
  document.body.click();
  check('artist-songs track menu closes on outside click',
    await waitFor(() => !$('#menuRoot')?.classList.contains('open'), 2000), null);
  await waitMenuIdle();

  // Like toggle on a sorted row updates state and sends the optimistic write.
  const sortWritesBeforeLike = apiCalls.writes.length;
  const likeBtn = $('#artistSongsBody .artist-songs-list .track-row[data-index="0"] .track-like');
  likeBtn.click();
  check('like button on artist-songs row likes the track', await waitFor(() => state.likedIds.has('sortplay001'), 2500), null);
  await sleep(80);
  const likeWrite = apiCalls.writes.slice(sortWritesBeforeLike);
  likeBtn.click();
  check('like button toggles back off', await waitFor(() => !state.likedIds.has('sortplay001'), 2500), null);
  await sleep(80);
  results.sortLike = { writes: apiCalls.writes.slice(sortWritesBeforeLike), likedNow: state.likedIds.has('sortplay001') };
  check('like writes POST /api/like only and restores unliked state',
    likeWrite.includes('POST /api/like') && results.sortLike.likedNow === false &&
    results.sortLike.writes.every((entry) => entry === 'POST /api/like'),
    results.sortLike);

  // Dedicated Back: goBack to the previous artist entry, restore scroll/focus.
  const sortBack = $('.artist-songs-back');
  sortBack.focus();
  const sortNavBeforeBack = state.navIndex;
  const sortHitsBeforeBack = artistHits.length;
  const sortCatBeforeBack = catalogRequests.length;
  sortBack.click();
  check('artist-songs Back returns to the artist page', await waitArtistPage('UCSORTPAGE1'), state.route);
  await sleep(80);
  const sortBackState = {
    route: state.route.name,
    id: state.route.params.id,
    scrollTop: $('#view').scrollTop,
    scrollExpected: sortScrollBefore,
    activeIsSeeAll: document.activeElement === $('#view .artist-see-all'),
    activeAction: document.activeElement?.dataset?.action || '',
    navIndex: state.navIndex,
    navExpected: sortNavBeforeBack - 1,
    newHits: artistHits.length - sortHitsBeforeBack,
    newCatalog: catalogRequests.length - sortCatBeforeBack,
    custom: customDiscographyInfo(),
    latest: textOf($('#view .latest-release-title')),
    topRows: $$('#view .artist-top-songs .track-row').length,
  };
  results.sortBack = sortBackState;
  check('Back restores saved scroll and See all focus without extra requests',
    sortBackState.route === 'artist' && sortBackState.id === 'UCSORTPAGE1' &&
    Math.abs(sortBackState.scrollTop - sortScrollBefore) <= 1 && sortScrollBefore > 0 &&
    sortBackState.activeIsSeeAll && sortBackState.activeAction === 'artist-songs-open' &&
    sortBackState.navIndex === sortBackState.navExpected &&
    sortBackState.newHits === 0 && sortBackState.newCatalog === 0 &&
    noCustomDiscography(sortBackState.custom) && sortBackState.latest === 'Sort Newest Album' &&
    sortBackState.topRows === 5,
    sortBackState);
  check('only playback history/cache and like writes reached stubbed APIs',
    unexpectedWrites().length === 0, unexpectedWrites());

  // -----------------------------------------------------------------------
  // Live 3: in-flight skeleton, stable heights, no-animations, Back
  // -----------------------------------------------------------------------
  const holdFixture = catalogFixtures.UCABORTART1;
  resetCounters();
  const holdUnexpectedBefore = unexpectedWrites().length;
  const holdWritesBefore = apiCalls.writes.length;
  clickOpenArtist('UCABORTART1');
  check('hold artist route loads hero page', await waitArtistPage('UCABORTART1'), state.route);
  check('held release list keeps the compact artist page without any custom skeleton',
    await waitFor(() => state.route.name === 'artist' && state.page?.id === 'UCABORTART1' &&
      holdFixture.pendingReleases.length === 1, 4000), customDiscographyInfo());
  const holdArtistLoading = (() => {
    const page = $('#view .artist-page');
    const latest = $('#view .latest-release');
    const topRows = $$('#view .artist-top-songs .track-row');
    return {
      custom: customDiscographyInfo(),
      shelves: shelvesInfo(),
      latestTitle: textOf(latest?.querySelector('.latest-release-title')),
      latestLabel: textOf(latest?.querySelector('.latest-release-label')),
      topRows: topRows.length,
      topTitles: topRows.map((row) => textOf(row.querySelector('.track-title'))),
      topPlays: topRows.map((row) => textOf(row.querySelector('.track-plays'))),
      seeAll: Boolean($('#view .artist-see-all')),
      pageOverflow: page ? page.scrollWidth - page.clientWidth : null,
      pendingReleases: holdFixture.pendingReleases.length,
      requests: catalogRequests.map((req) => ({ kind: req.kind, releaseId: req.releaseId || '', retry: Boolean(req.retry) })),
      hits: artistHits.slice(),
      writesDelta: apiCalls.writes.length - holdWritesBefore,
      unexpectedDelta: unexpectedWrites().length - holdUnexpectedBefore,
    };
  })();
  results.holdArtistLoading = holdArtistLoading;
  check('artist loading shows no Albums/Singles custom skeleton or error UI',
    noCustomDiscography(results.holdArtistLoading.custom) &&
    results.holdArtistLoading.pendingReleases === 1,
    results.holdArtistLoading.custom);
  check('artist loading keeps Latest Release, compact Top Songs and See all mounted',
    results.holdArtistLoading.latestTitle === 'Hold Single' &&
    results.holdArtistLoading.latestLabel === 'LATEST RELEASE' &&
    results.holdArtistLoading.topRows === 1 &&
    JSON.stringify(results.holdArtistLoading.topTitles) === JSON.stringify(['Hold Top One']) &&
    JSON.stringify(results.holdArtistLoading.topPlays) === JSON.stringify(['42 plays']) &&
    results.holdArtistLoading.seeAll && results.holdArtistLoading.pageOverflow <= 1,
    results.holdArtistLoading);
  check('held catalog load: one releases request (no retry) and zero tracklists so far',
    results.holdArtistLoading.pendingReleases === 1 &&
    results.holdArtistLoading.requests.length === 1 &&
    results.holdArtistLoading.requests[0].kind === 'releases' &&
    results.holdArtistLoading.requests[0].retry === false &&
    JSON.stringify(results.holdArtistLoading.hits) === JSON.stringify(['UCABORTART1']) &&
    results.holdArtistLoading.unexpectedDelta === 0,
    results.holdArtistLoading.requests);

  const holdSeeAll = $('#view .artist-see-all');
  holdSeeAll.focus();
  holdSeeAll.click();
  check('See all while loading opens the dedicated artist-songs page', await waitSongsPage('UCABORTART1'), state.route);
  check('artist-songs shows 10 skeleton rows while tracklists are held',
    await waitFor(() => Boolean($('#artistSongsBody .artist-songs-skeleton')), 3000), null);
  // Wait out the page-enter translate animation so measurements compare the
  // settled skeleton against the patched rows, not the route transition.
  await waitFor(() => {
    const page = $('#view .artist-songs-page');
    if (!page) return false;
    const anims = page.getAnimations ? page.getAnimations() : [];
    return anims.every((anim) => anim.playState === 'finished' || anim.playState === 'idle');
  }, 2500);
  await sleep(40);
  const holdSongsSkeleton = (() => {
    const view = $('#view');
    const rowsEls = $$('#artistSongsBody .artist-songs-skeleton-row');
    const rows = rowsEls.map((row) => row.getBoundingClientRect());
    const pageTop = $('#view .artist-songs-page').getBoundingClientRect().top;
    const head = $('#view .artist-songs-head').getBoundingClientRect();
    const tableHead = $('#view .artist-songs-head-row').getBoundingClientRect();
    const section = $('#view .artist-songs-section').getBoundingClientRect();
    const body = $('#artistSongsBody').getBoundingClientRect();
    const sk = $('.artist-songs-sk-art');
    const line = $('#artistSongsBody .artist-songs-sk-line');
    return {
      rows: rowsEls.length,
      heights: rows.map((rect) => Math.round(rect.height * 10) / 10),
      firstRowTop: rows[0] ? rows[0].top - pageTop : null,
      scrollTop: view.scrollTop,
      headSpans: $$('.artist-songs-head-row span').map((span) => span.textContent.trim()),
      headVisibleCount: $$('.artist-songs-head-row span').filter((span) => {
        const rect = span.getBoundingClientRect();
        return rect.width > 0 && span.getClientRects().length > 0;
      }).length,
      toolsDisplay: getComputedStyle($('.artist-songs-tools')).display,
      toolsHeight: $('.artist-songs-tools').getBoundingClientRect().height,
      announcer: textOf($('#artistSongsBody .artist-catalog-announcer')),
      skAnimation: getComputedStyle(sk).animationName,
      lineAnimation: getComputedStyle(line).animationName,
      headBottom: head.bottom - pageTop,
      tableHeadTop: tableHead.top - pageTop,
      tableHeadBottom: tableHead.bottom - pageTop,
      sectionTop: section.top - pageTop,
      bodyTop: body.top - pageTop,
      loadedRows: $$('#artistSongsBody .artist-songs-list .track-row').length,
      error: Boolean($('#artistSongsBody .artist-songs-error')),
      title: textOf($('#artistSongsTitle')),
      overflow: overflowInfo(),
      requests: catalogRequests.length,
      hits: artistHits.slice(),
    };
  })();
  results.holdSongsSkeleton = holdSongsSkeleton;
  check('artist-songs skeleton: 10 fixed 60px rows, 8-column head, hidden empty tools slot',
    results.holdSongsSkeleton.rows === 10 &&
    results.holdSongsSkeleton.heights.every((height) => Math.abs(height - 60) <= 0.6) &&
    JSON.stringify(results.holdSongsSkeleton.headSpans) === JSON.stringify(['#', '', 'Title', 'Plays', 'Release', 'Time', '', '']) &&
    results.holdSongsSkeleton.headVisibleCount === 8 &&
    results.holdSongsSkeleton.toolsDisplay === 'none' && results.holdSongsSkeleton.toolsHeight === 0 &&
    results.holdSongsSkeleton.announcer === 'Loading songs' &&
    results.holdSongsSkeleton.loadedRows === 0 && !results.holdSongsSkeleton.error &&
    results.holdSongsSkeleton.title === 'Probe Hold Artist',
    results.holdSongsSkeleton);
  check('artist-songs skeleton flow adds no requests and no overflow',
    results.holdSongsSkeleton.requests === 1 && results.holdSongsSkeleton.overflow.docOverflow <= 1 &&
    results.holdSongsSkeleton.overflow.bodyOverflow <= 1 && results.holdSongsSkeleton.overflow.viewOverflow <= 1 &&
    results.holdSongsSkeleton.overflow.pageOverflow <= 1,
    { requests: results.holdSongsSkeleton.requests, overflow: results.holdSongsSkeleton.overflow });

  const hadNoAnimations = document.body.classList.contains('no-animations');
  document.body.classList.add('no-animations');
  await sleep(40);
  const holdNoAnim = {
    art: getComputedStyle($('.artist-songs-sk-art')).animationName,
    line: getComputedStyle($('#artistSongsBody .artist-songs-sk-line')).animationName,
  };
  if (!hadNoAnimations) document.body.classList.remove('no-animations');
  await sleep(40);
  const holdAnim = {
    art: getComputedStyle($('.artist-songs-sk-art')).animationName,
    line: getComputedStyle($('#artistSongsBody .artist-songs-sk-line')).animationName,
  };
  results.holdAnimations = { hadNoAnimations, noAnim: holdNoAnim, anim: holdAnim };
  check('body.no-animations stops skeleton shimmer; animations setting restores it',
    holdNoAnim.art === 'none' && holdNoAnim.line === 'none' &&
    (hadNoAnimations || (holdAnim.art === 'shimmer' && holdAnim.line === 'shimmer')),
    results.holdAnimations);

  holdFixture.holdReleaseList = false;
  const respondHoldReleases = holdFixture.pendingReleases.shift();
  check('held artist-songs release request is pending', Boolean(respondHoldReleases), null);
  respondHoldReleases();
  check('release list resolves and starts both held tracklists',
    await waitFor(() => holdFixture.pendingTracklists.length === 2, 3000),
    { pending: holdFixture.pendingTracklists.length, started: holdFixture.startedTracklists, max: holdFixture.maxInFlightTracklists });
  await sleep(60);
  const holdWhileTracksHeld = {
    skeletonRows: $$('#artistSongsBody .artist-songs-skeleton-row').length,
    loadedRows: $$('#artistSongsBody .artist-songs-list .track-row').length,
    pending: holdFixture.pendingTracklists.length,
    started: holdFixture.startedTracklists,
    maxInFlight: holdFixture.maxInFlightTracklists,
    requests: catalogRequests.map((req) => ({ kind: req.kind, releaseId: req.releaseId || '', retry: Boolean(req.retry) })),
  };
  results.holdWhileTracksHeld = holdWhileTracksHeld;
  check('while tracklists are held the skeleton stays and requests stay bounded',
    holdWhileTracksHeld.skeletonRows === 10 && holdWhileTracksHeld.loadedRows === 0 &&
    holdWhileTracksHeld.pending === 2 && holdWhileTracksHeld.started === 2 &&
    holdWhileTracksHeld.maxInFlight === 2 &&
    holdWhileTracksHeld.requests.length === 3 &&
    holdWhileTracksHeld.requests[0].kind === 'releases' &&
    holdWhileTracksHeld.requests.filter((req) => req.kind === 'tracks').length === 2 &&
    holdWhileTracksHeld.requests.every((req) => req.retry === false),
    holdWhileTracksHeld);

  const resolveHeldTracklists = holdFixture.pendingTracklists.splice(0);
  resolveHeldTracklists.forEach((resolve) => resolve());
  check('artist-songs patches in place when held tracklists land',
    await waitFor(() => $$('#artistSongsBody .artist-songs-list .track-row').length === 3, 4000), songsRowsInfo());
  await sleep(80);
  const holdSongsLoaded = (() => {
    const view = $('#view');
    const rowsEls = $$('#artistSongsBody .artist-songs-list .track-row');
    const rows = rowsEls.map((row) => row.getBoundingClientRect());
    const pageTop = $('#view .artist-songs-page').getBoundingClientRect().top;
    const head = $('#view .artist-songs-head').getBoundingClientRect();
    const tableHead = $('#view .artist-songs-head-row').getBoundingClientRect();
    const section = $('#view .artist-songs-section').getBoundingClientRect();
    const body = $('#artistSongsBody').getBoundingClientRect();
    const infos = songsRowsInfo();
    return {
      rows: infos.map((row) => ({ id: row.id, title: row.title, plays: row.plays, album: row.album, duration: row.duration, shape: row.shape })),
      heights: rows.map((rect) => Math.round(rect.height * 10) / 10),
      firstRowTop: rows[0] ? rows[0].top - pageTop : null,
      scrollTop: view.scrollTop,
      skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
      skeletonRows: $$('#artistSongsBody .artist-songs-skeleton-row').length,
      error: Boolean($('#artistSongsBody .artist-songs-error')),
      announcer: Boolean($('#artistSongsBody .artist-catalog-announcer')),
      headBottom: head.bottom - pageTop,
      tableHeadTop: tableHead.top - pageTop,
      tableHeadBottom: tableHead.bottom - pageTop,
      sectionTop: section.top - pageTop,
      bodyTop: body.top - pageTop,
      overflow: overflowInfo(),
      requests: catalogRequests.map((req) => ({ kind: req.kind, releaseId: req.releaseId || '', retry: Boolean(req.retry) })),
      writesDelta: apiCalls.writes.length - holdWritesBefore,
      unexpectedDelta: unexpectedWrites().length - holdUnexpectedBefore,
      fixtureOpen: holdFixture.openTracklists,
      fixtureResolved: holdFixture.resolvedTracklists,
    };
  })();
  results.holdSongsLoaded = holdSongsLoaded;
  const stableDelta = (a, b) => Math.round(Math.abs(a - b) * 10) / 10;
  results.holdLayoutDrift = {
    headBottom: stableDelta(holdSongsLoaded.headBottom, holdSongsSkeleton.headBottom),
    tableHeadTop: stableDelta(holdSongsLoaded.tableHeadTop, holdSongsSkeleton.tableHeadTop),
    tableHeadBottom: stableDelta(holdSongsLoaded.tableHeadBottom, holdSongsSkeleton.tableHeadBottom),
    sectionTop: stableDelta(holdSongsLoaded.sectionTop, holdSongsSkeleton.sectionTop),
    bodyTop: stableDelta(holdSongsLoaded.bodyTop, holdSongsSkeleton.bodyTop),
    firstRowTop: stableDelta(holdSongsLoaded.firstRowTop, holdSongsSkeleton.firstRowTop),
  };
  check('loaded artist-songs rows are 60px and every row shows 8 cells',
    results.holdSongsLoaded.rows.length === 3 &&
    results.holdSongsLoaded.heights.every((height) => Math.abs(height - 60) <= 0.6) &&
    JSON.stringify(results.holdSongsLoaded.rows.map((row) => row.title)) === JSON.stringify(['Hold Top One', 'Hold Album Track', 'Hold Single Track']) &&
    JSON.stringify(results.holdSongsLoaded.rows.map((row) => row.plays)) === JSON.stringify(['42 plays', '\u2014', '\u2014']) &&
    JSON.stringify(results.holdSongsLoaded.rows.map((row) => row.album)) === JSON.stringify(['', 'Hold Album', 'Hold Single']) &&
    results.holdSongsLoaded.rows.every((row) => row.shape === 'num,art,main,plays,album,duration,like,menu') &&
    !results.holdSongsLoaded.skeleton && results.holdSongsLoaded.skeletonRows === 0 &&
    !results.holdSongsLoaded.error && !results.holdSongsLoaded.announcer,
    results.holdSongsLoaded);
  check('skeleton -> loaded patch causes no layout jump and no extra requests/overflow',
    Object.values(results.holdLayoutDrift).every((delta) => delta <= 1) &&
    results.holdSongsLoaded.requests.length === 3 && results.holdSongsLoaded.unexpectedDelta === 0 &&
    results.holdSongsLoaded.fixtureOpen === 0 && results.holdSongsLoaded.fixtureResolved === 2 &&
    results.holdSongsLoaded.overflow.docOverflow <= 1 && results.holdSongsLoaded.overflow.bodyOverflow <= 1 &&
    results.holdSongsLoaded.overflow.viewOverflow <= 1 && results.holdSongsLoaded.overflow.pageOverflow <= 1,
    { drift: results.holdLayoutDrift, requests: results.holdSongsLoaded.requests, overflow: results.holdSongsLoaded.overflow });

  const holdReqBeforeBack = catalogRequests.length;
  const holdHitsBeforeBack = artistHits.length;
  $('.artist-songs-back').click();
  check('Back from hold artist-songs returns to the loaded artist page', await waitArtistPage('UCABORTART1'), state.route);
  await sleep(80);
  const holdArtistLoaded = {
    custom: customDiscographyInfo(),
    shelves: shelvesInfo(),
    top: topRowsInfo().map((row) => ({ title: row.title, plays: row.plays })),
    latest: textOf($('#view .latest-release-title')),
    skeleton: Boolean($('#view .artist-page .artist-catalog-skeleton')),
    activeIsSeeAll: document.activeElement === $('#view .artist-see-all'),
    newRequests: catalogRequests.length - holdReqBeforeBack,
    newHits: artistHits.length - holdHitsBeforeBack,
  };
  results.holdArtistLoaded = holdArtistLoaded;
  check('Back reuses loaded catalog on the compact artist page with zero requests',
    noCustomDiscography(holdArtistLoaded.custom) && !holdArtistLoaded.skeleton &&
    JSON.stringify(holdArtistLoaded.top) === JSON.stringify([{ title: 'Hold Top One', plays: '42 plays' }]) &&
    holdArtistLoaded.latest === 'Hold Album' &&
    holdArtistLoaded.activeIsSeeAll &&
    holdArtistLoaded.newRequests === 0 && holdArtistLoaded.newHits === 0,
    holdArtistLoaded);

  // -----------------------------------------------------------------------
  // Live 4: switching artists aborts held load; transient 403/429 retries silently
  // -----------------------------------------------------------------------
  const abortFixture = catalogFixtures.UCABORTART2;
  resetCounters();
  const abortUnexpectedBefore = unexpectedWrites().length;
  clickOpenArtist('UCABORTART2');
  check('abort artist starts a held catalog load with no custom skeleton',
    await waitFor(() => state.route.name === 'artist' && state.page?.id === 'UCABORTART2' &&
      abortFixture.pendingReleases.length === 1 && !$('#artistDiscography'), 6000),
    { pending: abortFixture.pendingReleases.length, reqs: catalogRequests.map((req) => req.kind + ':' + (req.releaseId || '')) });
  const pendingAbortRelease = abortFixture.pendingReleases.shift();
  const abortReqsBefore = catalogRequests.length;
  const abortHitsBefore = artistHits.length;
  clickOpenArtist('UCTRANSART1');
  check('transient artist page loads while the previous held load is aborted', await waitArtistPage('UCTRANSART1'), state.route);
  check('transient artist catalog settles silently after 403 and 429',
    await waitArtistCatalogLatest('UCTRANSART1', 'Transient Album', 9000), customDiscographyInfo());
  await sleep(120);
  const transientCalls = catalogRequests.filter((req) => req.artistId === 'UCTRANSART1');
  const transientTrackCounts = {};
  for (const req of transientCalls.filter((entry) => entry.kind === 'tracks')) {
    transientTrackCounts[req.releaseId] = (transientTrackCounts[req.releaseId] || 0) + 1;
  }
  const transientCustom = customDiscographyInfo();
  const transientPage = $('#view .artist-page');
  const transientInfo = {
    custom: transientCustom,
    shelves: shelvesInfo(),
    latest: textOf($('#view .latest-release-title')),
    top: topRowsInfo().map((row) => ({ id: row.id, title: row.title, plays: row.plays })),
    releasesReqs: transientCalls.filter((req) => req.kind === 'releases').map((req) => ({ retry: Boolean(req.retry) })),
    trackCounts: transientTrackCounts,
    served: catalogFixtures.UCTRANSART1.transientServed.slice(),
    failedReleases: catalogFixtures.UCTRANSART1.failedReleases.slice(),
    newHits: artistHits.length - abortHitsBefore,
    abortHits: artistHits.filter((id) => id === 'UCABORTART2').length,
    legacyCopy: /partial|Retry Failed Releases|Some releases|could not/i.test(transientPage.textContent),
    errorEls: $$('#view .artist-page .artist-catalog-state').length,
  };
  results.transient = transientInfo;
  check('transient 403/429 tracklist loads silently on the third attempt with full content',
    noCustomDiscography(transientInfo.custom) &&
    transientInfo.latest === 'Transient Album' &&
    JSON.stringify(transientInfo.top) === JSON.stringify([{ id: 'transtop001', title: 'Transient Top One', plays: '250 plays' }]) &&
    JSON.stringify(transientInfo.releasesReqs) === JSON.stringify([{ retry: false }]) &&
    JSON.stringify(transientInfo.trackCounts) === JSON.stringify({ TRANSREL2026: 1, TRANSREL2024: 3 }) &&
    JSON.stringify(transientInfo.served) === JSON.stringify([
      { releaseId: 'TRANSREL2024', status: 403 },
      { releaseId: 'TRANSREL2024', status: 429 },
    ]) &&
    transientInfo.failedReleases.length === 0 &&
    !transientInfo.legacyCopy && transientInfo.errorEls === 0 &&
    transientInfo.newHits === 1 && transientInfo.abortHits === 1,
    results.transient);

  check('held UCABORTART2 release request is pending before late resolution', Boolean(pendingAbortRelease), null);
  pendingAbortRelease();
  await sleep(350);
  const abortResult = {
    route: state.route.name,
    id: state.route.params.id,
    abortRequests: catalogRequests.filter((req) => req.artistId === 'UCABORTART2').map((req) => ({ kind: req.kind, retry: Boolean(req.retry) })),
    abortStartedTracklists: abortFixture.startedTracklists,
    abortHits: artistHits.filter((id) => id === 'UCABORTART2').length,
    pageId: state.page?.id || null,
    errorOnUi: Boolean($('#view .artist-page .artist-catalog-state')),
    customOnUi: customDiscographyInfoIn($('#view')),
    latestOnUi: textOf($('#view .latest-release-title')),
    transientRequests: catalogRequests.filter((req) => req.artistId === 'UCTRANSART1').length,
    requestsSinceAbort: catalogRequests.length - abortReqsBefore,
    unexpectedDelta: unexpectedWrites().length - abortUnexpectedBefore,
  };
  results.abortSwitch = abortResult;
  check('late resolution of the aborted artist load is ignored with no tracklists or UI change',
    abortResult.route === 'artist' && abortResult.id === 'UCTRANSART1' &&
    abortResult.pageId === 'UCTRANSART1' &&
    JSON.stringify(abortResult.abortRequests) === JSON.stringify([{ kind: 'releases', retry: false }]) &&
    abortResult.abortStartedTracklists === 0 && abortResult.abortHits === 1 &&
    !abortResult.errorOnUi && noCustomDiscography(abortResult.customOnUi) &&
    abortResult.latestOnUi === 'Transient Album' &&
    abortResult.transientRequests === 5 && abortResult.requestsSinceAbort === 5 &&
    abortResult.unexpectedDelta === 0,
    abortResult);

  // -----------------------------------------------------------------------
  // Live 5: total failure -> calm error + Retry; no auto retry; revisit cache
  // -----------------------------------------------------------------------
  const failFixture = catalogFixtures.UCFAILART01;
  resetCounters();
  const writesBeforeFail = apiCalls.writes.length;
  const failUnexpectedBefore = unexpectedWrites().length;
  clickOpenArtist('UCFAILART01');
  check('failure artist page loads', await waitArtistPage('UCFAILART01'), state.route);
  check('total failure finishes its three silent release attempts',
    await waitReleaseAttempts('UCFAILART01', 3, 9000), customDiscographyInfo());
  await sleep(160);
  const failCustom = customDiscographyInfo();
  const failPageEl = $('#view .artist-page');
  const failInfo = {
    custom: failCustom,
    shelves: shelvesInfo(),
    releasesReqs: catalogRequests.filter((req) => req.kind === 'releases').map((req) => ({ artistId: req.artistId, retry: Boolean(req.retry) })),
    trackReqs: catalogRequests.filter((req) => req.kind === 'tracks').length,
    top: topRowsInfo().map((row) => ({ id: row.id, title: row.title, plays: row.plays })),
    latest: textOf($('#view .latest-release-title')),
    heroActions: $$('#view .page-hero [data-action]').map((btn) => btn.dataset.action),
    skeleton: Boolean($('#view .artist-page .artist-catalog-skeleton')),
    legacyCopy: /partial|Retry Failed Releases|Some releases|Discography unavailable/i.test(failPageEl.textContent),
    writesDelta: apiCalls.writes.length - writesBeforeFail,
    unexpectedDelta: unexpectedWrites().length - failUnexpectedBefore,
    hits: artistHits.slice(),
  };
  results.failArtist = failInfo;
  check('total failure keeps fallback Top Songs/Latest/hero with no inline error UI or custom blocks',
    noCustomDiscography(failCustom) && !failInfo.skeleton &&
    JSON.stringify(failInfo.releasesReqs) === JSON.stringify([
      { artistId: 'UCFAILART01', retry: false },
      { artistId: 'UCFAILART01', retry: false },
      { artistId: 'UCFAILART01', retry: false },
    ]) &&
    failInfo.trackReqs === 0 &&
    JSON.stringify(failInfo.top) === JSON.stringify([
      { id: 'failtop0001', title: 'Failure Top One', plays: '600 plays' },
      { id: 'failtop0002', title: 'Failure Top Two', plays: '' },
    ]) &&
    failInfo.latest === 'Failure Album' &&
    JSON.stringify(failInfo.heroActions) === JSON.stringify(['play-page', 'shuffle-page', 'save-artist']) &&
    !failInfo.legacyCopy && failInfo.unexpectedDelta === 0 &&
    JSON.stringify(failInfo.hits) === JSON.stringify(['UCFAILART01']),
    results.failArtist);

  $('#view .artist-see-all').click();
  check('error artist page still opens artist-songs', await waitSongsPage('UCFAILART01'), state.route);
  await sleep(150);
  const failSongsPageEl = $('#view .artist-songs-page');
  const failSongsError = {
    errorTitle: textOf($('#artistSongsBody .artist-songs-error .artist-catalog-state-title')),
    errorText: textOf($('#artistSongsBody .artist-songs-error .artist-catalog-state-text')),
    retry: Boolean($('#artistSongsBody .artist-songs-error [data-action="artist-catalog-retry"]')),
    rows: $$('#artistSongsBody .artist-songs-list .track-row').length,
    skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    releasesReqs: catalogRequests.filter((req) => req.kind === 'releases').length,
    trackReqs: catalogRequests.filter((req) => req.kind === 'tracks').length,
    hits: artistHits.length,
    partialCopy: /partial|Retry Failed Releases|Some releases/i.test(failSongsPageEl.textContent),
    backLabel: $('.artist-songs-back')?.getAttribute('aria-label'),
  };
  results.failSongsError = failSongsError;
  check('artist-songs total failure shows Songs unavailable + Retry with no auto retry',
    failSongsError.errorTitle === 'Songs unavailable' &&
    failSongsError.errorText === "We couldn't load this artist's songs. Check your connection and try again." &&
    failSongsError.retry && failSongsError.rows === 0 && !failSongsError.skeleton &&
    failSongsError.releasesReqs === 3 && failSongsError.trackReqs === 0 &&
    failSongsError.hits === 1 && !failSongsError.partialCopy &&
    failSongsError.backLabel === 'Back to Probe Failure Artist',
    results.failSongsError);

  $('.artist-songs-back').click();
  check('songs error Back returns to the artist page', await waitArtistPage('UCFAILART01'), state.route);
  await sleep(80);
  const failAfterBack = {
    requests: catalogRequests.length,
    trackReqs: catalogRequests.filter((req) => req.kind === 'tracks').length,
    custom: customDiscographyInfo(),
    latest: textOf($('#view .latest-release-title')),
    topRows: $$('#view .artist-top-songs .track-row').length,
    skeleton: Boolean($('#view .artist-page .artist-catalog-skeleton')),
    activeIsSeeAll: document.activeElement === $('#view .artist-see-all'),
  };
  results.failAfterBack = failAfterBack;
  check('Back to failed artist page does not auto-retry or show custom skeleton/error UI',
    failAfterBack.requests === 3 && failAfterBack.trackReqs === 0 &&
    noCustomDiscography(failAfterBack.custom) && !failAfterBack.skeleton &&
    failAfterBack.latest === 'Failure Album' && failAfterBack.topRows === 2 &&
    failAfterBack.activeIsSeeAll,
    failAfterBack);

  clickNavHome();
  check('navigating home from the failure page works', await waitFor(() => state.route.name === 'home', 4000), state.route);
  await sleep(150);
  const failReqAtHome = catalogRequests.length;
  const failHitsAtHome = artistHits.length;
  const writesAtHome = apiCalls.writes.length;
  clickOpenArtist('UCFAILART01');
  check('failure artist revisits from home', await waitArtistPage('UCFAILART01'), state.route);
  await sleep(200);
  const failRevisit = {
    newRequests: catalogRequests.length - failReqAtHome,
    newHits: artistHits.length - failHitsAtHome,
    writesDelta: apiCalls.writes.length - writesAtHome,
    unexpectedDelta: unexpectedWrites().length - failUnexpectedBefore,
    custom: customDiscographyInfo(),
    latest: textOf($('#view .latest-release-title')),
    topRows: $$('#view .artist-top-songs .track-row').length,
    skeleton: Boolean($('#view .artist-page .artist-catalog-skeleton')),
  };
  results.failRevisit = failRevisit;
  check('revisited failure artist uses the cached failure with zero requests and no custom error UI',
    failRevisit.newRequests === 0 && failRevisit.newHits === 0 && failRevisit.unexpectedDelta === 0 &&
    noCustomDiscography(failRevisit.custom) && failRevisit.latest === 'Failure Album' &&
    failRevisit.topRows === 2 && !failRevisit.skeleton,
    failRevisit);

  $('#view .artist-see-all').click();
  check('revisited error artist opens songs error', await waitSongsPage('UCFAILART01'), state.route);
  check('revisited songs error renders', await waitFor(() => Boolean($('#artistSongsBody .artist-songs-error')), 2500), null);
  await sleep(80);
  failFixture.failReleases = false;
  const retryReqsBefore = catalogRequests.length;
  const retryHitsBefore = artistHits.length;
  const retryWritesBefore = apiCalls.writes.length;
  const retryUnexpectedBefore = unexpectedWrites().length;
  $('#artistSongsBody [data-action="artist-catalog-retry"]').click();
  check('Retry on artist-songs loads the full catalog and renders sorted rows',
    await waitFor(() => $$('#artistSongsBody .artist-songs-list .track-row').length === 4, 6000), songsRowsInfo());
  await sleep(100);
  const retrySongsRows = songsRowsInfo().map((row) => ({ id: row.id, title: row.title, plays: row.plays, album: row.album, duration: row.duration, shape: row.shape }));
  const retrySongs = {
    rows: retrySongsRows,
    error: Boolean($('#artistSongsBody .artist-songs-error')),
    skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    requests: catalogRequests.slice(retryReqsBefore).map((req) => ({ kind: req.kind, artistId: req.artistId || '', releaseId: req.releaseId || '', retry: Boolean(req.retry) })),
    hits: artistHits.length - retryHitsBefore,
    writes: apiCalls.writes.length - retryWritesBefore,
    unexpectedDelta: unexpectedWrites().length - retryUnexpectedBefore,
  };
  results.retrySongs = retrySongs;
  check('Retry issues exactly one targeted releases retry plus the two missing tracklists',
    retrySongs.requests.length === 3 &&
    retrySongs.requests[0].kind === 'releases' && retrySongs.requests[0].artistId === 'UCFAILART01' &&
    retrySongs.requests[0].retry === true &&
    retrySongs.requests.filter((req) => req.kind === 'tracks').length === 2 &&
    retrySongs.requests.every((req) => req.kind === 'releases' || req.releaseId) &&
    retrySongs.hits === 0 && retrySongs.unexpectedDelta === 0 &&
    !retrySongs.error && !retrySongs.skeleton,
    retrySongs.requests);
  check('Retry renders the full sorted failure catalog',
    JSON.stringify(retrySongs.rows.map((row) => row.id)) ===
      JSON.stringify(['failtop0001', 'failrel2601', 'failrel2301', 'failtop0002']) &&
    JSON.stringify(retrySongs.rows.map((row) => row.title)) ===
      JSON.stringify(['Failure Top One', 'Failure Album Track', 'Failure EP Track', 'Failure Top Two']) &&
    JSON.stringify(retrySongs.rows.map((row) => row.plays)) ===
      JSON.stringify(['600 plays', '\u2014', '\u2014', '\u2014']) &&
    JSON.stringify(retrySongs.rows.map((row) => row.album)) ===
      JSON.stringify(['', 'Failure Album', 'Failure EP', '']) &&
    retrySongs.rows.every((row) => row.shape === 'num,art,main,plays,album,duration,like,menu'),
    retrySongs.rows);

  const retryReqBeforeBack = catalogRequests.length;
  const retryHitBeforeBack = artistHits.length;
  $('.artist-songs-back').click();
  check('Back after Retry returns to the loaded artist page', await waitArtistPage('UCFAILART01'), state.route);
  await sleep(80);
  const retryArtist = {
    custom: customDiscographyInfo(),
    shelves: shelvesInfo().map((shelf) => shelf.title),
    top: topRowsInfo().map((row) => ({ id: row.id, title: row.title, plays: row.plays })),
    latest: textOf($('#view .latest-release-title')),
    activeIsSeeAll: document.activeElement === $('#view .artist-see-all'),
    newRequests: catalogRequests.length - retryReqBeforeBack,
    newHits: artistHits.length - retryHitBeforeBack,
    legacyCopy: /partial|Retry Failed Releases|Some releases|Discography unavailable/i.test($('#view .artist-page').textContent),
  };
  results.retryArtist = retryArtist;
  check('Retry artist page keeps compact Top Songs/Latest with no custom blocks or legacy UI',
    noCustomDiscography(retryArtist.custom) &&
    JSON.stringify(retryArtist.shelves) === JSON.stringify([]) &&
    JSON.stringify(retryArtist.top) === JSON.stringify([
      { id: 'failtop0001', title: 'Failure Top One', plays: '600 plays' },
      { id: 'failtop0002', title: 'Failure Top Two', plays: '' },
    ]) &&
    retryArtist.latest === 'Failure Album' && retryArtist.activeIsSeeAll &&
    retryArtist.newRequests === 0 && retryArtist.newHits === 0 && !retryArtist.legacyCopy,
    retryArtist);

  // The Retry-loaded catalog must stay cached for the shared artist-songs route.
  const retryRevisitReqBefore = catalogRequests.length;
  const retryRevisitHitBefore = artistHits.length;
  $('#view .artist-see-all').click();
  check('See all after Retry opens artist-songs from cache', await waitSongsPage('UCFAILART01'), state.route);
  check('cached artist-songs after Retry renders the four loaded rows',
    await waitFor(() => $$('#artistSongsBody .artist-songs-list .track-row').length === 4, 3000), songsRowsInfo().length);
  await sleep(60);
  const retryRevisit = {
    rows: songsRowsInfo().map((row) => row.id),
    newRequests: catalogRequests.length - retryRevisitReqBefore,
    newHits: artistHits.length - retryRevisitHitBefore,
    skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    error: Boolean($('#artistSongsBody .artist-songs-error')),
  };
  results.retryRevisit = retryRevisit;
  check('Retry-loaded catalog stays cached across artist-songs revisit with zero requests',
    JSON.stringify(retryRevisit.rows) === JSON.stringify(['failtop0001', 'failrel2601', 'failrel2301', 'failtop0002']) &&
    retryRevisit.newRequests === 0 && retryRevisit.newHits === 0 &&
    !retryRevisit.skeleton && !retryRevisit.error,
    retryRevisit);
  $('.artist-songs-back').click();
  check('Back returns to the Retry-loaded artist page', await waitArtistPage('UCFAILART01'), state.route);
  await sleep(60);

  check('only playback history/cache and like writes reached stubbed APIs',
    unexpectedWrites().length === 0, { unexpected: unexpectedWrites(), all: apiCalls.writes.slice() });

  // -----------------------------------------------------------------------
  // Keyboard activation for custom role=button rows/cards + native buttons
  // -----------------------------------------------------------------------
  function dispatchKey(target, key, code) {
    const event = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, cancelBubble: event.cancelBubble };
  }
  state.player.shuffle = false;
  const failTopRow = $('#view .artist-top-songs .track-row[data-index="0"]');
  failTopRow.focus();
  const spaceResult = dispatchKey(failTopRow, ' ', 'Space');
  check('Space on a focused track row plays that row without toggling playback',
    spaceResult.defaultPrevented === true &&
    await waitFor(() => state.player.current?.id === 'failtop0001', 3000),
    { spaceResult, player: playerSnapshot() });
  const rowSpacePlayer = playerSnapshot();
  results.rowSpace = { spaceResult, player: rowSpacePlayer };
  check('row Space playback uses the page queue and context', 
    JSON.stringify(rowSpacePlayer.queueIds) === JSON.stringify(['failtop0001', 'failtop0002']) &&
    rowSpacePlayer.context && rowSpacePlayer.context.type === 'page',
    rowSpacePlayer);

  const releaseCardEl = $('#view .latest-release[role="button"]');
  releaseCardEl.focus();
  const enterResult = dispatchKey(releaseCardEl, 'Enter', 'Enter');
  check('Enter on the Latest Release role=button opens its album page',
    enterResult.defaultPrevented === true &&
    await waitFor(() => state.route.name === 'album' && state.route.params.id === 'FAILREL2026' &&
      !state.pageLoading && state.page?.id === 'FAILREL2026' && textOf($('#view .hero-info h1')) === 'Failure Album', 5000),
    { enterResult, route: state.route });
  await sleep(60);
  const releaseCardNav = { route: state.route.name, id: state.route.params.id, pageId: state.page?.id || null };
  const keyCatBeforeBack = catalogRequests.length;
  $('#backBtn').click();
  check('topbar Back returns from keyboard-opened album to the artist page', await waitArtistPage('UCFAILART01'), state.route);
  await sleep(120);
  results.releaseCardKey = {
    nav: releaseCardNav,
    custom: customDiscographyInfo(),
    shelves: shelvesInfo().map((shelf) => shelf.title),
    latest: textOf($('#view .latest-release-title')),
    topRows: $$('#view .artist-top-songs .track-row').map((row) => textOf(row.querySelector('.track-title'))),
    newRequests: catalogRequests.length - keyCatBeforeBack,
  };
  check('keyboard-opened album round trip keeps cached catalog without custom blocks/errors/skeletons',
    results.releaseCardKey.nav.route === 'album' && results.releaseCardKey.nav.id === 'FAILREL2026' &&
    noCustomDiscography(results.releaseCardKey.custom) &&
    JSON.stringify(results.releaseCardKey.shelves) === JSON.stringify([]) &&
    results.releaseCardKey.latest === 'Failure Album' &&
    results.releaseCardKey.newRequests === 0 &&
    JSON.stringify(results.releaseCardKey.topRows) === JSON.stringify(['Failure Top One', 'Failure Top Two']),
    results.releaseCardKey);

  // -----------------------------------------------------------------------
  // Responsive layout measurements (called by the CDP runner per viewport)
  // -----------------------------------------------------------------------
  function overflowInfo() {
    const view = $('#view');
    const page = $('#view .page-pad');
    return {
      viewport: { w: window.innerWidth, h: window.innerHeight },
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bodyOverflow: document.body.scrollWidth - window.innerWidth,
      viewOverflow: view ? view.scrollWidth - view.clientWidth : null,
      pageOverflow: page ? page.scrollWidth - page.clientWidth : null,
    };
  }

  function measureArtistLayout() {
    const view = $('#view');
    const viewRect = view.getBoundingClientRect();
    const page = $('#view .artist-page');
    const pageRect = page.getBoundingClientRect();
    const seeAll = $('#view .artist-see-all');
    const head = $('#view .artist-top-songs .section-head');
    const headRect = head.getBoundingClientRect();
    const h2Rect = head.querySelector('h2').getBoundingClientRect();
    const seeRect = seeAll.getBoundingClientRect();
    const topRows = $$('#view .artist-top-songs .track-row');
    const latest = $('#view .latest-release');
    const inside = (rect) => rect.left >= viewRect.left - 0.5 && rect.right <= viewRect.right + 0.5;
    return {
      overflow: overflowInfo(),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      topRows: topRows.length,
      topHeights: topRows.map((row) => Math.round(row.getBoundingClientRect().height * 10) / 10),
      topNoAlbum: topRows.every((row) => !row.querySelector('.track-album') && Boolean(row.querySelector('.track-plays'))),
      rowsInside: topRows.every((row) => inside(row.getBoundingClientRect())),
      seeAll: {
        visible: seeRect.width > 0 && seeRect.height > 0 && inside(seeRect),
        inHead: head.contains(seeAll),
        rightGap: Math.round((headRect.right - seeRect.right) * 10) / 10,
        centerY: Math.round(((seeRect.top + seeRect.bottom) / 2) * 10) / 10,
        headlineCenterY: Math.round(((h2Rect.top + h2Rect.bottom) / 2) * 10) / 10,
        height: Math.round(seeRect.height * 10) / 10,
      },
      latest: Boolean(latest) && inside(latest.getBoundingClientRect()),
      custom: customDiscographyInfo(),
      shelves: shelvesInfo(),
      pageInside: pageRect.left >= viewRect.left - 0.5 && pageRect.right <= viewRect.right + 0.5,
      docScrollOk: document.documentElement.scrollWidth <= window.innerWidth,
    };
  }

  function measureSongsLayout() {
    const view = $('#view');
    const viewRect = view.getBoundingClientRect();
    const head = $('#view .artist-songs-head');
    const title = $('#artistSongsTitle');
    const titleRect = title.getBoundingClientRect();
    const back = $('.artist-songs-back');
    const backRect = back ? back.getBoundingClientRect() : null;
    const thumb = $('.artist-songs-thumb');
    const thumbRect = thumb ? thumb.getBoundingClientRect() : null;
    const tools = $('.artist-songs-tools');
    const tableHead = $('#view .artist-songs-head-row');
    const tableHeadRect = tableHead.getBoundingClientRect();
    const headSpans = $$('#view .artist-songs-head-row > span');
    const headRects = headSpans.map((span) => span.getBoundingClientRect());
    const heading = $('#view .artist-songs-heading');
    const headingInfo = {
      text: textOf(heading),
      eyebrow: Boolean(heading && heading.querySelector('.eyebrow')),
      icons: heading ? heading.querySelectorAll('svg').length : -1,
    };
    const rows = $$('#artistSongsBody .artist-songs-list .track-row');
    const rowRects = rows.map((row) => row.getBoundingClientRect());
    const numHead = headSpans[0];
    const numHeadRange = document.createRange();
    if (numHead) numHeadRange.selectNodeContents(numHead);
    const numHeadTextRect = numHead ? numHeadRange.getBoundingClientRect() : null;
    const numHeadTextCenter = numHeadTextRect ? (numHeadTextRect.left + numHeadTextRect.right) / 2 : NaN;
    const numTextCenters = rows.map((row) => {
      const num = row.querySelector('.track-num-index');
      if (!num) return NaN;
      const range = document.createRange();
      range.selectNodeContents(num);
      const r = range.getBoundingClientRect();
      return (r.left + r.right) / 2;
    });
    const numAlign = {
      textAlign: numHead ? getComputedStyle(numHead).textAlign : '',
      headTextCenter: Number.isFinite(numHeadTextCenter) ? Math.round(numHeadTextCenter * 10) / 10 : null,
      firstRowCenter: Number.isFinite(numTextCenters[0]) ? Math.round(numTextCenters[0] * 10) / 10 : null,
      maxDrift: numTextCenters.length
        ? Math.round(Math.max(...numTextCenters.map((center) => Math.abs(center - numHeadTextCenter))) * 10) / 10
        : 999,
    };
    const rowMetrics = rows.map((row, index) => {
      const rect = rowRects[index];
      const kids = Array.from(row.children);
      const kidRects = kids.map((kid) => kid.getBoundingClientRect());
      const plays = row.querySelector('.track-plays');
      const album = row.querySelector('.track-album');
      const menu = row.querySelector('[data-action="track-menu"]');
      const like = row.querySelector('.track-like');
      const menuRect = menu ? menu.getBoundingClientRect() : null;
      const likeRect = like ? like.getBoundingClientRect() : null;
      const prop = (element) => {
        if (!element) return null;
        const r = element.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
      };
      return {
        height: Math.round(rect.height * 10) / 10,
        inside: rect.left >= viewRect.left - 0.5 && rect.right <= viewRect.right + 0.5,
        kidsInside: kidRects.every((k) => k.left >= rect.left - 0.6 && k.right <= rect.right + 0.6),
        kidsVertInside: kidRects.every((k) => k.top >= rect.top - 0.6 && k.bottom <= rect.bottom + 0.6),
        childCount: kids.length,
        centers: kidRects.map((k) => (k.left + k.right) / 2),
        playsVisible: Boolean(plays) && plays.getClientRects().length > 0 && plays.getBoundingClientRect().width > 0 && plays.getBoundingClientRect().height > 0,
        albumCellOk: Boolean(album) && album.getClientRects().length > 0 && album.getBoundingClientRect().width > 0,
        albumText: album ? album.textContent.trim() : '',
        albumVisible: Boolean(album) && album.getClientRects().length > 0 && album.getBoundingClientRect().width > 0 && album.getBoundingClientRect().height > 0,
        likeInside: Boolean(likeRect) && likeRect.left >= rect.left - 0.6 && likeRect.right <= rect.right + 0.6 && likeRect.top >= rect.top - 0.6 && likeRect.bottom <= rect.bottom + 0.6,
        menuInside: Boolean(menuRect) && menuRect.left >= rect.left - 0.6 && menuRect.right <= rect.right + 0.6 && menuRect.top >= rect.top - 0.6 && menuRect.bottom <= rect.bottom + 0.6,
        rowScrollOk: row.scrollWidth <= row.clientWidth + 1,
      };
    });
    const columnDrifts = rowMetrics.map((row) =>
      Math.max(
        ...row.centers.map((center, i) => {
          const hr = headRects[i];
          if (!hr || hr.width <= 0) return 999;
          return Math.abs(center - (hr.left + hr.right) / 2);
        })
      )
    );
    return {
      overflow: overflowInfo(),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      title: { text: textOf(title), visible: titleRect.width > 0 && titleRect.height > 0 && titleRect.right <= viewRect.right + 0.5 },
      heading: headingInfo,
      back: Boolean(backRect && backRect.width >= 34 && backRect.height >= 34 && backRect.left >= viewRect.left - 0.5),
      thumb: Boolean(thumbRect && thumbRect.width >= 54 && thumbRect.height >= 54),
      toolsDisplay: getComputedStyle(tools).display,
      toolsHeight: Math.round(tools.getBoundingClientRect().height * 10) / 10,
      headHeight: Math.round(head.getBoundingClientRect().height * 10) / 10,
      numAlign,
      tableHead: {
        spans: headSpans.length,
        texts: headSpans.map((span) => span.textContent.trim()),
        visible: headSpans.map((span) => {
          const r = span.getBoundingClientRect();
          return r.width > 0 && span.getClientRects().length > 0;
        }),
        inside: tableHeadRect.left >= viewRect.left - 0.5 && tableHeadRect.right <= viewRect.right + 0.5,
      },
      rows: rows.length,
      rowHeights: rowMetrics.map((row) => row.height),
      rowsInside: rowMetrics.every((row) => row.inside),
      kidsInside: rowMetrics.every((row) => row.kidsInside && row.kidsVertInside),
      kidsCountOk: rowMetrics.every((row) => row.childCount === 8),
      playsVisible: rowMetrics.every((row) => row.playsVisible),
      albumCellsOk: rowMetrics.every((row) => row.albumCellOk),
      albumRowsWithText: rowMetrics.filter((row) => row.albumText).length,
      albumVisible: rowMetrics.some((row) => row.albumText) &&
        rowMetrics.filter((row) => row.albumText).every((row) => row.albumVisible),
      likeInside: rowMetrics.every((row) => row.likeInside),
      menuInside: rowMetrics.every((row) => row.menuInside),
      rowScrollOk: rowMetrics.every((row) => row.rowScrollOk),
      maxColumnDrift: columnDrifts.length ? Math.round(Math.max(...columnDrifts) * 10) / 10 : 999,
      columnDrifts: columnDrifts.map((drift) => Math.round(drift * 10) / 10),
      headCenters: headRects.map((r) => Math.round(((r.left + r.right) / 2) * 10) / 10),
      firstRowCenters: rowMetrics[0] ? rowMetrics[0].centers.map((c) => Math.round(c * 10) / 10) : [],
    };
  }

  async function layoutCheck(width, height) {
    results.layouts = results.layouts || {};
    if (!(state.route.name === 'artist' && state.page?.id === 'UCPROBEFULL001' && $('#view .artist-page') && !state.pageLoading)) {
      clickOpenArtist('UCPROBEFULL001');
      await waitArtistPage('UCPROBEFULL001');
    }
    await waitArtistCatalogLatest('UCPROBEFULL001', 'Newest Album', 5000);
    await sleep(100);
    const seeAll = $('#view .artist-see-all');
    seeAll.scrollIntoView({ block: 'center', behavior: 'instant' });
    await sleep(80);
    const artist = measureArtistLayout();
    const artistInfo = { ...artist };
    check('[' + width + 'x' + height + '] artist page has no horizontal overflow and fits the viewport',
      artist.overflow.viewport.w === width && artist.docScrollOk &&
      artist.overflow.docOverflow <= 1 && artist.overflow.bodyOverflow <= 1 &&
      artist.overflow.viewOverflow <= 1 && artist.overflow.pageOverflow <= 1 &&
      artist.pageInside,
      artist.overflow);
    check('[' + width + 'x' + height + '] compact artist layout keeps 5 Top Songs rows, original shelves and subtle right-aligned See all',
      artist.topRows === 5 && artist.topHeights.every((h) => Math.abs(h - 60) <= 0.6) &&
      artist.topNoAlbum && artist.rowsInside && artist.latest &&
      noCustomDiscography(artist.custom) &&
      JSON.stringify(artist.shelves.map((shelf) => shelf.title)) ===
        JSON.stringify(['Singles & EPs', 'Videos', 'Fans also like']) &&
      JSON.stringify(artist.shelves.map((shelf) => shelf.cards)) === JSON.stringify([3, 1, 1]) &&
      artist.seeAll.visible && artist.seeAll.inHead &&
      Math.abs(artist.seeAll.rightGap) <= 2 && artist.seeAll.height <= 30 &&
      Math.abs(artist.seeAll.centerY - artist.seeAll.headlineCenterY) <= 2,
      artist);
    seeAll.click();
    await waitSongsPage('UCPROBEFULL001');
    await waitFor(() => $$('#artistSongsBody .artist-songs-list .track-row').length === 11, 5000);
    await sleep(100);
    const songs = measureSongsLayout();
    check('[' + width + 'x' + height + '] artist-songs has no horizontal overflow',
      songs.overflow.viewport.w === width &&
      songs.overflow.docOverflow <= 1 && songs.overflow.bodyOverflow <= 1 &&
      songs.overflow.viewOverflow <= 1 && songs.overflow.pageOverflow <= 1 &&
      songs.tableHead.inside,
      songs.overflow);
    check('[' + width + 'x' + height + '] artist-songs header keeps Back, round thumb, artist name only (no All songs eyebrow/icon) and collapses empty tools slot',
      songs.title.text === 'Probe Full Artist' && songs.title.visible &&
      songs.heading.text === 'Probe Full Artist' && !songs.heading.eyebrow && songs.heading.icons === 0 &&
      songs.back && songs.thumb &&
      songs.toolsDisplay === 'none' && songs.toolsHeight === 0,
      { title: songs.title, heading: songs.heading, back: songs.back, thumb: songs.thumb, toolsDisplay: songs.toolsDisplay, toolsHeight: songs.toolsHeight });
    check('[' + width + 'x' + height + '] artist-songs keeps all 8 columns (Plays/Release visible), 60px rows, aligned cells and a centered # heading over row numbers',
      songs.tableHead.spans === 8 &&
      JSON.stringify(songs.tableHead.texts) === JSON.stringify(['#', '', 'Title', 'Plays', 'Release', 'Time', '', '']) &&
      songs.tableHead.visible.every(Boolean) &&
      songs.rows === 11 && songs.rowHeights.every((h) => Math.abs(h - 60) <= 0.6) &&
      songs.rowsInside && songs.kidsInside && songs.kidsCountOk &&
      songs.playsVisible && songs.albumCellsOk && songs.albumVisible && songs.albumRowsWithText === 9 &&
      songs.likeInside && songs.menuInside && songs.rowScrollOk &&
      songs.maxColumnDrift <= 2.5 &&
      songs.numAlign.textAlign === 'center' && songs.numAlign.maxDrift <= 1.5,
      {
        tableHead: songs.tableHead,
        rowHeights: songs.rowHeights,
        maxColumnDrift: songs.maxColumnDrift,
        columnDrifts: songs.columnDrifts,
        headCenters: songs.headCenters,
        firstRowCenters: songs.firstRowCenters,
        numAlign: songs.numAlign,
        rowFlags: {
          rowsInside: songs.rowsInside, kidsInside: songs.kidsInside, kidsCountOk: songs.kidsCountOk,
          playsVisible: songs.playsVisible, albumCellsOk: songs.albumCellsOk,
          albumVisible: songs.albumVisible, albumRowsWithText: songs.albumRowsWithText,
          likeInside: songs.likeInside, menuInside: songs.menuInside, rowScrollOk: songs.rowScrollOk,
        },
      });
    results.layouts[width + 'x' + height] = { artist: artistInfo, songs };
    return { width, height, failures: failures.slice(), artist, songs };
  }

  async function backToArtist() {
    if (state.route.name === 'artist-songs') {
      const back = $('.artist-songs-back');
      if (back) back.click();
      await waitArtistPage('UCPROBEFULL001');
      await sleep(100);
    }
    return {
      route: state.route.name,
      id: state.route.params.id || '',
      focusSeeAll: document.activeElement === $('#view .artist-see-all'),
      topRows: $$('#view .artist-top-songs .track-row').length,
    };
  }

  async function prepareKeyTest() {
    if (!(state.route.name === 'artist' && state.page?.id === 'UCPROBEFULL001' && $('#view .artist-page') && !state.pageLoading)) {
      clickOpenArtist('UCPROBEFULL001');
      await waitArtistPage('UCPROBEFULL001');
    }
    await waitArtistCatalogLatest('UCPROBEFULL001', 'Newest Album', 5000);
    const view = $('#view');
    view.scrollTop = 0;
    const seeAll = $('#view .artist-see-all');
    seeAll.focus();
    await sleep(60);
    return {
      route: state.route.name,
      id: state.route.params.id || '',
      idIsFull: state.page?.id === 'UCPROBEFULL001',
      activeSeeAll: document.activeElement === seeAll,
      requests: catalogRequests.length,
      hits: artistHits.length,
      unexpected: unexpectedWrites().length,
    };
  }

  async function keySnapshot() {
    return {
      route: state.route.name,
      id: state.route.params.id || '',
      requests: catalogRequests.length,
      hits: artistHits.length,
      unexpected: unexpectedWrites().length,
      activeAction: document.activeElement?.dataset?.action || '',
      activeClass: String(document.activeElement?.className || ''),
      songsRows: $$('#artistSongsBody .artist-songs-list .track-row').length,
      topRows: $$('#view .artist-top-songs .track-row').length,
      title: textOf($('#artistSongsTitle')),
      skeleton: Boolean($('#artistSongsBody .artist-songs-skeleton')),
    };
  }

  function finish() {
    try {
      window.fetch = realFetch;
    } catch {}
    return { failures: failures.slice(), results, unexpectedWrites: unexpectedWrites(), writes: apiCalls.writes.slice() };
  }

  window.__artistSongsProbe = {
    layoutCheck,
    backToArtist,
    prepareKeyTest,
    keySnapshot,
    finish,
    unexpectedWrites,
  };

  return { failures: failures.slice(), results };
})()
`;

let activeCdp = null;
let watchdog = null;

function killTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

async function waitForChildExit(timeout = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    await sleep(100);
  }
  return child.exitCode !== null || child.signalCode !== null;
}

async function killAndRemoveProfile() {
  try {
    if (activeCdp) activeCdp.ws.close();
  } catch {
    // Already closed.
  }
  killTree();
  const processExited = await waitForChildExit(8000);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    // Reported through profileRemoved.
  }
  return { processExited, profileRemoved: !fs.existsSync(profile) };
}

async function dispatchKey(cdp, kind) {
  if (kind === 'Enter') {
    const base = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', unmodifiedText: '\r', ...base });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    return;
  }
  const base = { windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, key: ' ', code: 'Space' };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ' ', unmodifiedText: ' ', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function waitKeyState(cdp, predicate, timeout = 5000) {
  const started = Date.now();
  let snap = null;
  while (Date.now() - started < timeout) {
    snap = await cdp.evaluate('window.__artistSongsProbe.keySnapshot()');
    if (predicate(snap)) return { ok: true, snap };
    await sleep(80);
  }
  return { ok: false, snap };
}

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront').catch(() => {});

  let booted = false;
  for (let i = 0; i < 120 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#view') && document.querySelector('#pbPlay')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(600);

  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api/cover*' },
      { urlPattern: '*api/image*' },
      { urlPattern: '*api/stream*' },
      { urlPattern: '*api/local*' },
    ],
  });

  const report = await cdp.evaluate(PROBE_BODY);
  const failures = report.failures.slice();
  const results = report.results;
  const fail = (name, detail) => failures.push({ name, detail: detail === undefined ? null : detail });
  const shotsDir = process.env.JB_PROBE_SHOTS_DIR || '';
  if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

  const layouts = {};
  for (const [w, h] of [[1440, 900], [1100, 720]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const layout = await cdp.evaluate('window.__artistSongsProbe.layoutCheck(' + w + ', ' + h + ')');
    for (const failure of layout.failures) {
      if (!failures.some((entry) => entry.name === failure.name)) failures.push(failure);
    }
    layouts[w + 'x' + h] = { artist: layout.artist, songs: layout.songs };
    if (shotsDir) {
      const songsPng = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotsDir, 'artist-songs-' + w + 'x' + h + '.png'), Buffer.from(songsPng.data, 'base64'));
    }
    await cdp.evaluate('window.__artistSongsProbe.backToArtist()');
    await sleep(180);
    if (shotsDir) {
      const artistPng = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(shotsDir, 'artist-' + w + 'x' + h + '.png'), Buffer.from(artistPng.data, 'base64'));
    }
  }
  results.layouts = layouts;

  // Native CDP keyboard activation on the real buttons: Enter/Space on See all,
  // Space on the Back button, all over the cached catalog (zero new requests).
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  await cdp.send('Page.bringToFront').catch(() => {});
  const keys = {};

  const prepEnter = await cdp.evaluate('window.__artistSongsProbe.prepareKeyTest()');
  await sleep(120);
  await dispatchKey(cdp, 'Enter');
  const enterSettled = await waitKeyState(cdp, (snap) => snap.route === 'artist-songs' && snap.songsRows === 11);
  keys.enterSeeAll = { prep: prepEnter, settled: enterSettled.ok, snap: enterSettled.snap };
  if (!enterSettled.ok || prepEnter.route !== 'artist' || !prepEnter.activeSeeAll ||
      enterSettled.snap.requests !== prepEnter.requests || enterSettled.snap.hits !== prepEnter.hits ||
      enterSettled.snap.unexpected !== prepEnter.unexpected || enterSettled.snap.skeleton) {
    fail('native Enter on focused See all button opens artist-songs with cached songs and zero requests', keys.enterSeeAll);
  }
  await sleep(100);
  const enterBack = await cdp.evaluate('window.__artistSongsProbe.backToArtist()');
  keys.enterBack = enterBack;
  if (!(enterBack.route === 'artist' && enterBack.id === 'UCPROBEFULL001' && enterBack.focusSeeAll && enterBack.topRows === 5)) {
    fail('Back after keyboard-opened artist-songs restores the compact artist page and See all focus', enterBack);
  }

  const prepSpace = await cdp.evaluate('window.__artistSongsProbe.prepareKeyTest()');
  await sleep(120);
  await dispatchKey(cdp, 'Space');
  const spaceSettled = await waitKeyState(cdp, (snap) => snap.route === 'artist-songs' && snap.songsRows === 11);
  keys.spaceSeeAll = { prep: prepSpace, settled: spaceSettled.ok, snap: spaceSettled.snap };
  if (!spaceSettled.ok || !prepSpace.activeSeeAll ||
      spaceSettled.snap.requests !== prepSpace.requests || spaceSettled.snap.hits !== prepSpace.hits ||
      spaceSettled.snap.unexpected !== prepSpace.unexpected || spaceSettled.snap.skeleton) {
    fail('native Space on focused See all button opens artist-songs with cached songs and zero requests', keys.spaceSeeAll);
  }
  await sleep(120);
  await cdp.evaluate("(function () { const back = document.querySelector('.artist-songs-back'); if (back) back.focus(); return Boolean(back); })()");
  await sleep(60);
  await dispatchKey(cdp, 'Space');
  const backSettled = await waitKeyState(cdp, (snap) => snap.route === 'artist' && snap.id === 'UCPROBEFULL001' && snap.topRows === 5);
  keys.spaceBack = { settled: backSettled.ok, snap: backSettled.snap };
  if (!backSettled.ok || backSettled.snap.requests !== prepSpace.requests ||
      backSettled.snap.hits !== prepSpace.hits || backSettled.snap.unexpected !== prepSpace.unexpected ||
      backSettled.snap.activeAction !== 'artist-songs-open') {
    fail('native Space on the artist-songs Back button returns to the artist page and restores See all focus', keys.spaceBack);
  }
  await cdp.evaluate('window.__artistSongsProbe.backToArtist()');
  results.keyboard = keys;

  const finalUnexpected = await cdp.evaluate('window.__artistSongsProbe.unexpectedWrites()');
  results.unexpectedWrites = finalUnexpected;
  if (finalUnexpected.length) fail('zero unexpected write API calls', finalUnexpected);
  if (cdp.consoleErrors.length) fail('zero unexpected renderer console/page errors', cdp.consoleErrors);

  const cleanup = await killAndRemoveProfile();
  if (!cleanup.processExited) fail('Electron process tree exits before exit', cleanup);
  if (!cleanup.profileRemoved) fail('temp profile is removed before exit', cleanup);

  const payload = {
    pass: failures.length === 0,
    probe: 'artist-page-insights',
    failures,
    results,
    cleanup,
    consoleErrors: cdp.consoleErrors,
  };
  if (process.env.JB_PROBE_REPORT) {
    try {
      fs.writeFileSync(process.env.JB_PROBE_REPORT, JSON.stringify(payload, null, 2));
    } catch {
      // Report file is best effort.
    }
  }
  console.log(JSON.stringify(payload, null, 2));
  if (failures.length) process.exitCode = 1;
}

watchdog = setTimeout(() => {
  console.error(JSON.stringify({ pass: false, probe: 'artist-page-insights', error: 'watchdog timeout' }));
  try {
    if (activeCdp) activeCdp.ws.close();
  } catch {}
  killTree();
  process.exit(1);
}, 260000);
if (watchdog.unref) watchdog.unref();

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({
      pass: false,
      probe: 'artist-page-insights',
      error: error && error.stack ? error.stack : String(error),
      consoleErrors: activeCdp ? activeCdp.consoleErrors : [],
    }));
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-25).join('\n'));
  })
  .finally(async () => {
    clearTimeout(watchdog);
    try {
      if (activeCdp) activeCdp.ws.close();
    } catch {
      // Already closed.
    }
    killTree();
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch {
      // Best effort.
    }
  });

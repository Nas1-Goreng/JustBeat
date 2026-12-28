'use strict';

// Settings -> Full Player Background preview probe. Boots the dev app in a
// throwaway profile with CDP stubs for artwork endpoints, opens the Background
// settings page, then checks:
//  - the preview stays the single 360px card with one canvas, badge, track chip
//    and the Reactive background control;
//  - with no current track the centred Just Beat logo shows and the cover is
//    hidden over an accent-derived fade-to-black fallback;
//  - with a current track and loaded artwork the cover shows centred, square,
//    about min(40% of the card width, 165px), rounded and shadowed, with the
//    logo hidden and the canvas/badge/chip still present;
//  - failed artwork drops back to the logo and accent fallback;
//  - changing the accent live updates the fallback without a reload and
//    re-applies the Kawarp preview gradient.
// Run from desktop-app/: node test/fullbg-preview-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9397);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-fullbg-preview-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const child = spawn(
  electron,
  ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`],
  {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, APPDATA: profile },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(
    JSON.stringify({
      pass: false,
      probe: 'fullbg-preview',
      error: 'probe watchdog timed out',
    })
  );
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 150000);
watchdog.unref();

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
  const state = { coverStubbed: 0, coverFailed: 0 };
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools connection did not open')), 10000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
  });
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  ws.onclose = () => {
    for (const entry of pending.values()) entry.reject(new Error('DevTools connection closed'));
    pending.clear();
  };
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
        state.coverStubbed += 1;
        if (/failart/i.test(request.url)) {
          state.coverFailed += 1;
          send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        } else {
          send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
            body: PNG_1X1,
          }).catch(() => {});
        }
      } else {
        send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((arg) => arg.value || arg.description || '').join(' '));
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
  return { ws, ready, send, evaluate, consoleErrors, state };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn, timeout = 4000, step = 25) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (fn()) return true;
      } catch {
        // Keep waiting while the UI settles.
      }
      await sleep(step);
    }
    return false;
  };
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const norm = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
    };
  };
  const hasRgb = (text, r, g, b) => {
    const value = String(text || '');
    const pattern = new RegExp('(?:^|[^0-9])' + r + '[^0-9]+' + g + '[^0-9]+' + b + '(?:[^0-9]|$)');
    return pattern.test(value);
  };
  const isOldBrown = (text) =>
    hasRgb(text, 42, 28, 8) ||
    hasRgb(text, 26, 18, 6) ||
    hasRgb(text, 11, 10, 13) ||
    /#2a1c08|#1a1206|#0b0a0d/i.test(String(text || ''));

  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name: name, detail: detail === undefined ? null : detail });
  };

  const gradientCalls = [];
  let gradientSpyInstalled = false;
  let gradientSpyError = '';
  try {
    const vendor = await import('/vendor/kawarp/index.js');
    const Ctor = vendor.Kawarp || vendor.default;
    if (Ctor && Ctor.prototype && typeof Ctor.prototype.loadGradient === 'function') {
      const original = Ctor.prototype.loadGradient;
      Ctor.prototype.loadGradient = function (colors, angle) {
        gradientCalls.push({
          colors: Array.isArray(colors) ? colors.slice() : colors,
          angle: typeof angle === 'number' ? angle : null,
        });
        return original.apply(this, arguments);
      };
      gradientSpyInstalled = true;
    }
  } catch (error) {
    gradientSpyError = String((error && error.message) || error);
  }

  const ART_ID = 'dQw4w9WgXcQ';
  const makeTrack = (id, title, thumb) => ({
    id: id,
    title: title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: null,
    duration: 180,
    thumb: thumb,
    type: 'song',
  });

  const stateModule = await import('/js/state.js');
  const state = stateModule.state;
  const emit = stateModule.emit;

  state.player.current = null;
  emit('player:track');
  await sleep(120);

  const nav = document.querySelector('[data-action="nav-settings"]');
  if (!nav) throw new Error('Settings navigation button missing');
  nav.click();
  const indexOpened = await waitFor(
    () => state.route.name === 'settings' && Boolean(document.querySelector('#view .settings-index')),
    5000,
    40
  );
  await sleep(140);
  const launchCard = document.querySelector(
    '#view [data-action="settings-open"][data-page="background"]'
  );
  let detailOpened = false;
  if (launchCard) {
    launchCard.click();
    detailOpened = await waitFor(
      () =>
        state.route.name === 'settings' &&
        Boolean(document.querySelector('#view .settings-detail')) &&
        norm(document.querySelector('#settingsDetailTitle')?.textContent) === 'Full Player Background',
      5000,
      40
    );
  }
  const frameReady = detailOpened && (await waitFor(() => Boolean($('#kawarpPreview')), 3000, 40));
  await sleep(200);

  const frame = $('#kawarpPreview');
  const cardEl = frame ? frame.closest('.kawarp-preview-card') : null;
  const canvasEl = frame ? frame.querySelector('canvas[data-kawarp-preview]') : null;
  const fallbackEl = frame ? frame.querySelector('.kawarp-preview-fallback') : null;
  const coverEl = frame ? frame.querySelector('img.kawarp-preview-art') : null;
  const logoEl = frame ? frame.querySelector('img.kawarp-preview-logo') : null;
  const badgeEl = frame ? frame.querySelector('.kawarp-preview-badge') : null;
  const trackChipEl = frame ? frame.querySelector('.kawarp-preview-track .settings-track-chip') : null;

  const structure = {
    indexOpened: indexOpened,
    detailOpened: detailOpened,
    frameReady: frameReady,
    route: state.route.name,
    frameCount: $$('#view [data-kawarp-preview-frame]').length,
    canvasCount: $$('#view [data-kawarp-preview]').length,
    frameExists: Boolean(frame),
    canvasExists: Boolean(canvasEl),
    fallbackExists: Boolean(fallbackEl),
    coverExists: Boolean(coverEl),
    logoExists: Boolean(logoEl),
    badgeExists: Boolean(badgeEl),
    trackChipExists: Boolean(trackChipEl),
    cardExists: Boolean(cardEl),
    gradientSpyInstalled: gradientSpyInstalled,
    gradientSpyError: gradientSpyError,
  };
  results.structure = structure;

  if (
    !frameReady ||
    !frame ||
    !cardEl ||
    !canvasEl ||
    !fallbackEl ||
    !coverEl ||
    !logoEl ||
    !badgeEl ||
    !trackChipEl
  ) {
    check(
      'Settings -> Full Player Background preview structure is mounted',
      false,
      structure
    );
    return { results: results, failures: failures, pass: false };
  }

  const logoLoaded = await waitFor(() => logoEl.complete && logoEl.naturalWidth > 0, 4000, 40);
  await sleep(80);

  // 1. No current track: logo + accent-derived fallback.
  const frameBox = rectOf(frame);
  const cardBox = rectOf(cardEl);
  const coverDisplayEmpty = getComputedStyle(coverEl).display;
  const coverRectEmpty = rectOf(coverEl);
  const logoDisplayEmpty = getComputedStyle(logoEl).display;
  const logoBoxEmpty = rectOf(logoEl);
  const fallbackEmptyBg = getComputedStyle(fallbackEl).backgroundImage;
  const noTrack = {
    box: frameBox,
    cardWidth: cardBox.width,
    coverDisplay: coverDisplayEmpty,
    coverSrc: coverEl.getAttribute('src') || '',
    coverWidth: coverRectEmpty.width,
    logoDisplay: logoDisplayEmpty,
    logoLoaded: Boolean(logoLoaded || (logoEl.complete && logoEl.naturalWidth > 0)),
    logoAttr: logoEl.getAttribute('src') || '',
    logoNaturalWidth: logoEl.naturalWidth,
    logoNaturalHeight: logoEl.naturalHeight,
    logoBox: logoBoxEmpty,
    logoCentreDx: Math.abs(logoBoxEmpty.cx - frameBox.cx),
    logoCentreDy: Math.abs(logoBoxEmpty.cy - frameBox.cy),
    logoSquare: Math.abs(logoBoxEmpty.width - logoBoxEmpty.height) <= 2,
    fallbackBg: fallbackEmptyBg,
    accentDefault: hasRgb(fallbackEmptyBg, 242, 196, 109),
    oldBrown: isOldBrown(fallbackEmptyBg),
    hasArtClass: frame.classList.contains('has-art'),
    badgeText: norm(badgeEl.textContent),
    trackChipText: norm(trackChipEl.textContent),
    reactiveToggle: Boolean($('#view .toggle[data-key="kawarpReactive"]')),
  };
  results.noTrack = noTrack;

  check(
    'preview is one ~360px card keeping one frame, one canvas, badge, track chip and the Reactive control',
    structure.frameCount === 1 &&
      structure.canvasCount === 1 &&
      Math.abs(frameBox.height - 360) <= 4 &&
      frameBox.width > 200 &&
      structure.badgeExists &&
      structure.trackChipExists &&
      noTrack.reactiveToggle &&
      noTrack.badgeText.indexOf('Live preview') >= 0,
    {
      structure: structure,
      height: frameBox.height,
      width: frameBox.width,
      badgeText: noTrack.badgeText,
      trackChipText: noTrack.trackChipText,
      reactiveToggle: noTrack.reactiveToggle,
    }
  );
  check(
    'with no current track the cover is hidden and the centred square Just Beat logo shows',
    !noTrack.hasArtClass &&
      noTrack.coverDisplay === 'none' &&
      noTrack.coverSrc === '' &&
      noTrack.coverWidth === 0 &&
      noTrack.logoDisplay !== 'none' &&
      noTrack.logoLoaded &&
      noTrack.logoAttr === 'assets/icon.png' &&
      noTrack.logoBox.width > 0 &&
      noTrack.logoSquare &&
      noTrack.logoCentreDx <= 4 &&
      noTrack.logoCentreDy <= 4,
    noTrack
  );
  check(
    'no-artwork fallback derives from the live accent instead of the old brown gradient',
    noTrack.accentDefault && !noTrack.oldBrown,
    {
      fallbackBg: noTrack.fallbackBg,
      accentDefault: noTrack.accentDefault,
      oldBrown: noTrack.oldBrown,
    }
  );

  // 2. Current track with usable artwork.
  state.player.current = makeTrack(
    'bgprobeart1',
    'Probe Cover Track',
    'https://i.ytimg.com/vi/' + ART_ID + '/hqdefault.jpg'
  );
  emit('player:track');
  const artSettled = await waitFor(() => {
    if (!frame.classList.contains('has-art')) return false;
    if (getComputedStyle(coverEl).display === 'none') return false;
    if (!coverEl.getAttribute('src')) return false;
    return coverEl.complete && coverEl.naturalWidth > 0;
  }, 6000, 40);
  await sleep(140);

  const artFrameBox = rectOf(frame);
  const artCardBox = rectOf(cardEl);
  const artCoverBox = rectOf(coverEl);
  const artCoverStyle = getComputedStyle(coverEl);
  const expectedWidth = Math.min(artCardBox.width * 0.4, 165);
  const art = {
    settled: artSettled,
    hasArtClass: frame.classList.contains('has-art'),
    coverDisplay: artCoverStyle.display,
    coverSrc: coverEl.getAttribute('src') || '',
    coverBox: artCoverBox,
    coverSquare: Math.abs(artCoverBox.width - artCoverBox.height) <= 2,
    expectedWidth: expectedWidth,
    widthOk: Math.abs(artCoverBox.width - expectedWidth) <= 8,
    cardWidth: artCardBox.width,
    frameWidth: artFrameBox.width,
    centreDx: Math.abs(artCoverBox.cx - artFrameBox.cx),
    centreDy: Math.abs(artCoverBox.cy - artFrameBox.cy),
    radius: artCoverStyle.borderRadius,
    radiusOk: Math.abs(parseFloat(artCoverStyle.borderTopLeftRadius) - 16) <= 1.5,
    boxShadow: artCoverStyle.boxShadow,
    shadowOk: Boolean(artCoverStyle.boxShadow && artCoverStyle.boxShadow !== 'none'),
    logoDisplay: getComputedStyle(logoEl).display,
    badgeText: norm(badgeEl.textContent),
    chipText: norm(trackChipEl.textContent),
    canvasPresent: Boolean(frame.querySelector('canvas[data-kawarp-preview]')),
    badgePresent: Boolean(frame.querySelector('.kawarp-preview-badge')),
    trackPresent: Boolean(frame.querySelector('.kawarp-preview-track .settings-track-chip')),
    reactiveToggle: Boolean($('#view .toggle[data-key="kawarpReactive"]')),
    frameCount: $$('#view [data-kawarp-preview-frame]').length,
    canvasCount: $$('#view [data-kawarp-preview]').length,
    artVar: frame.style.getPropertyValue('--kawarp-preview-art'),
    fullBackdropLeak: frame.querySelectorAll('.full-backdrop, .full-kawarp').length,
  };
  results.art = art;

  check(
    'current track cover is visible, square, about min(40% of the card, 165px), centred, rounded and shadowed',
    art.settled &&
      art.coverDisplay !== 'none' &&
      art.coverBox.width > 0 &&
      art.coverSquare &&
      art.widthOk &&
      art.centreDx <= 4 &&
      art.centreDy <= 4 &&
      art.radiusOk &&
      art.shadowOk,
    art
  );
  check(
    'with artwork the logo hides while the canvas, badge, track chip and Reactive control stay',
    art.hasArtClass &&
      art.logoDisplay === 'none' &&
      art.badgeText.indexOf('Live preview') >= 0 &&
      art.chipText.indexOf('Probe Cover Track') >= 0 &&
      art.canvasPresent &&
      art.badgePresent &&
      art.trackPresent &&
      art.reactiveToggle &&
      art.frameCount === 1 &&
      art.canvasCount === 1 &&
      art.fullBackdropLeak === 0,
    art
  );

  // 3. Failed artwork returns to the centred logo and accent fallback.
  state.player.current = makeTrack(
    'bgprintfail',
    'Probe Broken Art',
    'https://example.test/art/failart.png'
  );
  emit('player:track');
  const failedSettled = await waitFor(() => {
    if (frame.classList.contains('has-art')) return false;
    if (frame.style.getPropertyValue('--kawarp-preview-art')) return false;
    if (coverEl.getAttribute('src')) return false;
    if (getComputedStyle(coverEl).display !== 'none') return false;
    return getComputedStyle(logoEl).display !== 'none';
  }, 7000, 40);
  await sleep(140);

  const failedFrameBox = rectOf(frame);
  const failedLogoBox = rectOf(logoEl);
  const failedBg = getComputedStyle(fallbackEl).backgroundImage;
  const failedArt = {
    failedSettled: failedSettled,
    hasArtClass: frame.classList.contains('has-art'),
    artVar: frame.style.getPropertyValue('--kawarp-preview-art'),
    coverDisplay: getComputedStyle(coverEl).display,
    coverSrc: coverEl.getAttribute('src') || '',
    logoDisplay: getComputedStyle(logoEl).display,
    logoAttr: logoEl.getAttribute('src') || '',
    logoBox: failedLogoBox,
    logoCentreDx: Math.abs(failedLogoBox.cx - failedFrameBox.cx),
    logoCentreDy: Math.abs(failedLogoBox.cy - failedFrameBox.cy),
    fallbackBg: failedBg,
    accentDefault: hasRgb(failedBg, 242, 196, 109),
    oldBrown: isOldBrown(failedBg),
  };
  results.failedArt = failedArt;

  check(
    'failed artwork clears the cover and returns to the centred Just Beat logo over the accent fallback',
    failedArt.failedSettled &&
      !failedArt.hasArtClass &&
      failedArt.artVar === '' &&
      failedArt.coverDisplay === 'none' &&
      failedArt.coverSrc === '' &&
      failedArt.logoDisplay !== 'none' &&
      failedArt.logoAttr === 'assets/icon.png' &&
      failedArt.logoBox.width > 0 &&
      failedArt.logoCentreDx <= 4 &&
      failedArt.logoCentreDy <= 4 &&
      failedArt.accentDefault &&
      !failedArt.oldBrown,
    failedArt
  );

  // 4. Live accent change without reload.
  const gradientBeforeAccent = gradientCalls.length;
  const util = await import('/js/util.js');
  util.applyAccent('#00c8ff', '0, 200, 255');
  const accentUpdated = await waitFor(() => {
    const bg = getComputedStyle(fallbackEl).backgroundImage;
    return bg !== failedBg && hasRgb(bg, 0, 200, 255);
  }, 3000, 30);
  let gradientUpdated = null;
  if (gradientBeforeAccent > 0) {
    gradientUpdated = await waitFor(
      () =>
        gradientCalls
          .slice(gradientBeforeAccent)
          .some((call) =>
            (Array.isArray(call.colors) ? call.colors : []).some((color) => hasRgb(color, 0, 200, 255))
          ),
      3000,
      30
    );
  }
  await sleep(100);
  const accentAfterBg = getComputedStyle(fallbackEl).backgroundImage;
  const accentRgb = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim();
  const accentLive = {
    accentUpdated: accentUpdated,
    beforeBg: failedBg,
    afterBg: accentAfterBg,
    accentRgb: accentRgb,
    hasNewAccent: hasRgb(accentAfterBg, 0, 200, 255),
    hasOldAccent: hasRgb(accentAfterBg, 242, 196, 109),
    oldBrown: isOldBrown(accentAfterBg),
    gradientCallsBefore: gradientBeforeAccent,
    gradientCallsAfter: gradientCalls.length,
    gradientUpdated: gradientUpdated,
    lastGradientColors:
      gradientCalls.length > 0 ? gradientCalls[gradientCalls.length - 1].colors : null,
  };
  results.accentLive = accentLive;

  check(
    'changing the accent live updates the fallback background without a reload',
    accentLive.accentUpdated &&
      accentLive.hasNewAccent &&
      !accentLive.hasOldAccent &&
      !accentLive.oldBrown &&
      accentLive.afterBg !== accentLive.beforeBg,
    accentLive
  );
  check(
    'changing the accent re-applies the Kawarp preview gradient when the live instance exists',
    accentLive.gradientCallsBefore === 0 || accentLive.gradientUpdated === true,
    accentLive
  );

  util.applyAccent('#f2c46d', '242, 196, 109');
  await sleep(100);

  return {
    results: results,
    failures: failures,
    pass: failures.length === 0,
    gradientCalls: gradientCalls.slice(0, 8),
  };
})()
`;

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

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  let booted = false;
  for (let i = 0; i < 80 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && s.state.route && s.state.route.name === 'home' && s.state.home && document.querySelector('#playlistNav')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api/cover*' },
      { urlPattern: '*api/image*' },
    ],
  });

  const report = await cdp.evaluate(PROBE_BODY);
  const failures = report.failures.slice();

  const cleanup = await killAndRemoveProfile();
  if (!cleanup.processExited) {
    failures.push({ name: 'Electron process tree exits before exit', detail: cleanup });
  }
  if (!cleanup.profileRemoved) {
    failures.push({ name: 'temp profile is removed before exit', detail: cleanup });
  }

  console.log(
    JSON.stringify(
      {
        pass: failures.length === 0,
        probe: 'fullbg-preview',
        failures: failures,
        results: report.results,
        gradientCalls: report.gradientCalls,
        cleanup: cleanup,
        coverStubbed: cdp.state.coverStubbed,
        coverFailed: cdp.state.coverFailed,
        consoleErrors: cdp.consoleErrors,
      },
      null,
      2
    )
  );
  if (failures.length) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(
      JSON.stringify({
        pass: false,
        probe: 'fullbg-preview',
        error: error.message,
      })
    );
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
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

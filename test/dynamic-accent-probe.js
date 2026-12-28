'use strict';

// Throwaway CDP probe for the dynamic album accent.
// Requires the dev app on --remote-debugging-port=9222 with a throwaway
// profile. Run from desktop-app/: node test/dynamic-accent-probe.js
//
// Checks that a blue-dominant cover resolves blue, a black-and-white cover
// resolves to the light neutral fallback, and a tiny colored patch does not
// override a neutral cover. Then plays tracks with colorful data-URL covers,
// lets the real accent sampler extract their colors, and checks that the theme:
//   - survives volume and mute changes;
//   - fades smoothly between album colors instead of snapping;
//   - restarts from the displayed intermediate color on a rapid track change;
//   - keeps custom accent changes and the no-artwork amber fallback correct;
//   - stays instant with animations disabled and settles exactly on target.
const WebSocket = require('ws');

const PORT = Number(process.env.JB_CDP_PORT || 9222);

async function waitForPage(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('renderer page target not found');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const consoleErrors = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message));
        else p.res(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        consoleErrors.push(d.exception?.description || d.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
      }
    });
    ws.on('open', () =>
      resolve({
        send(method, params = {}) {
          const n = ++id;
          return new Promise((res, rej) => {
            pending.set(n, { res, rej });
            ws.send(JSON.stringify({ id: n, method, params }));
          });
        },
        close() {
          ws.close();
        },
        consoleErrors,
      })
    );
    ws.on('error', reject);
  });
}

const CHECK = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const pl = await import('/js/player.js');
  const state = s.state;
  const $ = (sel) => document.querySelector(sel);
  const failures = [];
  const check = (name, ok, detail) => { if (!ok) failures.push({ name, detail }); };
  const DEFAULT_HEX = '#f2c46d';
  const DEFAULT_RGB = '242, 196, 109';
  const css = () => ({
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    rgb: getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim(),
    ink: getComputedStyle(document.documentElement).getPropertyValue('--accent-ink').trim(),
  });
  const cached = () => (state.currentAccent ? { ...state.currentAccent } : null);
  const snap = (label) => ({
    label,
    ...css(),
    cached: cached(),
    currentId: state.player.current ? state.player.current.id : null,
    muted: Boolean(state.player.muted),
    volume: Number(Number(state.player.volume).toFixed(3)),
  });
  const sameColor = (a, b) => a.accent === b.accent && a.rgb === b.rgb;
  const rgbParts = (rgb) => String(rgb || '').split(',').map((v) => Number(v.trim()));
  // True when every channel moved away from both endpoints without leaving
  // their span: the frame is a real interpolation step, not an endpoint.
  const between = (rgb, fromRgb, toRgb) => {
    const value = rgbParts(rgb);
    const from = rgbParts(fromRgb);
    const to = rgbParts(toRgb);
    if (value.length < 3 || from.length < 3 || to.length < 3) return false;
    let moved = false;
    for (let i = 0; i < 3; i += 1) {
      const low = Math.min(from[i], to[i]);
      const high = Math.max(from[i], to[i]);
      if (value[i] < low - 1 || value[i] > high + 1) return false;
      if (Math.abs(value[i] - from[i]) > 1 && Math.abs(value[i] - to[i]) > 1) moved = true;
    }
    return moved;
  };
  const waitFor = async (predicate, timeout = 6000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (predicate()) return true;
      await sleep(30);
    }
    return false;
  };
  const settle = (timeout = 4000) => waitFor(() => {
    const c = cached();
    const now = css();
    return Boolean(c) && now.accent === c.hex && now.rgb === c.rgb;
  }, timeout);
  const settleFlat = (hex, rgb, timeout = 4000) => waitFor(() => css().accent === hex && css().rgb === rgb, timeout);
  const sampleFrames = (durationMs) => new Promise((resolve) => {
    const frames = [];
    const started = performance.now();
    const loop = () => {
      const c = cached();
      const now = css();
      frames.push({
        t: Math.round(performance.now() - started),
        accent: now.accent,
        rgb: now.rgb,
        cachedTrackId: c ? c.trackId : null,
        cachedHex: c ? c.hex : null,
        cachedRgb: c ? c.rgb : null,
      });
      if (performance.now() - started < durationMs) requestAnimationFrame(loop);
      else resolve(frames);
    };
    requestAnimationFrame(loop);
  });

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 20000 && !state.ready) await sleep(100);
  while (Date.now() - bootStarted < 20000 && !$('#pbPlay')) await sleep(100);

  // Keep the audio element off the network.
  const proto = HTMLMediaElement.prototype;
  proto.load = function () {};
  proto.play = function () { return Promise.resolve(); };
  proto.pause = function () {};
  try {
    Object.defineProperty(proto, 'src', {
      configurable: true,
      get() { return this.__probeSrc || ''; },
      set(v) { this.__probeSrc = v; },
    });
  } catch {}

  // /api/settings and /api/library go to the real server so the volume/mute
  // saves actually PATCH and return. Track-specific calls are answered locally
  // so a fake id never reaches yt-dlp or YouTube.
  const realFetch = window.fetch.bind(window);
  const settingsPatches = [];
  const jsonResponse = (data) =>
    new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  window.fetch = async (url, options) => {
    const value = String(url || '');
    const method = String((options && options.method) || 'GET').toUpperCase();
    if (value.startsWith('/api/settings')) {
      if (method === 'PATCH') {
        let body = null;
        try { body = JSON.parse((options && options.body) || 'null'); } catch {}
        settingsPatches.push(body);
      }
      return realFetch(url, options);
    }
    if (value.startsWith('/api/lyrics')) return jsonResponse({ found: false, source: 'LRCLIB', synced: [], plain: '' });
    if (value.startsWith('/api/radio/')) return jsonResponse([]);
    if (value.startsWith('/api/cache/')) return jsonResponse({ queued: false });
    if (value.startsWith('/api/stream-status/')) return jsonResponse({ ok: true });
    if (value.startsWith('/api/history')) return jsonResponse({ ok: true });
    if (value.startsWith('/api/stats')) return jsonResponse({ ok: true });
    if (value.startsWith('/api/track/')) return jsonResponse(null);
    return realFetch(url, options);
  };

  const makeCanvas = (draw) => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    draw(canvas.getContext('2d'));
    return canvas.toDataURL('image/png');
  };

  const makeCover = (stops, patch) => makeCanvas((ctx) => {
    const grad = ctx.createLinearGradient(0, 0, 64, 64);
    grad.addColorStop(0, stops[0]);
    grad.addColorStop(1, stops[1]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
    if (patch) {
      ctx.fillStyle = patch;
      ctx.fillRect(44, 44, 20, 20);
    }
  });

  // A blue cover with a warm band, like the NO HANDS artwork: the blue must
  // win the hue vote instead of averaging into a muddy cream.
  const makeBlueDominantCover = () => makeCanvas((ctx) => {
    ctx.fillStyle = '#1e6bff';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#f2c46d';
    ctx.fillRect(0, 0, 64, 12);
    ctx.fillStyle = '#c98d63';
    ctx.fillRect(0, 12, 64, 10);
  });

  const makeMonochromeCover = () => makeCanvas((ctx) => {
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#f5f5f5';
    ctx.fillRect(0, 0, 64, 10);
    ctx.fillRect(0, 34, 64, 10);
    ctx.fillStyle = '#888';
    ctx.fillRect(10, 16, 20, 12);
  });

  const makeLowChromaCover = () => makeCanvas((ctx) => {
    ctx.fillStyle = '#e8e8e8';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 28, 64, 8);
    ctx.fillStyle = '#e11d48';
    ctx.fillRect(0, 0, 7, 7);
  });

  const hueOf = (hex) => {
    const parts = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(...parts);
    const min = Math.min(...parts);
    if (max === min) return 0;
    const delta = max - min;
    let hue;
    if (max === parts[0]) hue = (parts[1] - parts[2]) / delta + (parts[1] < parts[2] ? 6 : 0);
    else if (max === parts[1]) hue = (parts[2] - parts[0]) / delta + 2;
    else hue = (parts[0] - parts[1]) / delta + 4;
    return (hue * 60 + 360) % 360;
  };

  const makeTrack = (id, title, cover) => ({
    id,
    title,
    artist: 'Chromatic',
    artists: [{ name: 'Chromatic', id: '' }],
    album: { id: 'MPREb_accent', name: 'Spectrum' },
    duration: 200,
    thumb: cover,
    type: 'song',
    explicit: false,
  });

  await s.patchSettings({ accent: 'dynamic' });
  await sleep(150);

  // Extraction checks before playback: a blue-dominant cover must stay blue
  // despite warm pixels, and a black-and-white cover must become a light
  // neutral instead of amber or black.
  const util = await import('/js/util.js');
  const blueCover = makeBlueDominantCover();
  const blueSample = await util.accentFromImage(blueCover);
  const blueParts = blueSample ? rgbParts(blueSample.rgb) : [];
  const blueHue = blueSample ? hueOf(blueSample.hex) : -1;
  check(
    'blue-dominant cover yields a blue hue',
    Boolean(blueSample) && blueHue >= 195 && blueHue <= 255 && blueParts[2] > blueParts[0] && blueParts[2] >= blueParts[1],
    { blueSample, blueHue, blueParts }
  );
  check(
    'extracted accent returns matching hex and rgb',
    Boolean(blueSample) && '#' + blueParts.map((v) => v.toString(16).padStart(2, '0')).join('') === blueSample.hex,
    blueSample
  );
  const blueMax = blueParts.length === 3 ? Math.max(...blueParts) / 255 : 0;
  const blueMin = blueParts.length === 3 ? Math.min(...blueParts) / 255 : 0;
  const blueLightness = (blueMax + blueMin) / 2;
  const blueSaturation = blueMax === blueMin ? 0 : (blueMax - blueMin) / (1 - Math.abs(blueMax + blueMin - 1));
  check(
    'extracted accent stays inside the dark-UI saturation and lightness bands',
    Boolean(blueSample) && blueSaturation >= 0.54 && blueSaturation <= 0.86 && blueLightness >= 0.57 && blueLightness <= 0.76,
    { blueSaturation, blueLightness }
  );
  const monoCover = makeMonochromeCover();
  const monoSample = await util.accentFromImage(monoCover);
  const monoParts = monoSample ? rgbParts(monoSample.rgb) : [];
  const monoSpread = monoParts.length === 3 ? Math.max(...monoParts) - Math.min(...monoParts) : 999;
  check(
    'monochrome cover yields a light neutral accent',
    Boolean(monoSample) && monoSpread <= 3 && Math.min(...monoParts) >= 225 && monoSample.hex !== DEFAULT_HEX,
    { monoSample, monoParts, monoSpread }
  );
  const lowChromaCover = makeLowChromaCover();
  const lowChromaSample = await util.accentFromImage(lowChromaCover);
  check(
    'tiny color area on a neutral cover uses the neutral fallback',
    Boolean(lowChromaSample && monoSample) && lowChromaSample.hex === monoSample.hex && lowChromaSample.rgb === monoSample.rgb,
    { lowChromaSample, monoSample }
  );

  const track = makeTrack('accentprb01', 'Blue Dominant Cover', blueCover);
  pl.playTrack(track);
  const sampled = await settle(6000);
  await sleep(100);
  const initial = snap('initial');
  check('dynamic accent settles on the sampled cover color', sampled && initial.accent !== DEFAULT_HEX && initial.rgb !== DEFAULT_RGB, initial);
  check(
    'first track uses the blue-dominant cover accent',
    Boolean(blueSample) && initial.accent === blueSample.hex && initial.rgb === blueSample.rgb,
    { initial, blueSample, blueHue }
  );
  check(
    'sampled accent is cached for the current track',
    Boolean(initial.cached) && initial.cached.trackId === track.id && initial.cached.hex === initial.accent && initial.cached.rgb === initial.rgb,
    initial
  );
  const albumAccent = { accent: initial.accent, rgb: initial.rgb, ink: initial.ink };

  // Bottom player-bar volume slider.
  const barSlider = $('#pbVolume');
  check('bar volume slider exists', Boolean(barSlider), null);
  settingsPatches.length = 0;
  barSlider.value = '0.35';
  barSlider.dispatchEvent(new Event('input', { bubbles: true }));
  const afterBarInput = snap('bar-input');
  check('bar volume input keeps the album accent', sameColor(afterBarInput, albumAccent), { afterBarInput, albumAccent });
  barSlider.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(850);
  const afterBarSave = snap('bar-save');
  const barVolumePatch = settingsPatches.find((p) => p && Object.prototype.hasOwnProperty.call(p, 'volume'));
  check('bar volume change persists through PATCH /api/settings', Boolean(barVolumePatch), settingsPatches);
  check('bar volume save keeps the album accent', sameColor(afterBarSave, albumAccent), { afterBarSave, albumAccent, patches: settingsPatches });
  check(
    'bar volume save keeps the accent cache',
    Boolean(afterBarSave.cached) && afterBarSave.cached.hex === initial.cached.hex && afterBarSave.cached.trackId === track.id,
    afterBarSave
  );

  // Mute toggle in the bar.
  settingsPatches.length = 0;
  const muteBtn = $('#pbMute');
  muteBtn.click();
  await sleep(500);
  const afterMute = snap('mute');
  const mutePatch = settingsPatches.find((p) => p && Object.prototype.hasOwnProperty.call(p, 'muted'));
  check('muting persists through PATCH /api/settings', Boolean(mutePatch), settingsPatches);
  check('mute keeps the album accent', sameColor(afterMute, albumAccent), { afterMute, albumAccent, patches: settingsPatches });
  check('muted state toggled', afterMute.muted === true, afterMute);
  muteBtn.click();
  await sleep(450);
  const afterUnmute = snap('unmute');
  check('unmute keeps the album accent', sameColor(afterUnmute, albumAccent), { afterUnmute, albumAccent });

  // Full Player volume popover.
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(800);
  const fullToggle = $('#fullPlayer [data-action="full-volume-toggle"]');
  check('Full Player volume button exists', Boolean(fullToggle), null);
  settingsPatches.length = 0;
  fullToggle.click();
  await sleep(250);
  const fullSlider = $('#fullVolume');
  check(
    'Full Player volume popover opens',
    Boolean(fullSlider) && Boolean(fullSlider.closest('.full-volume')?.classList.contains('open')),
    Boolean(fullSlider)
  );
  fullSlider.value = '0.62';
  fullSlider.dispatchEvent(new Event('input', { bubbles: true }));
  const afterFullInput = snap('full-input');
  check('Full Player volume input keeps the album accent', sameColor(afterFullInput, albumAccent), { afterFullInput, albumAccent });
  fullSlider.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(850);
  const afterFullSave = snap('full-save');
  const fullVolumePatch = settingsPatches.find((p) => p && Object.prototype.hasOwnProperty.call(p, 'volume'));
  check('Full Player volume change persists through PATCH /api/settings', Boolean(fullVolumePatch), settingsPatches);
  check('Full Player volume save keeps the album accent', sameColor(afterFullSave, albumAccent), { afterFullSave, albumAccent, patches: settingsPatches });

  // Both sliders draw their fill from the accent CSS variables.
  const expectedRgb = 'rgb(' + initial.rgb.split(',').map((v) => v.trim()).join(', ') + ')';
  const barBg = getComputedStyle($('#pbVolume')).backgroundImage;
  const fullBg = getComputedStyle(fullSlider).backgroundImage;
  check('bar slider fill uses the album accent', barBg.includes(expectedRgb), { barBg, expectedRgb });
  check('Full Player slider fill uses the album accent', fullBg.includes(expectedRgb), { fullBg, expectedRgb });

  // Unrelated setting patches must never repaint the theme.
  await s.patchSettings({ songsOnly: false });
  await sleep(200);
  const afterOtherPatch = snap('other-patch');
  check('unrelated settings patch keeps the album accent', sameColor(afterOtherPatch, albumAccent), { afterOtherPatch, albumAccent });

  // A new track fades from the old album color to the new one. Volume and mute
  // land mid-transition and must neither reset nor restart it.
  const trackB = makeTrack('accentprb02', 'Green Cover', makeCover(['#16a34a', '#4ade80'], '#22c55e'));
  const framesPromise = sampleFrames(2200);
  pl.playTrack(trackB);
  const bMoving = await waitFor(() => {
    const c = cached();
    return Boolean(c) && c.trackId === trackB.id && css().accent !== c.hex;
  }, 3000);
  await sleep(120);
  const midVolumeBefore = snap('mid-transition-before-volume');
  const barSliderB = $('#pbVolume');
  barSliderB.value = '0.33';
  barSliderB.dispatchEvent(new Event('input', { bubbles: true }));
  barSliderB.dispatchEvent(new Event('change', { bubbles: true }));
  const muteB = $('#pbMute');
  muteB.click();
  await sleep(60);
  const midTransition = snap('mid-transition');
  const bFrames = await framesPromise;
  const bSettled = await settle();
  const bSnap = snap('track-b');
  const targetB = { accent: bSnap.cached.hex, rgb: bSnap.cached.rgb };
  const bTransition = bFrames.filter((f) => f.cachedTrackId === trackB.id);
  const firstB = bTransition[0];
  const arrivalB = bTransition.find((f) => f.accent === targetB.accent && f.rgb === targetB.rgb);
  const bElapsed = arrivalB && firstB ? arrivalB.t - firstB.t : -1;
  check('new track starts the accent fade from the displayed color', bMoving && Boolean(firstB) && firstB.accent !== targetB.accent, { bMoving, firstB, targetB });
  check('new track fades through intermediate colors', bTransition.some((f) => between(f.rgb, albumAccent.rgb, targetB.rgb)), bTransition.slice(0, 4));
  check('new track settles exactly on its album color', bSettled && sameColor(bSnap, targetB), { bSettled, bSnap, targetB });
  check('accent fade lasts about 650 ms', bElapsed >= 450 && bElapsed <= 1000, { bElapsed });
  check(
    'volume and mute during a fade keep it moving to the new target',
    midVolumeBefore.accent !== albumAccent.accent &&
      midVolumeBefore.accent !== targetB.accent &&
      midTransition.accent !== albumAccent.accent &&
      midTransition.accent !== targetB.accent,
    { midVolumeBefore, midTransition, targetB }
  );
  check(
    'volume and mute during a fade do not re-apply the old accent',
    midTransition.cached && midTransition.cached.trackId === trackB.id && sameColor(midTransition, targetB) === false,
    midTransition
  );

  // Rapid change: B -> C, then D 150 ms later. D must fade from whatever C
  // was showing, without snapping to B or to D.
  const trackC = makeTrack('accentprb03', 'Orange Cover', makeCover(['#ea580c', '#f97316'], '#fb923c'));
  const trackD = makeTrack('accentprb04', 'Violet Cover', makeCover(['#7c3aed', '#c026d3'], '#a855f7'));
  const rapidFramesPromise = sampleFrames(2800);
  pl.playTrack(trackC);
  const cMoving = await waitFor(() => {
    const c = cached();
    return Boolean(c) && c.trackId === trackC.id && css().accent !== c.hex;
  }, 3000);
  await sleep(150);
  pl.playTrack(trackD);
  const rapidFrames = await rapidFramesPromise;
  const rapidSettled = await settle();
  const afterRapid = snap('rapid');
  const targetD = { accent: afterRapid.cached.hex, rgb: afterRapid.cached.rgb };
  const dStart = rapidFrames.findIndex((f) => f.cachedTrackId === trackD.id);
  const firstD = dStart >= 0 ? rapidFrames[dStart] : null;
  const firstC = rapidFrames.find((f) => f.cachedTrackId === trackC.id);
  check('rapid test reaches the first transition', cMoving && Boolean(firstC), { cMoving, firstC });
  check('rapid track change does not snap to the newest color', Boolean(firstD) && firstD.accent !== targetD.accent, firstD);
  check('rapid track change does not jump back to the previous target', Boolean(firstD) && firstD.accent !== targetB.accent, { firstD, targetB });
  check(
    'rapid track change fades from the displayed intermediate color',
    Boolean(firstD) && rapidFrames.slice(dStart + 1).some((f) => between(f.rgb, firstD.rgb, targetD.rgb)),
    { firstD, targetD, frames: rapidFrames.slice(dStart, dStart + 4) }
  );
  check('rapid track change settles exactly on the newest color', rapidSettled && sameColor(afterRapid, targetD), { rapidSettled, afterRapid, targetD });
  check(
    'test covers sample distinct album colors',
    new Set([albumAccent.accent, targetB.accent, firstC && firstC.cachedHex, targetD.accent].filter(Boolean)).size === 4,
    { a: albumAccent.accent, b: targetB.accent, c: firstC && firstC.cachedHex, d: targetD.accent }
  );

  // Custom accent still wins while selected and applies instantly; returning
  // to dynamic restores the cached album color immediately.
  const customPending = s.patchSettings({ accent: 'custom', customAccent: '#e0218a' });
  const customImmediate = snap('custom-immediate');
  await customPending;
  await sleep(150);
  const custom = snap('custom');
  check('custom accent applies the chosen color', custom.accent === '#e0218a' && custom.rgb === '224, 33, 138', custom);
  check('custom accent applies instantly', customImmediate.accent === '#e0218a' && customImmediate.rgb === '224, 33, 138', customImmediate);
  const barSlider2 = $('#pbVolume');
  barSlider2.value = '0.5';
  barSlider2.dispatchEvent(new Event('input', { bubbles: true }));
  barSlider2.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(750);
  const afterCustomVolume = snap('custom-volume');
  check('volume change keeps the custom accent', afterCustomVolume.accent === '#e0218a' && afterCustomVolume.rgb === '224, 33, 138', afterCustomVolume);
  const backPending = s.patchSettings({ accent: 'dynamic' });
  const backImmediate = snap('back-dynamic-immediate');
  await backPending;
  await sleep(500);
  const backDynamic = snap('back-dynamic');
  check(
    'switching back to dynamic restores the cached album color instantly',
    backImmediate.accent === targetD.accent && backImmediate.rgb === targetD.rgb,
    { backImmediate, targetD }
  );
  check(
    'switching back to dynamic keeps the cached album accent',
    backDynamic.accent === targetD.accent && backDynamic.rgb === targetD.rgb,
    { backDynamic, targetD }
  );
  const barSlider3 = $('#pbVolume');
  barSlider3.value = '0.45';
  barSlider3.dispatchEvent(new Event('input', { bubbles: true }));
  barSlider3.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(750);
  const afterBackVolume = snap('back-dynamic-volume');
  check('volume change after restoring dynamic keeps the album accent', sameColor(afterBackVolume, targetD), { afterBackVolume, targetD });

  // A track with no artwork fades back to default amber.
  const noArt = {
    id: 'plaincover1',
    title: 'No Cover',
    artist: 'Blank',
    artists: [{ name: 'Blank', id: '' }],
    album: null,
    duration: 120,
    thumb: '',
    type: 'song',
    explicit: false,
  };
  const noArtFramesPromise = sampleFrames(1800);
  pl.playTrack(noArt);
  const noArtFrames = await noArtFramesPromise;
  const noArtSettled = await settleFlat(DEFAULT_HEX, DEFAULT_RGB, 6000);
  await sleep(100);
  const noArtwork = snap('no-artwork');
  check('no artwork clears the cached accent', noArtwork.cached === null, noArtwork);
  check('no artwork falls back to the default accent', noArtSettled && noArtwork.accent === DEFAULT_HEX && noArtwork.rgb === DEFAULT_RGB, { noArtSettled, noArtwork });
  check(
    'no artwork fades back to amber through intermediate colors',
    noArtFrames.some((f) => f.accent !== DEFAULT_HEX && between(f.rgb, targetD.rgb, DEFAULT_RGB)),
    noArtFrames.slice(0, 4)
  );

  // With animations disabled the sampled color arrives in one step.
  await s.patchSettings({ animations: false });
  const noAnimationsClass = document.body.classList.contains('no-animations');
  const trackE = makeTrack('accentprb05', 'Magenta Cover', makeCover(['#db2777', '#f472b6'], '#ec4899'));
  const offFramesPromise = sampleFrames(1600);
  pl.playTrack(trackE);
  const offFrames = await offFramesPromise;
  const afterOff = snap('animations-off');
  const eFrames = offFrames.filter((f) => f.cachedTrackId === trackE.id);
  check('animations off adds the no-animations class', noAnimationsClass, document.body.className);
  check(
    'animations off applies the sampled color instantly',
    eFrames.length > 0 && eFrames.every((f) => f.accent === f.cachedHex && f.rgb === f.cachedRgb),
    eFrames.slice(0, 3)
  );
  check(
    'animations off settles on the sampled color',
    Boolean(afterOff.cached) && afterOff.cached.trackId === trackE.id && afterOff.accent === afterOff.cached.hex && afterOff.rgb === afterOff.cached.rgb,
    afterOff
  );

  await s.patchSettings({ animations: true });
  await sleep(150);
  const restored = snap('animations-restored');
  check('restoring animations keeps the current accent', sameColor(restored, afterOff), { restored, afterOff });

  return {
    failures,
    initial,
    albumAccent,
    afterBarInput,
    afterBarSave,
    afterMute,
    afterUnmute,
    afterFullInput,
    afterFullSave,
    afterOtherPatch,
    midVolumeBefore,
    midTransition,
    targetB,
    bElapsed,
    targetD,
    afterRapid,
    customImmediate,
    custom,
    afterCustomVolume,
    backImmediate,
    backDynamic,
    afterBackVolume,
    noArtwork,
    afterOff,
    restored,
    barBg,
    fullBg,
    settingsPatches,
  };
})()`;

(async () => {
  const target = await waitForPage();
  const client = await connect(target.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Page.bringToFront').catch(() => {});
  // Accent fades are rAF-driven and must keep running even when the OS
  // foreground is on another window while the probe runs.
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // Motion is controlled by Settings -> Animations only, but pin the OS
  // preference so the host's reduce-motion setting cannot confound the probe.
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 4500));

  const response = await client.send('Runtime.evaluate', {
    expression: CHECK,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  const result = response.result && response.result.value;
  const errors = client.consoleErrors.slice();
  if (response.exceptionDetails) errors.push(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  console.log(JSON.stringify({ result, errors }, null, 2));
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  client.close();
  if (!result || result.failures.length || errors.length) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

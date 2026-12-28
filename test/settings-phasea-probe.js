'use strict';

// Throwaway CDP probe for Settings Expansion Phase A:
// - PATCH /api/settings validation, clamping and persistence for the 15 keys
// - Full Player Background controls + live Kawarp preview lifecycle
// - Lyrics auto-follow and typography (preview + sidebar + Full Player)
// - Sleep Timer defaults in Settings -> Playback and the sleep modal
// - Layout/overflow at 1440x900 and 1100x720, zero console errors
//
// Run the dev app on --remote-debugging-port=9222 with a throwaway profile,
// then from desktop-app/: node test/settings-phasea-probe.js
// Optional: JB_CDP_PORT, PROBE_W / PROBE_H pin the first viewport.
const WebSocket = require('ws');

const PORT = Number(process.env.JB_CDP_PORT || 9222);

async function waitForPage(timeoutMs = 40000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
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
    const errors = [];
    ws.on('open', () =>
      resolve({
        errors,
        send(method, params) {
          id += 1;
          const current = id;
          return new Promise((res, rej) => {
            pending.set(current, { res, rej });
            ws.send(JSON.stringify({ id: current, method, params }));
          });
        },
        close() {
          ws.close();
        },
      })
    );
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
        return;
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

const DEFAULTS = {
  kawarpReactive: true,
  kawarpAnimationSpeed: 1,
  kawarpBlurPasses: 8,
  kawarpWarpIntensity: 0.65,
  kawarpAudioReactivity: 0.6,
  kawarpSaturation: 1.5,
  lyricsAutoFollow: true,
  lyricsFontSize: 'medium',
  lyricsFontSizeCustom: null,
  lyricsLineSpacing: 'normal',
  lyricsLineSpacingCustom: null,
  sleepDefaultFadeSeconds: 10,
  sleepDefaultAction: 'pause',
  sleepDefaultWaitTrackEnd: true,
  sleepDefaultCountSkipped: true,
};

const BASELINE_RESET = `
(async () => {
  const res = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(${JSON.stringify({ ...DEFAULTS, animations: true, accent: 'dynamic' })}),
  });
  return { status: res.status, saved: (await res.json()).kawarpAnimationSpeed };
})()
`;

const API_MATRIX = String.raw`
(async () => {
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const DEFAULTS = ${JSON.stringify(DEFAULTS)};
  const patch = async (body) => {
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const serverSettings = async () => (await (await fetch('/api/library')).json()).settings;
  const pick = (settings, keys) => {
    const out = {};
    keys.forEach((key) => (out[key] = settings[key]));
    return out;
  };

  // --- invalid values fall back to defaults ---
  const invalid = await patch({
    kawarpReactive: null,
    kawarpAnimationSpeed: 'abc',
    kawarpBlurPasses: null,
    kawarpWarpIntensity: {},
    kawarpAudioReactivity: undefined,
    kawarpSaturation: [],
    lyricsAutoFollow: '',
    lyricsFontSize: 'huge',
    lyricsFontSizeCustom: 'abc',
    lyricsLineSpacing: 'wide',
    lyricsLineSpacingCustom: 'abc',
    sleepDefaultFadeSeconds: null,
    sleepDefaultAction: 'explode',
    sleepDefaultWaitTrackEnd: null,
    sleepDefaultCountSkipped: 'yes',
  });
  results.invalid = { status: invalid.status, values: pick(invalid.data, Object.keys(DEFAULTS)) };
  check('invalid PATCH returns 200', invalid.status === 200, invalid.status);
  Object.entries(DEFAULTS).forEach(([key, expected]) => {
    check('invalid ' + key + ' falls back to default', invalid.data[key] === expected, invalid.data[key]);
  });

  // --- clamping and rounding ---
  const clampedHigh = await patch({
    kawarpAnimationSpeed: 9,
    kawarpBlurPasses: 99.6,
    kawarpWarpIntensity: 5,
    kawarpAudioReactivity: 2,
    kawarpSaturation: 4,
    lyricsFontSizeCustom: 100,
    lyricsLineSpacingCustom: 3,
    sleepDefaultFadeSeconds: 99,
  });
  results.clampedHigh = pick(clampedHigh.data, [
    'kawarpAnimationSpeed',
    'kawarpBlurPasses',
    'kawarpWarpIntensity',
    'kawarpAudioReactivity',
    'kawarpSaturation',
    'lyricsFontSizeCustom',
    'lyricsLineSpacingCustom',
    'sleepDefaultFadeSeconds',
  ]);
  check('speed clamps to 2', clampedHigh.data.kawarpAnimationSpeed === 2, results.clampedHigh);
  check('blur passes round and clamp to 14', clampedHigh.data.kawarpBlurPasses === 14, results.clampedHigh);
  check('warp clamps to 1.2', clampedHigh.data.kawarpWarpIntensity === 1.2, results.clampedHigh);
  check('audio reactivity clamps to 1', clampedHigh.data.kawarpAudioReactivity === 1, results.clampedHigh);
  check('saturation clamps to 2', clampedHigh.data.kawarpSaturation === 2, results.clampedHigh);
  check('custom font clamps to 28', clampedHigh.data.lyricsFontSizeCustom === 28, results.clampedHigh);
  check('custom spacing clamps to 2.2', clampedHigh.data.lyricsLineSpacingCustom === 2.2, results.clampedHigh);
  check('sleep fade clamps to 20', clampedHigh.data.sleepDefaultFadeSeconds === 20, results.clampedHigh);

  const clampedLow = await patch({
    kawarpAnimationSpeed: 0.01,
    kawarpBlurPasses: 1,
    kawarpWarpIntensity: -2,
    kawarpAudioReactivity: -1,
    kawarpSaturation: 0.5,
    lyricsFontSizeCustom: 1,
    lyricsLineSpacingCustom: 0,
    sleepDefaultFadeSeconds: 1,
  });
  results.clampedLow = pick(clampedLow.data, [
    'kawarpAnimationSpeed',
    'kawarpBlurPasses',
    'kawarpWarpIntensity',
    'kawarpAudioReactivity',
    'kawarpSaturation',
    'lyricsFontSizeCustom',
    'lyricsLineSpacingCustom',
    'sleepDefaultFadeSeconds',
  ]);
  check('speed clamps to 0.2', clampedLow.data.kawarpAnimationSpeed === 0.2, results.clampedLow);
  check('blur passes clamp to 4', clampedLow.data.kawarpBlurPasses === 4, results.clampedLow);
  check('warp clamps to 0', clampedLow.data.kawarpWarpIntensity === 0, results.clampedLow);
  check('audio reactivity clamps to 0', clampedLow.data.kawarpAudioReactivity === 0, results.clampedLow);
  check('saturation clamps to 1', clampedLow.data.kawarpSaturation === 1, results.clampedLow);
  check('custom font clamps to 12', clampedLow.data.lyricsFontSizeCustom === 12, results.clampedLow);
  check('custom spacing clamps to 1', clampedLow.data.lyricsLineSpacingCustom === 1, results.clampedLow);
  check('sleep fade clamps to 5', clampedLow.data.sleepDefaultFadeSeconds === 5, results.clampedLow);

  const rounded = await patch({
    kawarpBlurPasses: 11.6,
    sleepDefaultFadeSeconds: 12.6,
    lyricsFontSizeCustom: 21.4,
    lyricsLineSpacingCustom: null,
  });
  results.rounded = pick(rounded.data, [
    'kawarpBlurPasses',
    'sleepDefaultFadeSeconds',
    'lyricsFontSizeCustom',
    'lyricsLineSpacingCustom',
  ]);
  check('integer blur rounds', rounded.data.kawarpBlurPasses === 12, results.rounded);
  check('integer fade rounds', rounded.data.sleepDefaultFadeSeconds === 13, results.rounded);
  check('custom font accepts a number', rounded.data.lyricsFontSizeCustom === 21.4, results.rounded);
  check('null custom spacing clears', rounded.data.lyricsLineSpacingCustom === null, results.rounded);

  // --- choices, boolean coercion, strings ---
  const choices = await patch({
    lyricsFontSize: ' LARGE ',
    lyricsLineSpacing: 'Relaxed',
    sleepDefaultAction: ' Shutdown ',
    kawarpReactive: 'false',
    lyricsAutoFollow: 0,
    sleepDefaultWaitTrackEnd: '0',
    sleepDefaultCountSkipped: 1,
  });
  results.choices = {
    lyricsFontSize: choices.data.lyricsFontSize,
    lyricsLineSpacing: choices.data.lyricsLineSpacing,
    sleepDefaultAction: choices.data.sleepDefaultAction,
    kawarpReactive: choices.data.kawarpReactive,
    lyricsAutoFollow: choices.data.lyricsAutoFollow,
    sleepDefaultWaitTrackEnd: choices.data.sleepDefaultWaitTrackEnd,
    sleepDefaultCountSkipped: choices.data.sleepDefaultCountSkipped,
  };
  check('choice trims and lowercases', choices.data.lyricsFontSize === 'large', results.choices);
  check('spacing choice normalizes case', choices.data.lyricsLineSpacing === 'relaxed', results.choices);
  check('sleep action choice normalizes', choices.data.sleepDefaultAction === 'shutdown', results.choices);
  check('boolean "false" is accepted', choices.data.kawarpReactive === false, results.choices);
  check('boolean 0 is accepted', choices.data.lyricsAutoFollow === false, results.choices);
  check('boolean "0" is accepted', choices.data.sleepDefaultWaitTrackEnd === false, results.choices);
  check('boolean 1 is accepted', choices.data.sleepDefaultCountSkipped === true, results.choices);

  const truthy = await patch({
    kawarpReactive: ' true ',
    lyricsAutoFollow: 1,
    sleepDefaultWaitTrackEnd: '1',
    sleepDefaultCountSkipped: 'true',
  });
  check(
    'string/number truthy booleans are accepted',
    truthy.data.kawarpReactive === true &&
      truthy.data.lyricsAutoFollow === true &&
      truthy.data.sleepDefaultWaitTrackEnd === true &&
      truthy.data.sleepDefaultCountSkipped === true,
    truthy.data
  );

  // --- persistence + reset ---
  const reset = await patch(DEFAULTS);
  const persisted = await serverSettings();
  results.persisted = pick(persisted, Object.keys(DEFAULTS));
  Object.entries(DEFAULTS).forEach(([key, expected]) => {
    check('persisted ' + key + ' equals default', persisted[key] === expected, persisted[key]);
  });
  check('reset PATCH returns 200', reset.status === 200, reset.status);
  return { results, failures, pass: failures.length === 0 };
})()
`;

const UI_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 15000 && (!state.ready || !$('#pbPlay'))) await sleep(120);
  await sleep(400);

  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const near = (a, b, eps = 0.03) => Math.abs(Number(a) - Number(b)) <= eps;
  const pick = (obj, keys) => {
    const out = {};
    keys.forEach((key) => (out[key] = obj[key]));
    return out;
  };
  const DEFAULTS = ${JSON.stringify(DEFAULTS)};
  const KEYS = Object.keys(DEFAULTS);
  const serverSettings = async () => (await (await fetch('/api/library')).json()).settings;
  const rangeEl = (key) => $('#view [data-action="settings-range"][data-key="' + key + '"]');
  const labelOf = (key) => $('#view [data-range-value="' + key + '"]')?.textContent || '';
  const setRange = (key, value) => {
    const el = rangeEl(key);
    if (!el) throw new Error('missing range ' + key);
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const click = (selector) => {
    const el = typeof selector === 'string' ? $(selector) : selector;
    if (!el) throw new Error('missing click target ' + selector);
    el.click();
  };
  const setSelect = (key, value) => {
    const el = $('#view select[data-action="select-setting"][data-key="' + key + '"]');
    if (!el) throw new Error('missing select ' + key);
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const toggleEl = (key) => $('#view .toggle[data-key="' + key + '"]');
  const rootVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const SETTINGS_TITLES = {
    appearance: 'Appearance',
    playback: 'Playback',
    lyrics: 'Lyrics',
    interface: 'Interface',
    equalizer: 'Equalizer',
    background: 'Full Player Background',
    sleep: 'Sleep timer defaults',
    storage: 'Downloads & storage',
    backup: 'Data & Backup',
    account: 'Account',
    about: 'About Just Beat',
    discord: 'Discord Rich Presence',
    stats: 'Listening stats',
  };
  // Settings is a folder index now: every control lives on its detail page.
  const openSettingsPage = async (page) => {
    const title = SETTINGS_TITLES[page];
    if (
      state.route.name === 'settings' &&
      state.route.params?.page === page &&
      $('#view .settings-detail') &&
      $('#settingsDetailTitle')?.textContent === title
    ) {
      await sleep(150);
      return;
    }
    const atRoot = state.route.name === 'settings' && Boolean($('#view .settings-index'));
    if (!atRoot) {
      if (state.route.name === 'settings' && $('#view .settings-detail')) {
        click('#view .settings-back-btn');
      } else {
        click('[data-action="nav-settings"]');
      }
      for (let i = 0; i < 100 && !(state.route.name === 'settings' && $('#view .settings-index')); i += 1) {
        await sleep(60);
      }
      await sleep(160);
    }
    const trigger =
      $('#view .settings-launch-card[data-action="settings-open"][data-page="' + page + '"]') ||
      $('#view [data-action="settings-open"][data-page="' + page + '"]');
    if (!trigger) throw new Error('missing settings trigger ' + page);
    trigger.click();
    for (
      let i = 0;
      i < 100 && !(state.route.name === 'settings' && $('#settingsDetailTitle')?.textContent === title);
      i += 1
    ) {
      await sleep(60);
    }
    await sleep(220);
  };

  try {
    // ---------- 1. baseline defaults ----------
    results.bootSettings = pick(state.settings, KEYS);
    Object.entries(DEFAULTS).forEach(([key, expected]) => {
      check('boot state ' + key + ' is default', state.settings[key] === expected, state.settings[key]);
    });
    const bootServer = await serverSettings();
    check('boot server animations is true', bootServer.animations === true, bootServer.animations);

    // ---------- 2. instrument Kawarp before the preview exists ----------
    const vendor = await import('/vendor/kawarp/index.js');
    const Kawarp = vendor.Kawarp || vendor.default;
    const calls = (window.__phaseACalls = { frames: 0, speed: [], warp: [], blur: [], sat: [] });
    const proto = Kawarp.prototype;
    const origRender = proto.render;
    proto.render = function phaseARender(...args) {
      calls.frames += 1;
      return origRender.apply(this, args);
    };
    const wrappedSetters = [];
    [
      ['animationSpeed', 'speed'],
      ['warpIntensity', 'warp'],
      ['blurPasses', 'blur'],
      ['saturation', 'sat'],
    ].forEach(([name, key]) => {
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc?.set) return;
      wrappedSetters.push(name);
      Object.defineProperty(proto, name, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(value) {
          calls[key].push(Number(value));
          return desc.set.call(this, value);
        },
      });
    });
    results.instrumented = wrappedSetters;
    check(
      'Kawarp setters instrumented',
      wrappedSetters.length === 4,
      wrappedSetters
    );
    const lastCall = (key) => {
      const list = calls[key];
      return list.length ? list[list.length - 1] : null;
    };

    // ---------- 3. open Settings ----------
    click('[data-action="nav-settings"]');
    for (let i = 0; i < 100 && !(state.route.name === 'settings' && $('#view .settings-index')); i += 1) {
      await sleep(100);
    }
    await sleep(200);
    check('Settings route is open', state.route.name === 'settings' && Boolean($('#view .settings-page')), state.route.name);

    const rootPages = $$('#view .settings-launch-card[data-page]').map((el) => el.dataset.page);
    results.subsections = rootPages;
    ['background', 'lyrics', 'sleep'].forEach((page) => {
      check('launch card "' + page + '" is present', rootPages.includes(page), rootPages);
    });
    for (const [page, action] of [
      ['background', 'reset-kawarp-settings'],
      ['lyrics', 'reset-lyrics-settings'],
      ['sleep', 'reset-sleep-defaults'],
    ]) {
      await openSettingsPage(page);
      check(
        action + ' reset button exists',
        $$('#view [data-action="' + action + '"]').length === 1,
        $$('#view [data-action="' + action + '"]').length
      );
    }
    await openSettingsPage('background');

    const previewFrame = $('#kawarpPreview');
    let canvas = $('#kawarpPreview canvas');
    const previewBox = previewFrame ? previewFrame.getBoundingClientRect() : null;
    results.preview = {
      frame: Boolean(previewFrame),
      canvas: Boolean(canvas),
      box: previewBox ? { w: Math.round(previewBox.width), h: Math.round(previewBox.height) } : null,
      badge: $('#kawarpPreview .kawarp-preview-badge')?.textContent.trim() || '',
    };
    check('preview canvas mounts in Settings', results.preview.frame && results.preview.canvas, results.preview);
    check(
      'preview is a tall card (about 360 px) and wider than 200 px',
      previewBox && previewBox.height >= 340 && previewBox.height <= 380 && previewBox.width > 200,
      results.preview.box
    );
    const readyStarted = Date.now();
    while (Date.now() - readyStarted < 8000 && !(canvas && canvas.classList.contains('is-ready'))) await sleep(120);
    await sleep(300);
    results.preview.ready = Boolean(canvas?.classList.contains('is-ready'));
    results.preview.frameClass = previewFrame?.className || '';
    results.preview.backing = canvas ? { w: canvas.width, h: canvas.height } : null;
    check('preview reaches is-ready', results.preview.ready, results.preview);
    check(
      'preview canvas has a backing store',
      canvas && canvas.width > 0 && canvas.height > 0,
      results.preview.backing
    );
    const framesStart = calls.frames;
    await sleep(420);
    results.preview.frames = { start: framesStart, end: calls.frames };
    check('preview renders frames while animated', calls.frames > framesStart, results.preview.frames);

    // ---------- 4. Kawarp live controls ----------
    setRange('kawarpAnimationSpeed', 1.8);
    await sleep(120);
    results.speedLive = {
      state: state.settings.kawarpAnimationSpeed,
      label: labelOf('kawarpAnimationSpeed'),
      fill: rangeEl('kawarpAnimationSpeed').style.getPropertyValue('--fill'),
      lastCall: lastCall('speed'),
    };
    check('speed slider updates state immediately', state.settings.kawarpAnimationSpeed === 1.8, results.speedLive);
    check('speed label formats 1.8×', results.speedLive.label === '1.8×', results.speedLive);
    check('speed fill matches value', results.speedLive.fill === '88.9%', results.speedLive);
    check('speed setter receives 1.8', near(results.speedLive.lastCall, 1.8), results.speedLive);
    await sleep(340);
    check('speed persists to server', near((await serverSettings()).kawarpAnimationSpeed, 1.8), await serverSettings());

    setRange('kawarpBlurPasses', 12);
    await sleep(140);
    results.blurLive = { label: labelOf('kawarpBlurPasses'), lastCall: lastCall('blur'), state: state.settings.kawarpBlurPasses };
    check('blur slider label is 12', results.blurLive.label === '12', results.blurLive);
    check('blur setter receives 12', near(results.blurLive.lastCall, 12), results.blurLive);
    await sleep(340);
    check('blur persists to server', (await serverSettings()).kawarpBlurPasses === 12, await serverSettings());

    setRange('kawarpSaturation', 1.9);
    await sleep(120);
    results.satLive = { label: labelOf('kawarpSaturation'), lastCall: lastCall('sat'), state: state.settings.kawarpSaturation };
    check('saturation label formats 1.9×', results.satLive.label === '1.9×', results.satLive);
    check('saturation setter receives 1.9', near(results.satLive.lastCall, 1.9), results.satLive);
    await sleep(340);
    check('saturation persists to server', near((await serverSettings()).kawarpSaturation, 1.9), await serverSettings());

    setRange('kawarpWarpIntensity', 0.9);
    await sleep(120);
    results.warpLive = { label: labelOf('kawarpWarpIntensity'), lastCall: lastCall('warp'), state: state.settings.kawarpWarpIntensity };
    check('warp label formats 0.9', results.warpLive.label === '0.9', results.warpLive);
    check('warp setter receives 0.9', near(results.warpLive.lastCall, 0.9), results.warpLive);
    await sleep(340);
    check('warp persists to server', near((await serverSettings()).kawarpWarpIntensity, 0.9), await serverSettings());

    setRange('kawarpAudioReactivity', 0.3);
    await sleep(120);
    results.audioLive = { label: labelOf('kawarpAudioReactivity'), state: state.settings.kawarpAudioReactivity };
    check('audio reactivity label formats 30%', results.audioLive.label === '30%', results.audioLive);
    await sleep(340);
    check('audio reactivity persists to server', near((await serverSettings()).kawarpAudioReactivity, 0.3), await serverSettings());

    // Preset click cancels the pending slider debounce for the same key.
    setRange('kawarpAnimationSpeed', 0.4);
    click('#view [data-action="kawarp-speed-preset"][data-value="1.5"]');
    await sleep(520);
    const fastPill = $('#view [data-action="kawarp-speed-preset"][data-value="1.5"]');
    const speedPills = $$('#view [data-action="kawarp-speed-preset"]').map((btn) => ({
      value: btn.dataset.value,
      active: btn.classList.contains('active'),
      pressed: btn.getAttribute('aria-pressed'),
    }));
    results.presetRace = {
      state: state.settings.kawarpAnimationSpeed,
      server: (await serverSettings()).kawarpAnimationSpeed,
      slider: rangeEl('kawarpAnimationSpeed').value,
      label: labelOf('kawarpAnimationSpeed'),
      pills: speedPills,
      lastCall: lastCall('speed'),
    };
    check('preset wins over pending slider debounce in state', state.settings.kawarpAnimationSpeed === 1.5, results.presetRace);
    check('preset wins over pending slider debounce on server', results.presetRace.server === 1.5, results.presetRace);
    check(
      'Fast pill is active and others are not',
      fastPill.classList.contains('active') &&
        fastPill.getAttribute('aria-pressed') === 'true' &&
        speedPills.filter((p) => p.active).length === 1,
      results.presetRace.pills
    );
    check(
      'slider and label follow the preset',
      rangeEl('kawarpAnimationSpeed').value === '1.5' && labelOf('kawarpAnimationSpeed') === '1.5×',
      results.presetRace
    );
    check('speed setter follows preset', near(results.presetRace.lastCall, 1.5), results.presetRace);
    await sleep(260);
    check('cancelled slider debounce never overwrites the preset', near((await serverSettings()).kawarpAnimationSpeed, 1.5), await serverSettings());

    // Reactive toggle off -> static preview, frames stop, persisted.
    click(toggleEl('kawarpReactive'));
    await sleep(380);
    results.reactiveOff = {
      state: state.settings.kawarpReactive,
      server: (await serverSettings()).kawarpReactive,
      toggleOn: toggleEl('kawarpReactive').classList.contains('on'),
      aria: toggleEl('kawarpReactive').getAttribute('aria-checked'),
      frameClass: $('#kawarpPreview').className,
      canvasClass: canvas.className,
    };
    check('reactive off updates state and server', results.reactiveOff.state === false && results.reactiveOff.server === false, results.reactiveOff);
    check('reactive toggle renders off', !results.reactiveOff.toggleOn && results.reactiveOff.aria === 'false', results.reactiveOff);
    check(
      'reactive off shows the static fallback',
      $('#kawarpPreview').classList.contains('is-static') &&
        canvas.classList.contains('is-static') &&
        !canvas.classList.contains('is-ready'),
      results.reactiveOff
    );
    await sleep(180);
    const lullA = calls.frames;
    await sleep(380);
    results.reactiveOff.frames = { lullA, lullB: calls.frames };
    check('reactive off stops preview frames', calls.frames === lullA, results.reactiveOff.frames);

    click(toggleEl('kawarpReactive'));
    const reactiveBack = Date.now();
    while (Date.now() - reactiveBack < 5000 && !canvas.classList.contains('is-ready')) await sleep(120);
    await sleep(250);
    results.reactiveOn = {
      state: state.settings.kawarpReactive,
      server: (await serverSettings()).kawarpReactive,
      canvasClass: canvas.className,
      frameClass: $('#kawarpPreview').className,
    };
    const onFramesA = calls.frames;
    await sleep(320);
    results.reactiveOn.frames = { a: onFramesA, b: calls.frames };
    check(
      'reactive on restores the animated preview',
      results.reactiveOn.state === true &&
        results.reactiveOn.server === true &&
        canvas.classList.contains('is-ready') &&
        !canvas.classList.contains('is-static') &&
        calls.frames > onFramesA,
      results.reactiveOn
    );

    // ---------- 5. animations off (re-renders Settings) ----------
    // The Animations toggle lives on Appearance; reopening the Background page
    // mounts the preview under body.no-animations and it must stay static.
    await openSettingsPage('appearance');
    click(toggleEl('animations'));
    await sleep(520);
    results.animationsOff = {
      state: state.settings.animations,
      server: (await serverSettings()).animations,
      bodyClass: document.body.classList.contains('no-animations'),
    };
    check('animations off adds body.no-animations and persists', results.animationsOff.state === false && results.animationsOff.server === false && results.animationsOff.bodyClass, results.animationsOff);
    await openSettingsPage('background');
    canvas = $('#kawarpPreview canvas');
    results.animationsOff.frameClass = $('#kawarpPreview')?.className || '';
    results.animationsOff.canvasClass = canvas?.className || '';
    check(
      'animations off keeps the preview static',
      $('#kawarpPreview')?.classList.contains('is-static') &&
        canvas &&
        canvas.classList.contains('is-static') &&
        !canvas.classList.contains('is-ready'),
      results.animationsOff
    );
    await sleep(220);
    const offA = calls.frames;
    await sleep(380);
    results.animationsOff.frames = { a: offA, b: calls.frames };
    check('animations off stops preview frames', calls.frames === offA, results.animationsOff.frames);

    // Controls stay usable under body.no-animations.
    setRange('kawarpBlurPasses', 7);
    await sleep(150);
    results.noAnimSlider = { label: labelOf('kawarpBlurPasses'), state: state.settings.kawarpBlurPasses };
    check('sliders still work with animations off', results.noAnimSlider.label === '7' && results.noAnimSlider.state === 7, results.noAnimSlider);
    await sleep(320);
    check('slider persists with animations off', (await serverSettings()).kawarpBlurPasses === 7, await serverSettings());
    setRange('kawarpBlurPasses', 8);
    await sleep(330);

    await openSettingsPage('appearance');
    click(toggleEl('animations'));
    await sleep(250);
    await openSettingsPage('background');
    canvas = $('#kawarpPreview canvas');
    const animBack = Date.now();
    while (Date.now() - animBack < 8000 && !(canvas && canvas.classList.contains('is-ready'))) {
      await sleep(120);
      canvas = $('#kawarpPreview canvas');
    }
    await sleep(300);
    results.animationsBack = {
      state: state.settings.animations,
      server: (await serverSettings()).animations,
      bodyClass: document.body.classList.contains('no-animations'),
      frameClass: $('#kawarpPreview')?.className || '',
      canvasClass: canvas?.className || '',
    };
    const backA = calls.frames;
    await sleep(350);
    results.animationsBack.frames = { a: backA, b: calls.frames };
    check(
      'animations on re-creates a ready, animating preview',
      results.animationsBack.state === true &&
        results.animationsBack.server === true &&
        !results.animationsBack.bodyClass &&
        canvas?.classList.contains('is-ready') &&
        !$('#kawarpPreview')?.classList.contains('is-static') &&
        calls.frames > backA,
      results.animationsBack
    );

    // ---------- 6. Reset Kawarp to defaults ----------
    click('#view [data-action="reset-kawarp-settings"]');
    await sleep(520);
    const kawarpKeys = ['kawarpReactive', 'kawarpAnimationSpeed', 'kawarpBlurPasses', 'kawarpWarpIntensity', 'kawarpAudioReactivity', 'kawarpSaturation'];
    const kawarpServer = await serverSettings();
    results.kawarpReset = {
      state: pick(state.settings, kawarpKeys),
      server: pick(kawarpServer, kawarpKeys),
      sliders: {
        speed: rangeEl('kawarpAnimationSpeed').value,
        blur: rangeEl('kawarpBlurPasses').value,
        warp: rangeEl('kawarpWarpIntensity').value,
        audio: rangeEl('kawarpAudioReactivity').value,
        saturation: rangeEl('kawarpSaturation').value,
      },
      labels: {
        speed: labelOf('kawarpAnimationSpeed'),
        blur: labelOf('kawarpBlurPasses'),
        warp: labelOf('kawarpWarpIntensity'),
        audio: labelOf('kawarpAudioReactivity'),
        saturation: labelOf('kawarpSaturation'),
      },
      normalActive: $('#view [data-action="kawarp-speed-preset"][data-value="1"]').classList.contains('active'),
      speedFill: rangeEl('kawarpAnimationSpeed').style.getPropertyValue('--fill'),
    };
    kawarpKeys.forEach((key) => {
      check('reset restores ' + key + ' in state', state.settings[key] === DEFAULTS[key], results.kawarpReset.state);
      check('reset restores ' + key + ' on server', kawarpServer[key] === DEFAULTS[key], results.kawarpReset.server);
    });
    check(
      'reset refreshes Kawarp sliders and labels',
      results.kawarpReset.sliders.speed === '1' &&
        results.kawarpReset.sliders.blur === '8' &&
        results.kawarpReset.sliders.warp === '0.65' &&
        results.kawarpReset.sliders.audio === '0.6' &&
        results.kawarpReset.sliders.saturation === '1.5' &&
        results.kawarpReset.labels.speed === '1×' &&
        results.kawarpReset.labels.blur === '8' &&
        results.kawarpReset.labels.warp === '0.65' &&
        results.kawarpReset.labels.audio === '60%' &&
        results.kawarpReset.labels.saturation === '1.5×' &&
        results.kawarpReset.normalActive &&
        results.kawarpReset.speedFill === '44.4%',
      results.kawarpReset
    );

    // ---------- 7. Hidden window pauses the preview ----------
    const visA = calls.frames;
    await sleep(320);
    const visB = calls.frames;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    await sleep(220);
    const hidA = calls.frames;
    await sleep(380);
    const hidB = calls.frames;
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    await sleep(700);
    const visC = calls.frames;
    results.visibility = {
      visibleBefore: visB > visA,
      hiddenFrames: { a: hidA, b: hidB },
      hiddenRestored: document.hidden,
      resumed: visC > hidB,
      canvasClass: canvas.className,
    };
    check(
      'preview pauses while the window is hidden and resumes when visible',
      visB > visA && hidB === hidA && results.visibility.hiddenRestored === false && visC > hidB && canvas.classList.contains('is-ready'),
      results.visibility
    );

    // ---------- 8. Lyrics typography and preview ----------
    await openSettingsPage('lyrics');
    results.lyricVarsBoot = {
      base: rootVar('--lyric-base'),
      full: rootVar('--lyric-full'),
      spacing: rootVar('--lyric-spacing'),
    };
    check(
      'lyrics CSS variables start on the medium/normal preset',
      results.lyricVarsBoot.base === '17px' &&
        results.lyricVarsBoot.full === '26px' &&
        results.lyricVarsBoot.spacing === '1.35',
      results.lyricVarsBoot
    );
    const previewLine = () => $('#view .lyrics-preview-line');
    const previewMetrics = () => {
      const style = getComputedStyle(previewLine());
      return { fontSize: style.fontSize, lineHeight: style.lineHeight };
    };
    results.lyricPreviewBoot = previewMetrics();
    check('lyrics preview line uses the base size', results.lyricPreviewBoot.fontSize === '17px', results.lyricPreviewBoot);

    click('#view [data-action="lyrics-font-preset"][data-value="large"]');
    await sleep(420);
    results.fontLarge = {
      state: state.settings.lyricsFontSize,
      custom: state.settings.lyricsFontSizeCustom,
      server: (await serverSettings()).lyricsFontSize,
      base: rootVar('--lyric-base'),
      full: rootVar('--lyric-full'),
      active: $$('#view [data-action="lyrics-font-preset"]').map((b) => [b.dataset.value, b.classList.contains('active')]),
      slider: rangeEl('lyricsFontSizeCustom').value,
      label: labelOf('lyricsFontSizeCustom'),
      preview: previewMetrics(),
    };
    check(
      'Large preset sets 20/30 px and clears custom',
      results.fontLarge.state === 'large' &&
        results.fontLarge.custom === null &&
        results.fontLarge.server === 'large' &&
        results.fontLarge.base === '20px' &&
        results.fontLarge.full === '30px' &&
        results.fontLarge.active.filter((p) => p[1]).length === 1 &&
        results.fontLarge.active.find((p) => p[0] === 'large')[1] &&
        results.fontLarge.slider === '20' &&
        results.fontLarge.label === '20 px' &&
        results.fontLarge.preview.fontSize === '20px',
      results.fontLarge
    );

    setRange('lyricsFontSizeCustom', 28);
    await sleep(360);
    results.fontCustom = {
      custom: state.settings.lyricsFontSizeCustom,
      serverCustom: (await serverSettings()).lyricsFontSizeCustom,
      base: rootVar('--lyric-base'),
      full: rootVar('--lyric-full'),
      active: $$('#view [data-action="lyrics-font-preset"]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.value),
      slider: rangeEl('lyricsFontSizeCustom').value,
      label: labelOf('lyricsFontSizeCustom'),
      preview: previewMetrics(),
    };
    check(
      'custom font 28 sets 28/42 px and clears preset pills',
      results.fontCustom.custom === 28 &&
        results.fontCustom.serverCustom === 28 &&
        results.fontCustom.base === '28px' &&
        results.fontCustom.full === '42px' &&
        results.fontCustom.active.length === 0 &&
        results.fontCustom.slider === '28' &&
        results.fontCustom.label === '28 px' &&
        results.fontCustom.preview.fontSize === '28px',
      results.fontCustom
    );

    click('#view [data-action="lyrics-font-preset"][data-value="small"]');
    await sleep(420);
    results.fontSmall = {
      state: state.settings.lyricsFontSize,
      custom: state.settings.lyricsFontSizeCustom,
      serverCustom: (await serverSettings()).lyricsFontSizeCustom,
      base: rootVar('--lyric-base'),
      full: rootVar('--lyric-full'),
      slider: rangeEl('lyricsFontSizeCustom').value,
      label: labelOf('lyricsFontSizeCustom'),
      smallActive: $('#view [data-action="lyrics-font-preset"][data-value="small"]').classList.contains('active'),
    };
    check(
      'Small preset restores 15/22 px and clears custom',
      results.fontSmall.state === 'small' &&
        results.fontSmall.custom === null &&
        results.fontSmall.serverCustom === null &&
        results.fontSmall.base === '15px' &&
        results.fontSmall.full === '22px' &&
        results.fontSmall.slider === '15' &&
        results.fontSmall.label === '15 px' &&
        results.fontSmall.smallActive,
      results.fontSmall
    );

    click('#view [data-action="lyrics-spacing-preset"][data-value="relaxed"]');
    await sleep(420);
    results.spacingRelaxed = {
      state: state.settings.lyricsLineSpacing,
      custom: state.settings.lyricsLineSpacingCustom,
      server: (await serverSettings()).lyricsLineSpacing,
      spacing: rootVar('--lyric-spacing'),
      active: $$('#view [data-action="lyrics-spacing-preset"]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.value),
      slider: rangeEl('lyricsLineSpacingCustom').value,
      label: labelOf('lyricsLineSpacingCustom'),
      preview: previewMetrics(),
    };
    check(
      'Relaxed spacing sets 1.55 and updates the preview line-height',
      results.spacingRelaxed.state === 'relaxed' &&
        results.spacingRelaxed.custom === null &&
        results.spacingRelaxed.server === 'relaxed' &&
        results.spacingRelaxed.spacing === '1.55' &&
        results.spacingRelaxed.active.length === 1 &&
        results.spacingRelaxed.active[0] === 'relaxed' &&
        results.spacingRelaxed.slider === '1.55' &&
        results.spacingRelaxed.label === '1.55×' &&
        near(parseFloat(results.spacingRelaxed.preview.lineHeight), 15 * 1.55, 0.1),
      results.spacingRelaxed
    );

    setRange('lyricsLineSpacingCustom', 2);
    await sleep(360);
    results.spacingCustom = {
      custom: state.settings.lyricsLineSpacingCustom,
      serverCustom: (await serverSettings()).lyricsLineSpacingCustom,
      spacing: rootVar('--lyric-spacing'),
      active: $$('#view [data-action="lyrics-spacing-preset"]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.value),
      slider: rangeEl('lyricsLineSpacingCustom').value,
      label: labelOf('lyricsLineSpacingCustom'),
      preview: previewMetrics(),
    };
    check(
      'custom spacing 2 clears spacing pills and sets line-height 2',
      results.spacingCustom.custom === 2 &&
        results.spacingCustom.serverCustom === 2 &&
        results.spacingCustom.spacing === '2' &&
        results.spacingCustom.active.length === 0 &&
        results.spacingCustom.slider === '2' &&
        results.spacingCustom.label === '2×' &&
        near(parseFloat(results.spacingCustom.preview.lineHeight), 30, 0.1),
      results.spacingCustom
    );

    click('#view [data-action="lyrics-spacing-preset"][data-value="normal"]');
    await sleep(420);
    results.spacingNormal = {
      state: state.settings.lyricsLineSpacing,
      custom: state.settings.lyricsLineSpacingCustom,
      spacing: rootVar('--lyric-spacing'),
      slider: rangeEl('lyricsLineSpacingCustom').value,
      label: labelOf('lyricsLineSpacingCustom'),
      normalActive: $('#view [data-action="lyrics-spacing-preset"][data-value="normal"]').classList.contains('active'),
    };
    check(
      'Normal spacing restores 1.35 and clears custom',
      results.spacingNormal.state === 'normal' &&
        results.spacingNormal.custom === null &&
        results.spacingNormal.spacing === '1.35' &&
        results.spacingNormal.slider === '1.35' &&
        results.spacingNormal.label === '1.35×' &&
        results.spacingNormal.normalActive,
      results.spacingNormal
    );

    // ---------- 9. Typography on real surfaces + auto-follow off ----------
    const fakeQueue = ['trackAAAAA1', 'trackBBBBB2'].map((id, i) => ({
      id,
      title: 'Phase A Track ' + (i + 1),
      artist: 'Probe Artist',
      artists: [{ name: 'Probe Artist', id: '' }],
      album: { id: '', name: 'Probe Album' },
      duration: 180,
      thumb: '',
    }));
    const longLine = (n) => 'Line ' + n + ' running and running and running and running and running and running';
    const synced = Array.from({ length: 60 }, (_, i) => ({
      time: i * 3,
      text: i % 2 === 0 ? longLine(i + 1) : 'Short line ' + (i + 1),
    }));
    const fakeLyrics = { found: true, source: 'Probe', synced, plain: '' };
    state.player.queue = fakeQueue;
    state.player.index = 0;
    state.player.current = fakeQueue[0];
    state.player.detachedCurrent = false;
    state.player.playing = false;
    state.player.lyrics = fakeLyrics;
    state.player.lyricsLoading = false;
    state.player.panelOpen = true;
    state.player.panelTab = 'lyrics';
    state.player.fullOpen = true;
    state.player.fullTab = 'lyrics';
    state.player.time = 0;
    state.player.duration = 180;
    s.emit('player:track');
    s.emit('panel:update');
    s.emit('player:time', { time: 0, duration: 180, buffered: 0 });
    s.emit('fullplayer:update');
    await sleep(700);

    // Custom 26 px / 1.8 spacing.
    setRange('lyricsFontSizeCustom', 26);
    setRange('lyricsLineSpacingCustom', 1.8);
    await sleep(450);
    const lineMetrics = (selector) => {
      const line = $(selector);
      if (!line) return null;
      const style = getComputedStyle(line);
      return { fontSize: style.fontSize, lineHeight: style.lineHeight };
    };
    const fullScroller = () => $('#fullPlayer .lyrics-scroll');
    const panelScroller = () => $('#panelBody');
    results.surfaceTypography = {
      vars: { base: rootVar('--lyric-base'), full: rootVar('--lyric-full'), spacing: rootVar('--lyric-spacing') },
      sidebar: lineMetrics('#panelBody .lyric-line'),
      full: lineMetrics('#fullPlayer .lyrics-scroll .lyric-line'),
      panelLines: $$('#panelBody .lyric-line').length,
      fullLines: $$('#fullPlayer .lyrics-scroll .lyric-line').length,
      panelScrollable: Boolean(panelScroller() && panelScroller().scrollHeight > panelScroller().clientHeight),
      fullScrollable: Boolean(fullScroller() && fullScroller().scrollHeight > fullScroller().clientHeight),
    };
    check(
      'custom typography reaches sidebar and Full Player lyric lines',
      results.surfaceTypography.vars.base === '26px' &&
        results.surfaceTypography.vars.full === '39px' &&
        results.surfaceTypography.vars.spacing === '1.8' &&
        results.surfaceTypography.sidebar?.fontSize === '26px' &&
        near(parseFloat(results.surfaceTypography.sidebar?.lineHeight), 26 * 1.8, 0.3) &&
        results.surfaceTypography.full?.fontSize === '39px' &&
        near(parseFloat(results.surfaceTypography.full?.lineHeight), 39 * 1.8, 0.3) &&
        results.surfaceTypography.panelLines === 60 &&
        results.surfaceTypography.fullLines === 60,
      results.surfaceTypography
    );

    // Auto-follow off keeps highlighting but never moves the lists.
    click(toggleEl('lyricsAutoFollow'));
    await sleep(320);
    results.autoFollowOff = {
      state: state.settings.lyricsAutoFollow,
      server: (await serverSettings()).lyricsAutoFollow,
      toggleOn: toggleEl('lyricsAutoFollow').classList.contains('on'),
    };
    const beforeOff = {
      full: fullScroller().scrollTop,
      panel: panelScroller().scrollTop,
    };
    state.player.time = 30 * 3 + 0.4;
    s.emit('player:time', { time: state.player.time, duration: 180, buffered: 0 });
    await sleep(750);
    results.autoFollowOff.before = beforeOff;
    results.autoFollowOff.after = {
      full: fullScroller().scrollTop,
      panel: panelScroller().scrollTop,
      fullActive: Number($('#fullPlayer .lyrics-scroll .lyric-line.active')?.dataset.index ?? -1),
      panelActive: Number($('#panelBody .lyric-line.active')?.dataset.index ?? -1),
    };
    check(
      'auto-follow off persists and turns the toggle off',
      results.autoFollowOff.state === false && results.autoFollowOff.server === false && !results.autoFollowOff.toggleOn,
      results.autoFollowOff
    );
    check(
      'auto-follow off still highlights the active line in both surfaces',
      results.autoFollowOff.after.fullActive === 30 && results.autoFollowOff.after.panelActive === 30,
      results.autoFollowOff.after
    );
    check(
      'auto-follow off leaves both lyric scrollers untouched',
      Math.abs(results.autoFollowOff.after.full - beforeOff.full) <= 1 &&
        Math.abs(results.autoFollowOff.after.panel - beforeOff.panel) <= 1,
      results.autoFollowOff
    );

    // Turning it back on restores centering in place.
    click(toggleEl('lyricsAutoFollow'));
    await sleep(900);
    results.autoFollowOn = {
      state: state.settings.lyricsAutoFollow,
      server: (await serverSettings()).lyricsAutoFollow,
      full: fullScroller().scrollTop,
      panel: panelScroller().scrollTop,
      fullActive: Number($('#fullPlayer .lyrics-scroll .lyric-line.active')?.dataset.index ?? -1),
      fullClientHeight: fullScroller().clientHeight,
    };
    check(
      'auto-follow on restores centering on the active line',
      results.autoFollowOn.state === true &&
        results.autoFollowOn.server === true &&
        results.autoFollowOn.fullActive === 30 &&
        results.autoFollowOn.full > beforeOff.full + 20 &&
        results.autoFollowOn.panel > beforeOff.panel + 20,
      results.autoFollowOn
    );

    state.player.fullOpen = false;
    state.player.panelOpen = false;
    state.player.queue = [];
    state.player.index = -1;
    state.player.current = null;
    state.player.lyrics = null;
    state.player.time = 0;
    s.emit('fullplayer:update');
    s.emit('panel:update');
    await sleep(450);

    // ---------- 10. Reset Lyrics ----------
    click('#view [data-action="reset-lyrics-settings"]');
    await sleep(520);
    const lyricKeys = ['lyricsAutoFollow', 'lyricsFontSize', 'lyricsFontSizeCustom', 'lyricsLineSpacing', 'lyricsLineSpacingCustom'];
    const lyricServer = await serverSettings();
    results.lyricReset = {
      state: pick(state.settings, lyricKeys),
      server: pick(lyricServer, lyricKeys),
      vars: { base: rootVar('--lyric-base'), full: rootVar('--lyric-full'), spacing: rootVar('--lyric-spacing') },
      fontActive: $$('#view [data-action="lyrics-font-preset"]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.value),
      spacingActive: $$('#view [data-action="lyrics-spacing-preset"]').filter((b) => b.classList.contains('active')).map((b) => b.dataset.value),
      fontSlider: rangeEl('lyricsFontSizeCustom').value,
      fontLabel: labelOf('lyricsFontSizeCustom'),
      spacingSlider: rangeEl('lyricsLineSpacingCustom').value,
      spacingLabel: labelOf('lyricsLineSpacingCustom'),
      autoToggle: toggleEl('lyricsAutoFollow').classList.contains('on'),
      preview: previewMetrics(),
    };
    lyricKeys.forEach((key) => {
      check('lyrics reset restores ' + key + ' in state', state.settings[key] === DEFAULTS[key], results.lyricReset.state);
      check('lyrics reset restores ' + key + ' on server', lyricServer[key] === DEFAULTS[key], results.lyricReset.server);
    });
    check(
      'lyrics reset restores vars, pills, sliders and toggle',
      results.lyricReset.vars.base === '17px' &&
        results.lyricReset.vars.full === '26px' &&
        results.lyricReset.vars.spacing === '1.35' &&
        results.lyricReset.fontActive.length === 1 &&
        results.lyricReset.fontActive[0] === 'medium' &&
        results.lyricReset.spacingActive.length === 1 &&
        results.lyricReset.spacingActive[0] === 'normal' &&
        results.lyricReset.fontSlider === '17' &&
        results.lyricReset.fontLabel === '17 px' &&
        results.lyricReset.spacingSlider === '1.35' &&
        results.lyricReset.spacingLabel === '1.35×' &&
        results.lyricReset.autoToggle &&
        results.lyricReset.preview.fontSize === '17px',
      results.lyricReset
    );

    // ---------- 11. Sleep Timer defaults ----------
    await openSettingsPage('sleep');
    setRange('sleepDefaultFadeSeconds', 15);
    setSelect('sleepDefaultAction', 'shutdown');
    click(toggleEl('sleepDefaultWaitTrackEnd'));
    click(toggleEl('sleepDefaultCountSkipped'));
    await sleep(520);
    const sleepKeys = ['sleepDefaultFadeSeconds', 'sleepDefaultAction', 'sleepDefaultWaitTrackEnd', 'sleepDefaultCountSkipped'];
    const sleepServer = await serverSettings();
    results.sleepDefaults = {
      state: pick(state.settings, sleepKeys),
      server: pick(sleepServer, sleepKeys),
      slider: rangeEl('sleepDefaultFadeSeconds').value,
      label: labelOf('sleepDefaultFadeSeconds'),
      select: $('#view select[data-key="sleepDefaultAction"]').value,
      waitOn: toggleEl('sleepDefaultWaitTrackEnd').classList.contains('on'),
      countOn: toggleEl('sleepDefaultCountSkipped').classList.contains('on'),
    };
    check(
      'sleep settings persist through slider, select and toggles',
      results.sleepDefaults.state.sleepDefaultFadeSeconds === 15 &&
        results.sleepDefaults.state.sleepDefaultAction === 'shutdown' &&
        results.sleepDefaults.state.sleepDefaultWaitTrackEnd === false &&
        results.sleepDefaults.state.sleepDefaultCountSkipped === false &&
        results.sleepDefaults.server.sleepDefaultFadeSeconds === 15 &&
        results.sleepDefaults.server.sleepDefaultAction === 'shutdown' &&
        results.sleepDefaults.server.sleepDefaultWaitTrackEnd === false &&
        results.sleepDefaults.server.sleepDefaultCountSkipped === false &&
        results.sleepDefaults.slider === '15' &&
        results.sleepDefaults.label === '15 s' &&
        results.sleepDefaults.select === 'shutdown' &&
        !results.sleepDefaults.waitOn &&
        !results.sleepDefaults.countOn,
      results.sleepDefaults
    );

    // Fresh modal reads the defaults.
    click('#pbSleep');
    await sleep(450);
    const modal = () => $('#sleepTimerForm');
    const modalState = () => ({
      open: Boolean(modal()),
      fade: $('#sleepFadeSeconds')?.value,
      fadeOn: $('#sleepFade')?.checked,
      action: $('input[name="sleepAction"]:checked')?.value,
      wait: $('#sleepWait')?.checked,
      count: $('#sleepCount')?.checked,
      minutes: $('#sleepMinutes')?.value,
      startLabel: $('#sleepStartBtn .sleep-start-label')?.textContent,
      warningHidden: $('#sleepPowerWarning')?.classList.contains('hidden'),
    });
    results.modalInitial = modalState();
    check(
      'inactive sleep modal starts from the Settings defaults',
      results.modalInitial.open &&
        results.modalInitial.fade === '15' &&
        results.modalInitial.action === 'shutdown' &&
        results.modalInitial.wait === false &&
        results.modalInitial.count === false &&
        results.modalInitial.startLabel === 'Hold to start' &&
        results.modalInitial.warningHidden === false,
      results.modalInitial
    );

    // Modal edits must never persist settings.
    const originalFetch = window.fetch;
    let settingsPatchCount = 0;
    window.fetch = function phaseACount(input, init) {
      const url = typeof input === 'string' ? input : input?.url || '';
      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      if (url.includes('/api/settings') && method === 'PATCH') settingsPatchCount += 1;
      return originalFetch.apply(this, arguments);
    };
    const fadeInput = $('#sleepFadeSeconds');
    fadeInput.value = '9';
    fadeInput.dispatchEvent(new Event('input', { bubbles: true }));
    fadeInput.dispatchEvent(new Event('change', { bubbles: true }));
    const minutesInput = $('#sleepMinutes');
    minutesInput.value = '17';
    minutesInput.dispatchEvent(new Event('input', { bubbles: true }));
    const pauseRadio = $('input[name="sleepAction"][value="pause"]');
    pauseRadio.checked = true;
    pauseRadio.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(260);
    results.modalEdits = {
      patchCount: settingsPatchCount,
      fade: $('#sleepFadeSeconds').value,
      startLabel: $('#sleepStartBtn .sleep-start-label').textContent,
      warningHidden: $('#sleepPowerWarning').classList.contains('hidden'),
      settingsFade: state.settings.sleepDefaultFadeSeconds,
      settingsAction: state.settings.sleepDefaultAction,
    };
    check(
      'editing the sleep modal never patches settings',
      results.modalEdits.patchCount === 0 &&
        results.modalEdits.settingsFade === 15 &&
        results.modalEdits.settingsAction === 'shutdown' &&
        results.modalEdits.startLabel === 'Start' &&
        results.modalEdits.warningHidden === true,
      results.modalEdits
    );
    click('#modalRoot [data-modal="cancel"]');
    await sleep(450);
    check('sleep modal closes on Cancel', !modal(), Boolean(modal()));

    // Start a timer with its own configuration (Pause starts on click).
    click('#pbSleep');
    await sleep(450);
    results.modalReopen = modalState();
    check(
      'reopening an inactive modal still starts from defaults',
      results.modalReopen.fade === '15' && results.modalReopen.action === 'shutdown' && results.modalReopen.minutes === '30',
      results.modalReopen
    );
    const minutes2 = $('#sleepMinutes');
    minutes2.value = '12';
    minutes2.dispatchEvent(new Event('input', { bubbles: true }));
    minutes2.dispatchEvent(new Event('change', { bubbles: true }));
    const fade2 = $('#sleepFadeSeconds');
    fade2.value = '14';
    fade2.dispatchEvent(new Event('input', { bubbles: true }));
    fade2.dispatchEvent(new Event('change', { bubbles: true }));
    const wait2 = $('#sleepWait');
    wait2.checked = true;
    wait2.dispatchEvent(new Event('change', { bubbles: true }));
    const pause2 = $('input[name="sleepAction"][value="pause"]');
    pause2.checked = true;
    pause2.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(120);
    click('#sleepStartBtn');
    await sleep(420);
    const sleepTimer = await import('/js/sleep-timer.js');
    results.timerStarted = {
      modalOpen: Boolean(modal()),
      snapshot: sleepTimer.getSleepSnapshot(),
      config: sleepTimer.getSleepConfig(),
      settings: pick(state.settings, sleepKeys),
    };
    check(
      'starting a Pause timer uses the modal config without touching settings',
      !results.timerStarted.modalOpen &&
        results.timerStarted.snapshot.active === true &&
        results.timerStarted.config.mode === 'time' &&
        results.timerStarted.config.minutes === 12 &&
        results.timerStarted.config.action === 'pause' &&
        results.timerStarted.config.fadeOutSeconds === 14 &&
        results.timerStarted.config.waitForTrackEnd === true &&
        results.timerStarted.settings.sleepDefaultFadeSeconds === 15 &&
        results.timerStarted.settings.sleepDefaultAction === 'shutdown' &&
        results.timerStarted.settings.sleepDefaultWaitTrackEnd === false &&
        results.timerStarted.settings.sleepDefaultCountSkipped === false,
      results.timerStarted
    );

    // Change defaults while the timer runs; the active timer keeps its config.
    setRange('sleepDefaultFadeSeconds', 5);
    setSelect('sleepDefaultAction', 'sleep');
    click(toggleEl('sleepDefaultWaitTrackEnd'));
    await sleep(480);
    const changedServer = await serverSettings();
    results.defaultsWhileActive = {
      state: pick(state.settings, sleepKeys),
      server: pick(changedServer, sleepKeys),
      timerConfig: sleepTimer.getSleepConfig(),
    };
    check(
      'defaults update while a timer is active',
      state.settings.sleepDefaultFadeSeconds === 5 &&
        state.settings.sleepDefaultAction === 'sleep' &&
        state.settings.sleepDefaultWaitTrackEnd === true &&
        changedServer.sleepDefaultFadeSeconds === 5 &&
        changedServer.sleepDefaultAction === 'sleep' &&
        changedServer.sleepDefaultWaitTrackEnd === true &&
        results.defaultsWhileActive.timerConfig.fadeOutSeconds === 14 &&
        results.defaultsWhileActive.timerConfig.minutes === 12 &&
        results.defaultsWhileActive.timerConfig.action === 'pause',
      results.defaultsWhileActive
    );

    click('#pbSleep');
    await sleep(450);
    results.activeModal = modalState();
    results.activeModal.stopButton = Boolean($('#sleepTimerForm [data-modal="sleep-stop"]'));
    results.activeModal.banner = Boolean($('#sleepTimerForm .sleep-active'));
    check(
      'an active timer modal shows its own config, not the new defaults',
      results.activeModal.open &&
        results.activeModal.fade === '14' &&
        results.activeModal.action === 'pause' &&
        results.activeModal.wait === true &&
        results.activeModal.minutes === '12' &&
        results.activeModal.count === false &&
        results.activeModal.stopButton &&
        results.activeModal.banner,
      results.activeModal
    );
    click('#sleepTimerForm [data-modal="sleep-stop"]');
    await sleep(500);
    results.timerStopped = { snapshot: sleepTimer.getSleepSnapshot(), modalOpen: Boolean(modal()) };
    check('Stop cancels the timer and closes the modal', results.timerStopped.snapshot.active === false && !results.timerStopped.modalOpen, results.timerStopped);

    // Inactive modal now picks up the changed defaults.
    click('#pbSleep');
    await sleep(450);
    results.modalAfterDefaults = modalState();
    check(
      'a new inactive modal picks up changed defaults',
      results.modalAfterDefaults.fade === '5' &&
        results.modalAfterDefaults.action === 'sleep' &&
        results.modalAfterDefaults.wait === true &&
        results.modalAfterDefaults.count === false,
      results.modalAfterDefaults
    );
    click('#modalRoot [data-modal="cancel"]');
    await sleep(450);
    window.fetch = originalFetch;

    // ---------- 12. Reset Sleep defaults ----------
    click('#view [data-action="reset-sleep-defaults"]');
    await sleep(520);
    const sleepResetServer = await serverSettings();
    results.sleepReset = {
      state: pick(state.settings, sleepKeys),
      server: pick(sleepResetServer, sleepKeys),
      slider: rangeEl('sleepDefaultFadeSeconds').value,
      label: labelOf('sleepDefaultFadeSeconds'),
      select: $('#view select[data-key="sleepDefaultAction"]').value,
      waitOn: toggleEl('sleepDefaultWaitTrackEnd').classList.contains('on'),
      countOn: toggleEl('sleepDefaultCountSkipped').classList.contains('on'),
    };
    sleepKeys.forEach((key) => {
      check('sleep reset restores ' + key + ' in state', state.settings[key] === DEFAULTS[key], results.sleepReset.state);
      check('sleep reset restores ' + key + ' on server', sleepResetServer[key] === DEFAULTS[key], results.sleepReset.server);
    });
    check(
      'sleep reset refreshes slider, select and toggles',
      results.sleepReset.slider === '10' &&
        results.sleepReset.label === '10 s' &&
        results.sleepReset.select === 'pause' &&
        results.sleepReset.waitOn &&
        results.sleepReset.countOn,
      results.sleepReset
    );

    // Final screen: Settings at the top for the layout pass.
    const view = $('#view');
    if (view) view.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(200);
  } catch (error) {
    failures.push({ name: 'probe exception', detail: String(error?.stack || error) });
  }

  return { results, failures, pass: failures.length === 0 };
})()
`;

const LAYOUT_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const s = await import('/js/state.js');
  const state = s.state;
  const failures = [];
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const doc = document.documentElement;
  const goRoot = async () => {
    if (state.route.name === 'settings' && $('#view .settings-index')) return;
    if (state.route.name === 'settings' && $('#view .settings-detail')) {
      $('#view .settings-back-btn')?.click();
    } else {
      $('[data-action="nav-settings"]')?.click();
    }
    for (let i = 0; i < 80 && !(state.route.name === 'settings' && $('#view .settings-index')); i += 1) await sleep(60);
    await sleep(260);
  };
  const openPage = async (page) => {
    await goRoot();
    $('#view .settings-launch-card[data-page="' + page + '"]')?.click();
    for (let i = 0; i < 80 && !(state.route.name === 'settings' && state.route.params?.page === page); i += 1) await sleep(60);
    await sleep(360);
  };
  const boxesAt = (label) => {
    const view = $('#view');
    const boxes = {
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      bodyClientWidth: document.body.clientWidth,
      viewScrollWidth: view.scrollWidth,
      viewClientWidth: view.clientWidth,
      viewport: { w: vw, h: vh },
    };
    if (doc.scrollWidth > doc.clientWidth + 1) failures.push({ name: label + ': document overflows horizontally', detail: boxes });
    if (document.body.scrollWidth > document.body.clientWidth + 1) failures.push({ name: label + ': body overflows horizontally', detail: boxes });
    if (view.scrollWidth > view.clientWidth + 1) failures.push({ name: label + ': settings view overflows horizontally', detail: boxes });
    return boxes;
  };
  const scanSliders = (label) => $$('#view [data-action="settings-range"]').map((input) => {
    const r = rect(input);
    if (r.left < 0 || r.right > vw + 1 || r.width < 60) failures.push({ name: label + ': slider fits and is usable', detail: { key: input.dataset.key, rect: r } });
    return { key: input.dataset.key, rect: r };
  });
  await goRoot();
  const view = $('#view');
  if (view) view.scrollTo({ top: 0, behavior: 'instant' });
  await sleep(200);
  const rootBoxes = boxesAt('settings root');

  // Appearance: sliders, pills and reset button.
  await openPage('appearance');
  const appearanceBoxes = boxesAt('appearance');
  const controls = scanSliders('appearance');
  const pills = $$('#view .preset-pill').map((btn) => {
    const r = rect(btn);
    if (r.left < 0 || r.right > vw + 1 || r.width < 20) failures.push({ name: 'preset pill fits', detail: { text: btn.textContent, rect: r } });
    return { text: btn.textContent, active: btn.classList.contains('active') };
  });
  const appearanceReset = $$('#view .settings-reset').map((btn) => {
    const r = rect(btn);
    if (r.left < 0 || r.right > vw + 1) failures.push({ name: 'reset button fits', detail: { text: btn.textContent, rect: r } });
    return btn.textContent;
  });

  // Full Player Background: live preview and sliders.
  await openPage('background');
  const backgroundBoxes = boxesAt('background');
  const preview = $('#kawarpPreview');
  const previewRect = preview ? rect(preview) : null;
  if (!previewRect || previewRect.left < 0 || previewRect.right > vw || previewRect.width < 200) {
    failures.push({ name: 'preview fits the viewport', detail: previewRect });
  }
  const kawarpSliders = scanSliders('background');
  const backgroundReset = $$('#view .settings-reset').map((btn) => btn.textContent);

  // Lyrics: preview, sliders, pills and reset.
  await openPage('lyrics');
  const lyricsBoxes = boxesAt('lyrics');
  const lyricPreview = $('#view .lyrics-preview');
  const lyricRect = lyricPreview ? rect(lyricPreview) : null;
  if (!lyricRect || lyricRect.left < 0 || lyricRect.right > vw) {
    failures.push({ name: 'lyrics preview fits the viewport', detail: lyricRect });
  }
  const lyricSliders = scanSliders('lyrics');

  // Sleep timer defaults: select, sliders, toggles and reset.
  await openPage('sleep');
  const sleepBoxes = boxesAt('sleep');
  const saveSelects = $$('#view select[data-key^="sleepDefault"]').map((el) => {
    const r = rect(el);
    if (r.left < 0 || r.right > vw + 1) failures.push({ name: 'sleep select fits', detail: { key: el.dataset.key, rect: r } });
    return { key: el.dataset.key, value: el.value, rect: r };
  });
  const sleepSliders = scanSliders('sleep');
  const sleepReset = $$('#view .settings-reset').map((btn) => btn.textContent);

  return {
    viewport: { w: vw, h: vh },
    boxes: rootBoxes,
    appearance: { boxes: appearanceBoxes, sliders: controls.length, sliderRects: controls, pills, reset: appearanceReset },
    background: { boxes: backgroundBoxes, preview: previewRect, previewClass: preview?.className || '', sliders: kawarpSliders, reset: backgroundReset },
    lyrics: { boxes: lyricsBoxes, lyricPreview: lyricRect, sliders: lyricSliders },
    sleep: { boxes: sleepBoxes, saveSelects, sliders: sleepSliders, reset: sleepReset },
    subsections: [],
    sliders: controls.length,
    pills,
    resetButtons: appearanceReset,
    saveSelects,
    failures,
  };
})()
`;

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
  // rAF-driven previews and lyric scroll animation must keep running even when
  // the OS foreground is on another window while the probe runs.
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });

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

  // Reset the throwaway profile to shipped Phase A defaults, then reload.
  if (process.env.PROBE_W && process.env.PROBE_H) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: Number(process.env.PROBE_W),
      height: Number(process.env.PROBE_H),
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3400));
  await client.send('Page.bringToFront').catch(() => {});
  const baseline = await evaluate(BASELINE_RESET);
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3400));
  await client.send('Page.bringToFront').catch(() => {});
  // Ignore any stale console errors from before the reload.
  client.errors.length = 0;

  const api = await evaluate(API_MATRIX);
  const ui = await evaluate(UI_EXPRESSION);

  const layout = {};
  const viewports = [
    ['1440x900', 1440, 900],
    ['1100x720', 1100, 720],
  ];
  for (const [label, width, height] of viewports) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    layout[label] = await evaluate(LAYOUT_EXPRESSION);
  }
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});

  const failures = [
    ...api.failures.map((f) => ({ ...f, phase: 'api' })),
    ...ui.failures.map((f) => ({ ...f, phase: 'ui' })),
    ...Object.entries(layout).flatMap(([vp, data]) =>
      data.failures.map((f) => ({ ...f, phase: 'layout', viewport: vp }))
    ),
  ];
  if (client.errors.length) {
    failures.push({ phase: 'console', name: 'console errors', detail: client.errors });
  }

  const output = {
    baseline,
    api: api.results,
    ui: ui.results,
    layout,
    failures,
    pass: failures.length === 0,
    errors: client.errors,
  };
  console.log(JSON.stringify(output, null, 2));
  client.close();
  process.exit(output.pass ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

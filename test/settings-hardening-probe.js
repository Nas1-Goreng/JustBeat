'use strict';

// CDP probe for the settings/state hardening pass:
// A. Failed PATCH rollback + clickable error toast for range, concurrency,
//    EQ preset, custom accent and cache-limit select controls.
// B. A delayed PATCH followed by a preset: serialized queue, latest intent
//    wins in state, on disk and after a full reload.
// C. Backup import re-applies settings live (motion, sidebar, badges,
//    concurrency, cache limits, lyrics auto-follow re-centering) without a
//    reload.
// D. A focused slider survives delayed round-trips while dragging and while
//    using the keyboard.
// E. Sidebar presets and reset-interface invalidate older queued writes and
//    land only the final reset.
// F. Turning lyrics auto-follow off mid-centering stops the scroll immediately
//    and turning it back on re-centers.
// G. A Kawarp preview init failure recovers after Reactive off -> on without
//    rebuilding the Settings DOM.
// H. Settings layout regression at 1440x900 and 1100x720 with zero unexpected
//    console errors.
//
// Requirements:
// - Run the dev app with --remote-debugging-port=9222, a throwaway profile,
//   and JB_TEST_IMPORT_PATH pointing at a writable JSON fixture path (this
//   probe writes that fixture itself before scenario C).
// - From desktop-app/: node test/settings-hardening-probe.js
// Optional: JB_CDP_PORT pins the CDP port.

const fs = require('fs');
const WebSocket = require('ws');

const PORT = Number(process.env.JB_CDP_PORT || 9222);
const TOAST_MSG = "Couldn't save setting. Please try again.";
const sleepNode = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  motionSpeed: 1,
  downloadMaxConcurrent: 2,
  sidebarWidth: 'normal',
  showExplicitBadge: true,
  showTrackNumbers: true,
};

const BASELINE_PATCH = {
  ...DEFAULTS,
  animations: true,
  accent: 'dynamic',
  customAccent: '#f2c46d',
  imageCacheLimit: 200,
  songCacheLimit: 1024,
  eq: {
    enabled: false,
    preset: 'Flat',
    preamp: 0,
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
};

const BASELINE_RESET = `
(async () => {
  const res = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(${JSON.stringify(BASELINE_PATCH)}),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  const library = await (await fetch('/api/library')).json();
  return {
    status: res.status,
    saved: data ? {
      motionSpeed: data.motionSpeed,
      lyricsAutoFollow: data.lyricsAutoFollow,
      kawarpReactive: data.kawarpReactive,
      downloadMaxConcurrent: data.downloadMaxConcurrent,
      sidebarWidth: data.sidebarWidth,
      imageCacheLimit: data.imageCacheLimit,
      songCacheLimit: data.songCacheLimit,
    } : null,
    disk: {
      motionSpeed: library.settings.motionSpeed,
      lyricsAutoFollow: library.settings.lyricsAutoFollow,
      kawarpReactive: library.settings.kawarpReactive,
      downloadMaxConcurrent: library.settings.downloadMaxConcurrent,
      sidebarWidth: library.settings.sidebarWidth,
      showExplicitBadge: library.settings.showExplicitBadge,
      showTrackNumbers: library.settings.showTrackNumbers,
      imageCacheLimit: library.settings.imageCacheLimit,
      songCacheLimit: library.settings.songCacheLimit,
    },
  };
})()
`;

// Common in-page helpers. Scenario bodies avoid backtick templates so they can
// be embedded in String.raw safely.
function makeScript(body, prelude = '') {
  return String.raw`
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const s = await import('/js/state.js');
  const views = await import('/js/views.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 15000 && !(state.ready || $('#pbPlay'))) await sleep(120);
  await sleep(300);

  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const DEFAULTS = ${JSON.stringify(DEFAULTS)};
  const KEYS = Object.keys(DEFAULTS);
  const pick = (settings, keys = KEYS) => {
    const out = {};
    keys.forEach((key) => {
      out[key] = settings ? settings[key] : undefined;
    });
    return out;
  };
  const sameArray = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const allZero = (values) => Array.isArray(values) && values.every((v) => Number(v) === 0);
  const serverSettings = async () => (await (await fetch('/api/library')).json()).settings;
  const rootVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const rangeEl = (key) => $('#view [data-action="settings-range"][data-key="' + key + '"]');
  const labelOf = (key) => $('#view [data-range-value="' + key + '"]')?.textContent || '';
  const setRange = (key, value) => {
    const el = rangeEl(key);
    if (!el) throw new Error('missing range ' + key);
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el;
  };
  const click = (selector) => {
    const el = typeof selector === 'string' ? $(selector) : selector;
    if (!el) throw new Error('missing click target ' + selector);
    el.click();
    return el;
  };
  const toggleEl = (key) => $('#view .toggle[data-key="' + key + '"]');
  const activePills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.classList.contains('active'))
      .map((b) => b.dataset.value);
  const pressedPills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.dataset.value);
  const waitFor = async (fn, timeout = 5000, step = 30) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (fn()) return true;
      await sleep(step);
    }
    return false;
  };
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
      await waitFor(
        () => state.route.name === 'settings' && Boolean($('#view .settings-index')),
        5000,
        40
      );
      await sleep(160);
    }
    if (page === 'discord') {
      click('#view .settings-account-banner [data-action="settings-open"][data-page="account"]');
      await waitFor(() => $('#settingsDetailTitle')?.textContent === 'Account', 4000, 40);
      await sleep(180);
      click('#view [data-action="settings-open"][data-page="discord"]');
    } else {
      const trigger =
        $('#view .settings-launch-card[data-action="settings-open"][data-page="' + page + '"]') ||
        $('#view [data-action="settings-open"][data-page="' + page + '"]');
      if (!trigger) throw new Error('missing settings trigger ' + page);
      trigger.click();
    }
    await waitFor(
      () => Boolean($('#view .settings-detail')) && $('#settingsDetailTitle')?.textContent === title,
      5000,
      40
    );
    await sleep(220);
  };
  const TOAST_MSG = ${JSON.stringify(TOAST_MSG)};
  const clearToasts = () => {
    const root = $('#toastRoot');
    if (root) root.innerHTML = '';
  };
  const errorToasts = () =>
    $$('#toastRoot .toast.error.clickable').map((node) => ({
      message: $('.toast-message', node)?.textContent || '',
      role: node.getAttribute('role') || '',
      aria: node.getAttribute('aria-label') || '',
    }));
  const allToastMessages = () =>
    $$('#toastRoot .toast .toast-message').map((node) => node.textContent || '');
  const installFetchControl = () => {
    const realFetch = window.fetch.bind(window);
    const control = {
      failAll: false,
      failNext: 0,
      delayNextPatchMs: 0,
      delayAllPatchesMs: 0,
      active: 0,
      maxActive: 0,
      started: [],
      completed: [],
      failures: [],
    };
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input);
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const isSettingsPatch = method === 'PATCH' && /^\/api\/settings(?:\?|$)/.test(url);
      if (!isSettingsPatch) return realFetch(input, init);
      let payload = null;
      try {
        payload = init && init.body ? JSON.parse(init.body) : null;
      } catch {}
      control.active += 1;
      if (control.active > control.maxActive) control.maxActive = control.active;
      control.started.push({ at: Date.now(), body: payload, active: control.active });
      try {
        const shouldFail = control.failAll || control.failNext > 0;
        if (control.failNext > 0) control.failNext -= 1;
        if (shouldFail) {
          control.failures.push(payload);
          if (control.delayAllPatchesMs) await sleep(control.delayAllPatchesMs);
          return { ok: false, status: 500, json: async () => ({ error: 'forced failure' }) };
        }
        let delay = control.delayAllPatchesMs || 0;
        if (control.delayNextPatchMs > 0) {
          delay = control.delayNextPatchMs;
          control.delayNextPatchMs = 0;
        }
        if (delay) await sleep(delay);
        return await realFetch(input, init);
      } finally {
        control.active -= 1;
        control.completed.push({ at: Date.now(), body: payload });
      }
    };
    control.restore = () => {
      window.fetch = realFetch;
    };
    return control;
  };
  ${prelude}
  ${body}
  return { results, failures, pass: failures.length === 0 };
})()
`;
}

const A_BODY = String.raw`
await openSettingsPage('equalizer');
const baseline = pick(state.settings);
const control = installFetchControl();
// Equalizer controls are inert while EQ is off; enable it with a normal write
// first so the failing preset click below is reachable.
click(toggleEl('eq.enabled'));
await s.flushSettingsWrites();
await sleep(180);
control.failAll = true;
const toastOk = (toasts) =>
  toasts.length === 1 &&
  toasts[0].message === TOAST_MSG &&
  toasts[0].role === 'button' &&
  toasts[0].aria === TOAST_MSG + ' Open error details.';

// 1. Range slider failure while the input still has focus.
await openSettingsPage('appearance');
clearToasts();
const motionInput = rangeEl('motionSpeed');
motionInput.focus();
motionInput.value = '1.6';
motionInput.dispatchEvent(new Event('input', { bubbles: true }));
await sleep(520);
const rangeToast = errorToasts();
let server = await serverSettings();
results.range = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  input: rangeEl('motionSpeed')?.value,
  label: labelOf('motionSpeed'),
  fill: rangeEl('motionSpeed')?.style.getPropertyValue('--fill'),
  active: activePills('motion-speed-preset'),
  pressed: pressedPills('motion-speed-preset'),
  focused: document.activeElement === rangeEl('motionSpeed'),
  server: server.motionSpeed,
  toast: rangeToast,
};
check(
  'range PATCH failure rolls back state, live CSS and the focused control + labels + toast',
  results.range.state === 1 &&
    results.range.root === '1' &&
    results.range.input === '1' &&
    results.range.label === '1.0×' &&
    results.range.fill === '33.3%' &&
    sameArray(results.range.active, ['1']) &&
    sameArray(results.range.pressed, ['1']) &&
    results.range.focused === true &&
    results.range.server === 1 &&
    toastOk(rangeToast),
  results.range
);
rangeEl('motionSpeed')?.blur();

// 2. Concurrency slider failure while focused.
await openSettingsPage('storage');
clearToasts();
const concurrencyInput = rangeEl('downloadMaxConcurrent');
concurrencyInput.focus();
concurrencyInput.value = '6';
concurrencyInput.dispatchEvent(new Event('input', { bubbles: true }));
await sleep(520);
const concurrencyToast = errorToasts();
server = await serverSettings();
const warning = $('#view [data-download-concurrency-warning]');
results.concurrency = {
  state: state.settings.downloadMaxConcurrent,
  slider: concurrencyInput.value,
  fill: concurrencyInput.style.getPropertyValue('--fill'),
  label: labelOf('downloadMaxConcurrent'),
  warningHidden: warning?.hasAttribute('hidden'),
  warningLevel: warning?.classList.contains('info') || warning?.classList.contains('danger'),
  focused: document.activeElement === concurrencyInput,
  server: server.downloadMaxConcurrent,
  toast: concurrencyToast,
};
check(
  'concurrency PATCH failure rolls back slider, label, warning + toast',
  results.concurrency.state === 2 &&
    results.concurrency.slider === '2' &&
    results.concurrency.fill === '11.1%' &&
    results.concurrency.label === '2' &&
    results.concurrency.warningHidden === true &&
    results.concurrency.warningLevel === false &&
    results.concurrency.focused === true &&
    results.concurrency.server === 2 &&
    toastOk(concurrencyToast),
  results.concurrency
);
concurrencyInput.blur();

// 3. EQ preset failure re-renders the rolled-back preset and gains.
await openSettingsPage('equalizer');
clearToasts();
click('#view [data-action="eq-preset"][data-value="Bass boost"]');
await sleep(520);
const eqToast = errorToasts();
server = await serverSettings();
const eqNow = state.settings.eq || {};
results.eq = {
  preset: eqNow.preset,
  gains: eqNow.gains,
  preamp: eqNow.preamp,
  enabled: eqNow.enabled,
  active: activePills('eq-preset'),
  pressed: pressedPills('eq-preset'),
  customHidden: $('#view [data-eq-custom-pill]')?.hasAttribute('hidden'),
  bands: $$('#view [data-action="eq-band"]').map((el) => el.value),
  labels: $$('#view .eq-value').map((el) => el.textContent),
  serverPreset: server.eq?.preset,
  serverGains: server.eq?.gains,
  toast: eqToast,
};
check(
  'EQ preset PATCH failure rolls back state, preset pills, bands + dB labels + toast',
  results.eq.preset === 'Flat' &&
    allZero(results.eq.gains) &&
    results.eq.preamp === 0 &&
    results.eq.enabled === true &&
    sameArray(results.eq.active, ['Flat']) &&
    sameArray(results.eq.pressed, ['Flat']) &&
    results.eq.customHidden === true &&
    results.eq.bands.length === 10 &&
    results.eq.bands.every((value) => value === '0') &&
    results.eq.labels.length === 10 &&
    results.eq.labels.every((value) => value === '0 dB') &&
    results.eq.serverPreset === 'Flat' &&
    allZero(results.eq.serverGains) &&
    toastOk(eqToast),
  results.eq
);

// 4. Custom accent input failure rolls back accent state, theme and picker.
await openSettingsPage('appearance');
clearToasts();
const accentBefore = rootVar('--accent');
const picker = $('#customAccent');
picker.value = '#ff3366';
picker.dispatchEvent(new Event('input', { bubbles: true }));
await sleep(520);
const accentToast = errorToasts();
server = await serverSettings();
const activeSwatches = $$('#view .accent-swatch.active').map((node) =>
  node.classList.contains('dynamic') ? 'dynamic' : node.dataset.color || 'custom'
);
results.customAccent = {
  accent: state.settings.accent,
  customAccent: state.settings.customAccent,
  picker: $('#customAccent')?.value,
  rootAccent: rootVar('--accent'),
  accentBefore,
  activeSwatches,
  serverAccent: server.accent,
  serverCustomAccent: server.customAccent,
  toast: accentToast,
};
check(
  'custom accent PATCH failure rolls back accent, picker and theme + toast',
  results.customAccent.accent === 'dynamic' &&
    results.customAccent.customAccent === '#f2c46d' &&
    results.customAccent.picker === '#f2c46d' &&
    results.customAccent.rootAccent === accentBefore &&
    sameArray(results.customAccent.activeSwatches, ['dynamic']) &&
    results.customAccent.serverAccent === 'dynamic' &&
    results.customAccent.serverCustomAccent === '#f2c46d' &&
    toastOk(accentToast),
  results.customAccent
);

// 5. Select failure must not move cache limits or leave the select changed.
await openSettingsPage('storage');
clearToasts();
const cacheBefore = state.cache.image?.limit;
const limitSelect = $('#view select[data-key="imageCacheLimit"]');
limitSelect.value = '500';
limitSelect.dispatchEvent(new Event('change', { bubbles: true }));
await sleep(520);
const selectToast = errorToasts();
server = await serverSettings();
const cacheNow = await (await fetch('/api/cache')).json();
results.select = {
  state: state.settings.imageCacheLimit,
  select: $('#view select[data-key="imageCacheLimit"]')?.value,
  cacheLimit: state.cache.image?.limit,
  cacheBefore,
  server: server.imageCacheLimit,
  serverCacheLimit: cacheNow.image?.limit,
  toast: selectToast,
};
check(
  'select PATCH failure rolls back select/state and leaves cache limits untouched + toast',
  results.select.state === 200 &&
    results.select.select === '200' &&
    results.select.cacheLimit === cacheBefore &&
    results.select.server === 200 &&
    results.select.serverCacheLimit === 200 * 1024 * 1024 &&
    toastOk(selectToast),
  results.select
);

await s.flushSettingsWrites();
control.failAll = false;
server = await serverSettings();
const after = {
  motionSpeed: server.motionSpeed,
  downloadMaxConcurrent: server.downloadMaxConcurrent,
  imageCacheLimit: server.imageCacheLimit,
  eq: server.eq,
  accent: server.accent,
  customAccent: server.customAccent,
};
results.summary = {
  baseline: pick(baseline, ['motionSpeed', 'downloadMaxConcurrent', 'imageCacheLimit', 'accent', 'customAccent']),
  forcedFailures: control.failures.length,
  payloads: control.failures,
  serverAfter: after,
};
check('five forced PATCH failures were intercepted', control.failures.length === 5, control.failures);
check(
  'failed PATCHes never changed server settings',
  after.motionSpeed === 1 &&
    after.downloadMaxConcurrent === 2 &&
    after.imageCacheLimit === 200 &&
    after.eq?.preset === 'Flat' &&
    allZero(after.eq?.gains) &&
    after.accent === 'dynamic' &&
    after.customAccent === '#f2c46d',
  after
);
control.restore();
clearToasts();
`;

const B_PRE_BODY = String.raw`
await openSettingsPage('appearance');
clearToasts();
const before = pick(state.settings, ['motionSpeed', 'animations']);
const control = installFetchControl();
control.delayNextPatchMs = 750;
setRange('motionSpeed', '1.45');
const started = await waitFor(() => control.started.length >= 1, 1600, 20);
const inflight = {
  started,
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: rangeEl('motionSpeed')?.value,
  label: labelOf('motionSpeed'),
  payloads: control.started.map((item) => item.body),
  active: activePills('motion-speed-preset'),
};
check(
  'slider drag starts the delayed PATCH before the preset replaces it',
  inflight.started === true &&
    inflight.state === 1.45 &&
    inflight.root === '1.45' &&
    inflight.slider === '1.45' &&
    inflight.label === '1.45×' &&
    inflight.payloads.length === 1 &&
    inflight.payloads[0]?.motionSpeed === 1.45 &&
    inflight.active.length === 0,
  inflight
);
click('#view [data-action="motion-speed-preset"][data-value="0.65"]');
const afterClick = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: rangeEl('motionSpeed')?.value,
  label: labelOf('motionSpeed'),
  active: activePills('motion-speed-preset'),
  pressed: pressedPills('motion-speed-preset'),
};
check(
  'Slow preset click applies the newer intent immediately while A is in flight',
  afterClick.state === 0.65 &&
    afterClick.root === '0.65' &&
    afterClick.slider === '0.65' &&
    afterClick.label === '0.65×' &&
    sameArray(afterClick.active, ['0.65']) &&
    sameArray(afterClick.pressed, ['0.65']),
  afterClick
);
await s.flushSettingsWrites();
await sleep(120);
const server = await serverSettings();
const payloads = control.started.map((item) => item.body);
results.race = {
  before,
  inflight,
  afterClick,
  final: {
    state: state.settings.motionSpeed,
    root: rootVar('--motion-speed'),
    slider: rangeEl('motionSpeed')?.value,
    label: labelOf('motionSpeed'),
    active: activePills('motion-speed-preset'),
    pressed: pressedPills('motion-speed-preset'),
    server: server.motionSpeed,
    payloads,
    completed: control.completed.map((item) => item.body),
    maxActive: control.maxActive,
    errorToasts: errorToasts(),
  },
};
const final = results.race.final;
check(
  'delayed A then preset B leaves the newest value in state, UI and on disk',
  final.state === 0.65 &&
    final.root === '0.65' &&
    final.slider === '0.65' &&
    final.label === '0.65×' &&
    sameArray(final.active, ['0.65']) &&
    sameArray(final.pressed, ['0.65']) &&
    final.server === 0.65 &&
    final.errorToasts.length === 0,
  final
);
check(
  'the settings queue stays serialized (one request at a time, old then new)',
  final.maxActive === 1 &&
    payloads.length === 2 &&
    payloads[0]?.motionSpeed === 1.45 &&
    payloads[1]?.motionSpeed === 0.65 &&
    final.completed.length === 2,
  final
);
control.restore();
clearToasts();
`;

const B_RELOAD_BODY = String.raw`
await openSettingsPage('appearance');
const server = await serverSettings();
results.reload = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: rangeEl('motionSpeed')?.value,
  label: labelOf('motionSpeed'),
  active: activePills('motion-speed-preset'),
  pressed: pressedPills('motion-speed-preset'),
  server: server.motionSpeed,
};
check(
  'after a full reload the persisted preset value is still 0.65 everywhere',
  results.reload.state === 0.65 &&
    results.reload.root === '0.65' &&
    results.reload.slider === '0.65' &&
    results.reload.label === '0.65×' &&
    sameArray(results.reload.active, ['0.65']) &&
    sameArray(results.reload.pressed, ['0.65']) &&
    results.reload.server === 0.65,
  results.reload
);
`;

const D_PREP_BODY = String.raw`
await openSettingsPage('appearance');
const control = installFetchControl();
window.__probeFetchControl = control;
control.delayNextPatchMs = 800;
const el = rangeEl('motionSpeed');
el.focus();
el.value = '1.2';
el.dispatchEvent(new Event('input', { bubbles: true }));
results.prep = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: el.value,
  label: labelOf('motionSpeed'),
  fill: el.style.getPropertyValue('--fill'),
  focused: document.activeElement === el,
  active: activePills('motion-speed-preset'),
};
check(
  'drag input starts at 1.2 live with the slider focused',
  results.prep.state === 1.2 &&
    results.prep.root === '1.2' &&
    results.prep.slider === '1.2' &&
    results.prep.label === '1.2×' &&
    results.prep.fill === '46.7%' &&
    results.prep.focused === true &&
    results.prep.active.length === 0,
  results.prep
);
`;

const D_MID_BODY = String.raw`
const control = window.__probeFetchControl;
const el = rangeEl('motionSpeed');
const startedBefore = control.started.length;
const payloadsBefore = control.started.map((item) => item.body);
const focusedBefore = document.activeElement === el;
el.value = '1.75';
el.dispatchEvent(new Event('input', { bubbles: true }));
results.mid = {
  startedBefore,
  payloadsBefore,
  focusedBefore,
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: el.value,
  label: labelOf('motionSpeed'),
  fill: el.style.getPropertyValue('--fill'),
  focused: document.activeElement === el,
  active: activePills('motion-speed-preset'),
};
check(
  'while the delayed 1.2 PATCH is in flight the drag moves to 1.75 without losing focus',
  results.mid.startedBefore === 1 &&
    results.mid.payloadsBefore[0]?.motionSpeed === 1.2 &&
    results.mid.focusedBefore === true &&
    results.mid.state === 1.75 &&
    results.mid.root === '1.75' &&
    results.mid.slider === '1.75' &&
    results.mid.label === '1.75×' &&
    results.mid.fill === '83.3%' &&
    results.mid.focused === true &&
    results.mid.active.length === 0,
  results.mid
);
`;

const D_AFTER_KEY_BODY = String.raw`
const control = window.__probeFetchControl;
const el = rangeEl('motionSpeed');
results.key = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: el.value,
  label: labelOf('motionSpeed'),
  fill: el.style.getPropertyValue('--fill'),
  focused: document.activeElement === el,
  active: activePills('motion-speed-preset'),
  payloads: control.started.map((item) => item.body),
};
check(
  'ArrowRight on the focused slider moves 1.75 to 1.8 while the round-trip is still pending',
  results.key.state === 1.8 &&
    results.key.root === '1.8' &&
    results.key.slider === '1.8' &&
    results.key.label === '1.8×' &&
    results.key.fill === '86.7%' &&
    results.key.focused === true &&
    results.key.active.length === 0,
  results.key
);
`;

const D_FINISH_BODY = String.raw`
const control = window.__probeFetchControl;
await sleep(650);
await s.flushSettingsWrites();
await sleep(120);
const el = rangeEl('motionSpeed');
const server = await serverSettings();
const payloads = control.started.map((item) => item.body);
results.finish = {
  state: state.settings.motionSpeed,
  root: rootVar('--motion-speed'),
  slider: el.value,
  label: labelOf('motionSpeed'),
  fill: el.style.getPropertyValue('--fill'),
  focused: document.activeElement === el,
  active: activePills('motion-speed-preset'),
  server: server.motionSpeed,
  payloads,
  completed: control.completed.length,
  maxActive: control.maxActive,
  errorToasts: errorToasts(),
};
const final = results.finish;
check(
  'after the delayed round-trips settle, focused slider + keyboard value 1.8 wins in UI and on disk',
  final.state === 1.8 &&
    final.root === '1.8' &&
    final.slider === '1.8' &&
    final.label === '1.8×' &&
    final.fill === '86.7%' &&
    final.focused === true &&
    final.active.length === 0 &&
    final.server === 1.8 &&
    final.errorToasts.length === 0,
  final
);
check(
  'continuous drag/keyboard round-trips remain serialized and the newest payload lands last',
  final.maxActive === 1 &&
    payloads.length >= 2 &&
    payloads[0]?.motionSpeed === 1.2 &&
    payloads[payloads.length - 1]?.motionSpeed === 1.8 &&
    payloads.every((body) => Object.keys(body || {}).length === 1 && 'motionSpeed' in (body || {})) &&
    final.completed === payloads.length,
  final
);
control.restore();
delete window.__probeFetchControl;
el.blur();
`;

const E_BODY = String.raw`
await openSettingsPage('interface');
const keys = ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers'];
await s.patchSettings({ showExplicitBadge: false, showTrackNumbers: false, sidebarWidth: 'slim' });
await s.flushSettingsWrites();
await sleep(120);
const seeded = {
  state: pick(state.settings, keys),
  pref: rootVar('--sidebar-pref'),
  dataset: document.documentElement.dataset.sidebarWidth,
  hideExplicit: document.body.classList.contains('hide-explicit'),
  hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
  active: activePills('sidebar-width-preset'),
};
check(
  'interface seed before the race is slim with hidden badges/track numbers',
  seeded.state.sidebarWidth === 'slim' &&
    seeded.state.showExplicitBadge === false &&
    seeded.state.showTrackNumbers === false &&
    seeded.pref === '220px' &&
    seeded.dataset === 'slim' &&
    seeded.hideExplicit === true &&
    seeded.hideTrackNumbers === true &&
    sameArray(seeded.active, ['slim']),
  seeded
);

clearToasts();
const control = installFetchControl();
control.delayNextPatchMs = 850;
click('#view [data-action="sidebar-width-preset"][data-value="wide"]');
const started = await waitFor(() => control.started.length >= 1, 1000, 15);
const first = {
  started,
  payloads: control.started.map((item) => item.body),
  state: state.settings.sidebarWidth,
  pref: rootVar('--sidebar-pref'),
  dataset: document.documentElement.dataset.sidebarWidth,
};
check(
  'first sidebar preset starts a delayed wide PATCH',
  first.started === true &&
    first.payloads.length === 1 &&
    first.payloads[0]?.sidebarWidth === 'wide' &&
    first.state === 'wide' &&
    first.pref === '310px' &&
    first.dataset === 'wide',
  first
);
await sleep(25);
click('#view [data-action="sidebar-width-preset"][data-value="slim"]');
await sleep(25);
click('#view [data-action="sidebar-width-preset"][data-value="wide"]');
await sleep(25);
const beforeReset = {
  state: pick(state.settings, keys),
  pref: rootVar('--sidebar-pref'),
  dataset: document.documentElement.dataset.sidebarWidth,
};
click('#view [data-action="reset-interface-settings"]');
const afterResetClick = {
  state: pick(state.settings, keys),
  pref: rootVar('--sidebar-pref'),
  dataset: document.documentElement.dataset.sidebarWidth,
};
await s.flushSettingsWrites();
await sleep(160);
const server = await serverSettings();
const payloads = control.started.map((item) => item.body);
const resetPayload = payloads[payloads.length - 1] || {};
results.interfaceRace = {
  seeded,
  first,
  beforeReset,
  afterResetClick,
  final: {
    state: pick(state.settings, keys),
    pref: rootVar('--sidebar-pref'),
    dataset: document.documentElement.dataset.sidebarWidth,
    hideExplicit: document.body.classList.contains('hide-explicit'),
    hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
    active: activePills('sidebar-width-preset'),
    pressed: pressedPills('sidebar-width-preset'),
    toggleExplicitOn: toggleEl('showExplicitBadge')?.classList.contains('on'),
    toggleExplicitChecked: toggleEl('showExplicitBadge')?.getAttribute('aria-checked'),
    toggleTracksOn: toggleEl('showTrackNumbers')?.classList.contains('on'),
    toggleTracksChecked: toggleEl('showTrackNumbers')?.getAttribute('aria-checked'),
    server: pick(server, keys),
    payloads,
    completed: control.completed.map((item) => item.body),
    maxActive: control.maxActive,
    errorToasts: errorToasts(),
  },
};
const final = results.interfaceRace.final;
check(
  'rapid preset clicks still show the last local intent before reset',
  beforeReset.state.sidebarWidth === 'wide' &&
    beforeReset.state.showExplicitBadge === false &&
    beforeReset.state.showTrackNumbers === false &&
    beforeReset.pref === '310px',
  beforeReset
);
check(
  'reset-interface-settings restores all defaults in state, live DOM and toggles',
  afterResetClick.state.sidebarWidth === 'normal' &&
    afterResetClick.state.showExplicitBadge === true &&
    afterResetClick.state.showTrackNumbers === true &&
    afterResetClick.pref === '236px' &&
    final.state.sidebarWidth === 'normal' &&
    final.state.showExplicitBadge === true &&
    final.state.showTrackNumbers === true &&
    final.pref === '236px' &&
    final.dataset === 'normal' &&
    final.hideExplicit === false &&
    final.hideTrackNumbers === false &&
    sameArray(final.active, ['normal']) &&
    sameArray(final.pressed, ['normal']) &&
    final.toggleExplicitOn === true &&
    final.toggleExplicitChecked === 'true' &&
    final.toggleTracksOn === true &&
    final.toggleTracksChecked === 'true',
  final
);
check(
  'reset-interface-settings also restores the defaults on disk',
  final.server.sidebarWidth === 'normal' &&
    final.server.showExplicitBadge === true &&
    final.server.showTrackNumbers === true &&
    final.errorToasts.length === 0,
  final.server
);
check(
  'intermediate sidebar/slim/wide writes are invalidated so only the first and final reset PATCH reach the server',
  final.maxActive === 1 &&
    payloads.length === 2 &&
    payloads[0]?.sidebarWidth === 'wide' &&
    Object.keys(payloads[0] || {}).length === 1 &&
    resetPayload.sidebarWidth === 'normal' &&
    resetPayload.showExplicitBadge === true &&
    resetPayload.showTrackNumbers === true &&
    final.completed.length === 2,
  final
);
control.restore();
clearToasts();
`;

const F_BODY = String.raw`
await openSettingsPage('lyrics');
results.baseline = {
  ...pick(state.settings, ['animations', 'lyricsAutoFollow', 'motionSpeed']),
  noAnimations: document.body.classList.contains('no-animations'),
};
check(
  'lyric auto-follow scenario starts from shipped motion/lyric defaults',
  results.baseline.animations === true &&
    results.baseline.lyricsAutoFollow === true &&
    results.baseline.motionSpeed === 1 &&
    results.baseline.noAnimations === false,
  results.baseline
);

const proto = HTMLMediaElement.prototype;
const originals = { load: proto.load, play: proto.play, pause: proto.pause };
proto.load = function () {};
proto.play = function () { return Promise.resolve(); };
proto.pause = function () {};

try {
  const mk = (id, title) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: { id: 'MPREb_probe', name: 'Probe Album' },
    duration: 180,
    thumb: '',
  });
  const queue = ['trackAAAAA1', 'trackBBBBB2'].map((id, index) => mk(id, 'Queue Track ' + (index + 1)));
  const long = (n) => 'Line ' + n + ' running and running and running and running and running and running';
  const synced = Array.from({ length: 60 }, (_, i) => ({
    time: i * 3,
    text: i % 2 === 0 ? long(i + 1) : 'Short line ' + (i + 1),
  }));
  const lyrics = { found: true, source: 'Probe', synced, plain: '' };

  state.player.queue = queue;
  state.player.index = 0;
  state.player.current = queue[0];
  state.player.detachedCurrent = false;
  state.player.playing = true;
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.panelOpen = false;
  state.player.panelTab = 'lyrics';
  state.player.fullOpen = true;
  state.player.fullTab = 'lyrics';
  state.player.time = 0;
  s.emit('player:track');
  s.emit('panel:update');
  s.emit('player:time', { time: 0, duration: 180, buffered: 0 });
  s.emit('fullplayer:update');
  await sleep(800);

  const scroller = () => $('#fullPlayer .lyrics-scroll');
  const activeIndex = () => Number(scroller()?.querySelector('.lyric-line.active')?.dataset.index ?? -1);
  const lineFor = (index) => scroller()?.querySelector('.lyric-line[data-index="' + index + '"]');
  const expectedTarget = (index) => {
    const root = scroller();
    const line = lineFor(index);
    const box = root.getBoundingClientRect();
    const top = line.getBoundingClientRect().top - box.top + root.scrollTop;
    const raw = top - (root.clientHeight - line.offsetHeight) / 2;
    return Math.max(0, Math.min(root.scrollHeight - root.clientHeight, raw));
  };
  const setLine = (index, wait) => {
    state.player.time = index * 3 + 0.4;
    s.emit('player:time', { time: state.player.time, duration: 180, buffered: 0 });
    return sleep(wait);
  };

  const opened = {
    scroller: Boolean(scroller()),
    active: activeIndex(),
    lines: scroller()?.querySelectorAll('.lyric-line').length || 0,
    top: Math.round(scroller()?.scrollTop ?? -1),
  };
  check(
    'mock lyrics open the Full Player lyric list on line 0',
    opened.scroller && opened.active === 0 && opened.lines === 60 && opened.top <= 2,
    opened
  );
  if (scroller()) scroller().scrollTo({ top: 0, behavior: 'instant' });
  const startTop = scroller()?.scrollTop ?? 0;
  const target45 = expectedTarget(45);
  setLine(45, 0);
  await sleep(90);
  const beforeCancel = scroller()?.scrollTop ?? 0;
  const activeMid = activeIndex();
  const offToggle = toggleEl('lyricsAutoFollow');
  if (!offToggle) throw new Error('missing lyricsAutoFollow toggle');
  offToggle.click();
  const atCancel = scroller()?.scrollTop ?? 0;
  const stateImmediatelyOff = state.settings.lyricsAutoFollow;
  await sleep(140);
  const after140 = scroller()?.scrollTop ?? 0;
  await sleep(320);
  const after460 = scroller()?.scrollTop ?? 0;
  await s.flushSettingsWrites();
  await sleep(60);
  const serverOff = (await serverSettings()).lyricsAutoFollow;
  const offSnapshot = {
    state: state.settings.lyricsAutoFollow,
    stateImmediatelyOff,
    toggleOn: toggleEl('lyricsAutoFollow')?.classList.contains('on'),
    toggleChecked: toggleEl('lyricsAutoFollow')?.getAttribute('aria-checked'),
    server: serverOff,
  };

  results.cancel = {
    startTop: Math.round(startTop),
    target: Math.round(target45),
    activeMid,
    beforeCancel: Math.round(beforeCancel),
    atCancel: Math.round(atCancel),
    after140: Math.round(after140),
    after460: Math.round(after460),
    offSnapshot,
  };
  check(
    'turning auto-follow off mid-centering cancels the scroll immediately without snapping to the target',
    results.cancel.activeMid === 45 &&
      beforeCancel > startTop + 2 &&
      beforeCancel < target45 - 2 &&
      stateImmediatelyOff === false &&
      Math.abs(atCancel - beforeCancel) <= 2 &&
      Math.abs(after140 - atCancel) <= 2 &&
      Math.abs(after460 - atCancel) <= 2 &&
      after460 < target45 - 5 &&
      results.cancel.offSnapshot.toggleOn === false &&
      results.cancel.offSnapshot.toggleChecked === 'false' &&
      serverOff === false,
    results.cancel
  );

  // Auto-follow off still highlights, but a new line must not scroll the list.
  const target46 = expectedTarget(46);
  await setLine(46, 150);
  const offNextTop = scroller()?.scrollTop ?? 0;
  const activeOffNext = activeIndex();
  results.offNext = {
    active: activeOffNext,
    top: Math.round(offNextTop),
    target: Math.round(target46),
  };
  check(
    'while auto-follow is off a new active line highlights without scrolling',
    activeOffNext === 46 &&
      Math.abs(offNextTop - atCancel) <= 2 &&
      offNextTop < target46 - 5,
    results.offNext
  );

  // Turning it back on resets follow and centers the active line right away.
  toggleEl('lyricsAutoFollow').click();
  const immediateOn = state.settings.lyricsAutoFollow;
  await s.flushSettingsWrites();
  await sleep(750);
  const finalTop = scroller()?.scrollTop ?? 0;
  const finalTarget = expectedTarget(46);
  const finalActive = activeIndex();
  const serverOn = (await serverSettings()).lyricsAutoFollow;
  results.reEnable = {
    immediateOn,
    active: finalActive,
    top: Math.round(finalTop),
    target: Math.round(finalTarget),
    movedFromCancel: Math.round(finalTop - atCancel),
    state: state.settings.lyricsAutoFollow,
    server: serverOn,
    toggleOn: toggleEl('lyricsAutoFollow')?.classList.contains('on'),
    toggleChecked: toggleEl('lyricsAutoFollow')?.getAttribute('aria-checked'),
  };
  check(
    'turning auto-follow back on re-centers the active line',
    results.reEnable.immediateOn === true &&
      results.reEnable.active === 46 &&
      Math.abs(finalTop - finalTarget) <= 2 &&
      finalTop > atCancel + 20 &&
      results.reEnable.state === true &&
      results.reEnable.server === true &&
      results.reEnable.toggleOn === true &&
      results.reEnable.toggleChecked === 'true',
    results.reEnable
  );
} finally {
  proto.load = originals.load;
  proto.play = originals.play;
  proto.pause = originals.pause;
}
`;

const G_BODY = String.raw`
if (state.route.name === 'settings') {
  click('[data-action="nav-home"]');
  for (let i = 0; i < 100; i += 1) {
    if (state.route.name === 'home') break;
    await sleep(100);
  }
  await sleep(250);
}
const originalGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function () { return null; };
try {
  click('[data-action="nav-settings"]');
  await waitFor(() => state.route.name === 'settings' && Boolean($('#view .settings-index')), 5000, 50);
  await sleep(160);
  click('#view .settings-launch-card[data-action="settings-open"][data-page="background"]');
  await waitFor(
    () => Boolean($('#view .settings-detail')) && $('#settingsDetailTitle')?.textContent === 'Full Player Background',
    5000,
    40
  );
  await sleep(150);
  const failedSeen = await waitFor(() => {
    const f = $('#kawarpPreview');
    return Boolean(f && f.classList.contains('kawarp-failed'));
  }, 6000, 40);
  const frame = $('#kawarpPreview');
  const canvas = frame ? frame.querySelector('[data-kawarp-preview]') : null;
  const pageNode = $('#view .settings-page');
  results.failure = {
    failedSeen,
    frameFound: Boolean(frame),
    canvasFound: Boolean(canvas),
    frameFailed: frame?.classList.contains('kawarp-failed') || false,
    canvasFailed: canvas?.classList.contains('kawarp-failed') || false,
    canvasReady: canvas?.classList.contains('is-ready') || false,
    canvasStatic: canvas?.classList.contains('is-static') || false,
    frameClasses: frame?.className || '',
    canvasClasses: canvas?.className || '',
    route: state.route.name,
  };
  check(
    'a failing WebGL context latches the Kawarp preview into its failed state',
    failedSeen &&
      results.failure.frameFailed === true &&
      results.failure.canvasFailed === true &&
      results.failure.canvasReady === false,
    results.failure
  );
  if (!frame || !canvas || !pageNode) throw new Error('Kawarp preview nodes missing after failure');
  window.__probeKawarp = { frame, canvas, pageNode };
  frame.dataset.probeMarker = 'keep-frame';
  canvas.dataset.probeMarker = 'keep-canvas';
  pageNode.dataset.probeMarker = 'keep-page';
} finally {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
}

const stored = window.__probeKawarp;
click(toggleEl('kawarpReactive'));
const immediateOff = state.settings.kawarpReactive;
await s.flushSettingsWrites();
await sleep(80);
const frameOff = $('#kawarpPreview');
const canvasOff = frameOff ? frameOff.querySelector('[data-kawarp-preview]') : null;
const pageOff = $('#view .settings-page');
results.off = {
  state: state.settings.kawarpReactive,
  immediateOff,
  sameFrame: frameOff === stored.frame,
  sameCanvas: canvasOff === stored.canvas,
  samePage: pageOff === stored.pageNode,
  markerFrame: frameOff?.dataset.probeMarker || '',
  markerCanvas: canvasOff?.dataset.probeMarker || '',
  markerPage: pageOff?.dataset.probeMarker || '',
  toggleOn: toggleEl('kawarpReactive')?.classList.contains('on'),
  toggleChecked: toggleEl('kawarpReactive')?.getAttribute('aria-checked'),
  canvasStatic: canvasOff?.classList.contains('is-static') || false,
  canvasReady: canvasOff?.classList.contains('is-ready') || false,
  frameClasses: frameOff?.className || '',
  canvasClasses: canvasOff?.className || '',
};
check(
  'turning Reactive off keeps the same Settings preview DOM and puts the canvas in static mode',
  results.off.immediateOff === false &&
    results.off.state === false &&
    results.off.sameFrame === true &&
    results.off.sameCanvas === true &&
    results.off.samePage === true &&
    results.off.markerFrame === 'keep-frame' &&
    results.off.markerCanvas === 'keep-canvas' &&
    results.off.markerPage === 'keep-page' &&
    results.off.toggleOn === false &&
    results.off.toggleChecked === 'false' &&
    results.off.canvasStatic === true &&
    results.off.canvasReady === false,
  results.off
);

click(toggleEl('kawarpReactive'));
const immediateOn = state.settings.kawarpReactive;
await s.flushSettingsWrites();
const ready = await waitFor(() => {
  const c = stored.canvas;
  return Boolean(
    c &&
      c.classList.contains('is-ready') &&
      !c.classList.contains('kawarp-failed') &&
      !c.classList.contains('is-static')
  );
}, 7000, 50);
await sleep(140);
const frameOn = $('#kawarpPreview');
const canvasOn = frameOn ? frameOn.querySelector('[data-kawarp-preview]') : null;
const pageOn = $('#view .settings-page');
const server = await serverSettings();
results.retry = {
  ready,
  immediateOn,
  state: state.settings.kawarpReactive,
  server: server.kawarpReactive,
  sameFrame: frameOn === stored.frame,
  sameCanvas: canvasOn === stored.canvas,
  samePage: pageOn === stored.pageNode,
  markerFrame: frameOn?.dataset.probeMarker || '',
  markerCanvas: canvasOn?.dataset.probeMarker || '',
  markerPage: pageOn?.dataset.probeMarker || '',
  frameFailed: frameOn?.classList.contains('kawarp-failed') || false,
  canvasFailed: canvasOn?.classList.contains('kawarp-failed') || false,
  frameStatic: frameOn?.classList.contains('is-static') || false,
  canvasStatic: canvasOn?.classList.contains('is-static') || false,
  canvasReady: canvasOn?.classList.contains('is-ready') || false,
  frameClasses: frameOn?.className || '',
  canvasClasses: canvasOn?.className || '',
  toggleOn: toggleEl('kawarpReactive')?.classList.contains('on'),
  toggleChecked: toggleEl('kawarpReactive')?.getAttribute('aria-checked'),
};
check(
  'Reactive off -> on retries Kawarp init and recovers without rebuilding Settings',
  results.retry.ready === true &&
    results.retry.immediateOn === true &&
    results.retry.state === true &&
    results.retry.server === true &&
    results.retry.sameFrame === true &&
    results.retry.sameCanvas === true &&
    results.retry.samePage === true &&
    results.retry.markerFrame === 'keep-frame' &&
    results.retry.markerCanvas === 'keep-canvas' &&
    results.retry.markerPage === 'keep-page' &&
    results.retry.frameFailed === false &&
    results.retry.canvasFailed === false &&
    results.retry.frameStatic === false &&
    results.retry.canvasStatic === false &&
    results.retry.canvasReady === true &&
    results.retry.toggleOn === true &&
    results.retry.toggleChecked === 'true',
  results.retry
);
delete window.__probeKawarp;
`;

const C_BODY = String.raw`
await openSettingsPage('backup');
const proto = HTMLMediaElement.prototype;
const originals = { load: proto.load, play: proto.play, pause: proto.pause };
proto.load = function () {};
proto.play = function () { return Promise.resolve(); };
proto.pause = function () {};
try {
  await s.patchSettings({ lyricsAutoFollow: false });
  await s.flushSettingsWrites();
  await sleep(80);
  const offState = state.settings.lyricsAutoFollow;
  check('lyrics auto-follow is off before importing the backup', offState === false, offState);

  const mk = (id, title) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: { id: 'MPREb_probe', name: 'Probe Album' },
    duration: 180,
    thumb: '',
  });
  const queue = ['trackAAAAA1', 'trackBBBBB2'].map((id, index) => mk(id, 'Queue Track ' + (index + 1)));
  const long = (n) => 'Line ' + n + ' running and running and running and running and running and running';
  const synced = Array.from({ length: 60 }, (_, i) => ({
    time: i * 3,
    text: i % 2 === 0 ? long(i + 1) : 'Short line ' + (i + 1),
  }));
  const lyrics = { found: true, source: 'Probe', synced, plain: '' };

  document.body.classList.remove('no-animations');
  state.player.queue = queue;
  state.player.index = 0;
  state.player.current = queue[0];
  state.player.detachedCurrent = false;
  state.player.playing = true;
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.panelOpen = false;
  state.player.panelTab = 'lyrics';
  state.player.fullOpen = true;
  state.player.fullTab = 'lyrics';
  state.player.time = 0;
  s.emit('player:track');
  s.emit('panel:update');
  s.emit('player:time', { time: 0, duration: 180, buffered: 0 });
  s.emit('fullplayer:update');
  await sleep(800);

  const scroller = () => $('#fullPlayer .lyrics-scroll');
  const activeIndex = () => Number(scroller()?.querySelector('.lyric-line.active')?.dataset.index ?? -1);
  const lineFor = (index) => scroller()?.querySelector('.lyric-line[data-index="' + index + '"]');
  const expectedTarget = (index) => {
    const root = scroller();
    const line = lineFor(index);
    const box = root.getBoundingClientRect();
    const top = line.getBoundingClientRect().top - box.top + root.scrollTop;
    const raw = top - (root.clientHeight - line.offsetHeight) / 2;
    return Math.max(0, Math.min(root.scrollHeight - root.clientHeight, raw));
  };
  const setLine = (index, wait) => {
    state.player.time = index * 3 + 0.4;
    s.emit('player:time', { time: state.player.time, duration: 180, buffered: 0 });
    return sleep(wait);
  };

  const opened = {
    scroller: Boolean(scroller()),
    active: activeIndex(),
    lines: scroller()?.querySelectorAll('.lyric-line').length || 0,
  };
  if (scroller()) scroller().scrollTo({ top: 0, behavior: 'instant' });
  const targetBefore = expectedTarget(40);
  await setLine(40, 120);
  const beforeImport = {
    active: activeIndex(),
    top: Math.round(scroller()?.scrollTop ?? -1),
    target: Math.round(targetBefore),
    autoFollow: state.settings.lyricsAutoFollow,
  };
  check(
    'with auto-follow off, line 40 highlights at the top without centering',
    opened.scroller &&
      opened.lines === 60 &&
      offState === false &&
      beforeImport.active === 40 &&
      beforeImport.top <= 5 &&
      beforeImport.target > beforeImport.top + 20 &&
      beforeImport.autoFollow === false,
    { opened, beforeImport }
  );

  clearToasts();
  click('#view [data-action="import-data"]');
  const modalReady = await waitFor(() => Boolean($('#modalRoot [data-modal="confirm"]')), 3000, 40);
  const modalTitle = $('#modalRoot h2')?.textContent || '';
  check(
    'Import Backup opens the overwrite confirmation dialog',
    modalReady && modalTitle.includes('Import backup'),
    { modalReady, modalTitle }
  );
  if (!modalReady) throw new Error('import confirm dialog did not open');
  click('#modalRoot [data-modal="confirm"]');
  const imported = await waitFor(
    () =>
      state.settings.motionSpeed === 1.5 &&
      state.settings.sidebarWidth === 'wide' &&
      state.settings.downloadMaxConcurrent === 4 &&
      state.settings.lyricsAutoFollow === true &&
      state.settings.imageCacheLimit === 500 &&
      state.settings.songCacheLimit === 512,
    12000,
    60
  );
  await sleep(300);
  const server = await serverSettings();
  const cache = await (await fetch('/api/cache')).json();
  const sideEffects = {
    imported,
    toast: allToastMessages(),
    state: pick(state.settings, [
      'motionSpeed',
      'sidebarWidth',
      'showExplicitBadge',
      'showTrackNumbers',
      'lyricsAutoFollow',
      'downloadMaxConcurrent',
      'imageCacheLimit',
      'songCacheLimit',
    ]),
    server: pick(server, [
      'motionSpeed',
      'sidebarWidth',
      'showExplicitBadge',
      'showTrackNumbers',
      'lyricsAutoFollow',
      'downloadMaxConcurrent',
      'imageCacheLimit',
      'songCacheLimit',
    ]),
    rootMotion: rootVar('--motion-speed'),
    rootSidebarPref: rootVar('--sidebar-pref'),
    sidebarDataset: document.documentElement.dataset.sidebarWidth,
    hideExplicit: document.body.classList.contains('hide-explicit'),
    hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
    cacheImageLimitMB: (cache.image?.limit || 0) / (1024 * 1024),
    cacheAudioLimitMB: (cache.audio?.limit || 0) / (1024 * 1024),
    settingsPage: Boolean($('#view .settings-page')),
  };
  // Concurrency controls live on Downloads & storage; navigate there after
  // the import to verify the restored value is rendered live.
  await openSettingsPage('storage');
  const warning = $('#view [data-download-concurrency-warning]');
  Object.assign(sideEffects, {
    concurrencySlider: rangeEl('downloadMaxConcurrent')?.value || '',
    concurrencyLabel: labelOf('downloadMaxConcurrent'),
    concurrencyWarning: {
      hidden: warning?.hasAttribute('hidden'),
      info: warning?.classList.contains('info') || false,
      danger: warning?.classList.contains('danger') || false,
      level: warning?.dataset.level || '',
    },
  });
  const expectedPick = {
    motionSpeed: 1.5,
    sidebarWidth: 'wide',
    showExplicitBadge: false,
    showTrackNumbers: false,
    lyricsAutoFollow: true,
    downloadMaxConcurrent: 4,
    imageCacheLimit: 500,
    songCacheLimit: 512,
  };
  results.import = { offState, opened, beforeImport, sideEffects };
  check(
    'backup import replaces state and disk settings with the restored values',
    imported &&
      JSON.stringify(sideEffects.state) === JSON.stringify(expectedPick) &&
      JSON.stringify(sideEffects.server) === JSON.stringify(expectedPick) &&
      sideEffects.settingsPage === true &&
      sideEffects.toast.includes('Backup restored. Reloading...'),
    sideEffects
  );
  check(
    'backup import re-applies motion, sidebar, visibility, concurrency and cache limits live',
    sideEffects.rootMotion === '1.5' &&
      sideEffects.rootSidebarPref === '310px' &&
      sideEffects.sidebarDataset === 'wide' &&
      sideEffects.hideExplicit === true &&
      sideEffects.hideTrackNumbers === true &&
      sideEffects.concurrencySlider === '4' &&
      sideEffects.concurrencyLabel === '4' &&
      sideEffects.concurrencyWarning.hidden === false &&
      sideEffects.concurrencyWarning.info === true &&
      sideEffects.concurrencyWarning.danger === false &&
      sideEffects.concurrencyWarning.level === 'info' &&
      sideEffects.cacheImageLimitMB === 500 &&
      sideEffects.cacheAudioLimitMB === 512,
    sideEffects
  );

  // Lyrics auto-follow came back as true in the backup; the restored
  // settings:changed event must resume follow and center the active line.
  await sleep(900);
  const finalTarget = expectedTarget(40);
  const finalTop = scroller()?.scrollTop ?? -1;
  const finalLyric = {
    active: activeIndex(),
    top: Math.round(finalTop),
    target: Math.round(finalTarget),
    scrollerExists: Boolean(scroller()),
    autoFollow: state.settings.lyricsAutoFollow,
  };
  results.import.finalLyric = finalLyric;
  check(
    'the imported lyricsAutoFollow=true re-centers the active lyric line live',
    finalLyric.scrollerExists &&
      finalLyric.active === 40 &&
      finalLyric.autoFollow === true &&
      finalTarget > beforeImport.top + 20 &&
      Math.abs(finalTop - finalTarget) <= 2,
    { beforeImport, finalLyric }
  );
} finally {
  proto.load = originals.load;
  proto.play = originals.play;
  proto.pause = originals.pause;
}
`;

function makeLayoutScript(expected) {
  const body = String.raw`
await sleep(300);
const vw = window.innerWidth;
const vh = window.innerHeight;
const rect = (el) => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    left: Math.round(r.left * 10) / 10,
    top: Math.round(r.top * 10) / 10,
    right: Math.round(r.right * 10) / 10,
    bottom: Math.round(r.bottom * 10) / 10,
    width: Math.round(r.width * 10) / 10,
    height: Math.round(r.height * 10) / 10,
  };
};
const fits = (r) => r && r.left >= -1 && r.right <= vw + 1;
const overflowOf = (scope) =>
  $$(scope + ' .settings-card, ' + scope + ' .settings-launch-card, ' + scope + ' input, ' + scope + ' select, ' + scope + ' button, ' + scope + ' .settings-link-row')
    .filter((el) => {
      if (el.closest('[hidden]')) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return r.left < -1 || r.right > vw + 1;
    })
    .slice(0, 5)
    .map((el) => el.tagName + '.' + String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className).slice(0, 48));
const measure = () => {
  const viewEl = $('#view');
  const page = $('#view .settings-page');
  const grid = $('#view .settings-index-grid');
  const detail = $('#view .settings-detail-grid');
  return {
    docWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    winWidth: innerWidth,
    viewClient: viewEl?.clientWidth || 0,
    viewScroll: viewEl?.scrollWidth || 0,
    pageWidth: Math.round(page?.getBoundingClientRect().width || 0),
    rootCols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : null,
    detailCols: detail ? getComputedStyle(detail).gridTemplateColumns.split(' ').filter(Boolean).length : null,
    overflow: overflowOf('#view'),
  };
};
const pages = {};
if (state.route.name === 'settings' && state.route.params?.page && $('#view .settings-detail')) {
  click('#view .settings-back-btn');
  await waitFor(() => Boolean($('#view .settings-index')), 4000, 30);
} else if (!(state.route.name === 'settings' && $('#view .settings-index'))) {
  click('[data-action="nav-settings"]');
  await waitFor(() => state.route.name === 'settings' && Boolean($('#view .settings-index')), 5000, 40);
}
await sleep(280);
pages.root = {
  ...measure(),
  launchCards: $$('#view .settings-launch-card').map(rect),
  aboutCard: rect($('#view .settings-launch-card[data-page="about"]')),
  accountBanner: rect($('#view .settings-account-banner')),
};
const layoutPages = ['appearance', 'playback', 'lyrics', 'interface', 'equalizer', 'background', 'sleep', 'storage', 'backup', 'account', 'about', 'discord', 'stats'];
for (const page of layoutPages) {
  await openSettingsPage(page);
  const entry = measure();
  if (page === 'equalizer') {
    entry.bands = $$('#view [data-action="eq-band"]').map(rect);
    entry.presets = $$('#view [data-action="eq-preset"]').map(rect);
    entry.reset = rect($('#view [data-action="reset-equalizer"]'));
  } else if (page === 'storage') {
    entry.concurrency = rect($('#view [data-download-concurrency-control]'));
    entry.sliders = $$('#view [data-action="settings-range"]').map(rect);
  } else if (page === 'background') {
    entry.kawarp = rect($('#kawarpPreview'));
    entry.sliders = $$('#view [data-action="settings-range"]').map(rect);
  } else if (page === 'lyrics') {
    entry.lyricPreview = rect($('#view .lyrics-preview'));
    entry.sliders = $$('#view [data-action="settings-range"]').map(rect);
  } else if (page === 'backup') {
    entry.backup = rect($('#view .backup-actions'));
  } else if (page === 'appearance') {
    entry.sliders = $$('#view [data-action="settings-range"]').map(rect);
    entry.pills = $$('#view .preset-pill').map(rect);
    entry.reset = rect($('#view [data-action="reset-motion-settings"]'));
  } else if (page === 'about') {
    entry.hero = rect($('#view .settings-about-hero'));
    entry.links = $$('#view .settings-link-grid .settings-link-row').map(rect);
    entry.legal = $$('#view .settings-legal-grid .settings-link-row').map(rect);
    entry.credits = $$('#view .settings-credits li').map(rect);
    entry.footer = rect($('#view .settings-about-footer'));
    entry.linkCols = (() => {
      const grid = $('#view .settings-link-grid');
      return grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : null;
    })();
  }
  pages[page] = entry;
  click('#view .settings-back-btn');
  await waitFor(() => Boolean($('#view .settings-index')), 4000, 30);
  await sleep(140);
}
const layout = {
  viewport: { w: vw, h: vh, expected: EXPECTED },
  pages,
  counts: {
    launchCards: pages.root.launchCards.length,
    pages: layoutPages.length,
  },
};
results.layout = layout;
const expectedRootCols = EXPECTED.w >= 1440 ? 2 : 1;
check('viewport matches the emulated size', vw === EXPECTED.w && vh === EXPECTED.h, layout.viewport);
check('root has 11 launch cards', pages.root.launchCards.length === 11, pages.root.launchCards.length);
check('root grid columns match viewport', pages.root.rootCols === expectedRootCols, pages.root.rootCols);
for (const [name, m] of Object.entries(pages)) {
  check(
    name + ' has no horizontal overflow',
    m.docWidth <= vw + 1 && m.bodyWidth <= vw + 1 && m.viewScroll <= m.viewClient + 1,
    { docWidth: m.docWidth, bodyWidth: m.bodyWidth, viewClient: m.viewClient, viewScroll: m.viewScroll }
  );
  check(name + ' controls fit horizontally', m.overflow.length === 0, m.overflow);
}
check(
  'root launch cards, about card and account banner fit',
  pages.root.launchCards.length === 11 &&
    pages.root.launchCards.every((r) => fits(r) && r.width >= 240) &&
    fits(pages.root.aboutCard) &&
    fits(pages.root.accountBanner),
  { aboutCard: pages.root.aboutCard, banner: pages.root.accountBanner }
);
check(
  'appearance sliders, pills and reset fit',
  pages.appearance.sliders.length >= 1 &&
    pages.appearance.sliders.every((r) => fits(r) && r.width >= 60 && r.height >= 8) &&
    pages.appearance.pills.length >= 3 &&
    pages.appearance.pills.every((r) => fits(r) && r.width >= 20 && r.height >= 16) &&
    fits(pages.appearance.reset),
  { sliders: pages.appearance.sliders, pills: pages.appearance.pills, reset: pages.appearance.reset }
);
check(
  'equalizer bands, preset pills and reset fit',
  pages.equalizer.bands.length === 10 &&
    pages.equalizer.bands.every((r) => fits(r) && r.width >= 4 && r.height >= 60) &&
    pages.equalizer.presets.length === 8 &&
    pages.equalizer.presets.every((r) => fits(r) && r.width >= 20) &&
    fits(pages.equalizer.reset),
  { bands: pages.equalizer.bands, presets: pages.equalizer.presets, reset: pages.equalizer.reset }
);
check(
  'storage concurrency card and sliders fit',
  fits(pages.storage.concurrency) &&
    pages.storage.sliders.length >= 1 &&
    pages.storage.sliders.every((r) => fits(r) && r.width >= 60),
  { concurrency: pages.storage.concurrency, sliders: pages.storage.sliders }
);
check(
  'background kawarp preview and sliders fit',
  fits(pages.background.kawarp) &&
    pages.background.kawarp.width >= 200 &&
    pages.background.kawarp.height >= 80 &&
    pages.background.sliders.length >= 5 &&
    pages.background.sliders.every((r) => fits(r) && r.width >= 60),
  { kawarp: pages.background.kawarp, sliders: pages.background.sliders }
);
check(
  'lyrics preview and sliders fit',
  fits(pages.lyrics.lyricPreview) &&
    pages.lyrics.lyricPreview.width >= 200 &&
    pages.lyrics.sliders.length >= 2 &&
    pages.lyrics.sliders.every((r) => fits(r) && r.width >= 60),
  { lyricPreview: pages.lyrics.lyricPreview, sliders: pages.lyrics.sliders }
);
check('backup actions fit', fits(pages.backup.backup) && pages.backup.backup.width > 0, pages.backup.backup);
check(
  'about hero, links, legal rows, credits and footer fit',
  fits(pages.about.hero) &&
    pages.about.links.length === 4 &&
    pages.about.links.every((r) => fits(r)) &&
    pages.about.legal.length === 3 &&
    pages.about.legal.every((r) => fits(r)) &&
    pages.about.credits.length === 9 &&
    pages.about.credits.every((r) => fits(r)) &&
    fits(pages.about.footer),
  { hero: pages.about.hero, links: pages.about.links, legal: pages.about.legal, credits: pages.about.credits, footer: pages.about.footer }
);
const expectedLinkCols = EXPECTED.w >= 1440 ? 2 : 1;
check('about links grid columns match viewport', pages.about.linkCols === expectedLinkCols, pages.about.linkCols);
const gridPages = ['lyrics', 'background', 'discord', 'about', 'stats'];
if (EXPECTED.w <= 1100) {
  for (const page of gridPages) {
    check(page + ' detail grid stacks into one column', pages[page].detailCols === 1, pages[page].detailCols);
  }
} else {
  for (const page of gridPages) {
    check(page + ' detail grid is two columns', pages[page].detailCols === 2, pages[page].detailCols);
  }
}
`;
  return makeScript(body, `const EXPECTED = ${JSON.stringify(expected)};`);
}

async function main() {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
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

  const reload = async (waitMs = 3400) => {
    await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await sleepNode(waitMs);
    await client.send('Page.bringToFront').catch(() => {});
  };

  const paths = await evaluate('(async () => (await window.desktop?.paths?.()) || {})()');
  if (!paths.testImportPath) {
    throw new Error('JB_TEST_IMPORT_PATH is required for scenario C (window.desktop.paths().testImportPath is empty)');
  }
  const fixture = {
    liked: [],
    playlists: [],
    settings: {
      motionSpeed: 1.5,
      sidebarWidth: 'wide',
      showExplicitBadge: false,
      showTrackNumbers: false,
      lyricsAutoFollow: true,
      downloadMaxConcurrent: 4,
      imageCacheLimit: 500,
      songCacheLimit: 512,
    },
  };
  fs.writeFileSync(paths.testImportPath, JSON.stringify(fixture, null, 2), 'utf8');

  // Clean baseline + reload before each isolated stage.
  await evaluate(BASELINE_RESET);
  await reload();
  client.errors.length = 0;

  const a = await evaluate(makeScript(A_BODY));

  const bPre = await evaluate(makeScript(B_PRE_BODY));
  await reload();
  const bReload = await evaluate(makeScript(B_RELOAD_BODY));

  await evaluate(BASELINE_RESET);
  await reload();

  const dPrep = await evaluate(makeScript(D_PREP_BODY));
  await sleepNode(300);
  const dMid = await evaluate(makeScript(D_MID_BODY));
  await client.send('Page.bringToFront').catch(() => {});
  await client.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'ArrowRight',
    code: 'ArrowRight',
    windowsVirtualKeyCode: 39,
    nativeVirtualKeyCode: 39,
  });
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'ArrowRight',
    code: 'ArrowRight',
    windowsVirtualKeyCode: 39,
    nativeVirtualKeyCode: 39,
  });
  await sleepNode(40);
  const dAfterKey = await evaluate(makeScript(D_AFTER_KEY_BODY));
  await sleepNode(300);
  const dFinish = await evaluate(makeScript(D_FINISH_BODY));

  await evaluate(BASELINE_RESET);
  await reload();

  const e = await evaluate(makeScript(E_BODY));

  await evaluate(BASELINE_RESET);
  await reload();

  const f = await evaluate(makeScript(F_BODY));

  await evaluate(BASELINE_RESET);
  await reload();

  const g = await evaluate(makeScript(G_BODY));

  await evaluate(BASELINE_RESET);
  await reload();
  const c = await evaluate(makeScript(C_BODY));

  await evaluate(BASELINE_RESET);
  await reload();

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
    await sleepNode(250);
    const result = await evaluate(makeLayoutScript({ w: width, h: height }));
    layout[label] = result;
    if (!result.pass) layout[label].failures.unshift({ name: 'layout check failed at ' + label });
  }
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});

  const baselineRestore = await evaluate(BASELINE_RESET).catch((error) => ({ error: String(error) }));

  const failures = [
    ...a.failures.map((f) => ({ ...f, phase: 'A' })),
    ...bPre.failures.map((f) => ({ ...f, phase: 'B-pre' })),
    ...bReload.failures.map((f) => ({ ...f, phase: 'B-reload' })),
    ...dPrep.failures.map((f) => ({ ...f, phase: 'D-prep' })),
    ...dMid.failures.map((f) => ({ ...f, phase: 'D-mid' })),
    ...dAfterKey.failures.map((f) => ({ ...f, phase: 'D-key' })),
    ...dFinish.failures.map((f) => ({ ...f, phase: 'D-finish' })),
    ...e.failures.map((f) => ({ ...f, phase: 'E' })),
    ...f.failures.map((f) => ({ ...f, phase: 'F' })),
    ...g.failures.map((f) => ({ ...f, phase: 'G' })),
    ...c.failures.map((f) => ({ ...f, phase: 'C' })),
    ...Object.entries(layout).flatMap(([vp, data]) =>
      data.failures.map((f) => ({ ...f, phase: 'H-layout', viewport: vp }))
    ),
  ];

  const expectedConsoleErrors = client.errors.filter((line) => /^\[settings\]/.test(String(line)));
  const unexpectedConsoleErrors = client.errors.filter((line) => !/^\[settings\]/.test(String(line)));
  if (unexpectedConsoleErrors.length) {
    failures.push({
      phase: 'console',
      name: 'unexpected console errors',
      detail: unexpectedConsoleErrors,
    });
  }
  if (expectedConsoleErrors.length !== 5) {
    failures.push({
      phase: 'A',
      name: 'expected exactly five intentional [settings] console errors from the forced failures',
      detail: { count: expectedConsoleErrors.length, errors: expectedConsoleErrors },
    });
  }

  const output = {
    baseline: { restore: baselineRestore },
    a: { results: a.results, failures: a.failures, pass: a.pass },
    b: {
      pre: { results: bPre.results, failures: bPre.failures, pass: bPre.pass },
      reload: { results: bReload.results, failures: bReload.failures, pass: bReload.pass },
    },
    d: {
      prep: { results: dPrep.results, failures: dPrep.failures, pass: dPrep.pass },
      mid: { results: dMid.results, failures: dMid.failures, pass: dMid.pass },
      key: { results: dAfterKey.results, failures: dAfterKey.failures, pass: dAfterKey.pass },
      finish: { results: dFinish.results, failures: dFinish.failures, pass: dFinish.pass },
    },
    e: { results: e.results, failures: e.failures, pass: e.pass },
    f: { results: f.results, failures: f.failures, pass: f.pass },
    g: { results: g.results, failures: g.failures, pass: g.pass },
    c: { results: c.results, failures: c.failures, pass: c.pass },
    layout: Object.fromEntries(
      Object.entries(layout).map(([vp, data]) => [
        vp,
        { results: data.results, failures: data.failures, pass: data.pass },
      ])
    ),
    expectedConsoleErrors,
    unexpectedConsoleErrors,
    errors: client.errors,
    failures,
    pass: failures.length === 0,
  };
  console.log(JSON.stringify(output, null, 2));
  client.close();
  process.exit(output.pass ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

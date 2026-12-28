'use strict';

// Throwaway CDP probe for Settings Expansion Phase B:
// - PATCH /api/settings validation, clamping and persistence for the 5 keys
// - Motion speed presets/slider, CSS motion token scaling, JS motionMs(), animations-off
// - Download concurrency slider, warnings, reset
// - Interface sidebar width presets, explicit badges and track number toggles
// - Persistence across a full reload
// - Layout/overflow at 1440x900 and 1100x720 for every sidebar preset, zero console errors
//
// Run the dev app on --remote-debugging-port=9222 with a throwaway profile,
// then from desktop-app/: node test/settings-phaseb-probe.js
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
  motionSpeed: 1,
  downloadMaxConcurrent: 2,
  sidebarWidth: 'normal',
  showExplicitBadge: true,
  showTrackNumbers: true,
};

const BASELINE_RESET = `
(async () => {
  const res = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(${JSON.stringify({ ...DEFAULTS, animations: true, accent: 'dynamic' })}),
  });
  const data = await res.json();
  return { status: res.status, saved: data.motionSpeed, downloads: data.downloadMaxConcurrent };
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
  const KEYS = Object.keys(DEFAULTS);
  const pick = (settings, keys) => {
    const out = {};
    keys.forEach((key) => (out[key] = settings[key]));
    return out;
  };
  const patch = async (body) => {
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const serverSettings = async () => (await (await fetch('/api/library')).json()).settings;

  const invalid = await patch({
    motionSpeed: 'abc',
    downloadMaxConcurrent: null,
    sidebarWidth: 'giant',
    showExplicitBadge: 'yes',
    showTrackNumbers: {},
  });
  results.invalid = { status: invalid.status, values: pick(invalid.data, KEYS) };
  check('invalid PATCH returns 200', invalid.status === 200, invalid.status);
  Object.entries(DEFAULTS).forEach(([key, expected]) => {
    check('invalid ' + key + ' falls back to default', invalid.data[key] === expected, invalid.data[key]);
  });

  const invalidAgain = await patch({
    motionSpeed: '',
    downloadMaxConcurrent: [],
    sidebarWidth: null,
    showExplicitBadge: '',
    showTrackNumbers: 'yes',
  });
  results.invalidAgain = pick(invalidAgain.data, KEYS);
  Object.entries(DEFAULTS).forEach(([key, expected]) => {
    check('second invalid ' + key + ' falls back to default', invalidAgain.data[key] === expected, invalidAgain.data[key]);
  });

  const clampedHigh = await patch({ motionSpeed: 9, downloadMaxConcurrent: 99.6 });
  results.clampedHigh = pick(clampedHigh.data, ['motionSpeed', 'downloadMaxConcurrent']);
  check('motionSpeed clamps high to 2', clampedHigh.data.motionSpeed === 2, results.clampedHigh);
  check('downloadMaxConcurrent clamps high to 10', clampedHigh.data.downloadMaxConcurrent === 10, results.clampedHigh);

  const clampedLow = await patch({ motionSpeed: 0.01, downloadMaxConcurrent: 0 });
  results.clampedLow = pick(clampedLow.data, ['motionSpeed', 'downloadMaxConcurrent']);
  check('motionSpeed clamps low to 0.5', clampedLow.data.motionSpeed === 0.5, results.clampedLow);
  check('downloadMaxConcurrent clamps low to 1', clampedLow.data.downloadMaxConcurrent === 1, results.clampedLow);

  const rounded = await patch({ downloadMaxConcurrent: 3.6, motionSpeed: '1.25' });
  results.rounded = pick(rounded.data, ['motionSpeed', 'downloadMaxConcurrent']);
  check('downloadMaxConcurrent rounds fractional values', rounded.data.downloadMaxConcurrent === 4, results.rounded);
  check('motionSpeed accepts a numeric string', rounded.data.motionSpeed === 1.25, results.rounded);

  const lowRounding = await patch({ downloadMaxConcurrent: -4 });
  check('negative downloadMaxConcurrent clamps to 1', lowRounding.data.downloadMaxConcurrent === 1, lowRounding.data.downloadMaxConcurrent);

  const choices = await patch({
    sidebarWidth: ' Wide ',
    showExplicitBadge: 'false',
    showTrackNumbers: 0,
  });
  results.choices = pick(choices.data, ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers']);
  check('sidebarWidth trims and lowercases', choices.data.sidebarWidth === 'wide', results.choices);
  check('showExplicitBadge accepts "false"', choices.data.showExplicitBadge === false, results.choices);
  check('showTrackNumbers accepts 0', choices.data.showTrackNumbers === false, results.choices);

  const truthy = await patch({
    sidebarWidth: 'SLIM',
    showExplicitBadge: 1,
    showTrackNumbers: 'true',
  });
  results.truthy = pick(truthy.data, ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers']);
  check('sidebarWidth accepts uppercase SLIM', truthy.data.sidebarWidth === 'slim', results.truthy);
  check('showExplicitBadge accepts 1', truthy.data.showExplicitBadge === true, results.truthy);
  check('showTrackNumbers accepts "true"', truthy.data.showTrackNumbers === true, results.truthy);

  const zeroes = await patch({ showExplicitBadge: '0', showTrackNumbers: '0' });
  check('boolean "0" is false for both visibility keys', zeroes.data.showExplicitBadge === false && zeroes.data.showTrackNumbers === false, results.zeroes);

  const seeded = await patch({ motionSpeed: 1.35, downloadMaxConcurrent: 7, sidebarWidth: 'wide', showExplicitBadge: false, showTrackNumbers: false });
  const persisted = await serverSettings();
  results.persisted = { response: pick(seeded.data, KEYS), disk: pick(persisted, KEYS) };
  check('motionSpeed persists', persisted.motionSpeed === 1.35, results.persisted);
  check('downloadMaxConcurrent persists', persisted.downloadMaxConcurrent === 7, results.persisted);
  check('sidebarWidth persists', persisted.sidebarWidth === 'wide', results.persisted);
  check('showExplicitBadge persists false', persisted.showExplicitBadge === false, results.persisted);
  check('showTrackNumbers persists false', persisted.showTrackNumbers === false, results.persisted);

  const reset = await patch(DEFAULTS);
  const afterReset = await serverSettings();
  results.reset = pick(afterReset, KEYS);
  check('reset PATCH returns 200', reset.status === 200, reset.status);
  Object.entries(DEFAULTS).forEach(([key, expected]) => {
    check('reset restores ' + key + ' on disk', afterReset[key] === expected, afterReset[key]);
  });
  return { results, failures, pass: failures.length === 0 };
})()
`;

const UI_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const util = await import('/js/util.js');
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
  const pick = (obj, keys) => {
    const out = {};
    keys.forEach((key) => (out[key] = obj[key]));
    return out;
  };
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
  const toggleEl = (key) => $('#view .toggle[data-key="' + key + '"]');
  const rootVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const activePills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.classList.contains('active'))
      .map((b) => b.dataset.value);
  const pressedPills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.dataset.value);
  const SETTINGS_TITLES = {
    appearance: 'Appearance',
    interface: 'Interface',
    storage: 'Downloads & storage',
  };
  // Settings is a folder index now: motion lives on Appearance, sidebar and
  // list details on Interface, download concurrency on Downloads & storage.
  const goSettingsRoot = async () => {
    if (state.route.name === 'settings' && $('#view .settings-index')) return;
    if (state.route.name === 'settings' && $('#view .settings-detail')) {
      $('#view .settings-back-btn')?.click();
    } else {
      $('[data-action="nav-settings"]')?.click();
    }
    for (let i = 0; i < 100 && !(state.route.name === 'settings' && $('#view .settings-index')); i += 1) {
      await sleep(60);
    }
    await sleep(160);
  };
  const openSettingsPage = async (page) => {
    const title = SETTINGS_TITLES[page];
    if (
      state.route.name === 'settings' &&
      state.route.params?.page === page &&
      $('#view .settings-detail') &&
      $('#settingsDetailTitle')?.textContent === title
    ) {
      await sleep(120);
      return;
    }
    await goSettingsRoot();
    const trigger = $('#view .settings-launch-card[data-action="settings-open"][data-page="' + page + '"]');
    if (!trigger) throw new Error('missing settings trigger ' + page);
    trigger.click();
    for (
      let i = 0;
      i <
        100 &&
      !(
        state.route.name === 'settings' &&
        state.route.params?.page === page &&
        $('#settingsDetailTitle')?.textContent === title
      );
      i += 1
    ) {
      await sleep(60);
    }
    await sleep(220);
  };

  await goSettingsRoot();
  await sleep(350);

  const probeEl = document.createElement('div');
  probeEl.id = 'phasebMotionProbe';
  probeEl.style.cssText =
    'position:absolute;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(probeEl);
  const cssDuration = (token) => {
    probeEl.style.transition = 'none';
    probeEl.style.transitionProperty = 'opacity';
    probeEl.style.transitionDuration = 'var(' + token + ')';
    probeEl.style.transitionTimingFunction = 'linear';
    return getComputedStyle(probeEl).transitionDuration;
  };
  const motionState = () => ({
    speed: state.settings.motionSpeed,
    rootSpeed: rootVar('--motion-speed'),
    menu: cssDuration('--motion-menu'),
    page: cssDuration('--motion-page'),
    micro: cssDuration('--motion-micro'),
    ms: [220, 250, 280, 300, 340, 400, 650].map((base) => util.motionMs(base)),
    noAnimations: document.body.classList.contains('no-animations'),
  });
  const sameArray = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  try {
    // ---------- 1. baseline defaults ----------
    results.boot = {
      settings: pick(state.settings, KEYS),
      motion: motionState(),
      sidebarPref: rootVar('--sidebar-pref'),
      sidebarWidth: document.documentElement.dataset.sidebarWidth,
      hideExplicit: document.body.classList.contains('hide-explicit'),
      hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
      pages: $$('#view .settings-launch-card[data-page]').map((el) => el.dataset.page),
    };
    Object.entries(DEFAULTS).forEach(([key, expected]) => {
      check('boot state ' + key + ' is default', state.settings[key] === expected, state.settings[key]);
    });
    check('boot motion speed root var is 1', rootVar('--motion-speed') === '1', rootVar('--motion-speed'));
    check(
      'boot motion tokens resolve to shipped durations',
      results.boot.motion.menu === '0.26s' &&
        results.boot.motion.page === '0.32s' &&
        results.boot.motion.micro === '0.13s',
      results.boot.motion
    );
    check(
      'boot motionMs matches the 1x bases',
      sameArray(results.boot.motion.ms, [220, 250, 280, 300, 340, 400, 650]),
      results.boot.motion.ms
    );
    ['appearance', 'interface', 'storage'].forEach((page) => {
      check('settings launch card exists: ' + page, results.boot.pages.includes(page), results.boot.pages);
    });
    check('boot sidebar pref is normal 236px', results.boot.sidebarPref === '236px', results.boot.sidebarPref);
    check('boot sidebar dataset is normal', results.boot.sidebarWidth === 'normal', results.boot.sidebarWidth);
    check('boot visibility classes are absent', !results.boot.hideExplicit && !results.boot.hideTrackNumbers, results.boot);
    check('boot kawarpAnimationSpeed stays 1', state.settings.kawarpAnimationSpeed === 1, state.settings.kawarpAnimationSpeed);

    // ---------- 2. Motion speed presets and slider ----------
    await openSettingsPage('appearance');
    click('#view [data-action="motion-speed-preset"][data-value="1.5"]');
    await sleep(420);
    results.motionSlow = {
      ...motionState(),
      active: activePills('motion-speed-preset'),
      pressed: pressedPills('motion-speed-preset'),
      slider: rangeEl('motionSpeed').value,
      label: labelOf('motionSpeed'),
      server: (await serverSettings()).motionSpeed,
      kawarp: state.settings.kawarpAnimationSpeed,
    };
    check(
      'Slow 1.5x preset sets state, root var and pill',
      results.motionSlow.speed === 1.5 &&
        results.motionSlow.rootSpeed === '1.5' &&
        sameArray(results.motionSlow.active, ['1.5']) &&
        sameArray(results.motionSlow.pressed, ['1.5']) &&
        results.motionSlow.slider === '1.5' &&
        results.motionSlow.label === '1.5×' &&
        results.motionSlow.server === 1.5,
      results.motionSlow
    );
    check(
      'Slow 1.5x scales CSS motion tokens',
      results.motionSlow.menu === '0.39s' &&
        results.motionSlow.page === '0.48s' &&
        results.motionSlow.micro === '0.195s',
      results.motionSlow
    );
    check(
      'Slow 1.5x scales motionMs JS timers',
      sameArray(results.motionSlow.ms, [330, 375, 420, 450, 510, 600, 975]),
      results.motionSlow.ms
    );
    check('motion speed leaves Kawarp speed alone', results.motionSlow.kawarp === 1, results.motionSlow.kawarp);

    click('#view [data-action="motion-speed-preset"][data-value="0.65"]');
    await sleep(420);
    results.motionFast = {
      ...motionState(),
      active: activePills('motion-speed-preset'),
      slider: rangeEl('motionSpeed').value,
      label: labelOf('motionSpeed'),
      server: (await serverSettings()).motionSpeed,
    };
    check(
      'Fast 0.65x preset sets state, root var, slider and server',
      results.motionFast.speed === 0.65 &&
        results.motionFast.rootSpeed === '0.65' &&
        sameArray(results.motionFast.active, ['0.65']) &&
        results.motionFast.slider === '0.65' &&
        results.motionFast.label === '0.65×' &&
        results.motionFast.server === 0.65,
      results.motionFast
    );
    check(
      'Fast 0.65x scales CSS motion tokens',
      results.motionFast.menu === '0.169s' &&
        results.motionFast.page === '0.208s' &&
        results.motionFast.micro === '0.0845s',
      results.motionFast
    );
    check(
      'Fast 0.65x scales motionMs JS timers',
      sameArray(results.motionFast.ms, [143, 163, 182, 195, 221, 260, 423]),
      results.motionFast.ms
    );

    setRange('motionSpeed', 1.25);
    results.motionSliderLive = {
      speed: state.settings.motionSpeed,
      rootSpeed: rootVar('--motion-speed'),
      label: labelOf('motionSpeed'),
      fill: rangeEl('motionSpeed').style.getPropertyValue('--fill'),
      active: activePills('motion-speed-preset'),
      pressed: pressedPills('motion-speed-preset'),
    };
    check(
      'motion slider applies live without a preset active',
      results.motionSliderLive.speed === 1.25 &&
        results.motionSliderLive.rootSpeed === '1.25' &&
        results.motionSliderLive.label === '1.25×' &&
        results.motionSliderLive.fill === '50%' &&
        results.motionSliderLive.active.length === 0 &&
        results.motionSliderLive.pressed.length === 0,
      results.motionSliderLive
    );
    await sleep(520);
    results.motionSlider = { server: (await serverSettings()).motionSpeed, rootSpeed: rootVar('--motion-speed') };
    check(
      'motion slider persists after the debounce',
      results.motionSlider.server === 1.25 && results.motionSlider.rootSpeed === '1.25',
      results.motionSlider
    );

    // Rapid slider drag followed by a preset click: the preset must win.
    setRange('motionSpeed', 1.8);
    click('#view [data-action="motion-speed-preset"][data-value="1"]');
    await sleep(540);
    results.motionRace = {
      state: state.settings.motionSpeed,
      server: (await serverSettings()).motionSpeed,
      rootSpeed: rootVar('--motion-speed'),
      active: activePills('motion-speed-preset'),
      slider: rangeEl('motionSpeed').value,
      label: labelOf('motionSpeed'),
    };
    check(
      'motion preset click cancels a pending slider debounce',
      results.motionRace.state === 1 &&
        results.motionRace.server === 1 &&
        results.motionRace.rootSpeed === '1' &&
        sameArray(results.motionRace.active, ['1']) &&
        results.motionRace.slider === '1' &&
        results.motionRace.label === '1.0×',
      results.motionRace
    );

    // animations: false is the hard off switch even with a slow multiplier.
    click('#view [data-action="motion-speed-preset"][data-value="1.5"]');
    await sleep(380);
    click(toggleEl('animations'));
    await sleep(560);
    results.motionOff = {
      ...motionState(),
      animations: state.settings.animations,
      settingsRoute: state.route.name,
    };
    check(
      'animations off zeroes motionMs and CSS durations',
      results.motionOff.animations === false &&
        results.motionOff.noAnimations === true &&
        results.motionOff.menu === '0s' &&
        results.motionOff.page === '0s' &&
        results.motionOff.micro === '0s' &&
        sameArray(results.motionOff.ms, [0, 0, 0, 0, 0, 0, 0]),
      results.motionOff
    );
    click(toggleEl('animations'));
    await sleep(560);
    results.motionBackOn = motionState();
    check(
      'animations back on restores the scaled durations',
      results.motionBackOn.noAnimations === false &&
        results.motionBackOn.speed === 1.5 &&
        results.motionBackOn.menu === '0.39s' &&
        sameArray(results.motionBackOn.ms, [330, 375, 420, 450, 510, 600, 975]),
      results.motionBackOn
    );

    click('#view [data-action="reset-motion-settings"]');
    await sleep(460);
    const motionResetServer = await serverSettings();
    results.motionReset = {
      ...motionState(),
      active: activePills('motion-speed-preset'),
      slider: rangeEl('motionSpeed').value,
      label: labelOf('motionSpeed'),
      server: motionResetServer.motionSpeed,
    };
    check(
      'Motion reset restores 1x defaults',
      results.motionReset.speed === 1 &&
        results.motionReset.server === 1 &&
        results.motionReset.rootSpeed === '1' &&
        results.motionReset.menu === '0.26s' &&
        sameArray(results.motionReset.active, ['1']) &&
        results.motionReset.slider === '1' &&
        results.motionReset.label === '1.0×',
      results.motionReset
    );

    // ---------- 3. Download concurrency ----------
    await openSettingsPage('storage');
    const INFO_TEXT = 'More than 2 concurrent downloads may increase CPU and network usage.';
    const DANGER_TEXT =
      'High concurrency can heavily load CPU/network and may trigger YouTube rate limits.';
    const concState = () => {
      const root = $('#view [data-download-concurrency-control]');
      const warning = root ? $('[data-download-concurrency-warning]', root) : null;
      const info = warning ? $('.concurrency-warning-info', warning) : null;
      const danger = warning ? $('.concurrency-warning-danger', warning) : null;
      return {
        state: state.settings.downloadMaxConcurrent,
        slider: rangeEl('downloadMaxConcurrent')?.value || '',
        label: labelOf('downloadMaxConcurrent'),
        hidden: warning ? warning.hasAttribute('hidden') : null,
        level: warning ? warning.dataset.level : '',
        display: warning ? getComputedStyle(warning).display : '',
        infoClass: warning ? warning.classList.contains('info') : false,
        dangerClass: warning ? warning.classList.contains('danger') : false,
        infoDisplay: info ? getComputedStyle(info).display : '',
        dangerDisplay: danger ? getComputedStyle(danger).display : '',
        infoText: info ? info.textContent.trim() : '',
        dangerText: danger ? danger.textContent.trim() : '',
      };
    };
    const warningOk = (c, level) => {
      if (level === '') {
        return (
          c.hidden === true &&
          c.level === '' &&
          !c.infoClass &&
          !c.dangerClass &&
          c.display === 'none' &&
          c.infoText === INFO_TEXT &&
          c.dangerText === DANGER_TEXT
        );
      }
      if (level === 'info') {
        return (
          c.hidden === false &&
          c.level === 'info' &&
          c.infoClass &&
          !c.dangerClass &&
          c.display !== 'none' &&
          c.infoDisplay !== 'none' &&
          c.dangerDisplay === 'none' &&
          c.infoText === INFO_TEXT &&
          c.dangerText === DANGER_TEXT
        );
      }
      return (
        c.hidden === false &&
        c.level === 'danger' &&
        !c.infoClass &&
        c.dangerClass &&
        c.display !== 'none' &&
        c.infoDisplay === 'none' &&
        c.dangerDisplay !== 'none' &&
        c.infoText === INFO_TEXT &&
        c.dangerText === DANGER_TEXT
      );
    };
    results.concBoot = concState();
    check(
      'default concurrency 2 has synced slider and no warning',
      results.concBoot.state === 2 &&
        results.concBoot.slider === '2' &&
        results.concBoot.label === '2' &&
        warningOk(results.concBoot, ''),
      results.concBoot
    );

    setRange('downloadMaxConcurrent', 3);
    results.concSliderLive3 = concState();
    check(
      'slider applies live at 3 with the info warning',
      results.concSliderLive3.state === 3 &&
        results.concSliderLive3.slider === '3' &&
        results.concSliderLive3.label === '3' &&
        warningOk(results.concSliderLive3, 'info'),
      results.concSliderLive3
    );
    await sleep(420);
    results.conc3 = { ...concState(), server: (await serverSettings()).downloadMaxConcurrent };
    check(
      'concurrency 3 persists after debounce',
      results.conc3.state === 3 && results.conc3.server === 3 && warningOk(results.conc3, 'info'),
      results.conc3
    );

    setRange('downloadMaxConcurrent', 4);
    await sleep(380);
    results.conc4 = { ...concState(), server: (await serverSettings()).downloadMaxConcurrent };
    check(
      'concurrency 4 shows the info warning',
      results.conc4.state === 4 && results.conc4.server === 4 && warningOk(results.conc4, 'info'),
      results.conc4
    );

    setRange('downloadMaxConcurrent', 1);
    await sleep(380);
    results.conc1 = { ...concState(), server: (await serverSettings()).downloadMaxConcurrent };
    check(
      'concurrency 1 hides the warning',
      results.conc1.state === 1 && results.conc1.server === 1 && warningOk(results.conc1, ''),
      results.conc1
    );

    setRange('downloadMaxConcurrent', 5);
    await sleep(400);
    results.conc5 = { ...concState(), server: (await serverSettings()).downloadMaxConcurrent };
    check(
      'concurrency slider up to 5 enters danger and persists',
      results.conc5.state === 5 &&
        results.conc5.server === 5 &&
        results.conc5.slider === '5' &&
        results.conc5.label === '5' &&
        warningOk(results.conc5, 'danger'),
      results.conc5
    );

    setRange('downloadMaxConcurrent', 10);
    await sleep(400);
    results.conc10 = { ...concState(), server: (await serverSettings()).downloadMaxConcurrent };
    check(
      'concurrency slider reaches 10 with danger',
      results.conc10.state === 10 &&
        results.conc10.server === 10 &&
        results.conc10.slider === '10' &&
        results.conc10.label === '10' &&
        warningOk(results.conc10, 'danger'),
      results.conc10
    );

    setRange('downloadMaxConcurrent', 9);
    await sleep(380);
    check(
      'concurrency slider down from 10 reaches 9 and stays dangerous',
      state.settings.downloadMaxConcurrent === 9 && warningOk(concState(), 'danger'),
      concState()
    );

    setRange('downloadMaxConcurrent', 7);
    await sleep(40);
    results.concSliderLive7 = concState();
    check(
      'concurrency slider applies live and shows danger at 7',
      results.concSliderLive7.state === 7 &&
        results.concSliderLive7.slider === '7' &&
        results.concSliderLive7.label === '7' &&
        warningOk(results.concSliderLive7, 'danger'),
      results.concSliderLive7
    );
    await sleep(420);
    check('concurrency slider persists after debounce', (await serverSettings()).downloadMaxConcurrent === 7, state.settings.downloadMaxConcurrent);

    setRange('downloadMaxConcurrent', 8);
    click('#view [data-action="reset-download-concurrency"]');
    await sleep(540);
    const concResetServer = await serverSettings();
    results.concReset = { ...concState(), server: concResetServer.downloadMaxConcurrent };
    check(
      'Download concurrency reset cancels a pending slider debounce and restores 2',
      results.concReset.state === 2 &&
        results.concReset.server === 2 &&
        results.concReset.slider === '2' &&
        results.concReset.label === '2' &&
        warningOk(results.concReset, ''),
      results.concReset
    );

    // ---------- 4. Interface ----------
    await openSettingsPage('interface');
    const sampleEl = document.createElement('div');
    sampleEl.id = 'phasebInterfaceSample';
    sampleEl.style.cssText = 'position:absolute;left:-9999px;top:0;width:720px;pointer-events:none;';
    sampleEl.innerHTML =
      views.trackRows(
        [
          { id: 'dQw4w9WgXcQ', title: 'Explicit Song', artist: 'Artist', duration: 200, explicit: true },
          { id: '9bZkp7q19f0', title: 'Clean Song', artist: 'Artist', duration: 180, explicit: false },
        ],
        { context: 'album', showAlbum: true, showArt: true }
      ) +
      '<div class="queue-row"><span class="queue-num"><span class="queue-num-index">1</span></span><span class="queue-title">Queue Song</span></div>';
    document.body.appendChild(sampleEl);
    const sampleBadge = $('.explicit-badge', sampleEl);
    const sampleTitle = $('.title-text', sampleEl);
    const sampleTrackIndex = $('.track-num-index', sampleEl);
    const sampleQueueIndex = $('.queue-num-index', sampleEl);
    const sampleNumCell = $('.track-row .track-num', sampleEl);
    const sampleVis = () => ({
      badge: sampleBadge ? getComputedStyle(sampleBadge).display : 'missing',
      title: sampleTitle ? getComputedStyle(sampleTitle).display : 'missing',
      trackIndex: sampleTrackIndex ? getComputedStyle(sampleTrackIndex).display : 'missing',
      queueIndex: sampleQueueIndex ? getComputedStyle(sampleQueueIndex).display : 'missing',
      numCellExists: Boolean(sampleNumCell),
      badgeText: sampleBadge ? sampleBadge.textContent : '',
      badgeCount: $$('.explicit-badge', sampleEl).length,
    });
    const expectedSidebarPx = (pref) => Math.min(pref, window.innerWidth <= 1120 ? 214 : pref);
    const ifaceState = () => {
      const sidebar = $('.app-shell .sidebar');
      const rect = sidebar ? sidebar.getBoundingClientRect() : null;
      return {
        state: pick(state.settings, ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers']),
        dataset: document.documentElement.dataset.sidebarWidth,
        pref: rootVar('--sidebar-pref'),
        sidebarPx: rect ? Math.round(rect.width) : 0,
        grid: getComputedStyle($('.app-shell')).gridTemplateColumns,
        active: activePills('sidebar-width-preset'),
        pressed: pressedPills('sidebar-width-preset'),
        hideExplicit: document.body.classList.contains('hide-explicit'),
        hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
        explicitOn: toggleEl('showExplicitBadge')?.classList.contains('on'),
        explicitChecked: toggleEl('showExplicitBadge')?.getAttribute('aria-checked'),
        numbersOn: toggleEl('showTrackNumbers')?.classList.contains('on'),
        numbersChecked: toggleEl('showTrackNumbers')?.getAttribute('aria-checked'),
        sample: sampleVis(),
      };
    };

    results.ifaceSampleVisible = sampleVis();
    check(
      'sample markup starts visible with an explicit badge and index numbers',
      results.ifaceSampleVisible.badge !== 'none' &&
        results.ifaceSampleVisible.badgeText === 'E' &&
        results.ifaceSampleVisible.badgeCount === 1 &&
        results.ifaceSampleVisible.title !== 'none' &&
        results.ifaceSampleVisible.trackIndex !== 'none' &&
        results.ifaceSampleVisible.queueIndex !== 'none' &&
        results.ifaceSampleVisible.numCellExists,
      results.ifaceSampleVisible
    );

    click('#view [data-action="sidebar-width-preset"][data-value="slim"]');
    await sleep(440);
    results.ifaceSlim = { ...ifaceState(), server: (await serverSettings()).sidebarWidth, expectedPx: expectedSidebarPx(220) };
    check(
      'Slim sidebar preset applies 220px (capped at 214px on narrow windows)',
      results.ifaceSlim.state.sidebarWidth === 'slim' &&
        results.ifaceSlim.server === 'slim' &&
        results.ifaceSlim.dataset === 'slim' &&
        results.ifaceSlim.pref === '220px' &&
        results.ifaceSlim.sidebarPx === results.ifaceSlim.expectedPx &&
        sameArray(results.ifaceSlim.active, ['slim']) &&
        sameArray(results.ifaceSlim.pressed, ['slim']),
      results.ifaceSlim
    );

    click('#view [data-action="sidebar-width-preset"][data-value="wide"]');
    await sleep(440);
    results.ifaceWide = {
      ...ifaceState(),
      server: (await serverSettings()).sidebarWidth,
      expectedPx: expectedSidebarPx(310),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
    check(
      'Wide sidebar preset applies 310px (capped at 214px on narrow windows) without overflow',
      results.ifaceWide.state.sidebarWidth === 'wide' &&
        results.ifaceWide.server === 'wide' &&
        results.ifaceWide.dataset === 'wide' &&
        results.ifaceWide.pref === '310px' &&
        results.ifaceWide.sidebarPx === results.ifaceWide.expectedPx &&
        sameArray(results.ifaceWide.active, ['wide']) &&
        results.ifaceWide.overflow <= 1,
      results.ifaceWide
    );

    click(toggleEl('showExplicitBadge'));
    await sleep(400);
    results.ifaceHideExplicit = { ...ifaceState(), server: (await serverSettings()).showExplicitBadge };
    check(
      'Show explicit badges off hides every badge without hiding titles',
      results.ifaceHideExplicit.state.showExplicitBadge === false &&
        results.ifaceHideExplicit.server === false &&
        results.ifaceHideExplicit.hideExplicit &&
        results.ifaceHideExplicit.explicitOn === false &&
        results.ifaceHideExplicit.explicitChecked === 'false' &&
        results.ifaceHideExplicit.sample.badge === 'none' &&
        results.ifaceHideExplicit.sample.badgeCount === 1 &&
        results.ifaceHideExplicit.sample.title !== 'none',
      results.ifaceHideExplicit
    );

    click(toggleEl('showTrackNumbers'));
    await sleep(400);
    results.ifaceHideNumbers = { ...ifaceState(), server: (await serverSettings()).showTrackNumbers };
    check(
      'Show track numbers off hides row and queue indices cleanly',
      results.ifaceHideNumbers.state.showTrackNumbers === false &&
        results.ifaceHideNumbers.server === false &&
        results.ifaceHideNumbers.hideTrackNumbers &&
        results.ifaceHideNumbers.numbersOn === false &&
        results.ifaceHideNumbers.numbersChecked === 'false' &&
        results.ifaceHideNumbers.sample.trackIndex === 'none' &&
        results.ifaceHideNumbers.sample.queueIndex === 'none' &&
        results.ifaceHideNumbers.sample.numCellExists &&
        results.ifaceHideNumbers.sample.badge === 'none',
      results.ifaceHideNumbers
    );

    // ---------- 5. Seed non-default values for the reload persistence check ----------
    await openSettingsPage('appearance');
    setRange('motionSpeed', 1.35);
    await sleep(480);
    await openSettingsPage('storage');
    setRange('downloadMaxConcurrent', 6);
    await sleep(480);
    await openSettingsPage('interface');
    click('#view [data-action="sidebar-width-preset"][data-value="slim"]');
    await sleep(440);
    const seedServer = await serverSettings();
    results.seed = { state: pick(state.settings, KEYS), server: pick(seedServer, KEYS) };
    check(
      'non-default Phase B values persist before reload',
      state.settings.motionSpeed === 1.35 &&
        state.settings.downloadMaxConcurrent === 6 &&
        state.settings.sidebarWidth === 'slim' &&
        state.settings.showExplicitBadge === false &&
        state.settings.showTrackNumbers === false &&
        seedServer.motionSpeed === 1.35 &&
        seedServer.downloadMaxConcurrent === 6 &&
        seedServer.sidebarWidth === 'slim' &&
        seedServer.showExplicitBadge === false &&
        seedServer.showTrackNumbers === false,
      results.seed
    );
    sampleEl.remove();
  } catch (error) {
    failures.push({ name: 'probe exception', detail: String(error?.stack || error) });
  }
  probeEl.remove();
  return { results, failures, pass: failures.length === 0 };
})()
`;

const UI_AFTER_RELOAD = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const util = await import('/js/util.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 15000 && !(state.ready || $('#pbPlay'))) await sleep(120);
  await sleep(400);

  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const pick = (obj, keys) => {
    const out = {};
    keys.forEach((key) => (out[key] = obj[key]));
    return out;
  };
  const DEFAULTS = ${JSON.stringify(DEFAULTS)};
  const KEYS = Object.keys(DEFAULTS);
  const SEED = {
    motionSpeed: 1.35,
    downloadMaxConcurrent: 6,
    sidebarWidth: 'slim',
    showExplicitBadge: false,
    showTrackNumbers: false,
  };
  const serverSettings = async () => (await (await fetch('/api/library')).json()).settings;
  const rootVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const click = (selector) => {
    const el = typeof selector === 'string' ? $(selector) : selector;
    if (!el) throw new Error('missing click target ' + selector);
    el.click();
  };
  const activePills = (action) =>
    $$('#view [data-action="' + action + '"]')
      .filter((b) => b.classList.contains('active'))
      .map((b) => b.dataset.value);
  const sameArray = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const expectedSidebarPx = (pref) => Math.min(pref, window.innerWidth <= 1120 ? 214 : pref);
  const sidebarPx = () => Math.round($('.app-shell .sidebar')?.getBoundingClientRect().width || 0);
  const probeEl = document.createElement('div');
  probeEl.style.cssText =
    'position:absolute;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(probeEl);
  const cssDuration = (token) => {
    probeEl.style.transition = 'none';
    probeEl.style.transitionProperty = 'opacity';
    probeEl.style.transitionDuration = 'var(' + token + ')';
    probeEl.style.transitionTimingFunction = 'linear';
    return getComputedStyle(probeEl).transitionDuration;
  };
  const SETTINGS_TITLES = {
    appearance: 'Appearance',
    interface: 'Interface',
    storage: 'Downloads & storage',
  };
  const goSettingsRoot = async () => {
    if (state.route.name === 'settings' && $('#view .settings-index')) return;
    if (state.route.name === 'settings' && $('#view .settings-detail')) {
      $('#view .settings-back-btn')?.click();
    } else {
      $('[data-action="nav-settings"]')?.click();
    }
    for (let i = 0; i < 100 && !(state.route.name === 'settings' && $('#view .settings-index')); i += 1) {
      await sleep(60);
    }
    await sleep(160);
  };
  const openSettingsPage = async (page) => {
    const title = SETTINGS_TITLES[page];
    if (
      state.route.name === 'settings' &&
      state.route.params?.page === page &&
      $('#view .settings-detail') &&
      $('#settingsDetailTitle')?.textContent === title
    ) {
      await sleep(120);
      return;
    }
    await goSettingsRoot();
    const trigger = $('#view .settings-launch-card[data-action="settings-open"][data-page="' + page + '"]');
    if (!trigger) throw new Error('missing settings trigger ' + page);
    trigger.click();
    for (
      let i = 0;
      i <
        100 &&
      !(
        state.route.name === 'settings' &&
        state.route.params?.page === page &&
        $('#settingsDetailTitle')?.textContent === title
      );
      i += 1
    ) {
      await sleep(60);
    }
    await sleep(220);
  };

  try {
    // ---------- 6. Persistence immediately after a full reload (still on Home) ----------
    const postReloadServer = await serverSettings();
    // The shell transitions grid-template-columns; let it settle before measuring.
    for (let i = 0; i < 30 && sidebarPx() !== expectedSidebarPx(220); i += 1) await sleep(100);
    results.afterReload = {
      route: state.route.name,
      state: pick(state.settings, KEYS),
      server: pick(postReloadServer, KEYS),
      rootSpeed: rootVar('--motion-speed'),
      menu: cssDuration('--motion-menu'),
      ms: [220, 280, 650].map((base) => util.motionMs(base)),
      sidebarPref: rootVar('--sidebar-pref'),
      sidebarDataset: document.documentElement.dataset.sidebarWidth,
      sidebarPx: sidebarPx(),
      sidebarExpected: expectedSidebarPx(220),
      hideExplicit: document.body.classList.contains('hide-explicit'),
      hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
      kawarp: state.settings.kawarpAnimationSpeed,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
    check(
      'reload restores the seeded Phase B settings from disk',
      results.afterReload.state.motionSpeed === SEED.motionSpeed &&
        results.afterReload.state.downloadMaxConcurrent === SEED.downloadMaxConcurrent &&
        results.afterReload.state.sidebarWidth === SEED.sidebarWidth &&
        results.afterReload.state.showExplicitBadge === SEED.showExplicitBadge &&
        results.afterReload.state.showTrackNumbers === SEED.showTrackNumbers &&
        KEYS.every((key) => postReloadServer[key] === SEED[key]),
      results.afterReload
    );
    check(
      'reload applies motion speed to CSS and JS timers',
      results.afterReload.rootSpeed === '1.35' &&
        results.afterReload.menu === '0.351s' &&
        sameArray(results.afterReload.ms, [297, 378, 878]) &&
        results.afterReload.kawarp === 1,
      results.afterReload
    );
    check(
      'reload applies slim sidebar and visibility classes at boot',
      results.afterReload.sidebarPref === '220px' &&
        results.afterReload.sidebarDataset === 'slim' &&
        results.afterReload.sidebarPx === results.afterReload.sidebarExpected &&
        results.afterReload.hideExplicit &&
        results.afterReload.hideTrackNumbers &&
        results.afterReload.overflow <= 1,
      results.afterReload
    );

    // ---------- 7. Navigate to Settings pages and confirm controls reflect persisted values ----------
    await openSettingsPage('appearance');
    const motionAfterReload = {
      motionSlider: $('#view [data-action="settings-range"][data-key="motionSpeed"]')?.value,
      motionLabel: $('#view [data-range-value="motionSpeed"]')?.textContent,
      motionActive: activePills('motion-speed-preset'),
    };
    await openSettingsPage('storage');
    const warning = $('#view [data-download-concurrency-warning]');
    const concAfterReload = {
      concSlider: $('#view [data-action="settings-range"][data-key="downloadMaxConcurrent"]')?.value,
      concLabel: $('#view [data-range-value="downloadMaxConcurrent"]')?.textContent,
      warningClass: warning?.className || '',
      warningLevel: warning?.dataset.level || '',
      warningHidden: warning ? warning.hasAttribute('hidden') : null,
      infoDisplay: warning ? getComputedStyle($('.concurrency-warning-info', warning)).display : '',
      dangerDisplay: warning ? getComputedStyle($('.concurrency-warning-danger', warning)).display : '',
    };
    await openSettingsPage('interface');
    const ifaceAfterReload = {
      sidebarActive: activePills('sidebar-width-preset'),
      explicitOn: $('#view .toggle[data-key="showExplicitBadge"]')?.classList.contains('on'),
      explicitChecked: $('#view .toggle[data-key="showExplicitBadge"]')?.getAttribute('aria-checked'),
      numbersOn: $('#view .toggle[data-key="showTrackNumbers"]')?.classList.contains('on'),
      numbersChecked: $('#view .toggle[data-key="showTrackNumbers"]')?.getAttribute('aria-checked'),
    };
    results.controlsAfterReload = { ...motionAfterReload, ...concAfterReload, ...ifaceAfterReload };
    check(
      'Settings controls render the persisted Phase B values',
      results.controlsAfterReload.motionSlider === '1.35' &&
        results.controlsAfterReload.motionLabel === '1.35×' &&
        results.controlsAfterReload.motionActive.length === 0 &&
        results.controlsAfterReload.concSlider === '6' &&
        results.controlsAfterReload.concLabel === '6' &&
        results.controlsAfterReload.warningLevel === 'danger' &&
        results.controlsAfterReload.warningHidden === false &&
        results.controlsAfterReload.infoDisplay === 'none' &&
        results.controlsAfterReload.dangerDisplay !== 'none' &&
        sameArray(results.controlsAfterReload.sidebarActive, ['slim']) &&
        results.controlsAfterReload.explicitOn === false &&
        results.controlsAfterReload.explicitChecked === 'false' &&
        results.controlsAfterReload.numbersOn === false &&
        results.controlsAfterReload.numbersChecked === 'false',
      results.controlsAfterReload
    );

    // ---------- 8. Section resets restore shipped defaults ----------
    await openSettingsPage('appearance');
    click('#view [data-action="reset-motion-settings"]');
    await sleep(500);
    const motionResetServer = await serverSettings();
    results.motionReset = {
      state: state.settings.motionSpeed,
      server: motionResetServer.motionSpeed,
      rootSpeed: rootVar('--motion-speed'),
      menu: cssDuration('--motion-menu'),
      active: activePills('motion-speed-preset'),
      slider: $('#view [data-action="settings-range"][data-key="motionSpeed"]')?.value,
      label: $('#view [data-range-value="motionSpeed"]')?.textContent,
    };
    check(
      'Motion reset restores 1x after reload',
      results.motionReset.state === 1 &&
        results.motionReset.server === 1 &&
        results.motionReset.rootSpeed === '1' &&
        results.motionReset.menu === '0.26s' &&
        sameArray(results.motionReset.active, ['1']) &&
        results.motionReset.slider === '1' &&
        results.motionReset.label === '1.0×',
      results.motionReset
    );

    await openSettingsPage('storage');
    click('#view [data-action="reset-download-concurrency"]');
    await sleep(500);
    const concResetServer = await serverSettings();
    const concWarning = $('#view [data-download-concurrency-warning]');
    results.concReset = {
      state: state.settings.downloadMaxConcurrent,
      server: concResetServer.downloadMaxConcurrent,
      slider: $('#view [data-action="settings-range"][data-key="downloadMaxConcurrent"]')?.value,
      label: $('#view [data-range-value="downloadMaxConcurrent"]')?.textContent,
      hidden: concWarning ? concWarning.hasAttribute('hidden') : null,
      level: concWarning?.dataset.level,
      display: concWarning ? getComputedStyle(concWarning).display : '',
    };
    check(
      'Download concurrency reset restores 2 and hides the warning after reload',
      results.concReset.state === 2 &&
        results.concReset.server === 2 &&
        results.concReset.slider === '2' &&
        results.concReset.label === '2' &&
        results.concReset.hidden === true &&
        results.concReset.level === '' &&
        results.concReset.display === 'none',
      results.concReset
    );

    await openSettingsPage('interface');
    click('#view [data-action="reset-interface-settings"]');
    await sleep(560);
    const ifaceResetServer = await serverSettings();
    results.ifaceReset = {
      state: pick(state.settings, ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers']),
      server: pick(ifaceResetServer, ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers']),
      dataset: document.documentElement.dataset.sidebarWidth,
      pref: rootVar('--sidebar-pref'),
      sidebarPx: sidebarPx(),
      sidebarExpected: expectedSidebarPx(236),
      active: activePills('sidebar-width-preset'),
      hideExplicit: document.body.classList.contains('hide-explicit'),
      hideTrackNumbers: document.body.classList.contains('hide-track-numbers'),
      explicitOn: $('#view .toggle[data-key="showExplicitBadge"]')?.classList.contains('on'),
      explicitChecked: $('#view .toggle[data-key="showExplicitBadge"]')?.getAttribute('aria-checked'),
      numbersOn: $('#view .toggle[data-key="showTrackNumbers"]')?.classList.contains('on'),
      numbersChecked: $('#view .toggle[data-key="showTrackNumbers"]')?.getAttribute('aria-checked'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
    check(
      'Interface reset restores normal width, visible badges and visible numbers',
      results.ifaceReset.state.sidebarWidth === 'normal' &&
        results.ifaceReset.state.showExplicitBadge === true &&
        results.ifaceReset.state.showTrackNumbers === true &&
        results.ifaceReset.server.sidebarWidth === 'normal' &&
        results.ifaceReset.server.showExplicitBadge === true &&
        results.ifaceReset.server.showTrackNumbers === true &&
        results.ifaceReset.dataset === 'normal' &&
        results.ifaceReset.pref === '236px' &&
        results.ifaceReset.sidebarPx === results.ifaceReset.sidebarExpected &&
        sameArray(results.ifaceReset.active, ['normal']) &&
        !results.ifaceReset.hideExplicit &&
        !results.ifaceReset.hideTrackNumbers &&
        results.ifaceReset.explicitOn === true &&
        results.ifaceReset.explicitChecked === 'true' &&
        results.ifaceReset.numbersOn === true &&
        results.ifaceReset.numbersChecked === 'true' &&
        results.ifaceReset.overflow <= 1,
      results.ifaceReset
    );
    const finalServer = await serverSettings();
    results.finalDefaults = pick(finalServer, KEYS);
    check(
      'every Phase B key is back to its shipped default on disk',
      KEYS.every((key) => finalServer[key] === DEFAULTS[key]),
      results.finalDefaults
    );
    const view = $('#view');
    if (view) view.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(200);
  } catch (error) {
    failures.push({ name: 'probe exception', detail: String(error?.stack || error) });
  }
  probeEl.remove();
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
    await sleep(220);
  };
  const openPage = async (page) => {
    if (state.route.name === 'settings' && state.route.params?.page === page && $('#view .settings-detail')) {
      await sleep(120);
      return;
    }
    await goRoot();
    $('#view .settings-launch-card[data-page="' + page + '"]')?.click();
    for (let i = 0; i < 80 && !(state.route.name === 'settings' && state.route.params?.page === page); i += 1) await sleep(60);
    await sleep(340);
  };
  const overflow = (label, detail) => {
    const view = $('#view');
    const boxes = {
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      bodyClientWidth: document.body.clientWidth,
      viewScrollWidth: view.scrollWidth,
      viewClientWidth: view.clientWidth,
    };
    if (doc.scrollWidth > doc.clientWidth + 1) failures.push({ name: label + ': document overflows horizontally', detail: { ...detail, boxes } });
    if (document.body.scrollWidth > document.body.clientWidth + 1) failures.push({ name: label + ': body overflows horizontally', detail: { ...detail, boxes } });
    if (view.scrollWidth > view.clientWidth + 1) failures.push({ name: label + ': settings view overflows horizontally', detail: { ...detail, boxes } });
    return boxes;
  };
  const scanPage = (label, detail) => {
    const sections = $$('#view .settings-section').map((el) => {
      const r = rect(el);
      const title = $('.settings-group-label', el)?.textContent || '';
      if (r.left < -1 || r.right > vw + 1) failures.push({ name: 'settings section overflows', detail: { ...detail, label, title, rect: r } });
      if (r.width < 200) failures.push({ name: 'settings section too narrow', detail: { ...detail, label, title, rect: r } });
      return { title, rect: r };
    });
    const sliders = $$('#view [data-action="settings-range"]').map((input) => {
      const r = rect(input);
      if (r.left < 0 || r.right > vw + 1 || r.width < 60) failures.push({ name: 'slider fits and is usable', detail: { ...detail, label, key: input.dataset.key, rect: r } });
      return { key: input.dataset.key, rect: r };
    });
    const pills = $$('#view .preset-pill').map((btn) => {
      const r = rect(btn);
      if (r.left < 0 || r.right > vw + 1 || r.width < 20) failures.push({ name: 'preset pill fits', detail: { ...detail, label, text: btn.textContent, rect: r } });
      return { text: btn.textContent };
    });
    const resetButtons = $$('#view .settings-reset').map((btn) => {
      const r = rect(btn);
      if (r.left < 0 || r.right > vw + 1) failures.push({ name: 'reset button fits', detail: { ...detail, label, text: btn.textContent, rect: r } });
      return btn.textContent;
    });
    const boxes = overflow(label, detail);
    return { sections, sliders: sliders.length, sliderRects: sliders, pills, resetButtons, boxes };
  };
  await goRoot();
  await sleep(200);

  const prefByPreset = { slim: 220, normal: 236, wide: 310 };
  const cap = vw <= 1120 ? 214 : Infinity;
  const presets = {};

  for (const preset of ['slim', 'normal', 'wide']) {
    // Interface: sidebar width and list detail toggles.
    await openPage('interface');
    const button = $('#view [data-action="sidebar-width-preset"][data-value="' + preset + '"]');
    if (!button) {
      failures.push({ name: 'missing sidebar preset button', detail: preset });
      continue;
    }
    button.click();
    const expectedPx = Math.min(prefByPreset[preset], cap);
    for (let i = 0; i < 40; i += 1) {
      await sleep(60);
      if (Math.round($('.app-shell .sidebar')?.getBoundingClientRect().width || 0) === expectedPx) break;
    }
    await sleep(120);
    const sidebar = $('.app-shell .sidebar');
    const sidebarRect = sidebar ? rect(sidebar) : null;
    const grid = getComputedStyle($('.app-shell')).gridTemplateColumns;
    const firstCol = Math.round(parseFloat(grid.split(' ')[0]));
    if (!sidebarRect || sidebarRect.width !== expectedPx || firstCol !== expectedPx) {
      failures.push({ name: 'sidebar width does not match preset/cap', detail: { preset, vw, expectedPx, sidebarRect, firstCol, grid } });
    }
    if (sidebarRect && (sidebarRect.left < -1 || sidebarRect.right > vw + 1)) {
      failures.push({ name: 'sidebar sits outside the viewport', detail: { preset, sidebarRect, vw } });
    }
    if (button.getAttribute('aria-pressed') !== 'true') {
      failures.push({ name: 'sidebar preset button not pressed', detail: { preset } });
    }
    const iface = scanPage('interface', { preset, page: 'interface' });

    // Appearance: motion speed controls under this sidebar width.
    await openPage('appearance');
    const appearance = scanPage('appearance', { preset, page: 'appearance' });

    // Downloads & storage: show the long danger warning so the layout check
    // measures the worst case.
    await openPage('storage');
    const concSlider = $('#view [data-action="settings-range"][data-key="downloadMaxConcurrent"]');
    if (concSlider) {
      concSlider.value = '5';
      concSlider.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(420);
    const storage = scanPage('storage', { preset, page: 'storage' });
    const concRoot = $('#view [data-download-concurrency-control]');
    const concRect = concRoot ? rect(concRoot) : null;
    if (!concRect || concRect.left < 0 || concRect.right > vw + 1) {
      failures.push({ name: 'concurrency control overflows', detail: { preset, concRect, vw } });
    }
    const warning = $('#view [data-download-concurrency-warning]');
    const warningRect = warning ? rect(warning) : null;
    const dangerSpan = warning ? $('.concurrency-warning-danger', warning) : null;
    const dangerRect = dangerSpan ? rect(dangerSpan) : null;
    if (
      !warning ||
      !warningRect ||
      warning.hasAttribute('hidden') ||
      !warning.classList.contains('danger') ||
      warningRect.left < 0 ||
      warningRect.right > vw + 1 ||
      !dangerSpan ||
      getComputedStyle(dangerSpan).display === 'none' ||
      !dangerRect ||
      dangerRect.left < 0 ||
      dangerRect.right > vw + 1
    ) {
      failures.push({ name: 'danger concurrency warning is visible and fits', detail: { preset, warningRect, dangerRect } });
    }
    presets[preset] = {
      state: state.settings.sidebarWidth,
      dataset: doc.dataset.sidebarWidth,
      sidebarRect,
      expectedPx,
      grid,
      interfacePage: iface,
      appearancePage: appearance,
      storagePage: storage,
      boxes: storage.boxes,
      subs: iface.sections,
      sliders: appearance.sliders + storage.sliders,
      pills: appearance.pills.length + iface.pills.length,
      resetButtons: [...appearance.resetButtons, ...iface.resetButtons, ...storage.resetButtons],
      concRect,
      warningRect,
    };
  }

  // Leave the sidebar and concurrency on their shipped defaults.
  await openPage('interface');
  const normal = $('#view [data-action="sidebar-width-preset"][data-value="normal"]');
  if (normal) {
    normal.click();
    await sleep(420);
  }
  await openPage('storage');
  $('#view [data-action="reset-download-concurrency"]')?.click();
  await sleep(420);
  return {
    viewport: { w: vw, h: vh },
    docClientWidth: doc.clientWidth,
    presets,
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
  // CSS transitions on the shell grid must keep running even when the OS
  // foreground is on another window while the probe runs.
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

  // Reset the throwaway profile to shipped defaults, then reload.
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

  // Full reload: verify persisted Phase B settings apply at boot and resets restore defaults.
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3400));
  await client.send('Page.bringToFront').catch(() => {});
  const afterReload = await evaluate(UI_AFTER_RELOAD);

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

  // Restore shipped Phase B defaults on the throwaway profile.
  await evaluate(BASELINE_RESET).catch(() => {});

  const failures = [
    ...api.failures.map((f) => ({ ...f, phase: 'api' })),
    ...ui.failures.map((f) => ({ ...f, phase: 'ui' })),
    ...afterReload.failures.map((f) => ({ ...f, phase: 'reload' })),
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
    reload: afterReload.results,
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

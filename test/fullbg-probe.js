'use strict';

// Throwaway CDP probe for the Full Player's audio-reactive Kawarp background.
// Requires the dev app on --remote-debugging-port=9222 with a throwaway
// profile. Run from desktop-app/: node test/fullbg-probe.js
// Set JB_CDP_PORT to test a packaged build on another debugging port.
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

const OPEN_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const pl = await import('/js/player.js');
  const $ = (sel, root = document) => root.querySelector(sel);

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 20000 && !document.querySelector('#pbPlay')) await sleep(250);
  await sleep(500);

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const results = {};
  const near = (a, b, eps = 0.03) => Math.abs(Number(a) - Number(b)) <= eps;

  // Phase A: pin the expanded Kawarp defaults so base levels are known.
  const phaseADefaults = {
    kawarpReactive: true,
    kawarpAnimationSpeed: 1,
    kawarpBlurPasses: 8,
    kawarpWarpIntensity: 0.65,
    kawarpAudioReactivity: 0.6,
    kawarpSaturation: 1.5,
    animations: true,
  };
  const patchRes = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(phaseADefaults),
  });
  Object.assign(state.settings, phaseADefaults);
  s.emit('settings:changed', phaseADefaults);
  results.baselinePatch = { status: patchRes.status };

  const module = await import('/vendor/kawarp/index.js');
  const Kawarp = module.Kawarp || module.default;
  results.vendor = {
    ok: typeof Kawarp === 'function',
    exports: Object.keys(module),
    version: (await fetch('/vendor/kawarp/index.js')).headers.get('content-type') || '',
  };
  check('vendor module exposes Kawarp', results.vendor.ok, results.vendor);
  if (!Kawarp) return { results, failures, pass: false };

  const counters = {
    frames: 0,
    warpCalls: 0,
    speedCalls: 0,
    blurCalls: 0,
    satCalls: 0,
    warpMax: 0,
    speedMax: 0,
    warpLast: null,
    speedLast: null,
    blurLast: null,
    satLast: null,
    boosted: 0,
  };
  const proto = Kawarp.prototype;
  const originalRender = proto.render;
  proto.render = function renderProxy(...args) {
    counters.frames += 1;
    window.__bgFrameCount = (window.__bgFrameCount || 0) + 1;
    return originalRender.apply(this, args);
  };
  const wrapSetter = (name, key, boostThreshold) => {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor?.set) return;
    Object.defineProperty(proto, name, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) {
        counters[key + 'Calls'] += 1;
        counters[key + 'Last'] = Number(value);
        if (key === 'warp' || key === 'speed') {
          counters[key + 'Max'] = Math.max(counters[key + 'Max'], value);
        }
        if (value > boostThreshold) counters.boosted += 1;
        return descriptor.set.call(this, value);
      },
    });
  };
  wrapSetter('warpIntensity', 'warp', 0.655);
  wrapSetter('animationSpeed', 'speed', 1.015);
  wrapSetter('blurPasses', 'blur', Infinity);
  wrapSetter('saturation', 'sat', Infinity);

  // A tiny embedded cover keeps Kawarp off the network while still exercising
  // the real loadImage path.
  const cover =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJ0lEQVR42u3NMQEAAAgDoC251a3gLwSgcyfTVFVVVVVVVVVVVVVVVVX1twV1qgP9kFm2WQAAAABJRU5ErkJggg==';
  const track = {
    id: 'bgprobe0001',
    title: 'Reactive Background',
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist' }],
    album: { name: 'Probe Album' },
    thumb: cover,
    duration: 240,
    explicit: false,
  };
  state.player.queue = [track];
  state.player.index = 0;
  state.player.current = track;
  state.player.playing = false;
  state.player.time = 42;
  state.player.duration = 240;
  state.player.lyrics = { found: true, source: 'Probe', synced: [], plain: 'Probe lyrics' };
  state.player.lyricsLoading = false;
  state.player.related = [];
  state.player.fullTab = 'lyrics';
  state.player.fullOpen = true;
  s.emit('fullplayer:update');

  const canvas = $('#fullPlayer [data-kawarp-canvas]');
  const overlay = $('#fullPlayer');
  const started = Date.now();
  while (Date.now() - started < 8000 && !(canvas && canvas.classList.contains('is-ready'))) await sleep(120);
  await sleep(500);

  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      x: Math.round(r.x),
      y: Math.round(r.y),
      bottom: Math.round(r.bottom),
      right: Math.round(r.right),
    };
  };
  const canvasRect = rect(canvas);
  const overlayRect = rect(overlay);
  const canvasStyle = getComputedStyle(canvas);
  const innerStyle = getComputedStyle($('#fullPlayer .full-inner'));
  const scrimStyle = getComputedStyle($('#fullPlayer .full-scrim'));
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  results.surface = {
    ready: canvas.classList.contains('is-ready'),
    canvas: canvasRect,
    overlay: overlayRect,
    backing: { w: canvas.width, h: canvas.height, dpr: window.devicePixelRatio },
    opacity: canvasStyle.opacity,
    position: canvasStyle.position,
    pointerEvents: canvasStyle.pointerEvents,
    zIndex: canvasStyle.zIndex,
    innerZ: innerStyle.zIndex,
    scrimZ: scrimStyle.zIndex,
    webgl: Boolean(gl),
    backdropFilter: getComputedStyle($('#fullPlayer .full-backdrop')).filter,
  };
  check('Kawarp canvas is ready', results.surface.ready, results.surface);
  check('canvas covers the full player', canvasRect.w === overlayRect.w && canvasRect.h === overlayRect.h, {
    canvas: canvasRect,
    overlay: overlayRect,
  });
  check(
    'canvas sits behind non-interactive UI layers',
    results.surface.pointerEvents === 'none' &&
      Number(results.surface.zIndex) < Number(results.surface.innerZ) &&
      Number(results.surface.zIndex) < Number(results.surface.scrimZ),
    results.surface
  );
  check('canvas has a WebGL context', results.surface.webgl, results.surface);

  const framesBefore = counters.frames;
  await sleep(700);
  results.animating = { before: framesBefore, after: counters.frames };
  check('Kawarp renders frames while the player is open', counters.frames > framesBefore, results.animating);

  // Play a synthesized tone through the app's real Web Audio graph, which the
  // analyser tap follows, and watch the parameter setters respond.
  const quiet = {
    warpMax: counters.warpMax,
    speedMax: counters.speedMax,
  };
  const makeTone = () => {
    const rate = 44100;
    const seconds = 2;
    const count = rate * seconds;
    const buffer = new ArrayBuffer(44 + count * 2);
    const view = new DataView(buffer);
    const write = (offset, text) => {
      for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, 'RIFF');
    view.setUint32(4, 36 + count * 2, true);
    write(8, 'WAVE');
    write(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, 'data');
    view.setUint32(40, count * 2, true);
    for (let i = 0; i < count; i += 1) {
      const value = Math.sin((2 * Math.PI * 110 * i) / rate) * 0.7;
      view.setInt16(44 + i * 2, value * 0x7fff, true);
    }
    return new Blob([new Uint8Array(buffer)], { type: 'audio/wav' });
  };
  const audio = document.querySelector('audio');
  let levels = { rms: 0, low: 0 };
  let toneUrl = '';
  try {
    toneUrl = URL.createObjectURL(makeTone());
    audio.src = toneUrl;
    pl.resume();
    const played = audio.play();
    if (played && typeof played.then === 'function') await played;
    await sleep(900);
    levels = pl.getAudioLevels();
  } catch (error) {
    results.audioError = error.name + ': ' + error.message;
  } finally {
    if (toneUrl) setTimeout(() => URL.revokeObjectURL(toneUrl), 4000);
  }
  await sleep(700);
  results.audio = {
    levels,
    warpCalls: counters.warpCalls,
    warpMax: Number(counters.warpMax.toFixed(3)),
    speedMax: Number(counters.speedMax.toFixed(3)),
    quiet: { warpMax: Number(quiet.warpMax.toFixed(3)), speedMax: Number(quiet.speedMax.toFixed(3)) },
    boosted: counters.boosted,
    playing: !audio.paused,
  };
  if (!results.audioError) {
    check('analyser reports output energy', levels.rms > 0 || levels.low > 0, results.audio);
    check(
      'audio boosts warp and animation speed above the base settings',
      counters.warpMax > quiet.warpMax + 0.005 &&
        counters.speedMax > quiet.speedMax + 0.02 &&
        counters.boosted > 0,
      results.audio
    );
  }
  audio.pause();
  await sleep(400);

  // Animations off must hide the canvas and keep the static blurred cover.
  const staticState = () => ({
    ready: canvas.classList.contains('is-ready'),
    isStatic: canvas.classList.contains('is-static'),
    opacity: getComputedStyle(canvas).opacity,
    backdropFilter: getComputedStyle($('#fullPlayer .full-backdrop')).filter,
    backdropOpacity: getComputedStyle($('#fullPlayer .full-backdrop')).opacity,
  });
  const waitStatic = async () => {
    const started = Date.now();
    let snap = staticState();
    while (Date.now() - started < 3000 && (snap.ready || Number(snap.opacity) !== 0)) {
      await sleep(120);
      snap = staticState();
    }
    return snap;
  };
  const waitReady = async () => {
    const started = Date.now();
    while (Date.now() - started < 8000 && !canvas.classList.contains('is-ready')) await sleep(120);
    await sleep(350);
  };
  const framesStopped = async () => {
    await sleep(180);
    const a = counters.frames;
    await sleep(380);
    return { a, b: counters.frames, stopped: counters.frames === a };
  };

  state.settings.animations = false;
  s.emit('settings:changed', { animations: false });
  results.animationsOff = await waitStatic();
  results.animationsOff.frames = await framesStopped();
  check(
    'animations off hides the canvas but keeps the blurred cover',
    !results.animationsOff.ready &&
      results.animationsOff.isStatic &&
      Number(results.animationsOff.opacity) === 0 &&
      results.animationsOff.backdropOpacity !== '0' &&
      results.animationsOff.frames.stopped,
    results.animationsOff
  );

  state.settings.animations = true;
  s.emit('settings:changed', { animations: true });
  await waitReady();
  results.animationsOn = {
    ready: canvas.classList.contains('is-ready'),
    isStatic: canvas.classList.contains('is-static'),
  };
  check(
    'animations on restores the canvas',
    results.animationsOn.ready && !results.animationsOn.isStatic,
    results.animationsOn
  );

  // Phase A: body.no-animations forces the same static blur.
  document.body.classList.add('no-animations');
  s.emit('settings:changed', {});
  results.bodyNoAnimations = await waitStatic();
  results.bodyNoAnimations.frames = await framesStopped();
  check(
    'body.no-animations shows the static blur instead of Kawarp',
    !results.bodyNoAnimations.ready &&
      results.bodyNoAnimations.isStatic &&
      Number(results.bodyNoAnimations.opacity) === 0 &&
      results.bodyNoAnimations.backdropOpacity !== '0' &&
      results.bodyNoAnimations.frames.stopped,
    results.bodyNoAnimations
  );
  document.body.classList.remove('no-animations');
  s.emit('settings:changed', {});
  await waitReady();
  check(
    'removing no-animations resumes the canvas',
    canvas.classList.contains('is-ready'),
    canvas.className
  );

  // Phase A: kawarpReactive off forces the static blur even with animations on.
  state.settings.kawarpReactive = false;
  s.emit('settings:changed', { kawarpReactive: false });
  results.reactiveOff = await waitStatic();
  results.reactiveOff.frames = await framesStopped();
  check(
    'kawarpReactive off shows the static blur and stops frames',
    !results.reactiveOff.ready &&
      results.reactiveOff.isStatic &&
      Number(results.reactiveOff.opacity) === 0 &&
      results.reactiveOff.backdropOpacity !== '0' &&
      results.reactiveOff.frames.stopped,
    results.reactiveOff
  );

  state.settings.kawarpReactive = true;
  s.emit('settings:changed', { kawarpReactive: true });
  await waitReady();
  const reactiveA = counters.frames;
  await sleep(380);
  results.reactiveOn = {
    ready: canvas.classList.contains('is-ready'),
    isStatic: canvas.classList.contains('is-static'),
    frames: { a: reactiveA, b: counters.frames, running: counters.frames > reactiveA },
  };
  check(
    'kawarpReactive on restores the animated canvas',
    results.reactiveOn.ready && !results.reactiveOn.isStatic && results.reactiveOn.frames.running,
    results.reactiveOn
  );

  // Phase A: live Kawarp settings reach the running instance through the setters.
  const live = {
    kawarpAnimationSpeed: 1.6,
    kawarpBlurPasses: 11,
    kawarpWarpIntensity: 0.8,
    kawarpSaturation: 1.8,
    kawarpAudioReactivity: 0.4,
  };
  Object.assign(state.settings, live);
  s.emit('settings:changed', live);
  results.liveOptionsImmediate = {
    speed: counters.speedLast,
    blur: counters.blurLast,
    warp: counters.warpLast,
    sat: counters.satLast,
  };
  check(
    'settings:changed applies live Kawarp options through the setters',
    near(results.liveOptionsImmediate.speed, 1.6) &&
      results.liveOptionsImmediate.blur === 11 &&
      near(results.liveOptionsImmediate.warp, 0.8) &&
      near(results.liveOptionsImmediate.sat, 1.8),
    results.liveOptionsImmediate
  );
  await sleep(420);
  results.liveOptionsRunning = {
    speed: Number(counters.speedLast.toFixed(3)),
    warp: Number(counters.warpLast.toFixed(3)),
    frames: counters.frames,
  };
  check(
    'the running loop keeps the live base speed and warp',
    near(counters.speedLast, 1.6, 0.08) &&
      counters.warpLast >= 0.799 &&
      counters.warpLast <= 1.02,
    results.liveOptionsRunning
  );

  results.failures = failures;
  results.pass = failures.length === 0;
  return { results, failures, pass: results.pass };
})()
`;

const GEOMETRY_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel) => document.querySelector(sel);
  await sleep(600);
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      x: Math.round(r.x),
      y: Math.round(r.y),
      bottom: Math.round(r.bottom),
      right: Math.round(r.right),
    };
  };
  const overlay = rect($('#fullPlayer'));
  const grid = rect($('#fullPlayer .full-grid'));
  const left = rect($('#fullPlayer .full-left'));
  const stack = rect($('#fullPlayer .full-stack'));
  const art = rect($('#fullPlayer .full-art'));
  const meta = rect($('#fullPlayer .full-meta'));
  const seek = rect($('#fullPlayer .full-seek'));
  const controls = rect($('#fullPlayer .full-controls'));
  const actions = rect($('#fullPlayer .full-actions'));
  const tabs = rect($('#fullPlayer .full-tabs'));
  const button = $('#fullPlayer [data-action="full-volume-toggle"]');
  button.click();
  await sleep(350);
  const actionsOpen = rect($('#fullPlayer .full-actions'));
  const slider = rect($('#fullVolume'));
  button.click();
  await sleep(150);
  const within = (inner, outer) =>
    inner.x >= outer.x - 2 && inner.right <= outer.right + 2 && inner.y >= outer.y - 2 && inner.bottom <= outer.bottom + 2;
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  check('player column sits inside the grid', within(stack, grid), { stack, grid });
  check('stack is at least 260 px wide', stack.w >= 260, stack);
  check('art and metadata fit the column', within(art, stack) && within(meta, stack), { art, meta, stack });
  check('seek and transport fit the column', within(seek, stack) && within(controls, stack), {
    seek,
    controls,
    stack,
  });
  check('action row fits the column', within(actions, stack), { actions, stack });
  check(
    'open volume slider stays inside the column',
    within(actionsOpen, stack) && within(slider, stack) && slider.w >= 100,
    { actionsOpen, slider, stack }
  );
  check('tab bar stays inside the overlay', within(tabs, overlay), { tabs, overlay });
  check('every control is above the fold', actions.bottom <= overlay.bottom, { actions, overlay });
  check('the column stays left of the tab panel', stack.right <= tabs.x + 1, { stack, tabs });
  return { viewport: { w: window.innerWidth, h: window.innerHeight }, overlay, grid, left, stack, art, controls, actions, actionsOpen, slider, tabs, failures };
})()
`;

const CLOSE_EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel) => document.querySelector(sel);
  const frames = () => window.__bgFrameCount || 0;
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(700);
  const openFirst = frames();
  await sleep(500);
  const openSecond = frames();
  const pl = await import('/js/player.js');
  pl.toggleFullPlayer(false);
  await sleep(500);
  const closedFirst = frames();
  await sleep(800);
  const closedSecond = frames();
  state.player.fullOpen = false;
  state.player.queue = [];
  state.player.index = -1;
  state.player.current = null;
  s.emit('fullplayer:update');
  return {
    hidden: $('#fullPlayer').classList.contains('hidden'),
    frames: {
      openFirst,
      openSecond,
      runningOpen: openSecond > openFirst,
      closedFirst,
      closedSecond,
      stopped: closedSecond === closedFirst,
    },
  };
})()
`;

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
  // Backdrop animation is rAF-driven and must keep running even when the OS
  // foreground is on another window while the probe runs.
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Motion is controlled by Settings -> Animations only; the OS preference is
  // ignored, but pin it to a known value so the host's setting cannot confound
  // the backdrop checks.
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3500));
  await client.send('Page.bringToFront').catch(() => {});
  await client.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 20,
    maxWidth: 320,
    maxHeight: 200,
    everyNthFrame: 1,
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

  const open = await evaluate(OPEN_EXPRESSION);
  const geometry = {};
  for (const [label, width, height] of [
    ['1100x720', 1100, 720],
    ['1440x900', 1440, 900],
  ]) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    geometry[label] = await evaluate(GEOMETRY_EXPRESSION);
    geometry[label].failures.forEach((failure) => open.failures.push({ ...failure, viewport: label }));
    if (open.results) open.results.pass = open.failures.length === 0;
  }
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  const close = await evaluate(CLOSE_EXPRESSION);
  if (!close.frames?.runningOpen || !close.frames?.stopped || !close.hidden) {
    open.failures.push({ name: 'render loop stops when the player closes', detail: close });
  }

  open.results.geometry = geometry;
  open.results.close = close;
  open.results.failures = open.failures;
  open.results.pass = open.failures.length === 0;

  console.log(JSON.stringify({ results: open.results, errors: client.errors }, null, 2));
  client.close();
  process.exit(open.results.pass && !client.errors.length ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

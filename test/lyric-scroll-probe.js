'use strict';

// Throwaway CDP probe for smooth lyric centering and instant route resets.
// Requires the dev app started with --remote-debugging-port=9222 and a
// throwaway profile. Run from desktop-app/: node test/lyric-scroll-probe.js
// Optional: PROBE_W / PROBE_H pin the viewport (1440x900 or 1100x720).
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

const EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 20000 && !state.ready) await sleep(250);
  await sleep(400);

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const results = {};

  // Keep the fake queue from touching the network or the media pipeline.
  const proto = HTMLMediaElement.prototype;
  proto.load = function () {};
  proto.play = function () { return Promise.resolve(); };
  proto.pause = function () {};
  window.fetch = () => new Promise(() => {});

  // Phase A: pin the lyric settings to defaults so centering starts known.
  Object.assign(state.settings, {
    animations: true,
    lyricsAutoFollow: true,
    lyricsFontSize: 'medium',
    lyricsFontSizeCustom: null,
    lyricsLineSpacing: 'normal',
    lyricsLineSpacingCustom: null,
  });
  s.emit('settings:changed', { lyricsAutoFollow: true });

  const mk = (id, title) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: { id: 'MPREb_probe', name: 'Probe Album' },
    duration: 180,
    thumb: '',
  });
  const queue = ['trackAAAAA1', 'trackBBBBB2'].map((id, i) => mk(id, 'Queue Track ' + (i + 1)));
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
  await sleep(700);

  const scroller = () => $('#fullPlayer .lyrics-scroll');
  const lineFor = (index) => scroller().querySelector('.lyric-line[data-index="' + index + '"]');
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
    active: Number(scroller()?.querySelector('.lyric-line.active')?.dataset.index ?? -1),
    top: Math.round(scroller()?.scrollTop ?? -1),
    lines: scroller()?.querySelectorAll('.lyric-line').length || 0,
  };
  check('probe opens the lyrics list on line 0', opened.scroller && opened.active === 0 && opened.lines === 60, opened);

  // ---- A: centering animates through intermediate offsets ----
  const fromA = scroller().scrollTop;
  const targetA = expectedTarget(45);
  setLine(45, 0);
  const framesA = [];
  for (let i = 0; i < 8; i += 1) {
    await sleep(45);
    framesA.push(scroller().scrollTop);
  }
  await sleep(420);
  const settledA = scroller().scrollTop;
  const betweenA = framesA.filter((v) => v > fromA + 2 && v < targetA - 2).length;
  results.smooth = {
    from: Math.round(fromA),
    target: Math.round(targetA),
    frames: framesA.map((v) => Math.round(v)),
    settled: Math.round(settledA),
    between: betweenA,
  };
  check(
    'lyric centering eases through intermediate offsets instead of snapping',
    betweenA >= 2 && Math.abs(settledA - targetA) <= 2,
    results.smooth
  );
  results.barDuringFollow = {
    visible: Boolean($('#fullPlayer .full-scrollbar')?.classList.contains('visible')),
  };
  check(
    'auto-follow centering alone never reveals the Full Player scrollbar',
    results.barDuringFollow.visible === false,
    results.barDuringFollow
  );

  // ---- B: a new active line retargets from the current offset ----
  const startB = scroller().scrollTop;
  const targetFirst = expectedTarget(2);
  setLine(2, 0);
  await sleep(100);
  const midB = scroller().scrollTop;
  const targetB = expectedTarget(56);
  setLine(56, 0);
  const retargetFrom = scroller().scrollTop;
  await sleep(70);
  const afterRetarget = scroller().scrollTop;
  await sleep(480);
  const settledB = scroller().scrollTop;
  results.retarget = {
    start: Math.round(startB),
    firstTarget: Math.round(targetFirst),
    mid: Math.round(midB),
    retargetFrom: Math.round(retargetFrom),
    afterRetarget: Math.round(afterRetarget),
    secondTarget: Math.round(targetB),
    settled: Math.round(settledB),
  };
  check(
    'a new line mid-flight retargets from the displayed offset, not the first target',
    midB < startB - 5 &&
      midB > targetFirst + 5 &&
      Math.abs(retargetFrom - midB) <= 3 &&
      retargetFrom < targetB - 5,
    results.retarget
  );
  check(
    'the retargeted scroll settles on the newest active line',
    afterRetarget > retargetFrom + 2 && Math.abs(settledB - targetB) <= 2,
    results.retarget
  );

  // ---- C: a wheel gesture cancels the in-flight scroll in place ----
  await setLine(1, 500);
  const startC = scroller().scrollTop;
  const targetC = expectedTarget(50);
  setLine(50, 0);
  await sleep(90);
  const beforeCancel = scroller().scrollTop;
  scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
  const cancelAt = scroller().scrollTop;
  await sleep(150);
  const afterCancel = scroller().scrollTop;
  await sleep(420);
  const laterC = scroller().scrollTop;
  results.cancel = {
    start: Math.round(startC),
    target: Math.round(targetC),
    beforeCancel: Math.round(beforeCancel),
    cancelAt: Math.round(cancelAt),
    afterCancel: Math.round(afterCancel),
    later: Math.round(laterC),
  };
  check(
    'wheel input stops the centering scroll and keeps the user offset',
    beforeCancel > startC + 5 &&
      Math.abs(cancelAt - beforeCancel) <= 2 &&
      Math.abs(afterCancel - cancelAt) <= 2 &&
      Math.abs(laterC - cancelAt) <= 2 &&
      laterC < targetC - 5,
    results.cancel
  );

  // ---- D: animations off centers instantly ----
  // Let the wheel's 1 s manual-input window pass, then reload lyrics exactly
  // like the app does; the paused state left by the wheel must not leak in.
  await sleep(1200);
  state.player.lyrics = { ...lyrics };
  s.emit('lyrics:update');
  await sleep(600);
  document.body.classList.add('no-animations');
  const fromD = scroller().scrollTop;
  const targetD = expectedTarget(3);
  setLine(3, 0);
  const instantD = scroller().scrollTop;
  const noAnimBehavior = getComputedStyle($('#view')).scrollBehavior;
  document.body.classList.remove('no-animations');
  results.instant = {
    from: Math.round(fromD),
    target: Math.round(targetD),
    at: Math.round(instantD),
    viewScrollBehavior: noAnimBehavior,
  };
  check(
    'body.no-animations centers in one step',
    Math.abs(fromD - targetD) > 5 && Math.abs(instantD - targetD) <= 2,
    results.instant
  );
  check('no-animations forces scroll-behavior auto', noAnimBehavior === 'auto', results.instant);

  // ---- E: a route paint resets the view at the top, instantly ----
  const view = $('#view');
  const navSettings = $('[data-action="nav-settings"]');
  navSettings.click();
  await sleep(450);
  // Settings is a folder index now: open the long Downloads & storage page,
  // scroll it, then go back to the root for a route paint.
  $('#view .settings-launch-card[data-page="storage"]')?.click();
  await sleep(500);
  const scrollable = view.scrollHeight - view.clientHeight;
  view.scrollTo({ top: Math.min(400, Math.max(0, scrollable)), behavior: 'instant' });
  const beforeE = view.scrollTop;
  $('#view .settings-back-btn')?.click();
  await sleep(40);
  const at40 = view.scrollTop;
  await sleep(80);
  const at120 = view.scrollTop;
  results.routeReset = {
    scrollable: Math.round(scrollable),
    before: Math.round(beforeE),
    at40: Math.round(at40),
    at120: Math.round(at120),
  };
  check(
    'a route change paints at scrollTop 0 without gliding back',
    beforeE > 20 && at40 === 0 && at120 === 0,
    results.routeReset
  );

  // ---- F: scroll containers opt into smooth scrolling ----
  const css = {
    view: getComputedStyle($('#view')).scrollBehavior,
    viewOverscroll: getComputedStyle($('#view')).overscrollBehaviorY,
    playlistNav: getComputedStyle($('.playlist-nav')).scrollBehavior,
    panelBody: getComputedStyle($('#panelBody')).scrollBehavior,
    lyrics: getComputedStyle(scroller()).scrollBehavior,
  };
  results.css = css;
  check(
    'view, sidebar list, panel and lyrics use smooth scrolling with contained overscroll',
    css.view === 'smooth' &&
      css.viewOverscroll === 'contain' &&
      css.playlistNav === 'smooth' &&
      css.panelBody === 'smooth' &&
      css.lyrics === 'smooth',
    css
  );

  // ---- G: Phase A lyric typography and auto-follow ----
  const rootVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const lyricStyle = (selector) => {
    const el = $(selector);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { fontSize: cs.fontSize, lineHeight: cs.lineHeight };
  };
  const near = (a, b, eps = 0.4) => Math.abs(Number(a) - Number(b)) <= eps;

  // Open the sidebar panel too so both lyric surfaces are live.
  state.player.panelOpen = true;
  state.player.panelTab = 'lyrics';
  state.player.lyrics = { ...lyrics };
  s.emit('panel:update');
  await sleep(650);
  await sleep(1200); // let the earlier wheel input window expire
  await setLine(10, 650);

  results.typography = {
    defaults: {
      vars: { base: rootVar('--lyric-base'), full: rootVar('--lyric-full'), spacing: rootVar('--lyric-spacing') },
      sidebar: lyricStyle('#panelBody .lyric-line'),
      full: lyricStyle('#fullPlayer .lyrics-scroll .lyric-line'),
    },
  };
  check(
    'default lyric typography reaches the sidebar (base) and Full Player (full)',
    results.typography.defaults.vars.base === '17px' &&
      results.typography.defaults.vars.full === '26px' &&
      results.typography.defaults.vars.spacing === '1.35' &&
      results.typography.defaults.sidebar?.fontSize === '17px' &&
      near(parseFloat(results.typography.defaults.sidebar?.lineHeight), 17 * 1.35) &&
      results.typography.defaults.full?.fontSize === '26px' &&
      near(parseFloat(results.typography.defaults.full?.lineHeight), 26 * 1.35),
    results.typography.defaults
  );

  // Custom 26 px / 1.8 spacing overrides the presets on both surfaces.
  Object.assign(state.settings, {
    lyricsFontSize: 'large',
    lyricsFontSizeCustom: 26,
    lyricsLineSpacing: 'relaxed',
    lyricsLineSpacingCustom: 1.8,
  });
  s.emit('settings:changed', { lyricsFontSizeCustom: 26, lyricsLineSpacingCustom: 1.8 });
  await sleep(300);
  results.typography.custom = {
    vars: { base: rootVar('--lyric-base'), full: rootVar('--lyric-full'), spacing: rootVar('--lyric-spacing') },
    sidebar: lyricStyle('#panelBody .lyric-line'),
    sidebarActive: lyricStyle('#panelBody .lyric-line.active'),
    full: lyricStyle('#fullPlayer .lyrics-scroll .lyric-line'),
    fullActive: lyricStyle('#fullPlayer .lyrics-scroll .lyric-line.active'),
  };
  check(
    'custom 26 px / 1.8 spacing overrides both presets on both surfaces',
    results.typography.custom.vars.base === '26px' &&
      results.typography.custom.vars.full === '39px' &&
      results.typography.custom.vars.spacing === '1.8' &&
      results.typography.custom.sidebar?.fontSize === '26px' &&
      near(parseFloat(results.typography.custom.sidebar?.lineHeight), 26 * 1.8, 0.5) &&
      results.typography.custom.sidebarActive?.fontSize === '26px' &&
      results.typography.custom.full?.fontSize === '39px' &&
      near(parseFloat(results.typography.custom.full?.lineHeight), 39 * 1.8, 0.6) &&
      results.typography.custom.fullActive?.fontSize === '39px',
    results.typography.custom
  );

  // Paint-only highlight: changing the active line leaves every line box in place.
  const lineBoxes = () =>
    Array.from(scroller().querySelectorAll('.lyric-line'))
      .slice(4, 8)
      .map((el) => ({ i: el.dataset.index, top: el.offsetTop, height: el.offsetHeight }));
  const geomA = lineBoxes();
  setLine(6, 0);
  const geomB = lineBoxes();
  results.typography.paintOnly = {
    before: geomA,
    after: geomB,
    active: Number(scroller().querySelector('.lyric-line.active')?.dataset.index ?? -1),
  };
  check(
    'active highlighting is paint-only with no line layout shift',
    JSON.stringify(geomA) === JSON.stringify(geomB) && results.typography.paintOnly.active === 6,
    results.typography.paintOnly
  );
  await sleep(650); // let the line-6 centering animation settle

  // Auto-follow off: highlighting continues, neither scroller moves, no 3 s resume.
  state.settings.lyricsAutoFollow = false;
  s.emit('settings:changed', { lyricsAutoFollow: false });
  await sleep(260);
  const panelBody = $('#panelBody');
  const beforeOff = {
    full: scroller().scrollTop,
    panel: panelBody.scrollTop,
    fullActive: Number(scroller().querySelector('.lyric-line.active')?.dataset.index ?? -1),
    panelActive: Number(panelBody.querySelector('.lyric-line.active')?.dataset.index ?? -1),
  };
  setLine(28, 800);
  scroller().dispatchEvent(new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true }));
  panelBody.dispatchEvent(new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true }));
  await sleep(3400);
  results.autoFollowOff = {
    before: beforeOff,
    after: {
      full: scroller().scrollTop,
      panel: panelBody.scrollTop,
      fullActive: Number(scroller().querySelector('.lyric-line.active')?.dataset.index ?? -1),
      panelActive: Number(panelBody.querySelector('.lyric-line.active')?.dataset.index ?? -1),
      fullActiveCount: scroller().querySelectorAll('.lyric-line.active').length,
    },
  };
  check(
    'auto-follow off advances highlighting without moving either list or resuming after 3 s',
    beforeOff.fullActive === 6 &&
      beforeOff.panelActive === 6 &&
      results.autoFollowOff.after.fullActive === 28 &&
      results.autoFollowOff.after.panelActive === 28 &&
      results.autoFollowOff.after.fullActiveCount === 1 &&
      Math.abs(results.autoFollowOff.after.full - beforeOff.full) <= 1 &&
      Math.abs(results.autoFollowOff.after.panel - beforeOff.panel) <= 1,
    results.autoFollowOff
  );

  // Auto-follow on: recenters both surfaces on the current active line.
  state.settings.lyricsAutoFollow = true;
  s.emit('settings:changed', { lyricsAutoFollow: true });
  await sleep(950);
  const targetOn = expectedTarget(28);
  results.autoFollowOn = {
    full: Math.round(scroller().scrollTop),
    target: Math.round(targetOn),
    panel: Math.round(panelBody.scrollTop),
    fullActive: Number(scroller().querySelector('.lyric-line.active')?.dataset.index ?? -1),
    panelActive: Number(panelBody.querySelector('.lyric-line.active')?.dataset.index ?? -1),
  };
  check(
    'auto-follow on recenters the active line in the Full Player and the sidebar',
    results.autoFollowOn.fullActive === 28 &&
      results.autoFollowOn.panelActive === 28 &&
      Math.abs(results.autoFollowOn.full - results.autoFollowOn.target) <= 3 &&
      results.autoFollowOn.panel > beforeOff.panel + 20,
    results.autoFollowOn
  );

  // Reset typography to the presets and confirm the variables return.
  Object.assign(state.settings, {
    lyricsFontSize: 'medium',
    lyricsFontSizeCustom: null,
    lyricsLineSpacing: 'normal',
    lyricsLineSpacingCustom: null,
  });
  s.emit('settings:changed', { lyricsFontSizeCustom: null, lyricsLineSpacingCustom: null });
  await sleep(260);
  results.typographyReset = {
    vars: { base: rootVar('--lyric-base'), full: rootVar('--lyric-full'), spacing: rootVar('--lyric-spacing') },
    sidebar: lyricStyle('#panelBody .lyric-line'),
    full: lyricStyle('#fullPlayer .lyrics-scroll .lyric-line'),
  };
  check(
    'removing the custom values restores the medium/normal typography',
    results.typographyReset.vars.base === '17px' &&
      results.typographyReset.vars.full === '26px' &&
      results.typographyReset.vars.spacing === '1.35' &&
      results.typographyReset.sidebar?.fontSize === '17px' &&
      results.typographyReset.full?.fontSize === '26px',
    results.typographyReset
  );

  // Leave the app close to how the probe found it.
  state.player.fullOpen = false;
  state.player.panelOpen = false;
  state.player.queue = [];
  state.player.index = -1;
  state.player.current = null;
  state.player.lyrics = null;
  state.player.time = 0;
  s.emit('fullplayer:update');
  s.emit('panel:update');

  results.failures = failures;
  results.pass = failures.length === 0;
  return results;
})()
`;

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
  // Smooth lyric scrolling is rAF-driven and must keep running even when the
  // OS foreground is on another window while the probe runs.
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  if (process.env.PROBE_W && process.env.PROBE_H) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: Number(process.env.PROBE_W),
      height: Number(process.env.PROBE_H),
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3500));
  // Only errors from the reloaded module matter.
  client.errors.length = 0;
  await client.send('Page.bringToFront').catch(() => {});

  const raf = await client.send('Runtime.evaluate', {
    expression: `(async () => Promise.race([
      new Promise((r) => requestAnimationFrame(() => r(true))),
      new Promise((r) => setTimeout(() => r(false), 1500)),
    ]))()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('frames running:', raf.result.value);

  let result = null;
  for (let attempt = 0; attempt < 8 && !result; attempt += 1) {
    try {
      result = await client.send('Runtime.evaluate', {
        expression: EXPRESSION,
        awaitPromise: true,
        returnByValue: true,
      });
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!result) throw new Error('evaluate never succeeded');
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || '')
    );
  }
  console.log(JSON.stringify({ results: result.result.value, errors: client.errors }, null, 2));
  if (client.errors.length) {
    console.error('CONSOLE ERRORS:', client.errors);
    process.exitCode = 1;
  }
  client.close();
})().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  process.exit(1);
});

'use strict';

// Full Player explicit badge probe. Drives a throwaway-profile dev app:
//  - An uppercase explicit title ("BUSSIT") centres the E badge on the cap
//    height of the first title line instead of sitting low near the baseline.
//  - The same alignment holds at the 1100x720 minimum viewport (22px title).
//  - A long title that wraps keeps the badge beside the first line and never
//    pushes past the player column.
//  - Turning off "Show explicit badges" hides the badge without moving the
//    title or changing the title height.
// Uses a throwaway profile and APPDATA outside the repo; no API write happens.
// Run from desktop-app/: node test/fullplayer-badge-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9383);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-fullplayer-badge-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ pass: false, probe: 'fullplayer-badge', error: 'probe watchdog timed out' }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 150000);
watchdog.unref();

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

const OPEN_FULL_PLAYER = String.raw`
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const proto = HTMLMediaElement.prototype;
  proto.load = function () {};
  proto.play = function () { return Promise.resolve(); };
  proto.pause = function () {};
  try {
    Object.defineProperty(proto, 'src', {
      configurable: true,
      get() { return this.__probeSrc || ''; },
      set(value) { this.__probeSrc = value; },
    });
  } catch {}
  window.fetch = () => new Promise(() => {});
  window.__badgeProbe = {
    state,
    emit: s.emit,
    track: {
      id: 'bussitXXXXX',
      title: 'BUSSIT',
      artist: 'Probe Artist',
      artists: [{ name: 'Probe Artist', id: '' }],
      album: { id: 'MPREb_probe', name: 'Probe Album' },
      duration: 180,
      thumb: '',
      explicit: true,
    },
  };
  const track = window.__badgeProbe.track;
  state.player.queue = [track];
  state.player.index = 0;
  state.player.current = track;
  state.player.detachedCurrent = false;
  state.player.playing = true;
  state.player.context = { type: 'probe' };
  state.player.lyrics = { found: true, source: 'Probe', plain: 'Probe lyrics' };
  state.player.lyricsLoading = false;
  state.player.related = [];
  state.player.time = 10;
  state.player.panelOpen = true;
  state.player.panelTab = 'queue';
  state.player.fullOpen = false;
  state.player.fullTab = 'lyrics';
  s.emit('panel:update');
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(700);
  return Boolean(document.querySelector('#fullPlayer:not(.hidden) .full-meta h1 .explicit-badge'));
})()
`;

const MEASURE = String.raw`
(() => {
  const h1 = document.querySelector('#fullPlayer .full-meta h1');
  const title = h1?.querySelector('.title-text');
  const badge = h1?.querySelector('.explicit-badge');
  if (!h1 || !title || !badge) return { missing: true };
  const cs = getComputedStyle(title);
  const size = parseFloat(cs.fontSize);
  const lineHeight = parseFloat(cs.lineHeight);
  const probe = document.createElement('span');
  probe.style.cssText = 'display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline';
  title.insertBefore(probe, title.firstChild);
  const baselineY = probe.getBoundingClientRect().bottom;
  probe.remove();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
  const sample = title.textContent.trim().slice(0, 8);
  const metrics = ctx.measureText(sample);
  const capHeight = metrics.actualBoundingBoxAscent;
  const capCenterY = baselineY - capHeight / 2;
  const badgeRect = badge.getBoundingClientRect();
  const badgeCenterY = badgeRect.top + badgeRect.height / 2;
  const h1Rect = h1.getBoundingClientRect();
  const titleRect = title.getBoundingClientRect();
  const stackRect = document.querySelector('#fullPlayer .full-stack').getBoundingClientRect();
  const firstLineTop = titleRect.top;
  return {
    titleText: title.textContent.trim(),
    fontSize: size,
    lineHeight,
    fontWeight: cs.fontWeight,
    fontFamily: cs.fontFamily,
    baselineY: Number(baselineY.toFixed(2)),
    capHeight: Number(capHeight.toFixed(2)),
    capCenterY: Number(capCenterY.toFixed(2)),
    badgeCenterY: Number(badgeCenterY.toFixed(2)),
    badgeDelta: Number((badgeCenterY - capCenterY).toFixed(2)),
    badgeTop: Number(badgeRect.top.toFixed(2)),
    badgeLeft: Number(badgeRect.left.toFixed(2)),
    badgeWidth: Number(badgeRect.width.toFixed(2)),
    badgeHeight: Number(badgeRect.height.toFixed(2)),
    badgeDisplay: getComputedStyle(badge).display,
    h1Top: Number(h1Rect.top.toFixed(2)),
    h1Height: Number(h1Rect.height.toFixed(2)),
    h1Width: Number(h1Rect.width.toFixed(2)),
    titleLeft: Number(titleRect.left.toFixed(2)),
    titleWidth: Number(titleRect.width.toFixed(2)),
    titleHeight: Number(titleRect.height.toFixed(2)),
    titleLines: Math.max(1, Math.round(titleRect.height / lineHeight)),
    firstLineTop: Number(firstLineTop.toFixed(2)),
    badgeRight: Number(badgeRect.right.toFixed(2)),
    stackRight: Number(stackRect.right.toFixed(2)),
    h1Right: Number(h1Rect.right.toFixed(2)),
    titleBadgeGap: Number((badgeRect.left - titleRect.right).toFixed(2)),
  };
})()
`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  let booted = false;
  for (let i = 0; i < 120 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#pbPlay') && document.querySelector('#view')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(150);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  const opened = await cdp.evaluate(OPEN_FULL_PLAYER);
  if (!opened) throw new Error('Full Player explicit title did not open');

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const results = {};

  results.initial = await cdp.evaluate(MEASURE);
  check('uppercase title renders with the E badge', results.initial.titleText === 'BUSSIT' && !results.initial.missing, results.initial);
  check(
    'E badge centres on the uppercase cap height',
    Math.abs(results.initial.badgeDelta) <= 1,
    { delta: results.initial.badgeDelta, capCenterY: results.initial.capCenterY, badgeCenterY: results.initial.badgeCenterY }
  );
  check(
    'badge sits beside the title with the 9px gap',
    Math.abs(results.initial.titleBadgeGap - 9) <= 0.75 && results.initial.badgeLeft > results.initial.titleLeft,
    { gap: results.initial.titleBadgeGap, badgeLeft: results.initial.badgeLeft, titleLeft: results.initial.titleLeft }
  );

  // Minimum supported window viewport: the title clamps down to 22px.
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1100,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  }).catch(() => {});
  await sleep(400);
  results.minViewport = await cdp.evaluate(MEASURE);
  check(
    'badge stays centred at the 1100x720 minimum viewport',
    results.minViewport.fontSize <= 22.01 && Math.abs(results.minViewport.badgeDelta) <= 1,
    results.minViewport
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await sleep(350);

  // Long explicit title wraps; badge stays with the first line and inside the column.
  await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const { state, emit, track } = window.__badgeProbe;
    state.player.current = {
      ...track,
      id: 'longtitleX1',
      title: 'A VERY LONG EXPLICIT SONG TITLE THAT KEEPS RUNNING AND RUNNING AND RUNNING AND RUNNING UNTIL IT WRAPS ACROSS LINES',
    };
    state.player.queue = [state.player.current];
    state.player.lyrics = { found: true, source: 'Probe', plain: 'Probe lyrics' };
    state.player.lyricsLoading = false;
    emit('player:track');
    await sleep(450);
  })()`);
  results.longTitle = await cdp.evaluate(MEASURE);
  check(
    'wrapped explicit title keeps the badge on the first line inside the column',
    results.longTitle.titleLines > 1 &&
      results.longTitle.badgeTop >= results.longTitle.firstLineTop - 0.5 &&
      results.longTitle.badgeCenterY < results.longTitle.firstLineTop + results.longTitle.lineHeight &&
      results.longTitle.badgeRight <= results.longTitle.stackRight + 0.5 &&
      results.longTitle.badgeRight <= results.longTitle.h1Right + 0.5,
    results.longTitle
  );
  check(
    'wrapped explicit title stays inside the player column',
    results.longTitle.h1Right <= results.longTitle.stackRight + 0.5 &&
      results.longTitle.titleWidth > 0 &&
      results.longTitle.badgeLeft > results.longTitle.titleLeft &&
      Math.abs(results.longTitle.badgeDelta) <= 1,
    results.longTitle
  );

  // Hidden explicit badges disappear without shifting the title.
  await cdp.evaluate(`(async () => {
    const { state, emit, track } = window.__badgeProbe;
    document.body.classList.add('hide-explicit');
    state.player.current = { ...track };
    state.player.queue = [state.player.current];
    emit('player:track');
    await new Promise((resolve) => setTimeout(resolve, 350));
  })()`);
  results.hidden = await cdp.evaluate(MEASURE);
  await cdp.evaluate("document.body.classList.remove('hide-explicit')");
  check(
    'hidden explicit badge leaves the title position and height unchanged',
    results.hidden.badgeDisplay === 'none' &&
      Math.abs(results.hidden.titleLeft - results.initial.titleLeft) <= 0.5 &&
      Math.abs(results.hidden.h1Height - results.initial.h1Height) <= 0.5 &&
      results.hidden.h1Width === results.initial.h1Width,
    { hidden: results.hidden, initial: results.initial }
  );

  // Patching the track (next/previous) keeps the fixed flex title layout.
  await cdp.evaluate(`(async () => {
    const { state, emit } = window.__badgeProbe;
    const next = { ...state.player.current, id: 'patchedXXXX', title: 'BUSSIT', explicit: true };
    state.player.current = next;
    state.player.queue = [next];
    state.player.index = 0;
    emit('fullplayer:update');
    await new Promise((resolve) => setTimeout(resolve, 350));
  })()`);
  results.patched = await cdp.evaluate(MEASURE);
  check(
    'badge stays centred after an in-place track patch',
    Math.abs(results.patched.badgeDelta) <= 1,
    results.patched
  );

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no renderer console or page errors', detail: cdp.consoleErrors });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'fullplayer-badge',
    failures,
    results,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  } else {
    console.log('fullplayer badge probe: all checks passed');
  }
  cdp.ws.close();
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({ pass: false, probe: 'fullplayer-badge', error: error.message }));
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

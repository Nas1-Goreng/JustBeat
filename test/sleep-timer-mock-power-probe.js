'use strict';

// End-to-end sleep-timer probe for the mocked OS power path.
//
// It launches its own dev app with MOCK_OS_POWER=true (and --mock-os-power as a
// second signal). The main-process handler logs the command and returns
// { ok:true, mocked:true } instead of calling shutdown or rundll32, so this
// probe may safely let the full 10-second countdown reach zero.
//
// Run from desktop-app: node test/sleep-timer-mock-power-probe.js
//
// Safety: the probe first asks the read-only `app:system-power-status` IPC
// whether mock mode is active, without invoking a power action. If it reports
// false it aborts before any timer exists, so a misconfigured build cannot shut
// down the machine.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = path.resolve(__dirname, '..');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9351;
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-mock-power-profile-'));
const APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-mock-power-appdata-'));
const OUT = path.join(os.tmpdir(), 'jb-sleep-shots');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

fs.mkdirSync(OUT, { recursive: true });

let mainLog = '';
const child = spawn(
  ELECTRON,
  [
    '.',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--mock-os-power',
  ],
  {
    cwd: APP_DIR,
    env: { ...process.env, MOCK_OS_POWER: 'true', APPDATA },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }
);
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  mainLog += chunk;
});
child.stderr.on('data', (chunk) => {
  mainLog += chunk;
});

async function findTarget() {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await response.json();
      const page = targets.find(
        (entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:')
      );
      if (page) return page;
    } catch {
      // App still booting.
    }
    await sleep(250);
  }
  throw new Error(`No page target on ${PORT}`);
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      const data = JSON.parse(event.data);
      if (data.id && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result);
      }
    });
  }

  ready() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(detail);
    }
    return result.result?.value;
  }

  async shot(name) {
    const result = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    return file;
  }

  close() {
    this.ws.close();
  }
}

function assert(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

function assertEqual(label, actual, expected) {
  assert(label, JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual));
}

function countMockLines(command) {
  const needle = `[Mock System Power] Would have executed: ${command}`;
  return mainLog.split(needle).length - 1;
}

async function stopApp() {
  try {
    await Promise.race([sleep(1500), new Promise((resolve) => child.once('exit', resolve))]);
  } catch {
    // Ignore.
  }
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  try {
    fs.rmSync(PROFILE, { recursive: true, force: true });
    fs.rmSync(APPDATA, { recursive: true, force: true });
  } catch {
    // Electron may still hold a file; the temp folder is disposable.
  }
}

(async () => {
  const target = await findTarget();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  for (let attempt = 0; attempt < 80; attempt += 1) {
    const ready = await cdp.evaluate(
      `Boolean(document.querySelector('#pbSleep') && window.desktop && window.desktop.systemPower && window.desktop.systemPowerStatus)`
    );
    if (ready) break;
    await sleep(250);
  }

  // ---------------------------------------------------------------------
  // The guard must run first and must never invoke a power action. The
  // read-only status IPC reports the same MOCK_OS_POWER constant the handler
  // branches on, so if it says mocked:false we abort while nothing exists to
  // shut down. Only after that is the mocked handler itself exercised.
  // ---------------------------------------------------------------------
  console.log('--- mock IPC guard ---');
  const status = JSON.parse(
    await cdp.evaluate(`(async () => JSON.stringify(await window.desktop.systemPowerStatus()))()`)
  );
  console.log('power status IPC', status);
  if (status?.mocked !== true) {
    console.error('FATAL: mock mode is NOT active. Aborting before any power call.');
    console.error('Main log so far:\n' + mainLog);
    cdp.close();
    await stopApp();
    process.exit(1);
  }
  assert('status IPC reports mocked', status.mocked === true);

  const direct = JSON.parse(
    await cdp.evaluate(`(async () => JSON.stringify(await window.desktop.systemPower('shutdown')))()`)
  );
  console.log('direct shutdown IPC', direct);
  assert('shutdown IPC reports mocked', direct.ok === true && direct.mocked === true);

  const sleepIpc = JSON.parse(
    await cdp.evaluate(`(async () => JSON.stringify(await window.desktop.systemPower('sleep')))()`)
  );
  console.log('direct sleep IPC', sleepIpc);
  assert('sleep IPC reports mocked', sleepIpc.ok === true && sleepIpc.mocked === true);

  const invalid = JSON.parse(
    await cdp.evaluate(`(async () => JSON.stringify(await window.desktop.systemPower('nope')))()`)
  );
  assertEqual('invalid action rejected', invalid.ok, false);

  await sleep(300);
  assert(
    'main log has mocked shutdown command',
    countMockLines('shutdown /s /t 0') >= 1,
    mainLog.trim().split(/\r?\n/).slice(-4).join(' | ')
  );
  assert(
    'main log has mocked sleep command',
    countMockLines('rundll32.exe powrprof.dll,SetSuspendState 0,1,0') >= 1
  );
  assert('no real execution log', !mainLog.includes('[system-power] Executed'));

  // ---------------------------------------------------------------------
  // End-to-end UI path: Time mode, Shut down, hold-to-start, fast-forward the
  // one-minute timer, let the 10-second countdown reach zero, verify the mock.
  // ---------------------------------------------------------------------
  console.log('--- countdown -> mocked shutdown ---');
  const held = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      st.cancelSleepTimer();
      document.querySelector('#pbSleep').click();
      const form = document.querySelector('#sleepTimerForm');
      form.querySelector('input[name="sleepMode"][value="time"]').click();
      form.querySelector('input[name="sleepAction"][value="shutdown"]').click();
      const minutes = form.querySelector('#sleepMinutes');
      minutes.value = '1';
      minutes.dispatchEvent(new Event('input', { bubbles: true }));
      const button = document.querySelector('#sleepStartBtn');
      button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      return JSON.stringify({ held: true });
    })()`)
  );
  console.log('hold', held);
  await sleep(1900);
  await cdp.evaluate(
    `document.querySelector('#sleepStartBtn')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true })); 'released'`
  );
  await sleep(300);
  const started = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      return JSON.stringify({ snapshot: st.getSleepSnapshot(), toast: document.querySelector('#toastRoot').textContent });
    })()`)
  );
  console.log('started', started);
  assert('timer active after hold', started.snapshot.active === true);
  assertEqual('shutdown action selected', started.snapshot.action, 'shutdown');
  assert(
    'modal closed after hold start',
    await cdp.evaluate(`!document.querySelector('#modalRoot').classList.contains('open')`)
  );

  // Fast-forward the one-minute deadline, then let the real 10-second power
  // countdown run against the mocked handler.
  await cdp.evaluate(`(() => {
    window.__mockRealNow = Date.now;
    window.__mockOffset = 60_001;
    Date.now = () => window.__mockRealNow.call(Date) + window.__mockOffset;
    return 'fast-forward';
  })()`);
  await sleep(600);
  const countdown = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      return JSON.stringify({
        phase: st.getSleepSnapshot().phase,
        overlay: Boolean(document.querySelector('#powerCountdown')),
        number: document.querySelector('[data-power-number]')?.textContent || '',
      });
    })()`)
  );
  console.log('countdown', countdown);
  assertEqual('entered power countdown', countdown.phase, 'power-countdown');
  assert('full-screen countdown visible', countdown.overlay === true);
  console.log('shot', await cdp.shot('08-mock-power-countdown.png'));

  const mockedBefore = countMockLines('shutdown /s /t 0');
  console.log('waiting 10.5s for the countdown to reach the mock handler...');
  await sleep(10500);
  await sleep(400);
  const finished = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const result = {
        active: st.getSleepSnapshot().active,
        overlay: Boolean(document.querySelector('#powerCountdown')),
        toast: document.querySelector('#toastRoot').textContent.trim(),
      };
      Date.now = window.__mockRealNow;
      delete window.__mockRealNow;
      delete window.__mockOffset;
      return JSON.stringify(result);
    })()`)
  );
  console.log('finished', finished);
  assertEqual('timer cleared after mock execution', finished.active, false);
  assert('countdown overlay removed', finished.overlay === false);
  assert(
    'toast says the power action was simulated',
    finished.toast.includes('Shutdown simulated (mock build).'),
    finished.toast
  );
  assert(
    'mock handler received the shutdown command',
    countMockLines('shutdown /s /t 0') === mockedBefore + 1,
    `before ${mockedBefore}, log ${mainLog.trim().split(/\r?\n/).slice(-3).join(' | ')}`
  );
  assert('still no real execution log', !mainLog.includes('[system-power] Executed'));

  // ---------------------------------------------------------------------
  // Cancel during the power countdown must clear the interval before it fires.
  // ---------------------------------------------------------------------
  console.log('--- cancel during power countdown ---');
  await cdp.evaluate(`(async () => {
    const st = await import('/js/sleep-timer.js');
    st.startSleepTimer({
      mode: 'time', minutes: 1, action: 'shutdown', waitForTrackEnd: false,
      fadeOut: false, countSkipped: true,
    });
    window.__mockRealNow = Date.now;
    window.__mockOffset = 60_001;
    Date.now = () => window.__mockRealNow.call(Date) + window.__mockOffset;
    return 'started';
  })()`);
  await sleep(500);
  assert(
    'second countdown visible before cancel',
    await cdp.evaluate(`Boolean(document.querySelector('#powerCountdown'))`)
  );
  const cancelledBefore = countMockLines('shutdown /s /t 0');
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await sleep(500);
  const cancelled = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const result = {
        active: st.getSleepSnapshot().active,
        overlay: Boolean(document.querySelector('#powerCountdown')),
      };
      Date.now = window.__mockRealNow;
      delete window.__mockRealNow;
      delete window.__mockOffset;
      return JSON.stringify(result);
    })()`)
  );
  console.log('cancelled', cancelled);
  assertEqual('Escape cancels the countdown', cancelled.active, false);
  assert('Escape removes the overlay', cancelled.overlay === false);
  assert(
    'cancel never reaches the mock handler',
    countMockLines('shutdown /s /t 0') === cancelledBefore
  );

  // ---------------------------------------------------------------------
  // Edge cases.
  // ---------------------------------------------------------------------
  console.log('--- timer overlap / interval cleanup ---');
  const overlap = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      st.cancelSleepTimer();
      const realSet = window.setInterval;
      const realClear = window.clearInterval;
      const live = new Set();
      window.setInterval = function (...args) {
        const id = realSet.apply(this, args);
        live.add(id);
        return id;
      };
      window.clearInterval = function (id) {
        live.delete(id);
        return realClear.call(this, id);
      };
      const a = st.startSleepTimer({ mode: 'time', minutes: 1, action: 'pause', fadeOut: false, waitForTrackEnd: false });
      const afterA = live.size;
      const b = st.startSleepTimer({ mode: 'time', minutes: 2, action: 'pause', fadeOut: false, waitForTrackEnd: false });
      const afterB = live.size;
      const minutes = st.getSleepConfig().minutes;
      st.cancelSleepTimer();
      const afterCancel = live.size;
      window.setInterval = realSet;
      window.clearInterval = realClear;
      return JSON.stringify({ okA: a.ok, okB: b.ok, afterA, afterB, afterCancel, minutes });
    })()`)
  );
  console.log('overlap', overlap);
  assertEqual('first timer owns one interval', overlap.afterA, 1);
  assertEqual('replacement clears the old interval', overlap.afterB, 1);
  assertEqual('replacement uses the new duration', overlap.minutes, 2);
  assertEqual('cancel clears the last interval', overlap.afterCancel, 0);

  console.log('--- zero inputs clamp to 1 ---');
  const zero = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      state.state.player.current = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 60 };
      state.state.player.queue = [state.state.player.current];
      state.state.player.index = 0;
      document.querySelector('#pbSleep').click();
      const form = document.querySelector('#sleepTimerForm');
      form.querySelector('input[name="sleepMode"][value="time"]').click();
      form.querySelector('input[name="sleepAction"][value="pause"]').click();
      const minutes = form.querySelector('#sleepMinutes');
      minutes.value = '0';
      minutes.dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('#sleepStartBtn').click();
      const afterZeroMinutes = st.getSleepConfig().minutes;
      st.cancelSleepTimer();
      document.querySelector('#pbSleep').click();
      const tracksForm = document.querySelector('#sleepTimerForm');
      tracksForm.querySelector('input[name="sleepMode"][value="tracks"]').click();
      tracksForm.querySelector('input[name="sleepAction"][value="pause"]').click();
      const tracks = tracksForm.querySelector('#sleepTracks');
      tracks.value = '-4';
      tracks.dispatchEvent(new Event('input', { bubbles: true }));
      tracksForm.querySelector('#sleepStartBtn').click();
      const afterZeroTracks = st.getSleepConfig().tracks;
      st.cancelSleepTimer();
      state.state.player.current = null;
      state.state.player.queue = [];
      state.state.player.index = 0;
      return JSON.stringify({ afterZeroMinutes, afterZeroTracks });
    })()`)
  );
  console.log('zero clamp', zero);
  assertEqual('0 minutes clamps to 1', zero.afterZeroMinutes, 1);
  assertEqual('negative tracks clamp to 1', zero.afterZeroTracks, 1);
  await cdp.evaluate(`document.querySelector('[data-modal="cancel"]')?.click(); 'close'`);
  await sleep(200);

  console.log('--- cancel during fade restores volume ---');
  const fadeCancel = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      const logs = [];
      const originalLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) logs.push(line);
        originalLog.apply(console, args);
      };
      let fakePaused = false;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__edgeRealNow = realNow;
      window.__edgeOffset = 0;
      Date.now = () => realNow.call(Date) + window.__edgeOffset;
      st.startSleepTimer({ mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: false, fadeOut: true, fadeOutSeconds: 5 });
      window.__edgeOffset = 60_001;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const phase = st.getSleepSnapshot().phase;
      const mid = player.getVolume();
      st.cancelSleepTimer();
      const restored = player.getVolume();
      console.log = originalLog;
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__edgeRealNow;
      delete window.__edgeOffset;
      player.setVolume(1, false);
      return JSON.stringify({ phase, mid, restored, logs });
    })()`)
  );
  console.log('fade cancel', fadeCancel);
  assertEqual('fade was running before cancel', fadeCancel.phase, 'fading');
  assert('fade lowered the volume', fadeCancel.mid < 0.8, String(fadeCancel.mid));
  assert(
    'cancel during fade restores the volume immediately',
    Math.abs(fadeCancel.restored - 0.8) < 0.001,
    String(fadeCancel.restored)
  );
  assert(
    'fade step log uses the exact format',
    fadeCancel.logs.some((line) => /^\[SleepTimer\] Fading volume step: \d\.\d{2}$/.test(line)),
    fadeCancel.logs.join(' | ')
  );

  console.log('--- pause during fade finishes and restores ---');
  const fadePause = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      const logs = [];
      const originalLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) logs.push(line);
        originalLog.apply(console, args);
      };
      let fakePaused = false;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__edgeRealNow = realNow;
      window.__edgeOffset = 0;
      Date.now = () => realNow.call(Date) + window.__edgeOffset;
      st.startSleepTimer({ mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: false, fadeOut: true, fadeOutSeconds: 5 });
      window.__edgeOffset = 60_001;
      await new Promise((resolve) => setTimeout(resolve, 400));
      const phaseBefore = st.getSleepSnapshot().phase;
      const mid = player.getVolume();
      fakePaused = true;
      state.emit('player:update');
      const result = {
        phaseBefore,
        mid,
        active: st.getSleepSnapshot().active,
        restored: player.getVolume(),
        logs,
      };
      console.log = originalLog;
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__edgeRealNow;
      delete window.__edgeOffset;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('fade pause', fadePause);
  assertEqual('fade was running before the pause', fadePause.phaseBefore, 'fading');
  assertEqual('manual pause ends the timer', fadePause.active, false);
  assert(
    'manual pause restores the volume',
    Math.abs(fadePause.restored - 0.8) < 0.001,
    String(fadePause.restored)
  );
  assert(
    'fade complete log is exact',
    fadePause.logs.includes('[SleepTimer] Fade complete. Restoring volume.'),
    fadePause.logs.join(' | ')
  );

  console.log('--- near-end stop never advances the queue ---');
  const nearEnd = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      let fakePaused = false;
      let fakeTime = 95;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      Object.defineProperty(audio, 'duration', { configurable: true, get: () => 100 });
      Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => fakeTime });
      const logs = [];
      const originalLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) logs.push(line);
        originalLog.apply(console, args);
      };
      const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      state.state.player.queue = [trackA, trackB];
      state.state.player.index = 0;
      state.state.player.current = trackA;
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__nearRealNow = realNow;
      window.__nearOffset = 0;
      Date.now = () => realNow.call(Date) + window.__nearOffset;
      st.startSleepTimer({
        mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: true,
        fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      window.__nearOffset = 60_001;
      await new Promise((resolve) => setTimeout(resolve, 400));
      const waiting = st.getSleepSnapshot().phase;
      fakeTime = 99.6;
      state.emit('player:time', { time: 99.6, duration: 100 });
      const result = {
        waiting,
        logs,
        active: st.getSleepSnapshot().active,
        index: state.state.player.index,
        current: state.state.player.current?.id || '',
        queueLength: state.state.player.queue.length,
        volume: player.getVolume(),
      };
      console.log = originalLog;
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete audio.duration;
      delete audio.currentTime;
      delete window.__nearRealNow;
      delete window.__nearOffset;
      state.state.player.queue = [];
      state.state.player.index = 0;
      state.state.player.current = null;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('near end', nearEnd);
  assertEqual('deadline moves the timer to waiting', nearEnd.waiting, 'waiting');
  assert(
    'timer hit 0 log is exact',
    nearEnd.logs.includes('[SleepTimer] Timer hit 0. Waiting for track end...'),
    nearEnd.logs.join(' | ')
  );
  assert(
    'near-end pause log is exact',
    nearEnd.logs.includes('[SleepTimer] Track reached end (or near end). Executing pause...'),
    nearEnd.logs.join(' | ')
  );
  assertEqual('near-end stop ends the timer', nearEnd.active, false);
  assertEqual('near-end stop keeps the queue index', nearEnd.index, 0);
  assertEqual('near-end stop keeps the current track', nearEnd.current, 'aaaaaaaaaaa');
  assertEqual('near-end stop keeps both queue tracks', nearEnd.queueLength, 2);
  assert(
    'near-end stop restores the volume',
    Math.abs(nearEnd.volume - 0.8) < 0.001,
    String(nearEnd.volume)
  );

  console.log('--- ended at/after the deadline does not advance ---');
  const lateEnd = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => false });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      const logs = [];
      const originalLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) logs.push(line);
        originalLog.apply(console, args);
      };
      const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      state.state.player.queue = [trackA, trackB];
      state.state.player.index = 0;
      state.state.player.current = trackA;
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__lateRealNow = realNow;
      window.__lateOffset = 0;
      Date.now = () => realNow.call(Date) + window.__lateOffset;
      st.startSleepTimer({
        mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: true,
        fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      window.__lateOffset = 60_001;
      audio.dispatchEvent(new Event('ended'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = {
        logs,
        active: st.getSleepSnapshot().active,
        index: state.state.player.index,
        current: state.state.player.current?.id || '',
        queueLength: state.state.player.queue.length,
      };
      console.log = originalLog;
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__lateRealNow;
      delete window.__lateOffset;
      state.state.player.queue = [];
      state.state.player.index = 0;
      state.state.player.current = null;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('late ended', lateEnd);
  assert('ended at the deadline stops the timer', lateEnd.active === false);
  assertEqual('ended at the deadline keeps the queue index', lateEnd.index, 0);
  assertEqual('ended at the deadline keeps the current track', lateEnd.current, 'aaaaaaaaaaa');
  assertEqual('ended at the deadline keeps both tracks', lateEnd.queueLength, 2);
  assert(
    'late ended logs the wait and pause',
    lateEnd.logs.includes('[SleepTimer] Timer hit 0. Waiting for track end...') &&
      lateEnd.logs.includes('[SleepTimer] Track reached end (or near end). Executing pause...'),
    lateEnd.logs.join(' | ')
  );

  console.log('--- automatic next after the deadline is blocked ---');
  const autoNext = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => false });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      state.state.player.queue = [trackA, trackB];
      state.state.player.index = 0;
      state.state.player.current = trackA;
      const realNow = Date.now;
      window.__autoRealNow = realNow;
      window.__autoOffset = 0;
      Date.now = () => realNow.call(Date) + window.__autoOffset;
      st.startSleepTimer({
        mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: true,
        fadeOut: false, countSkipped: true,
      });
      window.__autoOffset = 60_001;
      player.next(true);
      const result = {
        index: state.state.player.index,
        current: state.state.player.current?.id || '',
        phase: st.getSleepSnapshot().phase,
        active: st.getSleepSnapshot().active,
      };
      st.cancelSleepTimer();
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__autoRealNow;
      delete window.__autoOffset;
      state.state.player.queue = [];
      state.state.player.index = 0;
      state.state.player.current = null;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('auto next', autoNext);
  assertEqual('deadline turns an automatic next into waiting', autoNext.phase, 'waiting');
  assertEqual('automatic next keeps the queue index', autoNext.index, 0);
  assertEqual('automatic next keeps the current track', autoNext.current, 'aaaaaaaaaaa');

  console.log('--- track change during fade finishes and restores ---');
  const fadeTrack = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = await import('/js/state.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      let fakePaused = false;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__edgeRealNow = realNow;
      window.__edgeOffset = 0;
      Date.now = () => realNow.call(Date) + window.__edgeOffset;
      st.startSleepTimer({ mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: false, fadeOut: true, fadeOutSeconds: 5 });
      window.__edgeOffset = 60_001;
      await new Promise((resolve) => setTimeout(resolve, 400));
      const phaseBefore = st.getSleepSnapshot().phase;
      const mid = player.getVolume();
      state.emit('player:track', { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 60 });
      const result = {
        phaseBefore,
        mid,
        active: st.getSleepSnapshot().active,
        restored: player.getVolume(),
      };
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__edgeRealNow;
      delete window.__edgeOffset;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('fade track', fadeTrack);
  assertEqual('fade was running before the track change', fadeTrack.phaseBefore, 'fading');
  assertEqual('track change ends the timer', fadeTrack.active, false);
  assert(
    'track change restores the volume',
    Math.abs(fadeTrack.restored - 0.8) < 0.001,
    String(fadeTrack.restored)
  );

  console.log('--- page hide cleanup ---');
  const hidden = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      st.cancelSleepTimer();
      const audio = player.audio;
      let fakePaused = false;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      player.setVolume(0.8, false);
      const realNow = Date.now;
      window.__edgeRealNow = realNow;
      window.__edgeOffset = 0;
      Date.now = () => realNow.call(Date) + window.__edgeOffset;
      st.startSleepTimer({ mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: false, fadeOut: true, fadeOutSeconds: 5 });
      window.__edgeOffset = 60_001;
      await new Promise((resolve) => setTimeout(resolve, 400));
      const volume = player.getVolume();
      window.dispatchEvent(new Event('pagehide'));
      const result = {
        volume,
        active: st.getSleepSnapshot().active,
        restored: player.getVolume(),
      };
      Date.now = realNow;
      delete audio.paused;
      delete audio.ended;
      delete window.__edgeRealNow;
      delete window.__edgeOffset;
      player.setVolume(1, false);
      return JSON.stringify(result);
    })()`)
  );
  console.log('pagehide', hidden);
  assertEqual('page hide clears the session', hidden.active, false);
  assert(
    'page hide restores a faded volume',
    Math.abs(hidden.restored - 0.8) < 0.001,
    String(hidden.restored)
  );

  console.log('--- pre-emptive fade in End of queue and Tracks modes ---');
  const preFade = JSON.parse(
    await cdp.evaluate(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const state = (await import('/js/state.js')).state;
      const player = await import('/js/player.js');
      const audio = player.audio;
      st.cancelSleepTimer();
      let fakePaused = false;
      let fakeEnded = false;
      let fakeTime = 96;
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => fakePaused });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => fakeEnded });
      Object.defineProperty(audio, 'duration', { configurable: true, get: () => 100 });
      Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => fakeTime });
      const logs = [];
      const originalLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) logs.push(line);
        originalLog.apply(console, args);
      };
      const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      const trackC = { id: 'ccccccccccc', title: 'C', artist: 'X', duration: 100 };
      const setup = (queue, index) => {
        st.cancelSleepTimer();
        logs.length = 0;
        fakePaused = false;
        fakeEnded = false;
        fakeTime = 96;
        state.player.queue = queue;
        state.player.index = index;
        state.player.current = queue[index];
        state.player.detachedCurrent = false;
        state.player.repeat = 'off';
        player.setVolume(0.8, false);
      };

      setup([trackA, trackB], 1);
      st.startSleepTimer({
        mode: 'queue-end', action: 'pause', fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 850));
      const queueMid = { phase: st.getSleepSnapshot().phase, volume: player.getVolume() };
      fakeTime = 99.6;
      await new Promise((resolve) => setTimeout(resolve, 450));
      const queueEnd = {
        mid: queueMid,
        active: st.getSleepSnapshot().active,
        volume: player.getVolume(),
        index: state.player.index,
        current: state.player.current?.id || '',
        queueLength: state.player.queue.length,
        logs: logs.slice(),
      };

      setup([trackA, trackB], 1);
      st.startSleepTimer({
        mode: 'queue-end', action: 'pause', fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 850));
      player.addToQueue(trackC);
      const extend = {
        phase: st.getSleepSnapshot().phase,
        active: st.getSleepSnapshot().active,
        volume: player.getVolume(),
        queueLength: state.player.queue.length,
        logs: logs.slice(),
      };
      st.cancelSleepTimer();

      setup([trackA, trackB], 0);
      st.startSleepTimer({
        mode: 'tracks', tracks: 1, action: 'pause', waitForTrackEnd: true,
        fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 850));
      const tracksMid = { phase: st.getSleepSnapshot().phase, volume: player.getVolume() };
      fakeTime = 99.6;
      await new Promise((resolve) => setTimeout(resolve, 450));
      const tracksEnd = {
        mid: tracksMid,
        active: st.getSleepSnapshot().active,
        volume: player.getVolume(),
        index: state.player.index,
        current: state.player.current?.id || '',
        logs: logs.slice(),
      };

      st.cancelSleepTimer();
      console.log = originalLog;
      delete audio.paused;
      delete audio.ended;
      delete audio.duration;
      delete audio.currentTime;
      state.player.queue = [];
      state.player.index = 0;
      state.player.current = null;
      state.player.detachedCurrent = false;
      player.setVolume(1, false);
      return JSON.stringify({ queueEnd, extend, tracksEnd });
    })()`)
  );
  console.log('pre-fade', preFade);
  assertEqual('queue-end pre-fade enters fading', preFade.queueEnd.mid.phase, 'fading');
  assert(
    'queue-end pre-fade lowers volume',
    preFade.queueEnd.mid.volume < 0.79 && preFade.queueEnd.mid.volume > 0,
    String(preFade.queueEnd.mid.volume)
  );
  assert(
    'queue-end pre-fade pauses at the end without advancing',
    preFade.queueEnd.active === false &&
      preFade.queueEnd.index === 1 &&
      preFade.queueEnd.current === 'bbbbbbbbbbb' &&
      preFade.queueEnd.queueLength === 2,
    JSON.stringify(preFade.queueEnd)
  );
  assert(
    'queue-end pre-fade restores volume',
    Math.abs(preFade.queueEnd.volume - 0.8) < 0.001,
    String(preFade.queueEnd.volume)
  );
  assert(
    'queue-end pre-fade logs fade and completion',
    preFade.queueEnd.logs.some((line) => line.startsWith('[SleepTimer] Fading out')) &&
      preFade.queueEnd.logs.includes('[SleepTimer] Fade complete. Restoring volume.'),
    preFade.queueEnd.logs.join(' | ')
  );
  assert(
    'adding a song cancels the queue-end fade and restores volume',
    preFade.extend.phase === 'active' &&
      preFade.extend.active === true &&
      preFade.extend.queueLength === 3 &&
      Math.abs(preFade.extend.volume - 0.8) < 0.001,
    JSON.stringify(preFade.extend)
  );
  assert(
    'queue extension logs the cancelled fade',
    preFade.extend.logs.includes('[SleepTimer] Queue extended. Cancelled fade. Restoring volume.'),
    preFade.extend.logs.join(' | ')
  );
  assertEqual('tracks pre-fade enters fading', preFade.tracksEnd.mid.phase, 'fading');
  assert(
    'tracks pre-fade lowers volume',
    preFade.tracksEnd.mid.volume < 0.79 && preFade.tracksEnd.mid.volume > 0,
    String(preFade.tracksEnd.mid.volume)
  );
  assert(
    'tracks pre-fade pauses at the final track without advancing',
    preFade.tracksEnd.active === false &&
      preFade.tracksEnd.index === 0 &&
      preFade.tracksEnd.current === 'aaaaaaaaaaa',
    JSON.stringify(preFade.tracksEnd)
  );
  assert(
    'tracks pre-fade restores volume',
    Math.abs(preFade.tracksEnd.volume - 0.8) < 0.001,
    String(preFade.tracksEnd.volume)
  );

  // Final audit: only mock lines were logged for the entire run.
  assert('no real OS power command was logged', !mainLog.includes('[system-power] Executed'));
  console.log('mock log lines:', mainLog.split(/\r?\n/).filter((line) => line.includes('Mock System Power')).length);

  try {
    await cdp.evaluate(`window.desktop.close()`);
  } catch {
    // Window may already be closing.
  }
  await sleep(800);
  cdp.close();
  await stopApp();
  console.log(process.exitCode ? 'RESULT: FAIL' : 'RESULT: PASS');
})().catch(async (error) => {
  console.error('PROBE ERROR', error);
  console.error('Main log:\n' + mainLog);
  await stopApp();
  process.exit(1);
});

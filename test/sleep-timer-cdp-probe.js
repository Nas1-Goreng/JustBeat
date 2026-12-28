'use strict';

// Throwaway CDP probe for the sleep timer. Requires the dev app started with
// --remote-debugging-port=9222. Run: node test/sleep-timer-cdp-probe.js
const fs = require('fs');
const path = require('path');
const os = require('os');

const OUT = path.join(os.tmpdir(), 'jb-sleep-shots');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await fetch('http://127.0.0.1:9222/json');
      const targets = await res.json();
      const page = targets.find(
        (entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:')
      );
      if (page) return page;
    } catch {
      // App still booting.
    }
    await sleep(500);
  }
  throw new Error('No page target on 9222');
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
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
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
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(detail);
    }
    return result.result?.value;
  }

  async shot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    return file;
  }
}

function assertEqual(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${
    ok ? '' : ` (expected ${JSON.stringify(expected)})`
  }`);
  if (!ok) process.exitCode = 1;
}

function assert(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

(async () => {
  const target = await findTarget();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.bringToFront').catch(() => {});
  // Timer/overlay transitions need frames even when the OS foreground is on
  // another window while the probe runs.
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Start from a clean module state so remembered sleep config does not leak
  // between probe runs.
  await cdp.send('Page.navigate', { url: target.url });
  await sleep(1500);

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const ready = await cdp.evaluate(
      `Boolean(document.querySelector('#pbSleep') && window.desktop && window.desktop.systemPower)`
    );
    if (ready) break;
    await sleep(500);
  }

  console.log('--- modal ---');
  await cdp.evaluate(`document.querySelector('#pbSleep').click(); 'clicked'`);
  await sleep(400);
  assert(
    'modal open',
    await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)
  );
  assert(
    'header reads Sleep timer',
    (await cdp.evaluate(`document.querySelector('.sleep-head h2').textContent`)) === 'Sleep timer'
  );
  assertEqual(
    'six preset pills',
    await cdp.evaluate(
      `[...document.querySelectorAll('.sleep-preset')].map((node) => node.textContent.trim())`
    ),
    ['5m', '10m', '15m', '30m', '45m', '1h']
  );
  assert(
    'ring shows minutes',
    await cdp.evaluate(`document.querySelector('#sleepMinutes').value === '30' &&
      document.querySelector('.sleep-clock-unit').textContent === 'min'`)
  );
  assert(
    'stops-at line is a clock time',
    /^STOPS AT \d{1,2}:\d{2} (AM|PM)$/.test(
      await cdp.evaluate(`document.querySelector('#sleepStopsAt').textContent`)
    )
  );
  assert(
    'time panel visible',
    await cdp.evaluate(
      `!document.querySelector('[data-sleep-panel="time"]').classList.contains('hidden')`
    )
  );
  assert(
    'tracks panel hidden',
    await cdp.evaluate(
      `document.querySelector('[data-sleep-panel="tracks"]').classList.contains('hidden')`
    )
  );
  assert(
    'finish-current-song card visible in time mode',
    await cdp.evaluate(`document.querySelector('#sleepWaitCard').offsetParent !== null`)
  );
  assert(
    'count-skipped row not visible in time mode',
    await cdp.evaluate(`document.querySelector('#sleepCountRow').offsetParent === null`)
  );
  assert(
    'start button reads Start',
    (await cdp.evaluate(`document.querySelector('.sleep-start-label').textContent`)) === 'Start'
  );
  // Preset pill updates the ring and the stops-at line.
  const presetState = JSON.parse(
    await cdp.evaluate(`(() => {
      const form = document.querySelector('#sleepTimerForm');
      const before = form.querySelector('#sleepStopsAt').textContent;
      const pill = [...form.querySelectorAll('.sleep-preset')].find((node) => node.dataset.sleepPreset === '45');
      pill.click();
      return JSON.stringify({
        value: form.querySelector('#sleepMinutes').value,
        active: pill.classList.contains('active'),
        changed: before !== form.querySelector('#sleepStopsAt').textContent,
      });
    })()`)
  );
  assert('preset sets 45 minutes', presetState.value === '45' && presetState.active);
  assert('preset recomputes stops-at', presetState.changed === true);
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#sleepMinutes');
    input.value = '30';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'reset';
  })()`);
  console.log('shot', await cdp.shot('01-modal-time.png'));
  await cdp.evaluate(
    `document.querySelector('input[name="sleepMode"][value="tracks"]').click(); 'tracks'`
  );
  await sleep(150);
  assert(
    'tracks panel visible',
    await cdp.evaluate(
      `!document.querySelector('[data-sleep-panel="tracks"]').classList.contains('hidden')`
    )
  );
  assert(
    'count-skipped row visible in tracks mode',
    await cdp.evaluate(`document.querySelector('#sleepCountRow').offsetParent !== null`)
  );
  assert(
    'finish-current-song card hidden in tracks mode',
    await cdp.evaluate(`document.querySelector('#sleepWaitCard').offsetParent === null`)
  );
  assert(
    'tracks ring says tracks',
    (await cdp.evaluate(
      `document.querySelector('[data-sleep-panel="tracks"] .sleep-clock-unit').textContent`
    )) === 'tracks'
  );
  console.log('shot', await cdp.shot('02-modal-tracks.png'));

  await cdp.evaluate(
    `document.querySelector('input[name="sleepAction"][value="shutdown"]').click(); 'shutdown'`
  );
  await sleep(150);
  assert(
    'power warning visible',
    await cdp.evaluate(`!document.querySelector('#sleepPowerWarning').classList.contains('hidden')`)
  );
  assert(
    'start button asks for a hold',
    (await cdp.evaluate(`document.querySelector('#sleepStartBtn').textContent`)).includes(
      'Hold to start'
    )
  );
  console.log('shot', await cdp.shot('03-modal-shutdown.png'));

  // Use Tracks mode with a synthetic current track so the held start can reach
  // the power countdown immediately: 1 track, shutdown, then "skip" to the next.
  await cdp.evaluate(`(async () => {
    const state = await import('/js/state.js');
    const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
    const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
    state.state.player.queue = [trackA, trackB];
    state.state.player.index = 0;
    state.state.player.current = trackA;
    document.querySelector('input[name="sleepMode"][value="tracks"]').click();
    document.querySelector('#sleepTracks').value = '1';
    return 'seeded';
  })()`);
  await sleep(150);

  // A short click must not start a system power timer.
  await cdp.evaluate(`document.querySelector('#sleepStartBtn').click(); 'clicked'`);
  await sleep(200);
  assert(
    'short click does not start shutdown timer',
    await cdp.evaluate(
      `document.querySelector('#modalRoot').classList.contains('open') && !document.querySelector('#powerCountdown')`
    )
  );

  // Hold the button for the full duration; the timer should start instantly
  // (no track is playing) and drop into the 10 s power countdown. The probe
  // cancels it before it fires, so no OS power command is ever executed.
  console.log('--- hold to start + power countdown (cancelled before it fires) ---');
  await cdp.evaluate(`(() => {
    const button = document.querySelector('#sleepStartBtn');
    button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    return 'down';
  })()`);
  await sleep(1900);
  assert(
    'sleep timer active after hold',
    await cdp.evaluate(
      `(async () => (await import('/js/sleep-timer.js')).getSleepSnapshot().active)()`
    )
  );
  await cdp.evaluate(`(async () => {
    const state = await import('/js/state.js');
    const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
    state.state.player.current = trackB;
    state.state.player.index = 1;
    state.emit('player:track', trackB);
    return 'skipped';
  })()`);
  await sleep(300);
  const countdown = await cdp.evaluate(
    `(async () => {
      const snap = (await import('/js/sleep-timer.js')).getSleepSnapshot();
      return JSON.stringify({ phase: snap.phase, action: snap.action, seconds: snap.powerSeconds });
    })()`
  );
  console.log('countdown state', countdown);
  assert('power-countdown phase', JSON.parse(countdown).phase === 'power-countdown');
  assert(
    'full-screen countdown visible',
    await cdp.evaluate(
      `Boolean(document.querySelector('#powerCountdown') && document.querySelector('#powerCountdown').classList.contains('show'))`
    )
  );
  assert(
    'countdown title says shutting down',
    (await cdp.evaluate(`document.querySelector('[data-power-title]').textContent`)).includes(
      'Shutting down'
    )
  );
  console.log('shot', await cdp.shot('04-power-countdown.png'));

  await cdp.evaluate(`document.querySelector('[data-power-cancel]').click(); 'cancel'`);
  await sleep(400);
  assert(
    'cancel removes countdown',
    await cdp.evaluate(`!document.querySelector('#powerCountdown')`)
  );
  assert(
    'cancel clears the session',
    await cdp.evaluate(
      `(async () => !(await import('/js/sleep-timer.js')).getSleepSnapshot().active)()`
    )
  );
  assert(
    'moon button not glowing',
    await cdp.evaluate(`!document.querySelector('#pbSleep').classList.contains('active')`)
  );

  // Time mode from the modal: starts on click (no hold) and shows the bar label.
  console.log('--- time mode ---');
  await cdp.evaluate(`document.querySelector('#pbSleep').click(); 'open'`);
  await sleep(300);
  await cdp.evaluate(
    `document.querySelector('input[name="sleepMode"][value="time"]').click();
     document.querySelector('input[name="sleepAction"][value="pause"]').click();
     document.querySelector('#sleepMinutes').value = '30';
     document.querySelector('#sleepStartBtn').click(); 'start'`
  );
  await sleep(400);
  assert(
    'modal closed after start',
    await cdp.evaluate(`!document.querySelector('#modalRoot').classList.contains('open')`)
  );
  assert(
    'moon button active',
    await cdp.evaluate(`document.querySelector('#pbSleep').classList.contains('active')`)
  );
  assert(
    'bar label counts down',
    /^30:00$|^29:59$/.test(await cdp.evaluate(`document.querySelector('#sleep-timer-text').textContent`)),
    await cdp.evaluate(`document.querySelector('#sleep-timer-text').textContent`)
  );
  assert(
    'bar label is visible',
    await cdp.evaluate(`document.querySelector('#sleep-timer-text').offsetParent !== null`)
  );
  assert(
    'tooltip shows remaining time',
    /30:00|29:59/.test(await cdp.evaluate(`document.querySelector('#pbSleep').title`)),
    await cdp.evaluate(`document.querySelector('#pbSleep').title`)
  );
  console.log('shot', await cdp.shot('05-timer-active.png'));

  await cdp.evaluate(`document.querySelector('#pbSleep').click(); 'reopen'`);
  await sleep(300);
  assert(
    'modal shows active timer with stop',
    await cdp.evaluate(
      `Boolean(document.querySelector('.sleep-active [data-modal="sleep-stop"]'))`
    )
  );
  console.log('shot', await cdp.shot('06-modal-active.png'));
  await cdp.evaluate(`document.querySelector('[data-modal="sleep-stop"]').click(); 'stop'`);
  await sleep(250);
  assert(
    'stop timer clears session',
    await cdp.evaluate(
      `(async () => !(await import('/js/sleep-timer.js')).getSleepSnapshot().active)()`
    )
  );

  // Tracks mode without playback is rejected by the modal.
  console.log('--- tracks mode without playback ---');
  await cdp.evaluate(`(async () => {
    const state = await import('/js/state.js');
    state.state.player.queue = [];
    state.state.player.index = 0;
    state.state.player.current = null;
    return 'cleared';
  })()`);
  await cdp.evaluate(`document.querySelector('#pbSleep').click(); 'open'`);
  await sleep(300);
  await cdp.evaluate(
    `document.querySelector('input[name="sleepMode"][value="tracks"]').click();
     document.querySelector('#sleepStartBtn').click(); 'start'`
  );
  await sleep(300);
  assert(
    'tracks mode without a track keeps the modal open',
    await cdp.evaluate(`document.querySelector('#modalRoot').classList.contains('open')`)
  );
  assert(
    'error toast shown',
    (await cdp.evaluate(`document.querySelector('#toastRoot').textContent`)).includes(
      'Play a track'
    )
  );
  await cdp.evaluate(`document.querySelector('[data-modal="cancel"]').click(); 'close'`);

  // Logic probes with synthetic events (no audio source needed).
  console.log('--- tracks logic ---');
  const tracksResult = await cdp.evaluate(`(async () => {
    const state = (await import('/js/state.js'));
    const st = await import('/js/sleep-timer.js');
    const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
    const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
    const trackC = { id: 'ccccccccccc', title: 'C', artist: 'X', duration: 100 };
    state.state.player.queue = [trackA, trackB, trackC];
    state.state.player.index = 0;
    state.state.player.current = trackA;
    const started = st.startSleepTimer({
      mode: 'tracks', tracks: 2, action: 'pause', countSkipped: true,
      waitForTrackEnd: false, fadeOut: false,
    });
    const afterStart = st.getSleepSnapshot().tracksLeft;
    state.state.player.current = trackB;
    state.emit('player:track', trackB);
    const afterSkip = st.getSleepSnapshot().tracksLeft;
    state.state.player.current = trackC;
    state.emit('player:track', trackC);
    const afterSecond = st.getSleepSnapshot();
    return JSON.stringify({ ok: started.ok, afterStart, afterSkip, activeAfterSecond: afterSecond.active, tracksLeft: afterSecond.tracksLeft });
  })()`);
  console.log('tracks state', tracksResult);
  const tracks = JSON.parse(tracksResult);
  assertEqual('tracks start accepted', tracks.ok, true);
  assertEqual('two tracks left at start', tracks.afterStart, 2);
  assertEqual('one skip -> one left', tracks.afterSkip, 1);
  assertEqual('second boundary ends the timer', tracks.activeAfterSecond, false);

  console.log('--- countSkipped=false logic ---');
  const qualified = await cdp.evaluate(`(async () => {
    const state = (await import('/js/state.js'));
    const st = await import('/js/sleep-timer.js');
    const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
    const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
    const trackC = { id: 'ccccccccccc', title: 'C', artist: 'X', duration: 100 };
    state.state.player.queue = [trackA, trackB, trackC];
    state.state.player.index = 0;
    state.state.player.current = trackA;
    st.startSleepTimer({
      mode: 'tracks', tracks: 2, action: 'pause', countSkipped: false,
      waitForTrackEnd: false, fadeOut: false,
    });
    state.state.player.current = trackB;
    state.emit('player:track', trackB);
    const afterSkip = st.getSleepSnapshot().tracksLeft;
    state.emit('player:time', { time: 95, duration: 100 });
    state.state.player.current = trackC;
    state.emit('player:track', trackC);
    const afterQualifiedSkip = st.getSleepSnapshot().tracksLeft;
    st.cancelSleepTimer();
    return JSON.stringify({ afterSkip, afterQualifiedSkip });
  })()`);
  console.log('qualified state', qualified);
  const q = JSON.parse(qualified);
  assertEqual('skipped early track does not count', q.afterSkip, 2);
  assertEqual('track that reached 90% counts when skipped', q.afterQualifiedSkip, 1);

  console.log('--- queue end logic ---');
  const queueEnd = await cdp.evaluate(`(async () => {
    const state = (await import('/js/state.js'));
    const st = await import('/js/sleep-timer.js');
    const audio = document.querySelector('#audio');
    const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
    const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
    state.state.player.queue = [trackA, trackB];
    state.state.player.index = 1;
    state.state.player.current = trackB;
    st.startSleepTimer({
      mode: 'queue-end', action: 'pause', waitForTrackEnd: false, fadeOut: false,
    });
    audio.dispatchEvent(new Event('ended'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const snap = st.getSleepSnapshot();
    return JSON.stringify({ active: snap.active, index: state.state.player.index });
  })()`);
  console.log('queue-end state', queueEnd);
  const qe = JSON.parse(queueEnd);
  assertEqual('last track ends the timer', qe.active, false);
  assertEqual('auto-advance suppressed at queue end', qe.index, 1);

  console.log('--- wait phase + skip during wait + fade + cancel ---');
  const waitStart = JSON.parse(
    await cdp.evaluate(`(async () => {
      const state = await import('/js/state.js');
      const st = await import('/js/sleep-timer.js');
      const audio = document.querySelector('#audio');
      const trackA = { id: 'aaaaaaaaaaa', title: 'A', artist: 'X', duration: 100 };
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      Object.defineProperty(audio, 'paused', { configurable: true, get: () => false });
      Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });
      Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => 50 });
      audio.volume = 0.8;
      state.state.player.queue = [trackA, trackB];
      state.state.player.index = 0;
      state.state.player.current = trackA;
      const realNow = Date.now;
      window.__sleepRealNow = realNow;
      window.__sleepNowOffset = 0;
      Date.now = () => realNow.call(Date) + window.__sleepNowOffset;
      st.startSleepTimer({
        mode: 'time', minutes: 1, action: 'pause', waitForTrackEnd: true,
        fadeOut: true, fadeOutSeconds: 5, countSkipped: true,
      });
      window.__sleepNowOffset = 60_001;
      return JSON.stringify({ phase: st.getSleepSnapshot().phase });
    })()`)
  );
  await sleep(400);
  const fadeStart = JSON.parse(
    await cdp.evaluate(`(async () => {
      const state = await import('/js/state.js');
      const st = await import('/js/sleep-timer.js');
      const waiting = st.getSleepSnapshot().phase;
      const trackB = { id: 'bbbbbbbbbbb', title: 'B', artist: 'X', duration: 100 };
      state.state.player.current = trackB;
      state.state.player.index = 1;
      state.emit('player:track', trackB);
      const fading = st.getSleepSnapshot().phase;
      return JSON.stringify({ waiting, fading });
    })()`)
  );
  console.log('fade start', fadeStart, 'initial', waitStart.phase);
  assertEqual('deadline moves the timer to waiting', fadeStart.waiting, 'waiting');
  assertEqual('skip during the wait starts the fade', fadeStart.fading, 'fading');
  await sleep(1500);
  const fadeMid = JSON.parse(await cdp.evaluate(`(async () => {
    const audio = document.querySelector('#audio');
    const player = await import('/js/player.js');
    const st = await import('/js/sleep-timer.js');
    const mid = player.getVolume();
    st.cancelSleepTimer();
    const restored = player.getVolume();
    delete audio.paused;
    delete audio.ended;
    delete audio.currentTime;
    Date.now = window.__sleepRealNow;
    delete window.__sleepRealNow;
    delete window.__sleepNowOffset;
    return JSON.stringify({ mid, restored });
  })()`));
  console.log('fade mid', fadeMid);
  assert('fade lowers the volume', fadeMid.mid < 0.8, String(fadeMid.mid));
  assert('cancel restores the volume', Math.abs(fadeMid.restored - 0.8) < 0.001, String(fadeMid.restored));

  // End-to-end pause path through the modal with real audio: a 1-minute timer
  // fast-forwarded to 0 must enter waiting, fade on the 12 s track and pause
  // playback with the volume restored. This is the original bug path.
  console.log('--- 1 minute timer pauses at track end ---');
  const audioStart = JSON.parse(
    await cdp.evaluate(`(async () => {
      const sleepModule = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      sleepModule.cancelSleepTimer();
      window.__sleepLogs = [];
      window.__sleepOrigLog = console.log;
      console.log = (...args) => {
        const line = args.join(' ');
        if (line.startsWith('[SleepTimer]')) window.__sleepLogs.push(line);
        window.__sleepOrigLog.apply(console, args);
      };
      const sampleRate = 8000;
      const seconds = 60;
      const samples = sampleRate * seconds;
      const buffer = new ArrayBuffer(44 + samples * 2);
      const view = new DataView(buffer);
      const write = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
      };
      write(0, 'RIFF');
      view.setUint32(4, 36 + samples * 2, true);
      write(8, 'WAVE');
      write(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      write(36, 'data');
      view.setUint32(40, samples * 2, true);
      player.audio.src = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
      player.audio.volume = 0.5;
      player.audio.currentTime = 0;
      Object.defineProperty(player.audio, 'duration', { configurable: true, get: () => 12 });
      await player.audio.play();
      const realNow = Date.now;
      window.__sleepNowOffset = 0;
      window.__sleepRealNow = realNow;
      Date.now = () => realNow.call(Date) + window.__sleepNowOffset;
      document.querySelector('#pbSleep').click();
      const form = document.querySelector('#sleepTimerForm');
      form.querySelector('input[name="sleepMode"][value="time"]').click();
      form.querySelector('#sleepMinutes').value = '1';
      form.querySelector('#sleepMinutes').dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('#sleepWait').checked = true;
      form.querySelector('#sleepFade').checked = true;
      form.querySelector('#sleepFadeSeconds').value = '5';
      form.querySelector('#sleepStartBtn').click();
      return JSON.stringify({
        paused: player.audio.paused,
        bar: document.querySelector('#sleep-timer-text').textContent,
        phase: sleepModule.getSleepSnapshot().phase,
      });
    })()`)
  );
  console.log('audio start', audioStart);
  assert('1 minute timer shows 01:00', audioStart.bar === '01:00', audioStart.bar);
  assert('audio is playing', audioStart.paused === false);
  assertEqual('timer active', audioStart.phase, 'active');

  await cdp.evaluate(`window.__sleepNowOffset = 60_001; 'deadline'`);
  await sleep(600);
  const waitingNow = JSON.parse(
    await cdp.evaluate(`(async () => {
      const sleepModule = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      return JSON.stringify({
        phase: sleepModule.getSleepSnapshot().phase,
        paused: player.audio.paused,
        bar: document.querySelector('#sleep-timer-text').textContent,
      });
    })()`)
  );
  console.log('after deadline', waitingNow);
  assertEqual('deadline moves the timer to waiting', waitingNow.phase, 'waiting');
  assert('playback continues while waiting', waitingNow.paused === false);
  assert('bar reaches 00:00', waitingNow.bar === '00:00', waitingNow.bar);

  await cdp.evaluate(`(async () => {
    const player = await import('/js/player.js');
    player.audio.currentTime = 7.4;
    return 'near-end';
  })()`);
  await sleep(700);
  const fadingNow = JSON.parse(
    await cdp.evaluate(`(async () => {
      const sleepModule = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      return JSON.stringify({
        phase: sleepModule.getSleepSnapshot().phase,
        volume: player.getVolume(),
        paused: player.audio.paused,
      });
    })()`)
  );
  console.log('waiting fade', fadingNow);
  assertEqual('fade starts near the end', fadingNow.phase, 'fading');
  assert('volume drops', fadingNow.volume < 0.5, String(fadingNow.volume));
  assert('still playing during fade', fadingNow.paused === false);

  await cdp.evaluate(`(async () => {
    const player = await import('/js/player.js');
    player.audio.currentTime = 11.6;
    return 'near-end';
  })()`);
  await sleep(900);
  const pausedNow = JSON.parse(
    await cdp.evaluate(`(async () => {
      const sleepModule = await import('/js/sleep-timer.js');
      const player = await import('/js/player.js');
      const result = {
        active: sleepModule.getSleepSnapshot().active,
        paused: player.audio.paused,
        volume: player.getVolume(),
        barHidden: document.querySelector('#sleep-timer-text').offsetParent === null,
        logs: window.__sleepLogs || [],
      };
      console.log = window.__sleepOrigLog || console.log;
      delete window.__sleepLogs;
      delete window.__sleepOrigLog;
      Date.now = window.__sleepRealNow || Date.now;
      delete window.__sleepRealNow;
      delete player.audio.duration;
      player.audio.removeAttribute('src');
      player.audio.load();
      delete window.__sleepNowOffset;
      return JSON.stringify(result);
    })()`)
  );
  console.log('paused', pausedNow);
  assertEqual('timer ends', pausedNow.active, false);
  assert('audio is paused', pausedNow.paused === true);
  assert('volume restored to 0.5', Math.abs(pausedNow.volume - 0.5) < 0.001, String(pausedNow.volume));
  assert('bar label hidden again', pausedNow.barHidden === true);
  assert(
    'trace logs show the wait and near-end pause',
    pausedNow.logs.includes('[SleepTimer] Timer hit 0. Waiting for track end...') &&
      pausedNow.logs.includes(
        '[SleepTimer] Track reached end (or near end). Executing pause...'
      ),
    pausedNow.logs.join(' | ')
  );
  assert(
    'trace logs show fade steps and restore',
    pausedNow.logs.some((line) => /^\[SleepTimer\] Fading volume step: \d\.\d{2}$/.test(line)) &&
      pausedNow.logs.includes('[SleepTimer] Fade complete. Restoring volume.'),
    pausedNow.logs.join(' | ')
  );

  console.log('--- Phase A: sleep timer defaults ---');
  const phaseADefaults = JSON.parse(
    await cdp.evaluate(`(async () => {
      const state = await import('/js/state.js');
      const st = await import('/js/sleep-timer.js');
      st.cancelSleepTimer();
      const patch = {
        sleepDefaultFadeSeconds: 15,
        sleepDefaultAction: 'shutdown',
        sleepDefaultWaitTrackEnd: false,
        sleepDefaultCountSkipped: false,
      };
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      Object.assign(state.state.settings, patch);
      state.emit('settings:changed', patch);
      window.__phaseaPatches = 0;
      window.__phaseaFetch = window.fetch;
      window.fetch = (...args) => {
        const url = String(args[0]);
        const method = String(args[1]?.method || 'GET').toUpperCase();
        if (url.includes('/api/settings') && method === 'PATCH') window.__phaseaPatches += 1;
        return window.__phaseaFetch(...args);
      };
      document.querySelector('#pbSleep').click();
      await new Promise((r) => setTimeout(r, 250));
      const form = document.querySelector('#sleepTimerForm');
      const openState = {
        status: res.status,
        fade: form.querySelector('#sleepFadeSeconds').value,
        wait: form.querySelector('#sleepWait').checked,
        fadeOn: form.querySelector('#sleepFade').checked,
        action: form.querySelector('input[name="sleepAction"]:checked')?.value,
        countSkipped: form.querySelector('#sleepCount').checked,
        start: form.querySelector('.sleep-start-label').textContent,
        warning: !form.querySelector('#sleepPowerWarning').classList.contains('hidden'),
      };
      // Edit the modal only: no settings PATCH may be issued.
      form.querySelector('input[name="sleepAction"][value="pause"]').click();
      form.querySelector('#sleepFadeSeconds').value = '7';
      form.querySelector('#sleepFadeSeconds').dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('#sleepWait').click();
      form.querySelector('#sleepCount').click();
      form.querySelector('input[name="sleepMode"][value="tracks"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const edited = {
        patches: window.__phaseaPatches,
        wait: form.querySelector('#sleepWait').checked,
        countSkipped: form.querySelector('#sleepCount').checked,
        fade: form.querySelector('#sleepFadeSeconds').value,
        action: form.querySelector('input[name="sleepAction"]:checked')?.value,
      };
      // Start a Pause timer from the edited form (Tracks mode needs a track).
      form.querySelector('input[name="sleepMode"][value="time"]').click();
      form.querySelector('#sleepMinutes').value = '12';
      form.querySelector('#sleepMinutes').dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector('#sleepStartBtn').click();
      await new Promise((r) => setTimeout(r, 250));
      const snap = st.getSleepSnapshot();
      const cfg = st.getSleepConfig();
      return JSON.stringify({
        openState,
        edited,
        started: {
          active: snap.active,
          action: snap.action,
          mode: cfg.mode,
          minutes: cfg.minutes,
          fadeOutSeconds: cfg.fadeOutSeconds,
          waitForTrackEnd: cfg.waitForTrackEnd,
          countSkipped: cfg.countSkipped,
          patches: window.__phaseaPatches,
        },
      });
    })()`)
  );
  console.log('phaseA defaults', phaseADefaults);
  assert(
    'inactive modal initializes from Settings sleep defaults',
    phaseADefaults.openState.fade === '15' &&
      phaseADefaults.openState.wait === false &&
      phaseADefaults.openState.fadeOn === true &&
      phaseADefaults.openState.action === 'shutdown' &&
      phaseADefaults.openState.countSkipped === false &&
      phaseADefaults.openState.start === 'Hold to start' &&
      phaseADefaults.openState.warning === true,
    JSON.stringify(phaseADefaults.openState)
  );
  assert(
    'editing the modal never PATCHes settings',
    phaseADefaults.edited.patches === 0 &&
      phaseADefaults.edited.wait === true &&
      phaseADefaults.edited.countSkipped === true &&
      phaseADefaults.edited.fade === '7' &&
      phaseADefaults.edited.action === 'pause',
    JSON.stringify(phaseADefaults.edited)
  );
  assert(
    'timer starts from the edited modal values',
    phaseADefaults.started.active === true &&
      phaseADefaults.started.action === 'pause' &&
      phaseADefaults.started.minutes === 12 &&
      phaseADefaults.started.fadeOutSeconds === 7 &&
      phaseADefaults.started.waitForTrackEnd === true &&
      phaseADefaults.started.countSkipped === true &&
      phaseADefaults.started.patches === 0,
    JSON.stringify(phaseADefaults.started)
  );
  const preserved = JSON.parse(
    await cdp.evaluate(`(async () => {
      const state = await import('/js/state.js');
      const st = await import('/js/sleep-timer.js');
      const patch = {
        sleepDefaultFadeSeconds: 18,
        sleepDefaultAction: 'sleep',
        sleepDefaultWaitTrackEnd: true,
        sleepDefaultCountSkipped: true,
      };
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      Object.assign(state.state.settings, patch);
      state.emit('settings:changed', patch);
      window.__phaseaPatches = 0; // ignore this deliberate settings save
      await new Promise((r) => setTimeout(r, 250));
      const snap = st.getSleepSnapshot();
      const cfg = st.getSleepConfig();
      document.querySelector('#pbSleep').click();
      await new Promise((r) => setTimeout(r, 250));
      const form = document.querySelector('#sleepTimerForm');
      const modal = {
        hasActive: Boolean(form.querySelector('.sleep-active [data-modal="sleep-stop"]')),
        fade: form.querySelector('#sleepFadeSeconds').value,
        action: form.querySelector('input[name="sleepAction"]:checked')?.value,
        minutes: form.querySelector('#sleepMinutes').value,
        wait: form.querySelector('#sleepWait').checked,
      };
      form.querySelector('[data-modal="sleep-stop"]').click();
      await new Promise((r) => setTimeout(r, 250));
      return JSON.stringify({
        activeConfig: {
          active: snap.active,
          action: snap.action,
          minutes: cfg.minutes,
          fadeOutSeconds: cfg.fadeOutSeconds,
        },
        settings: {
          fade: state.state.settings.sleepDefaultFadeSeconds,
          action: state.state.settings.sleepDefaultAction,
        },
        modal,
        afterStop: st.getSleepSnapshot().active,
        patches: window.__phaseaPatches,
      });
    })()`)
  );
  console.log('phaseA preserved', preserved);
  assert(
    'changing defaults never rewrites the active timer config',
    preserved.activeConfig.active === true &&
      preserved.activeConfig.action === 'pause' &&
      preserved.activeConfig.minutes === 12 &&
      preserved.activeConfig.fadeOutSeconds === 7 &&
      preserved.settings.fade === 18 &&
      preserved.settings.action === 'sleep',
    JSON.stringify(preserved)
  );
  assert(
    'reopening while active shows the session config and Stop',
    preserved.modal.hasActive === true &&
      preserved.modal.fade === '7' &&
      preserved.modal.action === 'pause' &&
      preserved.modal.minutes === '12',
    JSON.stringify(preserved.modal)
  );
  assert('stop clears the active timer', preserved.afterStop === false && preserved.patches === 0);
  const restoredDefaults = JSON.parse(
    await cdp.evaluate(`(async () => {
      const state = await import('/js/state.js');
      const patch = {
        sleepDefaultFadeSeconds: 10,
        sleepDefaultAction: 'pause',
        sleepDefaultWaitTrackEnd: true,
        sleepDefaultCountSkipped: true,
      };
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      Object.assign(state.state.settings, patch);
      state.emit('settings:changed', patch);
      window.fetch = window.__phaseaFetch;
      delete window.__phaseaFetch;
      delete window.__phaseaPatches;
      document.querySelector('#pbSleep').click();
      await new Promise((r) => setTimeout(r, 250));
      const form = document.querySelector('#sleepTimerForm');
      const fresh = {
        fade: form.querySelector('#sleepFadeSeconds').value,
        action: form.querySelector('input[name="sleepAction"]:checked')?.value,
        wait: form.querySelector('#sleepWait').checked,
        countSkipped: form.querySelector('#sleepCount').checked,
        fadeOn: form.querySelector('#sleepFade').checked,
      };
      form.querySelector('[data-modal="cancel"]').click();
      await new Promise((r) => setTimeout(r, 200));
      return JSON.stringify(fresh);
    })()`)
  );
  console.log('phaseA restored', restoredDefaults);
  assert(
    'restored defaults feed a fresh modal',
    restoredDefaults.fade === '10' &&
      restoredDefaults.action === 'pause' &&
      restoredDefaults.wait === true &&
      restoredDefaults.countSkipped === true &&
      restoredDefaults.fadeOn === true,
    JSON.stringify(restoredDefaults)
  );

  console.log('--- system power safety ---');
  assert(
    'probe finished without a power action',
    await cdp.evaluate(
      `(async () => {
        const st = await import('/js/sleep-timer.js');
        return !st.getSleepSnapshot().active && !document.querySelector('#powerCountdown');
      })()`
    )
  );
  console.log('Sleep/Shutdown execution is left to the human user.');
  console.log('shots in', OUT);

  cdp.ws.close();
  console.log(process.exitCode ? 'RESULT: FAIL' : 'RESULT: PASS');
})().catch((error) => {
  console.error('PROBE ERROR', error);
  process.exit(1);
});

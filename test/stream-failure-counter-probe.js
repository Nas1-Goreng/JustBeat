'use strict';

// Throwaway probe for the player stream-failure counter. Seeds a four-track
// queue with media requests stubbed out, then fires consecutive error events
// across track loads. Playback must stop after three failures instead of
// skipping through the queue forever, and a successful `playing` event must
// reset the counter.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9344;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-stream-failures-'));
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

const TRACKS = [
  { id: 'probe000001', title: 'Probe One', artist: 'Probe', duration: 180, thumb: '', type: 'song' },
  { id: 'probe000002', title: 'Probe Two', artist: 'Probe', duration: 181, thumb: '', type: 'song' },
  { id: 'probe000003', title: 'Probe Three', artist: 'Probe', duration: 182, thumb: '', type: 'song' },
  { id: 'probe000004', title: 'Probe Four', artist: 'Probe', duration: 183, thumb: '', type: 'song' },
];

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
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression, { awaitPromise = true } = {}) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function playerState(cdp) {
  return cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    return {
      current: state.player.current?.id || '',
      playing: state.player.playing,
      loading: state.player.loading,
      toasts: window.__probeToasts.slice(),
    };
  })()`);
}

async function fireError(cdp) {
  return cdp.evaluate(`document.getElementById('audio').dispatchEvent(new Event('error'))`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // The target can appear before the app's document has a base URL, so retry
  // the module import until the page has finished booting.
  let ready = false;
  for (let i = 0; i < 120 && !ready; i += 1) {
    try {
      ready = await cdp.evaluate(`(async () => {
        try {
          const { state } = await import('/js/state.js');
          return Boolean(window.desktop && state.player && document.getElementById('audio'));
        } catch {
          return false;
        }
      })()`);
    } catch {
      // The page may still be navigating or loading modules.
    }
    if (!ready) await sleep(250);
  }
  assert(ready, 'app did not become ready');

  const setup = await cdp.evaluate(`(async () => {
    const { state, on } = await import('/js/state.js');
    const player = await import('/js/player.js');
    const audio = document.getElementById('audio');
    window.__probeToasts = [];
    on('toast', (toast) => window.__probeToasts.push(String(toast.message || '')));
    // Keep playback and optional side requests off the network: the media
    // element must never load a real stream, and lyrics/radio/prefetch must not
    // spawn yt-dlp for the fake ids.
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (/\\/api\\/(radio|lyrics|track|history|cache\\/audio)/.test(url)) {
        return Promise.resolve(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return realFetch(input, init);
    };
    Object.defineProperty(audio, 'src', { configurable: true, get: () => '', set: () => {} });
    audio.load = () => {};
    audio.play = () => Promise.resolve();
    player.playQueue(${JSON.stringify(TRACKS)}, 0, { type: 'probe' });
    return { queue: state.player.queue.length, current: state.player.current?.id || '' };
  })()`);
  assert(setup.queue === 4, `expected four queued tracks, got ${setup.queue}`);
  assert(setup.current === TRACKS[0].id, `expected the first track, got ${setup.current}`);
  console.log('queue:', setup.queue, 'first:', setup.current);

  // Failure 1 skips to track 2; failure 2 skips to track 3.
  await fireError(cdp);
  await sleep(2500);
  let snapshot = await playerState(cdp);
  assert(snapshot.current === TRACKS[1].id, `first failure did not skip (current ${snapshot.current})`);
  assert(
    snapshot.toasts.filter((message) => message.startsWith('Could not stream')).length === 1,
    'first failure did not toast'
  );
  console.log('failure 1: skipped to', snapshot.current);

  await fireError(cdp);
  await sleep(2500);
  snapshot = await playerState(cdp);
  assert(snapshot.current === TRACKS[2].id, `second failure did not skip (current ${snapshot.current})`);
  console.log('failure 2: skipped to', snapshot.current);

  // Failure 3 is consecutive across loads: stop, do not skip to track 4.
  await fireError(cdp);
  await sleep(2600);
  snapshot = await playerState(cdp);
  assert(snapshot.current === TRACKS[2].id, `third failure kept skipping (current ${snapshot.current})`);
  assert(snapshot.playing === false, 'player should be stopped after three failures');
  assert(
    snapshot.toasts.some((message) => message.includes('Streaming is unavailable right now')),
    'third failure did not show the unavailable toast'
  );
  assert(
    snapshot.toasts.filter((message) => message.startsWith('Could not stream')).length === 2,
    'unexpected skip toasts after the third failure'
  );
  console.log('failure 3: stopped on', snapshot.current);

  // A successful `playing` event resets the counter, so the next failure skips
  // again instead of stopping immediately.
  await cdp.evaluate(`document.getElementById('audio').dispatchEvent(new Event('playing'))`);
  await fireError(cdp);
  await sleep(2500);
  snapshot = await playerState(cdp);
  assert(snapshot.current === TRACKS[3].id, `playing did not reset the counter (current ${snapshot.current})`);
  assert(
    snapshot.toasts.filter((message) => message.startsWith('Could not stream')).length === 3,
    'recovered playback did not schedule another skip'
  );
  console.log('playing reset: skipped to', snapshot.current);

  await cdp.evaluate(`(async () => {
    const player = await import('/js/player.js');
    player.clearQueue();
  })()`);
  cdp.ws.close();
  console.log('stream failure counter probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('stream failure counter probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

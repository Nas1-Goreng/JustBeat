'use strict';

// Throwaway CDP probe: shuffle rolls a random queue position on every Next.
// The player must therefore warm likely candidates (no speculative bytes) and
// a warmed shuffle pick must start well under a second.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const packagedExe = process.env.PROBE_EXE || '';
const exe = packagedExe || electron;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-shuffle-prefetch-'));
const port = 9344;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRACKS = [
  { id: 'dQw4w9WgXcQ', title: 'Probe A', artist: 'Probe', duration: 213, thumb: '', type: 'song' },
  { id: 'TfOsGnWy8qA', title: 'Probe B', artist: 'Probe', duration: 230, thumb: '', type: 'song' },
  { id: 'kIft-LUHHVA', title: 'Probe C', artist: 'Probe', duration: 200, thumb: '', type: 'song' },
  { id: 'rVqcPUQ2YXI', title: 'Probe D', artist: 'Probe', duration: 210, thumb: '', type: 'song' },
  { id: 'xRVY1QfwMis', title: 'Probe E', artist: 'Probe', duration: 220, thumb: '', type: 'song' },
];

const args = packagedExe
  ? [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`]
  : [appDir, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`];
const child = spawn(exe, args, {
  cwd: packagedExe ? path.dirname(packagedExe) : appDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

async function target() {
  for (let i = 0; i < 160; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:'));
      if (page) return page;
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  throw new Error('DevTools target did not appear');
}

async function getJson(url, options) {
  const response = await fetch(url, options);
  assertStatus(response, url);
  return response.json();
}

function assertStatus(response, url) {
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
}

async function main() {
  const page = await target();
  const base = new URL(page.url).origin;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  const streamHeaders = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Network.responseReceived') {
      const { url, headers } = message.params.response;
      if (url.includes('/api/stream/')) {
        const mode = headers['x-audio-cache'] || headers['X-Audio-Cache'] || 'missing';
        streamHeaders.push({ url: url.replace(/^https?:\/\/[^/]+/, ''), mode });
      }
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression, retries = 6) => {
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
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
      } catch (error) {
        if (
          attempt < retries - 1 &&
          /Execution context was destroyed|Cannot find context|Inspected target navigated/i.test(error.message)
        ) {
          await sleep(600);
          continue;
        }
        throw error;
      }
    }
    return undefined;
  };

  await send('Runtime.enable');
  await send('Network.enable');
  const ready = await evaluate(`new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.desktop && document.querySelector('.nav-item[data-nav="home"]')) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 40000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 200);
  })`);
  if (!ready) throw new Error('UI did not become ready');

  // Warm every URL first so this probe measures a warm cache, not a cold
  // yt-dlp resolve. Warming never downloads audio bytes.
  await getJson(`${base}/api/cache/audio/warm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: TRACKS.slice(0, 4).map((track) => track.id) }),
  });
  await sleep(9000);
  await getJson(`${base}/api/cache/audio/warm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: TRACKS.slice(4).map((track) => track.id) }),
  });
  await sleep(6000);

  const started = await evaluate(`(async () => {
    const player = await import('/js/player.js');
    const { state } = await import('/js/state.js');
    window.__probeCalls = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/api/cache/audio/')) {
        let body = null;
        try {
          body = init.body ? JSON.parse(init.body) : null;
        } catch {
          body = null;
        }
        window.__probeCalls.push({
          url: url.replace(location.origin, ''),
          body,
          at: Math.round(performance.now()),
        });
      }
      return realFetch(input, init);
    };
    window.__origRandom = Math.random;
    // A constant 0.5 makes the shuffle sort a no-op, so the queue order stays
    // known, while next() still takes its random-pick path.
    Math.random = () => 0.5;
    state.player.shuffle = true;
    player.playQueue(${JSON.stringify(TRACKS)}, 0, { type: 'probe', name: 'shuffle' });
    return {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      shuffle: state.player.shuffle,
    };
  })()`);
  console.log('queue:', started.queue, 'index:', started.index, 'shuffle:', started.shuffle);
  if (started.shuffle !== true) throw new Error('Shuffle was not enabled');
  if (started.queue.join(',') !== TRACKS.map((track) => track.id).join(',')) {
    throw new Error(`Shuffle reordered the probe queue: ${started.queue}`);
  }

  const playing = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    if (!audio.paused && audio.readyState >= 2) return resolve(true);
    const onPlaying = () => {
      audio.removeEventListener('playing', onPlaying);
      resolve(true);
    };
    audio.addEventListener('playing', onPlaying);
    setTimeout(() => resolve(false), 30000);
  })`);
  if (!playing) throw new Error('First track did not start');

  const waited = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const tick = () => {
      if (audio.currentTime >= 1) resolve(audio.currentTime);
      else setTimeout(tick, 25);
    };
    tick();
    setTimeout(() => resolve(audio.currentTime), 20000);
  })`);
  if (!(waited >= 1)) throw new Error(`Track did not reach 1s (${waited})`);

  const calls = await evaluate(`window.__probeCalls`);
  const prefetchCalls = calls.filter((call) => call.url === '/api/cache/audio/prefetch');
  const warmCalls = calls.filter((call) => call.url === '/api/cache/audio/warm');
  console.log('shuffle prefetch calls:', JSON.stringify(prefetchCalls));
  console.log('shuffle warm calls:', JSON.stringify(warmCalls));
  if (prefetchCalls.length) {
    throw new Error('Shuffle must not download speculative bytes with a prefetch job');
  }
  const expectedWarm = TRACKS.slice(1, 4).map((track) => track.id);
  const warmHit = warmCalls.find(
    (call) => Array.isArray(call.body?.ids) && call.body.ids.join(',') === expectedWarm.join(',')
  );
  if (!warmHit) throw new Error(`Warm candidates were not requested (${JSON.stringify(warmCalls)})`);

  const measureNext = async (label) => {
    const target = await evaluate(`(async () => {
      const { state } = await import('/js/state.js');
      const index = state.player.index;
      const wanted = index + 1;
      const pool = state.player.queue.map((_, position) => position).filter((position) => position !== index);
      const position = pool.indexOf(wanted);
      return { index, wanted, r: (position + 0.5) / pool.length, id: state.player.queue[wanted]?.id || '' };
    })()`);
    const result = await evaluate(`new Promise((resolve) => {
      Math.random = () => ${target.r};
      const audio = document.querySelector('#audio');
      const before = audio.currentSrc;
      const started = performance.now();
      let done = false;
      const finish = (status) => {
        if (done) return;
        done = true;
        audio.removeEventListener('playing', onPlaying);
        resolve({
          status,
          elapsed: Math.round(performance.now() - started),
          before,
          after: audio.currentSrc,
        });
      };
      const onPlaying = () => {
        if (audio.currentSrc !== before) finish('playing');
      };
      audio.addEventListener('playing', onPlaying);
      document.querySelector('#pbNext').click();
      setTimeout(() => finish('timeout'), 20000);
    })`);
    if (result.status !== 'playing') throw new Error(`${label} did not start (${result.status})`);
    const current = await evaluate(`(async () => {
      const { state } = await import('/js/state.js');
      return { id: state.player.current?.id || '', index: state.player.index };
    })()`);
    if (current.id !== target.id) {
      throw new Error(`${label} played ${current.id}, expected ${target.id}`);
    }
    console.log(`${label}:`, result.elapsed, 'ms', JSON.stringify(current));
    return { ...result, id: current.id, expected: target.id };
  };

  const first = await measureNext('shuffle next at 1s');
  const waitedThree = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const tick = () => {
      if (audio.currentTime >= 3) resolve(audio.currentTime);
      else setTimeout(tick, 25);
    };
    tick();
    setTimeout(() => resolve(audio.currentTime), 20000);
  })`);
  if (!(waitedThree >= 3)) throw new Error(`Second track did not reach 3s (${waitedThree})`);
  const second = await measureNext('shuffle next at 3s');

  for (const measurement of [first, second]) {
    if (measurement.elapsed >= 1000) {
      throw new Error(`${measurement.expected} was too slow: ${measurement.elapsed} ms`);
    }
  }

  const shuffleHeaders = streamHeaders.slice(-4);
  console.log('shuffle stream headers:', JSON.stringify(shuffleHeaders));
  for (const header of shuffleHeaders) {
    if (header.url.includes(first.id) || header.url.includes(second.id)) {
      if (header.mode === 'hit') {
        throw new Error(`Shuffle downloaded speculative bytes for ${header.url}`);
      }
    }
  }

  const disabled = await evaluate(`(async () => {
    const { state, patchSettings } = await import('/js/state.js');
    await patchSettings({ songCacheLimit: 0 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { limit: state.settings.songCacheLimit, enabled: state.player.current?.id || '' };
  })()`);
  console.log('disabled cache:', JSON.stringify(disabled));
  if (Number(disabled.limit) !== 0) throw new Error('songCacheLimit did not reach 0');
  const disabledNext = await measureNext('shuffle next with cache off');
  const bypass = streamHeaders.some(
    (header) => header.url.includes(disabledNext.id) && header.mode === 'bypass'
  );
  if (!bypass) throw new Error(`Disabled-cache shuffle next did not bypass (${JSON.stringify(streamHeaders.slice(-4))})`);
  console.log('shuffle bypass confirmed for', disabledNext.id);

  await evaluate(`(async () => {
    Math.random = window.__origRandom;
    document.querySelector('#audio').pause();
  })()`);
  ws.close();
  console.log('audio shuffle prefetch probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('audio shuffle prefetch probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1000);
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // Electron may still hold a file for a moment.
    }
  });

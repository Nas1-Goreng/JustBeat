'use strict';

// Throwaway CDP probe: repeat-one must re-warm the current track, a replay must
// be a cache hit, and a partial/aborted stream must recover into a full hit.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const packagedExe = process.env.PROBE_EXE || '';
const exe = packagedExe || electron;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-repeat-one-'));
const port = 9345;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRACKS = [
  { id: 'dQw4w9WgXcQ', title: 'Probe A', artist: 'Probe', duration: 213, thumb: '', type: 'song' },
  { id: 'TfOsGnWy8qA', title: 'Probe B', artist: 'Probe', duration: 230, thumb: '', type: 'song' },
  { id: 'kIft-LUHHVA', title: 'Probe C', artist: 'Probe', duration: 200, thumb: '', type: 'song' },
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

async function postJson(base, route, payload) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`${route} returned ${response.status}`);
  return response.json();
}

async function waitForCached(base, id, timeoutMs = 60000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await postJson(base, '/api/cache/audio/prefetch', { id });
    if (last.cached) return last;
    await sleep(300);
  }
  throw new Error(`Track ${id} never reached a complete cache entry (${JSON.stringify(last)})`);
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

  const loaded = await evaluate(`(async () => {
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
    state.player.shuffle = false;
    state.player.repeat = 'off';
    player.playQueue(${JSON.stringify(TRACKS)}, 0, { type: 'probe', name: 'repeat-one' });
    return { id: state.player.current?.id || '', repeat: state.player.repeat };
  })()`);
  console.log('playing:', JSON.stringify(loaded));
  if (loaded.id !== TRACKS[0].id) throw new Error(`Expected ${TRACKS[0].id}, got ${loaded.id}`);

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
      if (audio.currentTime >= 1.2) resolve(audio.currentTime);
      else setTimeout(tick, 25);
    };
    tick();
    setTimeout(() => resolve(audio.currentTime), 20000);
  })`);
  if (!(waited >= 1.2)) throw new Error(`Track did not reach 1.2s (${waited})`);

  const repeatCalls = await evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    window.__probeCalls = [];
    state.player.repeat = 'one';
    await new Promise((resolve) => setTimeout(resolve, 900));
    return window.__probeCalls;
  })()`);
  const repeatPrefetch = repeatCalls.filter((call) => call.url === '/api/cache/audio/prefetch');
  console.log('repeat-one prefetch calls:', JSON.stringify(repeatPrefetch));
  if (!repeatPrefetch.some((call) => call.body?.id === TRACKS[0].id)) {
    throw new Error('Repeat-one did not prefetch the current track');
  }
  if (repeatPrefetch.some((call) => call.body?.id === TRACKS[1].id)) {
    throw new Error('Repeat-one prefetched the queue successor instead of the current track');
  }

  await waitForCached(base, TRACKS[0].id);
  console.log('current track is fully cached');

  const replayStart = streamHeaders.length;
  const replay = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const started = performance.now();
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      audio.removeEventListener('playing', onPlaying);
      resolve({ status, elapsed: Math.round(performance.now() - started), src: audio.currentSrc });
    };
    const onPlaying = () => finish('playing');
    audio.addEventListener('playing', onPlaying);
    import('/js/player.js').then((player) => player.jumpToQueueIndex(0));
    setTimeout(() => finish('timeout'), 20000);
  })`);
  if (replay.status !== 'playing') throw new Error(`Repeat-one replay did not start (${replay.status})`);
  console.log('repeat-one replay:', replay.elapsed, 'ms');
  if (replay.elapsed >= 1000) {
    throw new Error(`Repeat-one replay was too slow: ${replay.elapsed} ms`);
  }
  const replayHit = streamHeaders
    .slice(replayStart)
    .some((header) => header.url.includes(TRACKS[0].id) && header.mode === 'hit');
  if (!replayHit) throw new Error(`Repeat-one replay was not a cache hit (${JSON.stringify(streamHeaders.slice(-4))})`);

  await sleep(700);
  // Cold variant: clear the cache, start a mid-file range request (which must
  // not create a cache entry), then let the repeat-one prefetch fill it.
  const cleared = await fetch(`${base}/api/cache/audio`, { method: 'DELETE' });
  if (!cleared.ok) throw new Error(`cache clear returned ${cleared.status}`);
  const partial = await fetch(`${base}/api/stream/${TRACKS[0].id}?probe=partial`, {
    headers: { Range: 'bytes=1000000-' },
  });
  if (partial.status !== 206) throw new Error(`partial stream returned ${partial.status}`);
  const partialMode = partial.headers.get('x-audio-cache');
  const reader = partial.body.getReader();
  const firstChunk = await reader.read();
  await reader.cancel().catch(() => {});
  console.log('partial stream:', partialMode, firstChunk.value?.length || 0, 'bytes');
  if (partialMode === 'stored' || partialMode === 'hit') {
    throw new Error(`A mid-file range started a cache entry (${partialMode})`);
  }
  const queued = await postJson(base, '/api/cache/audio/prefetch', { id: TRACKS[0].id });
  console.log('cold repeat-one prefetch:', JSON.stringify(queued));
  if (!queued.queued && !queued.active) throw new Error('Cold repeat-one prefetch was not queued');
  await waitForCached(base, TRACKS[0].id, 90000);
  const coldStart = streamHeaders.length;
  const coldReplay = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const started = performance.now();
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      audio.removeEventListener('playing', onPlaying);
      resolve({ status, elapsed: Math.round(performance.now() - started) });
    };
    const onPlaying = () => finish('playing');
    audio.addEventListener('playing', onPlaying);
    import('/js/player.js').then((player) => player.jumpToQueueIndex(0));
    setTimeout(() => finish('timeout'), 20000);
  })`);
  if (coldReplay.status !== 'playing') throw new Error('Cold repeat-one replay did not start');
  console.log('cold repeat-one replay:', coldReplay.elapsed, 'ms');
  if (coldReplay.elapsed >= 1000) {
    throw new Error(`Cold repeat-one replay was too slow: ${coldReplay.elapsed} ms`);
  }
  const coldHit = streamHeaders
    .slice(coldStart)
    .some((header) => header.url.includes(TRACKS[0].id) && header.mode === 'hit');
  if (!coldHit) throw new Error('Cold repeat-one replay was not a cache hit');

  // Leaving repeat-one: the URLs after the current track were warmed while
  // repeat-one was active, so the first Next is still fast on a cold cache.
  const nextCleared = await fetch(`${base}/api/cache/audio`, { method: 'DELETE' });
  if (!nextCleared.ok) throw new Error(`cache clear returned ${nextCleared.status}`);
  await evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    state.player.repeat = 'off';
    await new Promise((resolve) => setTimeout(resolve, 400));
  })()`);
  const leaveStart = streamHeaders.length;
  const leaveRepeat = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const started = performance.now();
    const before = audio.currentSrc;
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      audio.removeEventListener('playing', onPlaying);
      resolve({ status, elapsed: Math.round(performance.now() - started) });
    };
    const onPlaying = () => {
      if (audio.currentSrc !== before) finish('playing');
    };
    audio.addEventListener('playing', onPlaying);
    document.querySelector('#pbNext').click();
    setTimeout(() => finish('timeout'), 20000);
  })`);
  if (leaveRepeat.status !== 'playing') throw new Error('Next after repeat-one did not start');
  const leftId = await evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    return state.player.current?.id || '';
  })()`);
  if (leftId !== TRACKS[1].id) throw new Error(`Next after repeat-one played ${leftId}`);
  console.log('next after leaving repeat-one:', leaveRepeat.elapsed, 'ms', leftId);
  if (leaveRepeat.elapsed >= 1000) {
    throw new Error(`Next after leaving repeat-one was too slow: ${leaveRepeat.elapsed} ms`);
  }
  const nextMode = streamHeaders.slice(leaveStart).find((header) => header.url.includes(TRACKS[1].id));
  if (!nextMode) throw new Error('Next after repeat-one made no stream request');
  console.log('next after repeat-one stream mode:', nextMode.mode);

  const disabled = await evaluate(`(async () => {
    const { state, patchSettings } = await import('/js/state.js');
    await patchSettings({ songCacheLimit: 0 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    return state.settings.songCacheLimit;
  })()`);
  if (Number(disabled) !== 0) throw new Error('songCacheLimit did not reach 0');
  const disabledStart = streamHeaders.length;
  const disabledReplay = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const started = performance.now();
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      audio.removeEventListener('playing', onPlaying);
      resolve({ status, elapsed: Math.round(performance.now() - started) });
    };
    const onPlaying = () => finish('playing');
    audio.addEventListener('playing', onPlaying);
    import('/js/player.js').then((player) => player.jumpToQueueIndex(0));
    setTimeout(() => finish('timeout'), 20000);
  })`);
  if (disabledReplay.status !== 'playing') throw new Error('Disabled-cache replay did not start');
  const bypass = streamHeaders
    .slice(disabledStart)
    .some((header) => header.url.includes(TRACKS[0].id) && header.mode === 'bypass');
  if (!bypass) throw new Error('Disabled-cache replay did not report bypass');
  console.log('disabled-cache replay:', disabledReplay.elapsed, 'ms, bypass confirmed');

  await sleep(500);
  assertNoParts(path.join(userData, 'audio-cache'));
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();
  console.log('audio repeat-one probe: all checks passed');
}

function assertNoParts(dir) {
  if (!fs.existsSync(dir)) return;
  const parts = fs.readdirSync(dir).filter((name) => name.endsWith('.part') || name.endsWith('.tmp'));
  if (parts.length) throw new Error(`Orphan cache parts: ${parts.join(', ')}`);
}

main()
  .catch((error) => {
    console.error('audio repeat-one probe failed:', error.message);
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

'use strict';

// Throwaway CDP probe: measures an auto transition with prefetch and one without.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-transition-'));
const port = 9338;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(electron, [appDir, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
  cwd: appDir,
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

async function main() {
  const page = await target();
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
      if (window.desktop && document.querySelector('.quick-card, .card, .track-row')) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 40000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 200);
  })`);
  if (!ready) throw new Error('UI did not become ready');

  const cacheDir = await evaluate(`fetch('/api/cache').then((r) => r.json()).then((d) => d.audio.dir)`);
  console.log('cache dir:', cacheDir);

  const clicked = await evaluate(`(() => {
    const pick = document.querySelector('.quick-card[data-type="song"]')
      || document.querySelector('.card[data-type="song"]')
      || document.querySelector('.track-row[data-action="play-track"]');
    if (!pick) return { ok: false };
    pick.click();
    return { ok: true, title: pick.dataset.title || '', id: pick.dataset.id || '' };
  })()`);
  if (!clicked.ok) throw new Error('No playable card');
  console.log('first track:', clicked.title, clicked.id);

  const started = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    if (!audio.paused && audio.readyState >= 2) return resolve({ ok: true, time: audio.currentTime });
    const onPlaying = () => {
      audio.removeEventListener('playing', onPlaying);
      resolve({ ok: true, time: audio.currentTime });
    };
    audio.addEventListener('playing', onPlaying);
    setTimeout(() => resolve({ ok: false }), 20000);
  })`);
  if (!started.ok) throw new Error('First track did not start');
  console.log('first track playing at', started.time);

  let stats = null;
  let prefetchAt = 0;
  for (let i = 0; i < 240; i += 1) {
    stats = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
    if (stats.audio.count >= 2) {
      prefetchAt = await evaluate(`document.querySelector('#audio').currentTime`);
      break;
    }
    await sleep(250);
  }
  console.log('cache before transition:', JSON.stringify(stats.audio));
  console.log('next track prefetched at', prefetchAt, 'seconds into the song');
  if (stats.audio.count < 2) throw new Error('Next track was not prefetched');
  if (!(prefetchAt >= 0 && prefetchAt < 120)) {
    throw new Error(`Prefetch did not happen early (${prefetchAt}s)`);
  }

  const prefetched = await evaluate(`new Promise((resolve) => {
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
    const onPlaying = () => finish('playing');
    audio.addEventListener('playing', onPlaying);
    document.querySelector('#pbNext').click();
    setTimeout(() => finish('timeout'), 15000);
  })`);
  console.log('prefetched mid-song transition:', JSON.stringify(prefetched));
  if (prefetched.status !== 'playing') throw new Error('Prefetched transition did not start');

  const cleared = await evaluate(`fetch('/api/cache/audio', { method: 'DELETE' }).then((r) => r.json())`);
  console.log('cache cleared for baseline:', JSON.stringify(cleared.audio));

  const uncached = await evaluate(`new Promise((resolve) => {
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
    const onPlaying = () => finish('playing');
    audio.addEventListener('playing', onPlaying);
    document.querySelector('#pbNext').click();
    setTimeout(() => finish('timeout'), 15000);
  })`);
  console.log('uncached transition:', JSON.stringify(uncached));

  console.log('stream cache headers:', JSON.stringify(streamHeaders.slice(-8)));
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();

  if (prefetched.elapsed >= 1000) {
    throw new Error(`Prefetched transition took ${prefetched.elapsed} ms`);
  }
  console.log('audio transition probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('audio transition probe failed:', error.message);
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

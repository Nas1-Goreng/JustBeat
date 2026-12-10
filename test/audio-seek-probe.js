'use strict';

// Throwaway CDP probe: plays a cached track through the real <audio> element,
// seeks, and checks the server reports a cache hit.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const port = 9334;
const videoId = process.env.PROBE_VIDEO_ID || 'TfOsGnWy8qA';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(electron, [appDir, `--remote-debugging-port=${port}`], {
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
  for (let i = 0; i < 120; i += 1) {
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
  const cacheHeaders = [];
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
      if (url.includes(`/api/stream/${videoId}`)) {
        cacheHeaders.push(headers['x-audio-cache'] || headers['X-Audio-Cache'] || 'missing');
      }
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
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

  await send('Runtime.enable');
  await send('Network.enable');
  const ready = await evaluate(`new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.desktop && document.querySelector('#audio')) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 30000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 200);
  })`);
  if (!ready) throw new Error('App UI did not become ready');

  const loaded = await evaluate(`new Promise((resolve) => {
    const audio = document.querySelector('#audio');
    const done = (value) => {
      audio.removeEventListener('loadedmetadata', onMeta);
      audio.removeEventListener('error', onError);
      resolve(value);
    };
    const onMeta = () => done({ ok: true, duration: audio.duration });
    const onError = () => done({ ok: false, error: audio.error?.code || -1 });
    audio.addEventListener('loadedmetadata', onMeta);
    audio.addEventListener('error', onError);
    audio.src = '/api/stream/${videoId}?probe=seek';
    audio.play().catch(() => {});
    setTimeout(() => done({ ok: false, error: 'timeout' }), 20000);
  })`);
  console.log('loaded:', JSON.stringify(loaded));
  if (!loaded.ok) throw new Error('Audio did not load from cache');

  const seeks = [];
  for (const target of [120, 5, Math.max(1, Math.floor(loaded.duration - 10))]) {
    const result = await evaluate(`new Promise((resolve) => {
      const audio = document.querySelector('#audio');
      const onSeek = () => {
        audio.removeEventListener('seeked', onSeek);
        resolve({ ok: true, time: audio.currentTime, error: audio.error?.code || 0 });
      };
      audio.addEventListener('seeked', onSeek);
      audio.currentTime = ${target};
      setTimeout(() => resolve({ ok: false, time: audio.currentTime, error: audio.error?.code || 0 }), 10000);
    })`);
    seeks.push(result);
  }
  console.log('seeks:', JSON.stringify(seeks));
  await sleep(1000);
  const stats = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
  console.log('cache:', JSON.stringify(stats.audio));
  console.log('stream cache headers:', JSON.stringify(cacheHeaders));

  if (!cacheHeaders.length || !cacheHeaders.every((value) => value === 'hit')) {
    throw new Error('Expected every stream response to be a cache hit');
  }
  if (seeks.some((entry) => !entry.ok || entry.error)) {
    throw new Error('A seek failed');
  }
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();
  console.log('audio seek probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('audio seek probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(800);
  });

'use strict';

// Throwaway CDP probe: plays a cached track through the real <audio> element,
// seeks, and checks the server reports a cache hit. The track is a generated
// PCM WAV seeded into a throwaway profile's audio-cache, so no network, yt-dlp
// or real user profile cache is touched.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const port = Number(process.env.JB_PROBE_PORT || 9334);
const videoId = 'probeaudio1';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-audio-seek-'));
const cacheDir = path.join(profile, 'audio-cache');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeWav(seconds, sampleRate = 8000, frequency = 440) {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 3276);
    buffer.writeInt16LE(value, 44 + i * 2);
  }
  return buffer;
}

fs.mkdirSync(cacheDir, { recursive: true });
fs.writeFileSync(path.join(cacheDir, `${videoId}_high.wav`), makeWav(12));

const child = spawn(
  electron,
  ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`],
  {
    cwd: appDir,
    env: { ...process.env, APPDATA: profile },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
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
  console.log('profile:', profile);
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
  await send('Page.enable');
  let ready = false;
  for (let i = 0; i < 120 && !ready; i += 1) {
    try {
      ready = await evaluate(`(async () => {
        try {
          await import('/js/state.js');
          return Boolean(window.desktop && document.querySelector('#audio'));
        } catch {
          return false;
        }
      })()`);
    } catch {
      // The page may still be navigating or loading modules.
    }
    if (!ready) await sleep(250);
  }
  if (!ready) throw new Error('App UI did not become ready');
  await sleep(300);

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
  if (!loaded.ok || !Number.isFinite(loaded.duration) || loaded.duration <= 5) {
    throw new Error('Seeded cached audio did not load');
  }

  const targets = [
    Math.max(1, Math.floor(loaded.duration * 0.6)),
    1,
    Math.max(1, Math.floor(loaded.duration - 2)),
  ];
  const seeks = [];
  for (const target of targets) {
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
  if (stats.audio?.dir !== cacheDir || stats.audio?.count !== 1) {
    throw new Error('Expected the seeded profile audio cache to serve the track');
  }
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();
  console.log('audio seek probe: all checks passed');
}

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

main()
  .catch((error) => {
    console.error('audio seek probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    killTree();
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
    } catch {
      // Best effort.
    }
  });

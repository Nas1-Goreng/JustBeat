'use strict';

// Throwaway CDP probe: skips at 1, 2, 3 and 5 seconds after playback starts
// must begin the next track well under a second when prefetch is enabled.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const packagedExe = process.env.PROBE_EXE || '';
const exe = packagedExe || electron;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-early-skip-app-'));
const port = 9341;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DELAYS = [1, 2, 3, 5];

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
        streamHeaders.push({ url: url.replace(/^https?:\/\/[^/]+/, ''), mode, at: Date.now() });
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
    setTimeout(() => resolve({ ok: false }), 30000);
  })`);
  if (!started.ok) throw new Error('First track did not start');
  console.log('first track playing at', started.time);

  const results = [];
  for (const delay of DELAYS) {
    const waited = await evaluate(`new Promise((resolve) => {
      const audio = document.querySelector('#audio');
      const tick = () => {
        if (audio.currentTime >= ${delay} || audio.ended) resolve(audio.currentTime);
        else setTimeout(tick, 25);
      };
      tick();
      setTimeout(() => resolve(audio.currentTime), 20000);
    })`);
    if (!(waited >= delay)) throw new Error(`Track did not reach ${delay}s (${waited})`);

    const transition = await evaluate(`new Promise((resolve) => {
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
        if (audio.currentSrc === before) return;
        finish('playing');
      };
      audio.addEventListener('playing', onPlaying);
      document.querySelector('#pbNext').click();
      setTimeout(() => finish('timeout'), 20000);
    })`);
    if (transition.status !== 'playing') {
      throw new Error(`Skip at ${delay}s did not start (${transition.status})`);
    }
    results.push({ delay, ...transition });
    console.log(`skip at ${delay}s:`, transition.elapsed, 'ms');
    await sleep(300);
  }

  console.log('transitions:', JSON.stringify(results.map((entry) => ({ delay: entry.delay, elapsed: entry.elapsed }))));
  console.log('stream cache headers:', JSON.stringify(streamHeaders.slice(-12)));

  const slow = results.filter((entry) => entry.elapsed >= 1000);
  if (slow.length) {
    throw new Error(`Skips were too slow: ${slow.map((entry) => `${entry.delay}s=${entry.elapsed}ms`).join(', ')}`);
  }
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();
  console.log('audio early-skip app probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('audio early-skip app probe failed:', error.message);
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

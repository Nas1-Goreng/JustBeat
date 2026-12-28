'use strict';

// Throwaway probe: launches the packaged build from a fresh extraction, plays a
// home card, and checks the song cache + Settings row.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe = process.env.JB_EXE || path.join(__dirname, '..', 'dist', 'win-unpacked', 'Just Beat.exe');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-packaged-ui-profile-'));
const port = 9336;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
  cwd: path.dirname(exe),
  env: { ...process.env, APPDATA: userData },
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
  const exceptions = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(message.params.exceptionDetails.text || 'exception');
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
  if (!ready) throw new Error('Packaged UI did not become ready');

  const health = await evaluate(`fetch('/api/health').then((r) => r.json())`);
  console.log('health:', JSON.stringify(health));

  const before = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
  console.log('cache before:', JSON.stringify(before.audio));
  if (!before.audio || before.audio.limit !== 1024 * 1024 * 1024) {
    throw new Error('Song cache stats missing or wrong default limit');
  }

  const clicked = await evaluate(`(() => {
    const pick = document.querySelector('.quick-card[data-type="song"]')
      || document.querySelector('.card[data-type="song"]')
      || document.querySelector('.track-row[data-action="play-track"]');
    if (!pick) return { ok: false };
    pick.click();
    return { ok: true, title: pick.dataset.title || '', id: pick.dataset.id || '' };
  })()`);
  if (!clicked.ok) throw new Error('No playable card on the home feed');
  console.log('clicked:', clicked.title, clicked.id);

  let stats = null;
  for (let i = 0; i < 100; i += 1) {
    stats = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
    if (stats.audio.count > 0) break;
    await sleep(500);
  }
  console.log('cache after:', JSON.stringify(stats.audio));

  const audio = await evaluate(`(() => {
    const el = document.querySelector('#audio');
    return { paused: el.paused, time: el.currentTime, duration: el.duration, error: el.error ? el.error.code : 0 };
  })()`);
  console.log('audio:', JSON.stringify(audio));

  const advanced = await evaluate(`new Promise((resolve) => {
    const el = document.querySelector('#audio');
    const started = Date.now();
    const timer = setInterval(() => {
      if (el.currentTime >= 7) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 30000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 250);
  })`);
  if (!advanced) throw new Error('Playback did not advance far enough to prefetch');

  let prefetched = null;
  let prefetchAt = 0;
  for (let i = 0; i < 240; i += 1) {
    prefetched = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
    if (prefetched.audio.count >= 2) {
      prefetchAt = await evaluate(`document.querySelector('#audio').currentTime`);
      break;
    }
    await sleep(250);
  }
  console.log('prefetch:', JSON.stringify(prefetched.audio), 'at', prefetchAt, 's');
  if (prefetched.audio.count < 2) throw new Error('Packaged prefetch did not fill the next track');
  if (!(prefetchAt >= 0 && prefetchAt < 120)) {
    throw new Error(`Packaged prefetch did not happen early (${prefetchAt}s)`);
  }

  const transition = await evaluate(`new Promise((resolve) => {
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
    document.querySelector('#pbNext').click();
    setTimeout(() => finish('timeout'), 10000);
  })`);
  console.log('packaged mid-song transition:', JSON.stringify(transition));
  if (transition.status !== 'playing') throw new Error('Packaged next transition did not start');
  if (transition.elapsed >= 1500) {
    throw new Error(`Packaged mid-song transition took ${transition.elapsed} ms`);
  }

  const settings = await evaluate(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('.settings-launch-card[data-page="storage"]'); i += 1) await wait(100);
    document.querySelector('.settings-launch-card[data-page="storage"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#audioCacheUsage'); i += 1) await wait(100);
    await wait(200);
    return {
      usage: document.querySelector('#audioCacheUsage')?.textContent || '',
      select: document.querySelector('[data-key="songCacheLimit"]')?.value || '',
    };
  })()`);
  console.log('settings:', JSON.stringify(settings));
  console.log('renderer exceptions:', exceptions.length ? exceptions.join(' | ') : 'none');

  if (!stats.audio.count) throw new Error('Song cache stayed empty in the packaged app');
  if (settings.select !== '1024') throw new Error('Settings default limit is wrong');
  if (exceptions.length) throw new Error('Renderer exception');
  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();
  console.log('packaged cache probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('packaged cache probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1500);
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // Electron may still hold a file for a moment.
    }
  });

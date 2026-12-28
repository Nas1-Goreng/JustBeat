'use strict';

// Throwaway CDP probe: launches the real app with a temp profile, plays a
// home card, and checks that /api/cache reports a stored song. The profile must
// be redirected with --user-data-dir as well as APPDATA: Electron on Windows
// resolves app.getPath('userData') from the OS, not the APPDATA env var.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-appdata-'));
const port = 9333;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(electron, [appDir, `--remote-debugging-port=${port}`, `--user-data-dir=${appData}`], {
  cwd: appDir,
  env: { ...process.env, APPDATA: appData },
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
      if (window.desktop && document.querySelector('#view') && document.querySelector('.quick-card, .card, .track-row')) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 30000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 200);
  })`);
  if (!ready) throw new Error('App UI did not become ready');

  const before = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
  console.log('cache before:', JSON.stringify(before.audio));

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
  for (let i = 0; i < 80; i += 1) {
    stats = await evaluate(`fetch('/api/cache').then((r) => r.json())`);
    if (stats.audio.count > 0) break;
    await sleep(500);
  }
  const audio = await evaluate(`(() => {
    const el = document.querySelector('#audio');
    return {
      src: (el.currentSrc || el.src || '').replace(/\\?v=\\d+$/, ''),
      paused: el.paused,
      time: el.currentTime,
      duration: el.duration,
      readyState: el.readyState,
      error: el.error ? el.error.code : 0,
    };
  })()`);
  console.log('audio:', JSON.stringify(audio));
  console.log('cache after:', JSON.stringify(stats.audio));

  const settings = await evaluate(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-launch-card[data-page="storage"]'); i += 1) await wait(50);
    document.querySelector('#view .settings-launch-card[data-page="storage"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#audioCacheUsage'); i += 1) await wait(50);
    await wait(400);
    return {
      usage: document.querySelector('#audioCacheUsage')?.textContent || '',
      select: document.querySelector('[data-key="songCacheLimit"]')?.value || '',
      row: document.querySelector('#audioCacheUsage')?.closest('.cache-row')?.innerText || '',
    };
  })()`);
  console.log('settings:', JSON.stringify(settings));
  console.log('renderer exceptions:', exceptions.length ? exceptions.join(' | ') : 'none');

  if (!stats.audio.count) throw new Error('Song cache stayed empty after playback');
  ws.close();
}

main()
  .catch((error) => {
    console.error('app probe failed:', error.message);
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
      fs.rmSync(appData, { recursive: true, force: true });
    } catch {
      // Electron may still hold a file for a moment.
    }
  });

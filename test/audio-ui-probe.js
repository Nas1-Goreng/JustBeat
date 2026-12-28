'use strict';

// Throwaway CDP probe: exercises the Settings song-cache row end to end in a
// temp profile. Never launch without --user-data-dir: Electron on Windows
// ignores an APPDATA env override and would use the real profile.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-audio-ui-'));
const port = 9335;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: appDir,
  env: { ...process.env, APPDATA: profile },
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
  await evaluate(`new Promise((resolve) => {
    const timer = setInterval(() => {
      if (window.desktop && document.querySelector('.nav-item[data-nav="settings"]')) {
        clearInterval(timer);
        resolve(true);
      }
    }, 200);
  })`);

  const initial = await evaluate(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-launch-card[data-page="storage"]'); i += 1) await wait(50);
    document.querySelector('#view .settings-launch-card[data-page="storage"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#audioCacheUsage'); i += 1) await wait(50);
    await wait(500);
    return {
      usage: document.querySelector('#audioCacheUsage')?.textContent || '',
      select: document.querySelector('[data-key="songCacheLimit"]')?.value || '',
    };
  })()`);
  console.log('initial:', JSON.stringify(initial));

  const afterClear = await evaluate(`(async () => {
    document.querySelector('[data-action="clear-audio-cache"]').click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const confirm = document.querySelector('[data-modal="confirm"]');
    if (!confirm) return { error: 'no confirm button' };
    confirm.click();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const stats = await fetch('/api/cache').then((r) => r.json());
    return {
      usage: document.querySelector('#audioCacheUsage')?.textContent || '',
      count: stats.audio.count,
      size: stats.audio.size,
      toast: document.querySelector('.toast')?.textContent || '',
    };
  })()`);
  console.log('after clear:', JSON.stringify(afterClear));

  const afterOff = await evaluate(`(async () => {
    const select = document.querySelector('[data-key="songCacheLimit"]');
    select.value = '0';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const stats = await fetch('/api/cache').then((r) => r.json());
    const current = document.querySelector('[data-key="songCacheLimit"]')?.value || '';
    return { select: current, limit: stats.audio.limit, enabled: stats.audio.enabled };
  })()`);
  console.log('after off:', JSON.stringify(afterOff));

  const restored = await evaluate(`(async () => {
    const select = document.querySelector('[data-key="songCacheLimit"]');
    select.value = '1024';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const stats = await fetch('/api/cache').then((r) => r.json());
    return { select: document.querySelector('[data-key="songCacheLimit"]')?.value || '', limit: stats.audio.limit };
  })()`);
  console.log('restored:', JSON.stringify(restored));
  console.log('renderer exceptions:', exceptions.length ? exceptions.join(' | ') : 'none');

  if (afterClear.error) throw new Error(afterClear.error);
  if (afterClear.count !== 0) throw new Error('Clear did not empty the cache');
  if (afterOff.limit !== 0 || afterOff.enabled) throw new Error('Off did not disable the cache');
  if (restored.limit !== 1024 * 1024 * 1024) throw new Error('Could not restore the default limit');
  if (exceptions.length) throw new Error('Renderer exception');
  ws.close();
  console.log('audio UI probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('audio UI probe failed:', error.message);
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
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch {
      // Electron may still hold a file for a moment.
    }
  });

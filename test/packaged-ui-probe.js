'use strict';

// Throwaway probe: packaged Settings row must show "Off" at limit 0 and restore.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe = process.env.JB_EXE || path.join(__dirname, '..', 'dist', 'win-unpacked', 'Just Beat.exe');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-packaged-ui-'));
const port = 9337;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: path.dirname(exe),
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

  try {
    const off = await evaluate(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      document.querySelector('.nav-item[data-nav="settings"]').click();
      for (let i = 0; i < 60 && !document.querySelector('.settings-launch-card[data-page="storage"]'); i += 1) await wait(100);
      document.querySelector('.settings-launch-card[data-page="storage"]')?.click();
      for (let i = 0; i < 60 && !document.querySelector('[data-key="songCacheLimit"]'); i += 1) await wait(100);
      const select = document.querySelector('[data-key="songCacheLimit"]');
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 1400));
      return {
        usage: document.querySelector('#audioCacheUsage')?.textContent || '',
        select: document.querySelector('[data-key="songCacheLimit"]')?.value || '',
      };
    })()`);
    console.log('off:', JSON.stringify(off));

    const back = await evaluate(`(async () => {
      const select = document.querySelector('[data-key="songCacheLimit"]');
      select.value = '1024';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 1400));
      return {
        usage: document.querySelector('#audioCacheUsage')?.textContent || '',
        select: document.querySelector('[data-key="songCacheLimit"]')?.value || '',
      };
    })()`);
    console.log('restored:', JSON.stringify(back));

    if (off.usage !== 'Off') throw new Error(`Off label is "${off.usage}"`);
    if (back.select !== '1024') throw new Error('Could not restore the limit');
    if (!back.usage.includes('1.00 GB')) throw new Error(`Restored usage is "${back.usage}"`);
    console.log('packaged UI probe: all checks passed');
  } finally {
    await evaluate(`fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songCacheLimit: 1024 }),
    })`).catch(() => {});
    ws.close();
  }
}

main()
  .catch((error) => {
    console.error('packaged UI probe failed:', error.message);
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
  });

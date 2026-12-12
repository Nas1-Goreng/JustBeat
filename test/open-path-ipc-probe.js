'use strict';

// Proves the real shell:openPath IPC rejects paths outside the allowlist (S-3).
// Every call in this probe is expected to fail before Electron reaches the OS
// shell, so no Explorer window, executable or file is opened.

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9361;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-open-path-ipc-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, APPDATA: profile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

async function appTarget() {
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
  throw new Error('App target did not appear');
}

function connect(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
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
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { ws, ready, send, evaluate };
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  let bridgeReady = false;
  for (let i = 0; i < 80; i += 1) {
    bridgeReady = await cdp.evaluate(
      `Boolean(window.desktop && typeof window.desktop.openPath === 'function')`
    );
    if (bridgeReady) break;
    await sleep(250);
  }
  assert.strictEqual(bridgeReady, true, 'window.desktop.openPath did not appear');

  // All of these are outside the allowed folders or are executables.
  const results = await cdp.evaluate(`(async () => ({
    executable: await window.desktop.openPath('C:\\\\Windows\\\\System32\\\\calc.exe'),
    outsideFile: await window.desktop.openPath(${JSON.stringify(
      path.join(profile, 'outside-probe.txt')
    )}),
    traversal: await window.desktop.openPath(${JSON.stringify(
      path.join(profile, '..', 'outside.txt')
    )}),
    empty: await window.desktop.openPath(''),
  }))()`);

  for (const [name, result] of Object.entries(results)) {
    assert.strictEqual(result, 'Path is not allowed', `${name} must be rejected`);
  }

  cdp.ws.close();
  console.log('open path IPC probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('open path IPC probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

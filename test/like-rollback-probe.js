'use strict';

// Throwaway probe for a failed unlike rollback. The optimistic unlike must be
// restored as the exact original entry at its original position, keeping
// `likedAt` so the Liked page ordering does not change.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9346;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-like-rollback-'));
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

const LIKED = [
  { id: 'liked000001', title: 'Liked One', artist: 'Probe', duration: 180, likedAt: 1111 },
  { id: 'liked000002', title: 'Liked Two', artist: 'Probe', duration: 181, likedAt: 2222 },
  { id: 'liked000003', title: 'Liked Three', artist: 'Probe', duration: 182, likedAt: 3333 },
];

async function targets() {
  for (let i = 0; i < 160; i += 1) {
    try {
      return await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  throw new Error('DevTools endpoint did not appear');
}

async function appTarget() {
  for (let i = 0; i < 160; i += 1) {
    const list = await targets();
    const page = list.find((entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:'));
    if (page) return page;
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
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function evaluateModule(cdp, expression) {
  for (let i = 0; i < 20; i += 1) {
    try {
      return await cdp.evaluate(expression);
    } catch (error) {
      if (!/Failed to resolve module specifier/.test(error.message)) throw error;
      // The renderer can swap execution contexts while the window settles;
      // retry the module import in the fresh one.
      await sleep(250);
    }
  }
  return cdp.evaluate(expression);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  const ready = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (window.desktop && state.library && state.player) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
  assert(ready, 'app did not become ready');

  const result = await evaluateModule(cdp, `(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    const snapshot = () => ({
      entries: state.library.liked.map((entry) => ({ id: entry.id, likedAt: entry.likedAt })),
      likedIds: [...state.likedIds].sort(),
    });

    state.library.liked = ${JSON.stringify(LIKED)};
    state.likedIds.clear();
    for (const entry of state.library.liked) state.likedIds.add(entry.id);

    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (url.includes('/api/like')) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'probe failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return realFetch(input, init);
    };

    const target = state.library.liked[1];
    const pending = mod.toggleLike(target);
    const optimistic = snapshot();
    let error = '';
    try {
      await pending;
    } catch (caught) {
      error = caught.message;
    }
    window.fetch = realFetch;
    return { optimistic, after: snapshot(), error };
  })()`);

  assert(
    result.optimistic.entries.map((entry) => entry.id).join(',') === 'liked000001,liked000003',
    `optimistic unlike removed the wrong entries: ${result.optimistic.entries.map((entry) => entry.id).join(',')}`
  );
  assert(!result.optimistic.likedIds.includes('liked000002'), 'optimistic unlike kept the liked id');
  assert(result.error === 'probe failure', `unexpected error message: ${result.error}`);
  assert(
    result.after.entries.map((entry) => entry.id).join(',') === 'liked000001,liked000002,liked000003',
    `rollback order was ${result.after.entries.map((entry) => entry.id).join(',')}`
  );
  assert(result.after.entries[1].likedAt === 2222, 'rollback lost the original likedAt');
  assert(
    result.after.entries.every((entry, index) => entry.likedAt === LIKED[index].likedAt),
    'rollback changed another entry timestamp'
  );
  assert(result.after.likedIds.join(',') === 'liked000001,liked000002,liked000003', 'rollback lost a liked id');
  console.log('failed unlike: original entry, order and likedAt restored');

  cdp.ws.close();
  console.log('like rollback probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('like rollback probe failed:', error.message);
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

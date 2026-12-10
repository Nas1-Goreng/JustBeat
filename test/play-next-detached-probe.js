'use strict';

// Throwaway probe for "Play next" while the current track is detached from the
// queue (for example after a playlist pull removed it). The insert must land at
// `index`, which already points at the successor, not after that successor.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9345;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-play-next-'));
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

const TRACKS = [
  { id: 'probe000001', title: 'Probe One', artist: 'Probe', duration: 180, thumb: '', type: 'song' },
  { id: 'probe000002', title: 'Probe Two', artist: 'Probe', duration: 181, thumb: '', type: 'song' },
  { id: 'probe000003', title: 'Probe Three', artist: 'Probe', duration: 182, thumb: '', type: 'song' },
  { id: 'probe000004', title: 'Probe Four', artist: 'Probe', duration: 183, thumb: '', type: 'song' },
];
const EXTRA = { id: 'probe000005', title: 'Probe Extra', artist: 'Probe', duration: 184, thumb: '', type: 'song' };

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

function idsOf(ids) {
  return ids.join(',');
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
      if (window.desktop && state.player && document.getElementById('audio')) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
  assert(ready, 'app did not become ready');

  await evaluateModule(cdp, `(async () => {
    const { on } = await import('/js/state.js');
    window.__probeToasts = [];
    on('toast', (toast) => window.__probeToasts.push(String(toast.message || '')));
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (/\\/api\\/(radio|lyrics|track|history|cache\\/audio)/.test(url)) {
        return Promise.resolve(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return realFetch(input, init);
    };
    const audio = document.getElementById('audio');
    Object.defineProperty(audio, 'src', { configurable: true, get: () => '', set: () => {} });
    audio.load = () => {};
    audio.play = () => Promise.resolve();
  })()`);

  // Detached in the middle: queue [A,B,C,D], current B at index 1. Removing B
  // leaves index 1 pointing at C, so Play next must insert before C.
  let result = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const player = await import('/js/player.js');
    player.playQueue(${JSON.stringify(TRACKS)}, 1, { type: 'probe' });
    player.removeTrackFromQueue('probe000002');
    player.playNext(${JSON.stringify(EXTRA)});
    const afterInsert = {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      current: state.player.current?.id || '',
      detached: state.player.detachedCurrent,
    };
    player.next();
    return {
      afterInsert,
      afterNext: {
        queue: state.player.queue.map((track) => track.id),
        index: state.player.index,
        current: state.player.current?.id || '',
        detached: state.player.detachedCurrent,
      },
    };
  })()`);
  assert(
    idsOf(result.afterInsert.queue) === 'probe000001,probe000005,probe000003,probe000004',
    `detached insert order was ${idsOf(result.afterInsert.queue)}`
  );
  assert(result.afterInsert.detached === true, 'detached flag was lost by playNext');
  assert(result.afterNext.current === EXTRA.id, `detached Next played ${result.afterNext.current}`);
  console.log('detached middle: inserted before the successor, Next played the extra track');

  // Non-detached: Play next still inserts directly after the current track.
  result = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const player = await import('/js/player.js');
    player.playQueue(${JSON.stringify(TRACKS.slice(0, 3))}, 0, { type: 'probe' });
    player.playNext(${JSON.stringify(EXTRA)});
    const afterInsert = {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      current: state.player.current?.id || '',
      detached: state.player.detachedCurrent,
    };
    player.next();
    return {
      afterInsert,
      afterNext: {
        queue: state.player.queue.map((track) => track.id),
        index: state.player.index,
        current: state.player.current?.id || '',
        detached: state.player.detachedCurrent,
      },
    };
  })()`);
  assert(
    idsOf(result.afterInsert.queue) === 'probe000001,probe000005,probe000002,probe000003',
    `normal insert order was ${idsOf(result.afterInsert.queue)}`
  );
  assert(result.afterNext.current === EXTRA.id, `normal Next played ${result.afterNext.current}`);
  console.log('normal playback: inserted after the current track');

  // Detached at the end: index equals queue.length, so the extra track goes last
  // and Next still reaches it.
  result = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const player = await import('/js/player.js');
    player.playQueue(${JSON.stringify(TRACKS.slice(0, 3))}, 2, { type: 'probe' });
    player.removeTrackFromQueue('probe000003');
    player.playNext(${JSON.stringify(EXTRA)});
    const afterInsert = {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      current: state.player.current?.id || '',
      detached: state.player.detachedCurrent,
    };
    player.next();
    return {
      afterInsert,
      afterNext: {
        queue: state.player.queue.map((track) => track.id),
        index: state.player.index,
        current: state.player.current?.id || '',
        detached: state.player.detachedCurrent,
      },
    };
  })()`);
  assert(
    idsOf(result.afterInsert.queue) === 'probe000001,probe000002,probe000005',
    `detached-last insert order was ${idsOf(result.afterInsert.queue)}`
  );
  assert(result.afterNext.current === EXTRA.id, `detached-last Next played ${result.afterNext.current}`);
  console.log('detached last: appended at the end, Next played the extra track');

  await evaluateModule(cdp, `(async () => {
    const player = await import('/js/player.js');
    player.clearQueue();
  })()`);
  cdp.ws.close();
  console.log('play next detached probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('play next detached probe failed:', error.message);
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

'use strict';

// Proves rapid Like -> Unlike toggles are serialized and only the latest
// intent may roll back, restoring the last server-confirmed state. Two failing
// requests must end unliked; a successful like followed by a failed unlike must
// end liked. The real Electron renderer and state module are used; /api/like is
// mocked, so no server write happens.

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9347;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-like-toggle-'));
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

async function evaluateModule(cdp, expression) {
  for (let i = 0; i < 20; i += 1) {
    try {
      return await cdp.evaluate(expression);
    } catch (error) {
      if (!/Failed to resolve module specifier/.test(error.message)) throw error;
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

  // Scenario A: Like -> Unlike, both requests fail. The UI must end unliked and
  // the requests must not overlap.
  const bothFail = await evaluateModule(cdp, `(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    state.library.liked = [];
    state.likedIds.clear();
    const events = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (url.includes('/api/like')) {
        events.push('start');
        return new Promise((resolve) => setTimeout(() => {
          events.push('end');
          resolve(new Response(JSON.stringify({ error: 'probe failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }));
        }, 120));
      }
      return realFetch(input, init);
    };
    const track = { id: 'probe000001', title: 'Probe', artist: 'Probe', duration: 180 };
    const errors = [];
    const first = mod.toggleLike(track).catch((error) => { errors.push(error.message); });
    const second = mod.toggleLike(track).catch((error) => { errors.push(error.message); });
    const optimistic = { liked: state.likedIds.has(track.id), entries: state.library.liked.length };
    await Promise.all([first, second]);
    window.fetch = realFetch;
    return {
      optimistic,
      liked: state.likedIds.has(track.id),
      entries: state.library.liked.length,
      events,
      errors,
    };
  })()`);

  assert.strictEqual(bothFail.optimistic.liked, false, 'the second click should show the track unliked');
  assert.strictEqual(bothFail.optimistic.entries, 0);
  assert.strictEqual(bothFail.events.join(','), 'start,end,start,end', 'writes must be serialized');
  assert.strictEqual(bothFail.errors.length, 2, 'both failures should surface');
  assert.strictEqual(bothFail.liked, false, 'the UI must match the unliked server state');
  assert.strictEqual(bothFail.entries, 0, 'a stale failed like must not leave an entry behind');
  console.log('both-failed like -> unlike stayed unliked');

  // Scenario B: Like succeeds, Unlike fails. The rollback must restore the
  // server-confirmed liked state instead of the first click's snapshot.
  const confirmedLike = await evaluateModule(cdp, `(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    state.library.liked = [];
    state.likedIds.clear();
    const events = [];
    let calls = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (!url.includes('/api/like')) return realFetch(input, init);
      calls += 1;
      const call = calls;
      events.push('start:' + call);
      return new Promise((resolve) => setTimeout(() => {
        events.push('end:' + call);
        if (call === 1) {
          resolve(new Response(JSON.stringify({ liked: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
        } else {
          resolve(new Response(JSON.stringify({ error: 'probe failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
      }, 100));
    };
    const track = { id: 'probe000002', title: 'Probe Two', artist: 'Probe', duration: 181 };
    const errors = [];
    const first = mod.toggleLike(track).catch((error) => { errors.push(error.message); });
    const second = mod.toggleLike(track).catch((error) => { errors.push(error.message); });
    const optimistic = { liked: state.likedIds.has(track.id), entries: state.library.liked.length };
    await Promise.all([first, second]);
    window.fetch = realFetch;
    return {
      optimistic,
      liked: state.likedIds.has(track.id),
      entries: state.library.liked.length,
      events,
      errors,
    };
  })()`);

  assert.strictEqual(confirmedLike.optimistic.liked, false);
  assert.strictEqual(confirmedLike.events.join(','), 'start:1,end:1,start:2,end:2');
  assert.strictEqual(confirmedLike.errors.length, 1, 'only the failing unlike should surface');
  assert.strictEqual(confirmedLike.liked, true, 'the confirmed like must be restored');
  assert.strictEqual(confirmedLike.entries, 1, 'exactly one liked entry should remain');
  console.log('confirmed like + failed unlike restored liked');

  // Scenario C: Unsave -> Save a confirmed mirror, both requests fail. The
  // original local mirror (id, position, owned flags) must come back instead of
  // the throwaway mirror created by the second optimistic save.
  const confirmedMirror = await evaluateModule(cdp, `(async () => {
    const mod = await import('/js/state.js');
    const { state } = mod;
    const existing = {
      id: 'local_probe_save',
      name: 'Probe Playlist',
      description: '',
      thumb: '',
      tracks: [],
      syncMode: 'remote',
      origin: 'youtube',
      remoteAccountId: state.account.email || '',
      remotePlaylistId: 'PLprobe000001',
      remoteOwned: false,
      remoteSaved: true,
      syncedTrackIds: [],
      createdAt: 1,
      updatedAt: 1,
    };
    state.library.playlists = [existing];
    const events = [];
    let calls = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (!url.includes('/api/saved/playlist')) return realFetch(input, init);
      calls += 1;
      const call = calls;
      events.push('start:' + call);
      return new Promise((resolve) => setTimeout(() => {
        events.push('end:' + call);
        resolve(new Response(JSON.stringify({ error: 'probe failure' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }));
      }, 100));
    };
    const page = {
      remotePlaylistId: 'PLprobe000001',
      title: 'Probe Playlist',
      description: '',
      thumb: '',
      tracks: [],
    };
    const errors = [];
    const first = mod.saveRemotePlaylist(page, false).catch((error) => { errors.push(error.message); });
    const second = mod.saveRemotePlaylist(page, true).catch((error) => { errors.push(error.message); });
    const optimistic = state.library.playlists.filter(
      (entry) => entry.remotePlaylistId === 'PLprobe000001'
    ).length;
    await Promise.all([first, second]);
    window.fetch = realFetch;
    const after = state.library.playlists.filter(
      (entry) => entry.remotePlaylistId === 'PLprobe000001'
    );
    return {
      optimistic,
      events,
      errors,
      count: after.length,
      sameObject: after[0] === existing,
      id: after[0]?.id,
      owned: after[0]?.remoteOwned,
      saved: after[0]?.remoteSaved,
    };
  })()`);

  assert.strictEqual(confirmedMirror.optimistic, 1);
  assert.strictEqual(confirmedMirror.events.join(','), 'start:1,end:1,start:2,end:2');
  assert.strictEqual(confirmedMirror.errors.length, 2);
  assert.strictEqual(confirmedMirror.count, 1, 'the confirmed mirror must be restored once');
  assert.strictEqual(confirmedMirror.sameObject, true, 'the original mirror object must come back');
  assert.strictEqual(confirmedMirror.id, 'local_probe_save');
  assert.strictEqual(confirmedMirror.owned, false);
  assert.strictEqual(confirmedMirror.saved, true);
  console.log('failed unsave -> save restored the confirmed mirror');

  cdp.ws.close();
  console.log('like double-toggle probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('like double-toggle probe failed:', error.message);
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

'use strict';

// Throwaway CDP probe: the artist page must not queue album browse ids, and a
// rapid Next run across its songs must not raise a format-error toast.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const appDir = path.join(__dirname, '..');
const packagedExe = process.env.PROBE_EXE || '';
const exe = packagedExe || electron;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'at-rapid-next-'));
const port = 9342;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ARTIST_ID = 'UCRjVmUQ3CW1kH6vP1VGskWA';
const isId = (value) => /^[A-Za-z0-9_-]{11}$/.test(String(value || ''));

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
  const ready = await evaluate(`new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.desktop && document.querySelector('.nav-item[data-nav="home"]')) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > 40000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 200);
  })`);
  if (!ready) throw new Error('UI did not become ready');

  const artist = await evaluate(`(async () => {
    const page = await fetch('/api/artist/${ARTIST_ID}').then((response) => response.json());
    return {
      title: page.title,
      ids: (page.tracks || []).map((track) => track.id),
      titles: (page.tracks || []).map((track) => track.title),
    };
  })()`);
  console.log('artist:', artist.title, artist.ids.length, artist.ids);
  const bad = artist.ids.filter((id) => !isId(id));
  if (bad.length) throw new Error(`Artist page queued browse ids: ${bad}`);

  const started = await evaluate(`(async () => {
    const player = await import('/js/player.js');
    const page = await fetch('/api/artist/${ARTIST_ID}').then((response) => response.json());
    player.playQueue(page.tracks, 0, { type: 'artist', id: page.id });
    const audio = document.querySelector('#audio');
    if (!audio.paused && audio.readyState >= 2) return { ok: true };
    return new Promise((resolve) => {
      const onPlaying = () => {
        audio.removeEventListener('playing', onPlaying);
        resolve({ ok: true });
      };
      audio.addEventListener('playing', onPlaying);
      setTimeout(() => resolve({ ok: false }), 30000);
    });
  })()`);
  if (!started.ok) throw new Error('First artist track did not start');

  const rapid = await evaluate(`(async () => {
    const state = (await import('/js/state.js')).state;
    const audio = document.querySelector('#audio');
    const errors = [];
    const observer = new MutationObserver(() => {
      document.querySelectorAll('#toastRoot .toast.error').forEach((node) => {
        errors.push(node.textContent.trim());
      });
    });
    observer.observe(document.querySelector('#toastRoot'), { childList: true, subtree: true });
    const currentIds = [];
    for (let i = 0; i < 14; i += 1) {
      document.querySelector('#pbNext').click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      currentIds.push(state.player.current?.id || '');
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
    observer.disconnect();
    return {
      currentIds,
      queue: state.player.queue.map((track) => track.id),
      current: state.player.current?.id || '',
      mediaError: audio.error ? { code: audio.error.code, message: audio.error.message } : null,
      errors,
    };
  })()`);
  console.log('rapid current ids:', rapid.currentIds);
  console.log('rapid queue:', rapid.queue.length);
  console.log('rapid errors:', rapid.errors);
  console.log('media error:', rapid.mediaError);

  const mixed = await evaluate(`(async () => {
    const player = await import('/js/player.js');
    const state = (await import('/js/state.js')).state;
    player.playQueue([
      { id: 'oZdO3yHSYYw', title: 'crystallized', type: 'song' },
      { id: 'MPREb_5ue0TTMeHqp', title: 'crystallized', type: 'song' },
    ], 1, { type: 'test' });
    return state.player.queue.map((track) => track.id);
  })()`);
  console.log('mixed queue:', mixed);

  await evaluate(`document.querySelector('#audio').pause()`);
  ws.close();

  if (rapid.currentIds.some((id) => id && !isId(id))) {
    throw new Error('Rapid Next landed on a browse id');
  }
  if (rapid.queue.some((id) => !isId(id))) {
    throw new Error('Queue contains a browse id');
  }
  if (rapid.errors.length) throw new Error(`Rapid Next raised errors: ${rapid.errors.join(' | ')}`);
  if (rapid.mediaError && rapid.mediaError.code !== 0) {
    throw new Error(`Media error after rapid Next: ${JSON.stringify(rapid.mediaError)}`);
  }
  if (mixed.length !== 1 || mixed[0] !== 'oZdO3yHSYYw') {
    throw new Error(`playQueue did not drop the album id: ${mixed}`);
  }
  console.log('rapid next probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('rapid next probe failed:', error.message);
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

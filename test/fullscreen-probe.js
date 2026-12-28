'use strict';

// F11 full-screen probe. Drives the real Electron app through CDP:
//  - F11 enters native full screen, hides the custom title bar, and the shell
//    expands to the top edge; the window covers the display.
//  - F11 works while a text input has focus without disturbing that focus.
//  - A held F11 key (auto-repeat) does not toggle back out.
//  - F11 again leaves full screen, restores the title bar/shell offset and the
//    normal window bounds.
// Uses a throwaway profile and APPDATA outside the repo; no API write happens.
// Run from desktop-app/: node test/fullscreen-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9382);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-fullscreen-'));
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

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ pass: false, probe: 'fullscreen', error: 'probe watchdog timed out' }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 150000);
watchdog.unref();

function killTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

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
  const consoleErrors = [];
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools connection did not open')), 10000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
  });
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  ws.onclose = () => {
    for (const entry of pending.values()) entry.reject(new Error('DevTools connection closed'));
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value || a.description || '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails?.text || 'exception');
    }
  };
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
  return { ws, ready, send, evaluate, consoleErrors };
}

const SNAPSHOT = `(async () => {
  const titlebar = document.querySelector('#titlebar');
  const shell = document.querySelector('.app-shell');
  const fullplayer = document.querySelector('.full-player');
  return {
    isFullScreen: await window.desktop.isFullScreen(),
    bodyClass: document.body.classList.contains('is-fullscreen'),
    titlebarDisplay: titlebar ? getComputedStyle(titlebar).display : null,
    shellTop: shell ? getComputedStyle(shell).top : null,
    titlebarVar: getComputedStyle(document.body).getPropertyValue('--titlebar-h').trim(),
    fullPlayerTop: fullplayer ? getComputedStyle(fullplayer).top : null,
    activeId: document.activeElement ? document.activeElement.id : '',
    bounds: {
      x: window.screenX,
      y: window.screenY,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    },
    screen: {
      width: window.screen.width,
      height: window.screen.height,
      availWidth: window.screen.availWidth,
      availHeight: window.screen.availHeight,
    },
  };
})()`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  let booted = false;
  for (let i = 0; i < 120 && !booted; i += 1) {
    try {
      const state = await cdp.evaluate(
        "({ ready: Boolean(window.desktop?.isFullScreen && document.querySelector('#titlebar') && document.querySelector('#playlistNav') && document.querySelector('#playlistNav').children.length), view: (document.querySelector('#view')?.innerHTML || '').slice(0, 120) })"
      );
      booted = state.ready;
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(150);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(300);

  const waitFor = async (predicate, timeout = 8000) => {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      try {
        last = await cdp.evaluate(SNAPSHOT);
        if (predicate(last)) return last;
      } catch {
        // Context swap while full screen settles.
      }
      await sleep(100);
    }
    return last;
  };

  const pressF11 = async ({ autoRepeat = false, keyUp = true } = {}) => {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'F11',
      code: 'F11',
      windowsVirtualKeyCode: 122,
      nativeVirtualKeyCode: 122,
      autoRepeat,
    });
    if (keyUp) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'F11',
        code: 'F11',
        windowsVirtualKeyCode: 122,
        nativeVirtualKeyCode: 122,
      });
    }
  };

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const results = {};

  const initial = await waitFor((snap) => snap && snap.isFullScreen === false && snap.titlebarDisplay !== 'none');
  results.initial = initial;
  check('starts in windowed mode', Boolean(initial) && initial.isFullScreen === false, initial);
  check('title bar visible before full screen', initial && initial.titlebarDisplay !== 'none', initial);
  check('shell starts below the title bar', initial && initial.shellTop === '38px', initial);

  await pressF11();
  const full = await waitFor(
    (snap) =>
      snap &&
      snap.isFullScreen === true &&
      snap.bodyClass === true &&
      snap.titlebarDisplay === 'none' &&
      snap.shellTop === '0px'
  );
  results.fullscreen = full;
  check('F11 enters native full screen', full && full.isFullScreen === true, full);
  check('body gets is-fullscreen for F11 full screen', full && full.bodyClass === true, full);
  check('custom title bar hides in full screen', full && full.titlebarDisplay === 'none', full);
  check('app shell expands to the top edge', full && full.shellTop === '0px' && full.titlebarVar === '0px', full);
  check('full player overlay also starts at the top edge', !full || full.fullPlayerTop === '0px' || full.fullPlayerTop === null, full);
  check(
    'full-screen window covers the display',
    Boolean(
      full &&
      full.screen &&
      full.bounds.outerWidth >= full.screen.width - 2 &&
      full.bounds.outerHeight >= full.screen.height - 2 &&
      full.bounds.innerWidth >= full.screen.availWidth - 2 &&
      full.bounds.innerHeight >= full.screen.availHeight - 2
    ),
    full ? { bounds: full.bounds, screen: full.screen } : full
  );

  // Holding F11 must not bounce back out of full screen.
  await pressF11({ autoRepeat: true, keyUp: false });
  await sleep(450);
  const afterRepeat = await cdp.evaluate(SNAPSHOT);
  results.afterRepeat = afterRepeat;
  check('auto-repeat F11 does not toggle back out', afterRepeat.isFullScreen === true && afterRepeat.bodyClass === true, afterRepeat);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'F11',
    code: 'F11',
    windowsVirtualKeyCode: 122,
    nativeVirtualKeyCode: 122,
  });

  // F11 works while typing and leaves input focus intact.
  await cdp.evaluate("document.querySelector('#globalSearch').focus()");
  await pressF11();
  const windowed = await waitFor(
    (snap) =>
      snap &&
      snap.isFullScreen === false &&
      snap.bodyClass === false &&
      snap.titlebarDisplay !== 'none' &&
      snap.shellTop === '38px'
  );
  results.windowed = windowed;
  check('F11 leaves native full screen', windowed && windowed.isFullScreen === false, windowed);
  check('body class clears when leaving full screen', windowed && windowed.bodyClass === false, windowed);
  check('title bar returns after full screen', windowed && windowed.titlebarDisplay !== 'none', windowed);
  check('app shell returns below the title bar', windowed && windowed.shellTop === '38px' && windowed.titlebarVar === '38px', windowed);
  check('F11 from a focused input keeps input focus', windowed && windowed.activeId === 'globalSearch', windowed);
  check(
    'window bounds restore after full screen',
    Boolean(
      windowed &&
      initial &&
      Math.abs(windowed.bounds.outerWidth - initial.bounds.outerWidth) <= 2 &&
      Math.abs(windowed.bounds.outerHeight - initial.bounds.outerHeight) <= 2
    ),
    windowed && initial ? { before: initial.bounds, after: windowed.bounds } : null
  );

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no renderer console or page errors', detail: cdp.consoleErrors });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'fullscreen',
    failures,
    results,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  } else {
    console.log('fullscreen probe: all checks passed');
  }
  cdp.ws.close();
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({ pass: false, probe: 'fullscreen', error: error.message }));
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
  })
  .finally(async () => {
    clearTimeout(watchdog);
    try {
      if (activeCdp) activeCdp.ws.close();
    } catch {
      // Already closed.
    }
    killTree();
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch {
      // Best effort.
    }
  });

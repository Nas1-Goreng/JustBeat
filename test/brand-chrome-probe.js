'use strict';

// Window chrome / brand probe. Drives a throwaway-profile dev app:
//  - The top title bar no longer shows the app icon, "Just Beat" name or
//    "Desktop" pill; it keeps the drag strip and window controls at 38px.
//  - The sidebar brand keeps "Just Beat" and shows "Version <package version>"
//    instead of "for Windows" (uppercased by the existing CSS).
//  - state.version and #brandVersion carry the package.json version.
//  - Both 1440x900 and 1100x720 keep the brand inside the sidebar without
//    horizontal overflow and zero console errors.
// Uses a throwaway profile and APPDATA outside the repo; no API write happens.
// Run from desktop-app/: node test/brand-chrome-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9398);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-brand-chrome-'));
const expectedVersion = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
).version;
const expectedSubtitle = `Version ${expectedVersion}`;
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
  console.error(JSON.stringify({ pass: false, probe: 'brand-chrome', error: 'probe watchdog timed out' }));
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
        // Fast startup can expose the page target before the document commits;
        // retry transient context replacement during the initial navigation.
        if (
          attempt < retries - 1 &&
          /Execution context was destroyed|Cannot find context|Inspected target navigated|Failed to resolve module specifier/i.test(
            error.message
          )
        ) {
          await sleep(500);
          continue;
        }
        throw error;
      }
    }
    return undefined;
  };
  return { ws, ready, send, evaluate, consoleErrors };
}

const MEASURE = `(async () => {
  const q = (selector) => document.querySelector(selector);
  const qa = (selector) => Array.from(document.querySelectorAll(selector));
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
  };
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const titlebar = q('#titlebar');
  const brand = q('.brand-block');
  const subtitle = q('#brandVersion');
  const sidebar = q('.sidebar');
  const s = await import('/js/state.js');
  return {
    viewport: { w: innerWidth, h: innerHeight },
    titlebar: {
      exists: Boolean(titlebar),
      display: titlebar ? getComputedStyle(titlebar).display : null,
      height: titlebar ? Math.round(titlebar.getBoundingClientRect().height) : null,
      text: clean(titlebar?.textContent),
      drag: Boolean(titlebar?.querySelector('.titlebar-drag')),
      controls: qa('#titlebar .win-btn').map((button) => button.dataset.win),
      legacy: qa('.titlebar-left, .titlebar-icon, .titlebar-name, .titlebar-tag').length,
    },
    brand: {
      text: clean(brand?.textContent),
      title: clean(q('.brand-text strong')?.textContent),
      subtitle: clean(subtitle?.textContent),
      subtitleId: subtitle?.id || '',
      subtitleTransform: subtitle ? getComputedStyle(subtitle).textTransform : '',
      rect: rect(brand),
      sidebarRect: rect(sidebar),
      subtitleRect: rect(subtitle),
      hasForWindows: /for windows/i.test(clean(brand?.textContent)),
    },
    stateVersion: String(s.state.version || ''),
    docOverflow: document.documentElement.scrollWidth > innerWidth,
  };
})()`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront');

  for (let i = 0; i < 120; i += 1) {
    const ready = await cdp.evaluate(`(async () => {
      const s = await import('/js/state.js');
      return document.readyState === 'complete' &&
        Boolean(document.querySelector('#view')?.children.length) &&
        String(s.state.version || '') === ${JSON.stringify(expectedVersion)} &&
        document.querySelector('#brandVersion')?.textContent.trim() === ${JSON.stringify(expectedSubtitle)};
    })()`);
    if (ready) break;
    await sleep(250);
  }

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const results = {};

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);
  results.desktop = await cdp.evaluate(MEASURE);
  const desktop = results.desktop;
  check(
    'title bar has no icon, app name or Desktop pill',
    desktop.titlebar.exists &&
      desktop.titlebar.text === '' &&
      desktop.titlebar.legacy === 0,
    desktop.titlebar
  );
  check(
    'title bar keeps its drag strip and window controls',
    desktop.titlebar.display === 'flex' &&
      desktop.titlebar.height === 38 &&
      desktop.titlebar.drag &&
      desktop.titlebar.controls.join('|') === 'minimize|maximize|close',
    desktop.titlebar
  );
  check(
    'sidebar brand shows Just Beat with the package version',
    desktop.brand.title === 'Just Beat' &&
      desktop.brand.subtitle === expectedSubtitle &&
      desktop.brand.subtitleId === 'brandVersion' &&
      desktop.brand.subtitleTransform === 'uppercase' &&
      desktop.stateVersion === expectedVersion &&
      !desktop.brand.hasForWindows,
    desktop.brand
  );
  check(
    'sidebar brand fits at 1440x900 without horizontal overflow',
    desktop.viewport.w === 1440 &&
      desktop.viewport.h === 900 &&
      !desktop.docOverflow &&
      desktop.brand.rect &&
      desktop.brand.sidebarRect &&
      desktop.brand.rect.right <= desktop.brand.sidebarRect.right + 1 &&
      desktop.brand.subtitleRect &&
      desktop.brand.subtitleRect.right <= desktop.brand.rect.right + 1,
    desktop
  );

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1100,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);
  results.minimum = await cdp.evaluate(MEASURE);
  const minimum = results.minimum;
  check(
    'title bar stays controls-only at 1100x720',
    minimum.titlebar.height === 38 &&
      minimum.titlebar.text === '' &&
      minimum.titlebar.legacy === 0 &&
      minimum.titlebar.controls.join('|') === 'minimize|maximize|close',
    minimum.titlebar
  );
  check(
    'sidebar version fits at 1100x720 without horizontal overflow',
    minimum.viewport.w === 1100 &&
      minimum.viewport.h === 720 &&
      !minimum.docOverflow &&
      minimum.brand.title === 'Just Beat' &&
      minimum.brand.subtitle === expectedSubtitle &&
      !minimum.brand.hasForWindows &&
      minimum.brand.rect &&
      minimum.brand.sidebarRect &&
      minimum.brand.rect.right <= minimum.brand.sidebarRect.right + 1 &&
      minimum.brand.subtitleRect &&
      minimum.brand.subtitleRect.right <= minimum.brand.rect.right + 1,
    minimum
  );
  await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});

  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no renderer console or page errors', detail: cdp.consoleErrors });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'brand-chrome',
    expectedVersion,
    failures,
    results,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  } else {
    console.log('brand chrome probe: all checks passed');
  }
  cdp.ws.close();
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({ pass: false, probe: 'brand-chrome', error: error.message }));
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

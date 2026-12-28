'use strict';

// Proves the error-state "Try again" button renders its refresh icon and label
// centred as a pair in the real Electron renderer:
//  - The home error state (stubbed failing /api/home) exposes an
//    `.error-state .btn` containing the refresh svg icon and "Try again".
//  - The state-icon rule only targets direct children, so the icon nested in
//    the button keeps margin-bottom 0, full opacity and the button colour.
//  - Icon and text midlines align with each other and the button's content
//    midline, and the combined content is centred horizontally.
// /api/home is answered in-process through CDP Fetch; no write reaches the
// server. Uses a throwaway profile and APPDATA outside the repo.
// Run from desktop-app/: node test/try-again-button-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9373);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-try-again-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOME_FAIL_BODY = Buffer.from(JSON.stringify({ error: 'Probe home failure' })).toString('base64');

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
  console.error(JSON.stringify({
    pass: false,
    probe: 'try-again-button',
    error: 'probe watchdog timed out',
  }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 150000);
watchdog.unref();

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
  const state = { homeStubbed: 0 };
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
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = message.params;
      if (/\/api\/home(?:[?#]|$)/.test(request.url)) {
        state.homeStubbed += 1;
        send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 500,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: HOME_FAIL_BODY,
        }).catch(() => {});
      } else {
        send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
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
  return { ws, ready, send, evaluate, consoleErrors, state };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root = document) => root.querySelector(sel);
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };

  await sleep(160);

  const errorState = $('#view .error-state');
  const button = $('#view .error-state .btn');
  const icon = button ? button.querySelector('svg.icon') : null;
  const labelText = button ? button.textContent.replace(/\s+/g, ' ').trim() : '';
  const stateIcon = $('#view .error-state > .icon');

  const labelNode = (() => {
    if (!button) return null;
    for (const node of button.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) return node;
    }
    return null;
  })();
  const textRect = (() => {
    if (!labelNode) return null;
    const raw = labelNode.textContent;
    const trimmed = raw.trim();
    const start = raw.indexOf(trimmed);
    const range = document.createRange();
    range.setStart(labelNode, start);
    range.setEnd(labelNode, start + trimmed.length);
    const rect = range.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  })();

  const btnRect = button ? button.getBoundingClientRect() : null;
  const iconRect = icon ? icon.getBoundingClientRect() : null;
  const btnStyle = button ? getComputedStyle(button) : null;
  const iconStyle = icon ? getComputedStyle(icon) : null;
  const stateIconColor = stateIcon ? getComputedStyle(stateIcon).color : null;

  results.dom = {
    hasErrorState: Boolean(errorState),
    hasDirectStateIcon: Boolean(stateIcon),
    hasButton: Boolean(button),
    buttonTag: button ? button.tagName : null,
    buttonAction: button ? button.dataset.action || '' : null,
    buttonClass: button ? button.className : null,
    hasIcon: Boolean(icon),
    iconTag: icon ? icon.tagName.toLowerCase() : null,
    iconClass: icon ? icon.getAttribute('class') : null,
    label: labelText,
  };
  check('home error state rendered', Boolean(errorState), results.dom);
  check('Try again button exists in error state',
    Boolean(button) && button.tagName === 'BUTTON' && button.dataset.action === 'reload-home' && button.classList.contains('btn'),
    results.dom
  );
  check('button contains refresh svg icon and Try again label',
    Boolean(icon) && icon.tagName.toLowerCase() === 'svg' && icon.classList.contains('icon') && labelText === 'Try again',
    results.dom
  );

  const parseColor = (value) => {
    const match = /^rgba?\(([^)]+)\)$/i.exec(String(value || '').trim());
    if (!match) return null;
    const parts = match[1].split(',').map((part) => parseFloat(part));
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const iconColor = iconStyle ? parseColor(iconStyle.color) : null;
  const buttonColor = btnStyle ? parseColor(btnStyle.color) : null;
  const buttonBg = btnStyle ? parseColor(btnStyle.backgroundColor) : null;

  results.styles = {
    iconMarginBottom: iconStyle ? iconStyle.marginBottom : null,
    iconOpacity: iconStyle ? iconStyle.opacity : null,
    iconColor: iconStyle ? iconStyle.color : null,
    iconVisibility: iconStyle ? iconStyle.visibility : null,
    iconDisplay: iconStyle ? iconStyle.display : null,
    buttonColor: btnStyle ? btnStyle.color : null,
    buttonBackground: btnStyle ? btnStyle.backgroundColor : null,
    buttonOpacity: btnStyle ? btnStyle.opacity : null,
    stateIconColor,
    display: btnStyle ? btnStyle.display : null,
    alignItems: btnStyle ? btnStyle.alignItems : null,
    justifyContent: btnStyle ? btnStyle.justifyContent : null,
    gap: btnStyle ? btnStyle.gap : null,
    paddingLeft: btnStyle ? btnStyle.paddingLeft : null,
    paddingRight: btnStyle ? btnStyle.paddingRight : null,
  };

  const visibleColor = Boolean(
    iconColor &&
    iconColor.a >= 0.99 &&
    !(buttonBg && iconColor.r === buttonBg.r && iconColor.g === buttonBg.g && iconColor.b === buttonBg.b && iconColor.a === buttonBg.a)
  );
  const iconBox = iconRect ? [iconRect.width, iconRect.height] : null;
  results.colors = { iconColor, buttonColor, buttonBg, visibleColor, iconBox };

  check('button icon has no state-icon bottom margin',
    Boolean(iconStyle) && iconStyle.marginBottom === '0px',
    results.styles
  );
  check('button icon is not dimmed by the state-icon opacity rule',
    Boolean(iconStyle) && iconStyle.opacity !== '0.8' && Number(iconStyle.opacity) === 1,
    results.styles
  );
  check('button icon inherits the button text colour, not the accent state-icon colour',
    Boolean(iconStyle) && Boolean(btnStyle) &&
    iconStyle.color === btnStyle.color &&
    (!stateIconColor || iconStyle.color !== stateIconColor),
    results.styles
  );
  check('button icon and label are visibly coloured',
    Boolean(iconStyle) && iconStyle.visibility === 'visible' && iconStyle.display !== 'none' &&
    visibleColor && Boolean(iconBox && iconBox[0] >= 12 && iconBox[1] >= 12),
    results.colors
  );

  const borderTop = btnStyle ? parseFloat(btnStyle.borderTopWidth) || 0 : 0;
  const borderBottom = btnStyle ? parseFloat(btnStyle.borderBottomWidth) || 0 : 0;
  const padTop = btnStyle ? parseFloat(btnStyle.paddingTop) || 0 : 0;
  const padBottom = btnStyle ? parseFloat(btnStyle.paddingBottom) || 0 : 0;
  const contentTop = btnRect ? btnRect.top + borderTop + padTop : null;
  const contentBottom = btnRect ? btnRect.bottom - borderBottom - padBottom : null;
  const contentMidY = contentTop !== null ? (contentTop + contentBottom) / 2 : null;
  const iconMidY = iconRect ? iconRect.top + iconRect.height / 2 : null;
  const textMidY = textRect ? textRect.top + textRect.height / 2 : null;
  const iconTextDelta = iconMidY !== null && textMidY !== null ? Math.abs(iconMidY - textMidY) : null;
  const iconBtnDelta = iconMidY !== null && contentMidY !== null ? Math.abs(iconMidY - contentMidY) : null;
  const textBtnDelta = textMidY !== null && contentMidY !== null ? Math.abs(textMidY - contentMidY) : null;
  results.vertical = {
    btnRect: btnRect ? { top: btnRect.top, bottom: btnRect.bottom, height: btnRect.height } : null,
    contentMidY,
    iconMidY,
    textMidY,
    iconTextDelta,
    iconBtnDelta,
    textBtnDelta,
  };
  check('icon and label midlines align as a pair',
    iconTextDelta !== null && iconTextDelta <= 1.5,
    results.vertical
  );
  check('icon midline aligns with the button content midline',
    iconBtnDelta !== null && iconBtnDelta <= 1.5,
    results.vertical
  );
  check('label midline aligns with the button content midline',
    textBtnDelta !== null && textBtnDelta <= 1.5,
    results.vertical
  );

  const borderLeft = btnStyle ? parseFloat(btnStyle.borderLeftWidth) || 0 : 0;
  const borderRight = btnStyle ? parseFloat(btnStyle.borderRightWidth) || 0 : 0;
  const padLeft = btnStyle ? parseFloat(btnStyle.paddingLeft) || 0 : 0;
  const padRight = btnStyle ? parseFloat(btnStyle.paddingRight) || 0 : 0;
  const contentLeft = btnRect ? btnRect.left + borderLeft + padLeft : null;
  const contentRight = btnRect ? btnRect.right - borderRight - padRight : null;
  const contentBoxCenterX = contentLeft !== null ? (contentLeft + contentRight) / 2 : null;
  const contentStart = iconRect ? iconRect.left : null;
  const contentEnd = textRect ? textRect.right : null;
  const leftGap = contentStart !== null && contentLeft !== null ? contentStart - contentLeft : null;
  const rightGap = contentEnd !== null && contentRight !== null ? contentRight - contentEnd : null;
  const combinedCenterX = contentStart !== null && contentEnd !== null ? (contentStart + contentEnd) / 2 : null;
  const iconTextGap = iconRect && textRect ? textRect.left - iconRect.right : null;
  results.horizontal = {
    btnRect: btnRect ? { left: btnRect.left, right: btnRect.right, width: btnRect.width } : null,
    contentLeft,
    contentRight,
    contentBoxCenterX,
    contentStart,
    contentEnd,
    leftGap,
    rightGap,
    combinedCenterX,
    iconTextGap,
  };
  check('combined icon and label content is centred horizontally',
    leftGap !== null && rightGap !== null && combinedCenterX !== null && contentBoxCenterX !== null &&
    Math.abs(leftGap - rightGap) <= 1.5 &&
    Math.abs(combinedCenterX - contentBoxCenterX) <= 1.5,
    results.horizontal
  );
  // Flexbox blockifies an inline-level flex item inside a column flex container,
  // so the .btn inline-flex value computes to flex here; accept both.
  check('button uses flex/inline-flex with centred alignment',
    Boolean(btnStyle) && (btnStyle.display === 'flex' || btnStyle.display === 'inline-flex') &&
    btnStyle.alignItems === 'center' && btnStyle.justifyContent === 'center',
    results.styles
  );

  return { results, failures, pass: failures.length === 0 };
})()
`;

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // Wait for the app shell and modules to finish booting before reloading.
  // The page target can appear before mainWindow.loadURL completes; reloading
  // then aborts the in-flight load and main.js shows a blocking error dialog.
  let booted = false;
  for (let i = 0; i < 80 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#pbPlay') && document.querySelector('#view')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  // Only after boot: stub /api/home, then reload so the boot /api/home request
  // is answered by the failing stub and the renderer lands on the home error
  // state.
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*api/home*' }] });
  cdp.consoleErrors.length = 0;
  await cdp.send('Page.bringToFront').catch(() => {});
  await cdp.send('Page.reload', { ignoreCache: true }).catch(() => {});

  let ready = false;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline && !ready) {
    try {
      ready = await cdp.evaluate("Boolean(document.querySelector('#view .error-state .btn'))");
    } catch {
      // Navigation is still replacing the execution context.
    }
    if (!ready) await sleep(150);
  }

  const failures = [];
  let report = null;
  if (!ready) {
    failures.push({
      name: 'home error state with Try again button renders',
      detail: 'timed out waiting for #view .error-state .btn',
    });
  } else {
    await sleep(250);
    report = await cdp.evaluate(PROBE_BODY);
    failures.push(...report.failures);
  }
  if (cdp.state.homeStubbed < 1) {
    failures.push({ name: '/api/home was served the failing stub', detail: cdp.state.homeStubbed });
  }
  const unexpectedConsole = cdp.consoleErrors.filter(
    (line) => !/api\/home|Probe home failure|status of 500/i.test(line)
  );
  if (unexpectedConsole.length) {
    failures.push({ name: 'no renderer console or page errors', detail: unexpectedConsole });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'try-again-button',
    homeStubbed: cdp.state.homeStubbed,
    failures,
    results: report ? report.results : null,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  } else {
    console.log('try again button probe: all checks passed');
  }
  cdp.ws.close();
}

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

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({
      pass: false,
      probe: 'try-again-button',
      error: error.message,
    }));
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

'use strict';

// Throwaway probe for the account confirmation dialogs. Sign-out and switch
// must use the in-app modal instead of a native OS message box.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9351;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-confirm-'));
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
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  const setup = await cdp.evaluate(`(async () => {
    const { state, applyAccountStatus } = await import('/js/state.js');
    const views = await import('/js/views.js');
    const view = document.getElementById('view');
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      // The first rendered view means init() already bound the delegated
      // click handler that owns the account actions.
      if (window.desktop && view && view.children.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    applyAccountStatus({
      signedIn: true,
      name: 'Probe User',
      email: 'probe@example.com',
      channelHandle: '@probe',
      savedAt: Date.now(),
      useLoginForBrowse: true,
      encryption: { available: true, reason: '' },
    });
    state.account.busy = false;
    state.route = { name: 'settings', params: { page: 'account' } };
    view.innerHTML = views.viewSettings({ page: 'account' });
    return {
      ready: view.children.length > 0,
      signedIn: state.account.signedIn,
      hasSignOut: Boolean(document.querySelector('[data-action="account-sign-out"]')),
      hasSwitch: Boolean(document.querySelector('[data-action="account-switch"]')),
      nativeBridge: typeof window.desktop.message,
    };
  })()`);
  assert(setup.ready, 'app view did not render');
  assert(setup.signedIn, 'probe account did not become signed in');
  assert(setup.hasSignOut, 'sign-out button did not render');
  assert(setup.hasSwitch, 'switch button did not render');
  assert(setup.nativeBridge === 'undefined', `native message bridge is still exposed: ${setup.nativeBridge}`);
  console.log('native message bridge: removed');

  const click = (selector) =>
    cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);

  const readModal = () =>
    cdp.evaluate(`(() => {
      const root = document.getElementById('modalRoot');
      const modal = root?.querySelector('.modal');
      const confirm = modal?.querySelector('[data-modal="confirm"]');
      return {
        open: Boolean(root?.classList.contains('open')),
        title: modal?.querySelector('h2')?.textContent?.trim() || '',
        text: (modal?.querySelector('.modal-text')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        cancel: modal?.querySelector('[data-modal="cancel"]')?.textContent?.trim() || '',
        confirm: confirm?.textContent?.trim() || '',
        confirmClass: confirm?.className || '',
        focused: document.activeElement?.getAttribute('data-modal') || document.activeElement?.tagName || '',
      };
    })()`);

  const accountState = () =>
    cdp.evaluate(`(async () => {
      const { state } = await import('/js/state.js');
      return { signedIn: state.account.signedIn, busy: state.account.busy, email: state.account.email };
    })()`);

  // Sign-out: in-app modal, cancel keeps the session.
  assert(await click('[data-action="account-sign-out"]'), 'sign-out button was not clickable');
  await sleep(150);
  const signOutModal = await readModal();
  assert(signOutModal.open, 'sign-out did not open the in-app modal');
  assert(/Sign out of YouTube Music\?/.test(signOutModal.title), `sign-out title was ${signOutModal.title}`);
  assert(signOutModal.cancel === 'Cancel', `sign-out cancel label was ${signOutModal.cancel}`);
  assert(signOutModal.confirm === 'Sign out', `sign-out confirm label was ${signOutModal.confirm}`);
  assert(/\bdanger\b/.test(signOutModal.confirmClass), `sign-out confirm is not danger styled: ${signOutModal.confirmClass}`);
  assert(/encrypted session will be deleted/.test(signOutModal.text), `sign-out text was ${signOutModal.text}`);
  console.log('sign-out modal:', JSON.stringify(signOutModal));

  assert(await click('[data-modal="cancel"]'), 'sign-out cancel was not clickable');
  await sleep(100);
  const cancelled = await readModal();
  assert(!cancelled.open, 'cancel left the modal open');
  const afterCancel = await accountState();
  assert(afterCancel.signedIn, 'cancelling sign-out signed the account out');
  console.log('sign-out cancel: session kept');

  // Switch: same modal shell, cancel does not start a login.
  assert(await click('[data-action="account-switch"]'), 'switch button was not clickable');
  await sleep(150);
  const switchModal = await readModal();
  assert(switchModal.open, 'switch did not open the in-app modal');
  assert(/Switch YouTube account\?/.test(switchModal.title), `switch title was ${switchModal.title}`);
  assert(switchModal.confirm === 'Switch account', `switch confirm label was ${switchModal.confirm}`);
  assert(/fresh Google sign-in window opens/.test(switchModal.text), `switch text was ${switchModal.text}`);
  console.log('switch modal:', JSON.stringify(switchModal));

  assert(await click('[data-modal="cancel"]'), 'switch cancel was not clickable');
  await sleep(100);
  const afterSwitchCancel = await accountState();
  assert(afterSwitchCancel.signedIn, 'cancelling switch signed the account out');
  assert(!(await readModal()).open, 'cancelling switch left the modal open');
  console.log('switch cancel: no login started');

  // Confirm sign-out through the modal.
  assert(await click('[data-action="account-sign-out"]'), 'sign-out button was not clickable again');
  await sleep(150);
  assert((await readModal()).open, 'second sign-out did not open the modal');
  assert(await click('[data-modal="confirm"]'), 'sign-out confirm was not clickable');

  let afterConfirm = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    afterConfirm = await accountState();
    if (!afterConfirm.signedIn && !afterConfirm.busy) break;
    await sleep(200);
  }
  assert(afterConfirm && afterConfirm.signedIn === false, 'confirming sign-out did not sign out');
  assert(afterConfirm.busy === false, 'confirming sign-out left account.busy set');
  assert(!(await readModal()).open, 'confirming sign-out left the modal open');
  console.log('sign-out confirm:', JSON.stringify(afterConfirm));

  cdp.ws.close();
  console.log('account confirm dialog probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('account confirm dialog probe failed:', error.message);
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

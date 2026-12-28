'use strict';

// Throwaway probe for the account card, image-cache limit, and sign-out busy
// state. Runs the real renderer in a temp Electron profile.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9347;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-settings-account-'));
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
      if (window.desktop && state.library && document.getElementById('view')) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
  assert(ready, 'app did not become ready');

  // #9: the signed-in card must describe the write behavior, not read-only.
  const accountCard = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const views = await import('/js/views.js');
    state.account = {
      ...state.account,
      signedIn: true,
      name: 'Probe User',
      email: 'probe@example.com',
      channelHandle: '@probe',
      busy: false,
      encryption: { available: true, reason: '' },
    };
    const html = views.viewSettings({ page: 'account' });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return {
      note: doc.querySelector('.account-note')?.textContent?.replace(/\\s+/g, ' ').trim() || '',
      signedIn: Boolean(doc.querySelector('[data-action="account-sign-out"]')),
    };
  })()`);
  assert(accountCard.signedIn, 'signed-in account card did not render');
  assert(!/read-only/i.test(accountCard.note), `account note still says read-only: ${accountCard.note}`);
  assert(/sent to YouTube Music/i.test(accountCard.note), `account note does not mention writes: ${accountCard.note}`);
  assert(/More content/i.test(accountCard.note), `account note does not mention More content: ${accountCard.note}`);
  console.log('account card:', accountCard.note);

  // #10: imageCacheLimit 0 must select Off, not 200 MB.
  const cacheSelect = await evaluateModule(cdp, `(async () => {
    const { state } = await import('/js/state.js');
    const views = await import('/js/views.js');
    const read = (limit) => {
      state.settings.imageCacheLimit = limit;
      const html = views.viewSettings({ page: 'storage' });
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const select = doc.querySelector('select[data-key="imageCacheLimit"]');
      const selected = select?.querySelector('option[selected]');
      const values = [...(select?.options || [])].map((option) => option.value);
      const labels = [...(select?.options || [])].map((option) => option.textContent.trim());
      return {
        selectedValue: selected?.value || '',
        selectedLabel: selected?.textContent?.trim() || '',
        values,
        labels,
      };
    };
    return { zero: read(0), twoHundred: read(200), missing: read(undefined) };
  })()`);
  assert(cacheSelect.zero.selectedValue === '0', `0 selected ${cacheSelect.zero.selectedValue}`);
  assert(cacheSelect.zero.selectedLabel === 'Off', `0 label was ${cacheSelect.zero.selectedLabel}`);
  assert(cacheSelect.zero.values.includes('0'), '0 is missing from the image-cache limits');
  assert(cacheSelect.twoHundred.selectedValue === '200', `200 selected ${cacheSelect.twoHundred.selectedValue}`);
  assert(cacheSelect.missing.selectedValue === '200', `missing limit selected ${cacheSelect.missing.selectedValue}`);
  console.log('image cache limits:', JSON.stringify(cacheSelect.zero.values));
  console.log('image cache 0:', cacheSelect.zero.selectedValue, cacheSelect.zero.selectedLabel);

  // #8: sign-out must raise busy synchronously and clear it in finally.
  const signOut = await evaluateModule(cdp, `(async () => {
    const { state, on, signOutAccount } = await import('/js/state.js');
    state.route = { name: 'settings', params: {} };
    const events = [];
    const off = on('account:busy', (busy) => events.push(busy));
    const pending = signOutAccount();
    const during = { busy: state.account.busy, events: events.slice() };
    let error = '';
    try {
      await pending;
    } catch (caught) {
      error = caught.message || String(caught);
    }
    const after = { busy: state.account.busy, events: events.slice(), signedIn: state.account.signedIn };
    if (typeof off === 'function') off();
    return { during, after, error };
  })()`);
  assert(!signOut.error, `sign-out failed: ${signOut.error}`);
  assert(signOut.during.busy === true, 'sign-out did not set account.busy before awaiting');
  assert(signOut.during.events.includes(true), 'sign-out did not emit account:busy true');
  assert(signOut.after.busy === false, 'sign-out left account.busy set');
  assert(signOut.after.events.includes(false), 'sign-out did not emit account:busy false');
  assert(signOut.after.signedIn === false, 'sign-out left the account signed in');
  console.log('sign-out busy:', JSON.stringify(signOut));

  cdp.ws.close();
  console.log('settings account/cache probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('settings account/cache probe failed:', error.message);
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

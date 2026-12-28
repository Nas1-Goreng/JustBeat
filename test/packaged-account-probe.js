'use strict';

// Packaged smoke probe. Boots the shipped exe in a temp APPDATA profile, checks
// the signed-out account UI, opens and cancels the real Google login window,
// and confirms no account session was written.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe = process.env.JB_EXE || path.join(__dirname, '..', 'dist', 'win-unpacked', 'Just Beat.exe');
const port = 9342;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-packaged-account-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], {
  cwd: path.dirname(exe),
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
  for (let i = 0; i < 200; i += 1) {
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
  for (let i = 0; i < 200; i += 1) {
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
  const evaluate = async (expression, { awaitPromise = true } = {}) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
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

async function main() {
  console.log('profile:', profile);
  console.log('exe:', exe);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');

  const boot = await cdp.evaluate(`new Promise((resolve) => {
    const timer = setInterval(async () => {
      if (!window.desktop || !document.querySelector('.nav-item[data-nav="settings"]')) return;
      let ready = false;
      try {
        const { state } = await import('/js/state.js');
        ready = Boolean(state.account && state.route?.name === 'home' && state.home);
      } catch {
        // The renderer module graph is still loading.
      }
      if (!ready) return;
      clearInterval(timer);
      const health = await (await fetch('/api/health')).json();
      const account = await (await fetch('/api/account')).json();
      resolve({ health, account, paths: await window.desktop.paths() });
    }, 200);
  })`);
  assert(boot.health.ok === true, 'packaged health endpoint failed');
  assert(boot.account.signedIn === false, 'fresh packaged profile should be signed out');
  assert(boot.account.encryption?.available === true, `packaged safeStorage unavailable: ${boot.account.encryption?.reason}`);
  assert(
    path.resolve(boot.paths.userData).toLowerCase().startsWith(path.resolve(profile).toLowerCase()),
    `packaged app ignored the temp profile: ${boot.paths.userData}`
  );
  console.log('health:', boot.health.ok, 'ytdlp:', boot.health.ytdlp);
  console.log('account: signed out, encryption available');
  console.log('paths:', boot.paths.userData);

  const ui = await cdp.evaluate(`(async () => {
    document.querySelector('.nav-item[data-nav="settings"]').click();
    const deadline = Date.now() + 5000;
    while (!document.querySelector('.settings-account-banner [data-page="account"]') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    document.querySelector('.settings-account-banner [data-action="settings-open"][data-page="account"]')?.click();
    while (!document.querySelector('.settings-detail .account-card') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const card = document.querySelector('.settings-detail .account-card')?.textContent || '';
    const settings = {
      card,
      signIn: Boolean(document.querySelector('.settings-detail [data-action="account-sign-in"]')),
    };
    document.querySelector('.nav-item[data-nav="library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 800));
    const remoteTab = Boolean(document.querySelector('[data-tab="remote-history"]'));
    document.querySelector('.nav-item[data-nav="home"]').click();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const home = {
      shelves: document.querySelectorAll('.home-page .shelf-row').length,
      error: document.querySelector('.home-page .error-state')?.textContent || '',
    };
    return { settings, remoteTab, home };
  })()`);
  assert(ui.settings.card.includes('Not signed in'), 'packaged Settings account card is not signed out');
  assert(ui.settings.signIn, 'packaged Settings has no sign-in button');
  assert(!ui.remoteTab, 'packaged signed-out Library shows the YouTube history tab');
  assert(ui.home.shelves > 0 || ui.home.error, 'packaged Home did not render shelves or an error');
  console.log('packaged Settings signed-out card: ok');
  console.log('packaged Library signed-out tab set: ok');
  console.log('packaged Home shelves:', ui.home.shelves);

  await cdp.evaluate(`(() => {
    window.__atLogin = window.desktop.accountLogin();
    return true;
  })()`, { awaitPromise: false });

  let login = null;
  let lastList = [];
  for (let i = 0; i < 160; i += 1) {
    lastList = await targets();
    login = lastList.find(
      (entry) => entry.type === 'page' && /accounts\.google\.com/.test(entry.url)
    );
    if (login) break;
    await sleep(250);
  }
  assert(login, `packaged Google sign-in window did not open: ${lastList.map((entry) => entry.url).join(' | ')}`);
  console.log('packaged login window:', login.url.split('?')[0]);

  await cdp.send('Target.closeTarget', { targetId: login.id });
  await sleep(1800);

  const after = await cdp.evaluate(`window.desktop.accountStatus()`);
  assert(after.signedIn === false, 'cancelled packaged sign-in changed account state');
  const result = await cdp.evaluate(`window.__atLogin`);
  assert(result?.cancelled === true, `packaged cancel did not resolve cleanly: ${JSON.stringify(result)}`);
  const sessionFile = path.join(profile, 'account.bin');
  assert(!fs.existsSync(sessionFile), 'cancelled packaged sign-in wrote account.bin');
  console.log('packaged login cancel: clean, no account.bin');

  cdp.ws.close();
  console.log('packaged account probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('packaged account probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1500);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

'use strict';

// Account UI probe. Launches the real dev app in an isolated APPDATA profile,
// checks the signed-out Settings card, opens the Google sign-in window, then
// closes it to exercise the user-cancel path. It never types credentials.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9341;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-ui-'));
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
  const evaluate = async (expression, { awaitPromise = true } = {}, retries = 6) => {
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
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

  const status = await cdp.evaluate(`new Promise((resolve) => {
    const timer = setInterval(async () => {
      if (window.desktop && document.querySelector('.nav-item[data-nav="settings"]')) {
        clearInterval(timer);
        resolve({
          status: await window.desktop.accountStatus(),
          paths: await window.desktop.paths(),
        });
      }
    }, 200);
  })`);
  assert(status.status.signedIn === false, 'fresh profile should be signed out');
  assert(status.status.encryption?.available === true, `Windows encryption unavailable: ${status.status.encryption?.reason}`);
  assert(
    path.resolve(status.paths.userData).toLowerCase().startsWith(path.resolve(profile).toLowerCase()),
    `dev app ignored the temp profile: ${status.paths.userData}`
  );
  console.log('account status:', JSON.stringify(status.status));

  const settings = await cdp.evaluate(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-account-banner [data-page="account"]'); i += 1) await wait(50);
    document.querySelector('#view .settings-account-banner [data-page="account"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-detail .account-card'); i += 1) await wait(50);
    await wait(300);
    return {
      card: document.querySelector('#view .settings-detail .account-card')?.textContent || '',
      signIn: Boolean(document.querySelector('#view [data-action="account-sign-in"]')),
      remoteTab: Boolean(document.querySelector('[data-tab="remote-history"]')),
    };
  })()`);
  assert(settings.card.includes('Not signed in'), 'Settings account card is not signed out');
  assert(settings.signIn, 'Settings has no sign-in button');
  assert(!settings.remoteTab, 'signed-out library shows the YouTube history tab');
  console.log('Settings signed-out card: ok');

  await cdp.evaluate(`(() => {
    window.__atLogin = window.desktop.accountLogin();
    return true;
  })()`, { awaitPromise: false });

  let login = null;
  let lastList = [];
  for (let i = 0; i < 120; i += 1) {
    lastList = await targets();
    login = lastList.find(
      (entry) => entry.type === 'page' && /accounts\.google\.com/.test(entry.url)
    );
    if (login) break;
    await sleep(250);
  }
  if (!login) {
    const pending = await cdp.evaluate(`Promise.race([
      window.__atLogin,
      new Promise((resolve) => setTimeout(() => resolve({ pending: true }), 1500)),
    ])`);
    console.error('targets:', lastList.map((entry) => `${entry.type} ${entry.url}`).join(' | '));
    throw new Error(`Google sign-in window did not open: ${JSON.stringify(pending)}`);
  }
  console.log('login window:', login.url.split('?')[0], 'title:', login.title);

  await cdp.send('Target.closeTarget', { targetId: login.id });
  await sleep(1500);

  const after = await cdp.evaluate(`window.desktop.accountStatus()`);
  assert(after.signedIn === false, 'cancelled sign-in changed the account state');
  const loginResult = await cdp.evaluate(`window.__atLogin`);
  assert(
    loginResult?.ok === false && loginResult?.cancelled === true,
    `cancel did not resolve cleanly: ${JSON.stringify(loginResult)}`
  );
  const accountFile = path.join(profile, 'account.bin');
  assert(!fs.existsSync(accountFile), 'cancelled sign-in wrote account.bin');
  console.log('login cancel: clean, no account.bin');

  const ui = await cdp.evaluate(`(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-account-banner [data-page="account"]'); i += 1) await wait(50);
    document.querySelector('#view .settings-account-banner [data-page="account"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-detail .account-card'); i += 1) await wait(50);
    await wait(300);
    return {
      signIn: Boolean(document.querySelector('#view [data-action="account-sign-in"]')),
      remoteTab: Boolean(document.querySelector('[data-tab="remote-history"]')),
    };
  })()`);
  assert(ui.signIn, 'signed-out card did not return after cancel');
  assert(!ui.remoteTab, 'YouTube history tab appeared after cancel');
  console.log('signed-out UI restored: ok');

  const signedIn = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    window.__atRealFetch = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (String(url).includes('/api/account/history')) {
        return new Response(JSON.stringify({
          available: true,
          tracks: [{
            id: 'dQw4w9WgXcQ',
            title: 'Probe song',
            artist: 'Probe artist',
            duration: 213,
            type: 'song',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return window.__atRealFetch(url, options);
    };
    state.account = {
      signedIn: true,
      name: 'Probe Account',
      email: 'probe@example.com',
      channelHandle: '@probe',
      savedAt: Date.now(),
      useLoginForBrowse: true,
      encryption: { available: true, reason: '' },
      busy: false,
    };
    state.settings.useLoginForBrowse = true;
    state.accountPlaylists = [{
      id: 'VLPLprobe',
      title: 'Probe playlist',
      subtitle: 'Playlist',
      type: 'playlist',
      thumb: '',
    }];
    state.accountHistory = [{
      id: 'dQw4w9WgXcQ',
      title: 'Probe song',
      artist: 'Probe artist',
      duration: 213,
      type: 'song',
    }];
    state.accountHistoryState = 'available';
    state.home = { greeting: 'Probe', quickPicks: [], shelves: [], jumpBack: [] };

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.querySelector('.nav-item[data-nav="settings"]').click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-account-banner [data-page="account"]'); i += 1) await wait(50);
    document.querySelector('#view .settings-account-banner [data-page="account"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#view .settings-detail .account-card'); i += 1) await wait(50);
    await wait(300);
    const settingsText = document.querySelector('#view .settings-detail .account-card')?.textContent || '';
    const settings = {
      name: settingsText.includes('Probe Account'),
      email: settingsText.includes('probe@example.com'),
      handle: settingsText.includes('@probe'),
      signOut: Boolean(document.querySelector('#view [data-action="account-sign-out"]')),
      switch: Boolean(document.querySelector('#view [data-action="account-switch"]')),
      toggle: document.querySelector('[data-key="useLoginForBrowse"]')?.classList.contains('on') || false,
      hint: settingsText.includes('premium-only albums'),
    };

    document.querySelector('.nav-item[data-nav="library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const remoteTab = Boolean(document.querySelector('[data-tab="remote-history"]'));
    document.querySelector('[data-tab="remote-history"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 900));
    const libraryText = document.querySelector('.library-body')?.textContent || '';
    const library = {
      remoteTab,
      heading: libraryText.includes('YouTube Music history'),
      track: libraryText.includes('Probe song'),
      rows: document.querySelectorAll('.library-body .track-row').length,
    };

    document.querySelector('.nav-item[data-nav="home"]').click();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const shelfText = document.querySelector('.account-shelf')?.textContent || '';
    const home = {
      shelf: shelfText.includes('Your YouTube Music playlists'),
      playlist: shelfText.includes('Probe playlist'),
    };
    return { settings, library, home };
  })()`);

  assert(signedIn.settings.name, 'signed-in Settings is missing the account name');
  assert(signedIn.settings.email, 'signed-in Settings is missing the email');
  assert(signedIn.settings.handle, 'signed-in Settings is missing the channel handle');
  assert(signedIn.settings.signOut, 'signed-in Settings has no sign-out button');
  assert(signedIn.settings.switch, 'signed-in Settings has no switch button');
  assert(signedIn.settings.toggle, 'useLoginForBrowse toggle is not on');
  assert(signedIn.settings.hint, 'useLoginForBrowse hint text is missing');
  console.log('signed-in Settings card: identity, toggle, sign-out, switch');

  assert(signedIn.library.remoteTab, 'signed-in library has no YouTube history tab');
  assert(signedIn.library.heading, 'YouTube history heading is missing');
  assert(signedIn.library.track && signedIn.library.rows === 1, 'YouTube history row was not rendered');
  console.log('YouTube history tab: rendered one remote track');

  assert(signedIn.home.shelf, 'Home account playlist shelf is missing');
  assert(signedIn.home.playlist, 'Home account playlist card is missing');
  console.log('Home account playlist shelf: rendered');

  cdp.ws.close();
  console.log('account UI probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('account UI probe failed:', error.message);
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

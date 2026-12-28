'use strict';

// Account UI refresh probe. Launches the dev app with an isolated profile,
// stubs Home and account playlists, then simulates an account change while
// Settings is open. It checks that the cached Home feed is invalidated, the
// next Home visit loads account playlists, and the useLoginForBrowse toggle
// follows the setting rather than the account projection. No credentials.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9342;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-refresh-'));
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

  const ready = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (
        window.desktop &&
        document.querySelector('.nav-item[data-nav="home"]') &&
        state.settings &&
        state.account &&
        state.route.name === 'home' &&
        state.home
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
  assert(ready, 'app did not become ready');

  const paths = await cdp.evaluate(`window.desktop.paths()`);
  assert(
    path.resolve(paths.userData).toLowerCase().startsWith(path.resolve(profile).toLowerCase()),
    `dev app ignored the temp profile: ${paths.userData}`
  );

  const result = await cdp.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const { state } = await import('/js/state.js');
    const app = await import('/js/app.js');
    const openAccount = async () => {
      if (
        state.route.name === 'settings' &&
        state.route.params?.page === 'account' &&
        document.querySelector('#view .settings-detail .account-card')
      ) {
        await sleep(200);
        return;
      }
      document.querySelector('.nav-item[data-nav="settings"]').click();
      for (let i = 0; i < 60 && !document.querySelector('#view .settings-account-banner [data-page="account"]'); i += 1) await sleep(50);
      document.querySelector('#view .settings-account-banner [data-page="account"]')?.click();
      for (let i = 0; i < 60 && !document.querySelector('#view .settings-detail .account-card'); i += 1) await sleep(50);
      await sleep(250);
    };
    const realFetch = window.fetch.bind(window);
    const calls = { home: 0, playlists: 0 };
    window.fetch = (url, options) => {
      const value = String(url);
      if (value.includes('/api/home')) {
        calls.home += 1;
        return Promise.resolve(new Response(JSON.stringify({
          greeting: 'Probe',
          quickPicks: [],
          shelves: [],
          jumpBack: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (value.includes('/api/account/playlists')) {
        calls.playlists += 1;
        return Promise.resolve(new Response(JSON.stringify({
          playlists: [{
            id: 'VLPLprobe',
            title: 'Probe playlist',
            subtitle: 'Playlist',
            type: 'playlist',
            thumb: '',
          }],
          empty: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return realFetch(url, options);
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
    state.accountPlaylists = [];
    state.accountPlaylistsState = 'idle';
    state.accountPlaylistsError = '';
    state.home = { greeting: 'Cached anonymous', quickPicks: [], shelves: [], jumpBack: [] };

    await openAccount();
    const cachedBefore = state.home !== null && state.route.name === 'settings';

    await app.afterAccountChange();
    const invalidated = state.home === null;

    document.querySelector('.nav-item[data-nav="home"]').click();
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (document.querySelector('.account-shelf') && state.accountPlaylistsState === 'ready') break;
      await sleep(100);
    }
    const shelf = document.querySelector('.account-shelf');
    const home = {
      cachedBefore,
      invalidated,
      homeCalls: calls.home,
      playlistCalls: calls.playlists,
      shelf: Boolean(shelf),
      cards: shelf ? shelf.querySelectorAll('.card').length : 0,
      playlistsState: state.accountPlaylistsState,
    };

    state.settings.useLoginForBrowse = false;
    state.account.useLoginForBrowse = true;
    await openAccount();
    const offToggle = document.querySelector(
      '[data-action="toggle-setting"][data-key="useLoginForBrowse"]'
    );
    const off = {
      renderedOn: offToggle ? offToggle.classList.contains('on') : null,
      setting: state.settings.useLoginForBrowse,
      account: state.account.useLoginForBrowse,
    };

    state.settings.useLoginForBrowse = true;
    state.account.useLoginForBrowse = false;
    await app.afterAccountChange();
    await sleep(300);
    const onToggle = document.querySelector(
      '[data-action="toggle-setting"][data-key="useLoginForBrowse"]'
    );
    const on = {
      renderedOn: onToggle ? onToggle.classList.contains('on') : null,
      setting: state.settings.useLoginForBrowse,
      account: state.account.useLoginForBrowse,
    };

    const toggleSelector = '[data-action="toggle-setting"][data-key="useLoginForBrowse"]';
    document.querySelector(toggleSelector)?.click();
    await sleep(700);
    const clickedOff = {
      setting: state.settings.useLoginForBrowse,
      renderedOn: document.querySelector(toggleSelector)?.classList.contains('on') ?? null,
    };
    document.querySelector('.nav-item[data-nav="home"]').click();
    await sleep(800);
    const shelfAfterOff = Boolean(document.querySelector('.account-shelf'));

    await openAccount();
    document.querySelector(toggleSelector)?.click();
    await sleep(700);
    const clickedOn = {
      setting: state.settings.useLoginForBrowse,
      renderedOn: document.querySelector(toggleSelector)?.classList.contains('on') ?? null,
    };
    document.querySelector('.nav-item[data-nav="home"]').click();
    await sleep(800);
    const shelfAfterOn = Boolean(document.querySelector('.account-shelf'));

    return { home, off, on, clickedOff, clickedOn, shelfAfterOff, shelfAfterOn };
  })()`);

  console.log('home:', JSON.stringify(result.home));
  console.log('toggle off:', JSON.stringify(result.off));
  console.log('toggle on:', JSON.stringify(result.on));
  console.log('toggle clicked off:', JSON.stringify(result.clickedOff));
  console.log('toggle clicked on:', JSON.stringify(result.clickedOn));
  console.log('shelf after off/on:', result.shelfAfterOff, result.shelfAfterOn);

  assert(result.home.cachedBefore, 'probe did not start from a cached Home feed');
  assert(result.home.invalidated, 'afterAccountChange did not invalidate state.home');
  assert(result.home.homeCalls >= 1, 'Home did not refetch /api/home');
  assert(result.home.playlistCalls >= 1, 'Home did not refetch /api/account/playlists');
  assert(result.home.shelf, 'Home account playlist shelf is missing');
  assert(result.home.cards === 1, `expected one account playlist card, got ${result.home.cards}`);
  assert(result.home.playlistsState === 'ready', 'account playlists did not become ready');
  assert(
    result.off.renderedOn === false,
    'toggle rendered on while settings.useLoginForBrowse was false'
  );
  assert(
    result.on.renderedOn === true,
    'toggle rendered off while settings.useLoginForBrowse was true'
  );
  assert(
    result.clickedOff.setting === false && result.clickedOff.renderedOn === false,
    'clicking the toggle off did not update the setting and visual state'
  );
  assert(
    result.clickedOn.setting === true && result.clickedOn.renderedOn === true,
    'clicking the toggle on did not restore the setting and visual state'
  );
  assert(result.shelfAfterOff === false, 'account shelf stayed visible with useLoginForBrowse off');
  assert(result.shelfAfterOn === true, 'account shelf did not return with useLoginForBrowse on');

  cdp.ws.close();
  console.log('account UI refresh probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('account UI refresh probe failed:', error.message);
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

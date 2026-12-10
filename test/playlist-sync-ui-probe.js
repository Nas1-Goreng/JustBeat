'use strict';

// Phase 4 playlist sync UI probe. Boots the dev app in an isolated profile and
// checks the OFF/ON creation dialog, badges, signed-out inline status, read-only
// mirror menu, and queue removal while the current track keeps playing.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9344;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-sync-ui-'));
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

async function waitForApp(cdp) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const ready = await cdp.evaluate(`(async () => {
        if (!location.protocol.startsWith('http')) return false;
        const { state } = await import('/js/state.js');
        return Boolean(
          window.desktop &&
            document.querySelector('.nav-item[data-nav="home"]') &&
            state.settings &&
            state.account &&
            state.route.name === 'home' &&
            state.home
        );
      })()`);
      if (ready) return true;
    } catch {
      // The first execution context can be about:blank while the app URL
      // commits; retry until the renderer module graph is available.
    }
    await sleep(200);
  }
  return false;
}

async function waitForRoute(cdp, name, id) {
  return cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === ${JSON.stringify(name)} && state.route.params.id === ${JSON.stringify(
        id
      )}) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  })()`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  assert(await waitForApp(cdp), 'app did not become ready');

  const ids = await cdp.evaluate(`(async () => {
    const post = async (url, body) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(url + ' -> ' + response.status + ' ' + (await response.text()));
      return response.json();
    };
    const stamp = Date.now();
    const off = 'local_probe_off_' + stamp;
    await post('/api/playlists', {
      id: off,
      name: 'Probe Local',
      syncMode: 'off',
      track: {
        id: 'probe000001',
        title: 'Probe Local Song',
        artist: 'Probe Artist',
        duration: 180,
        thumb: '',
        type: 'song',
      },
    });
    return { off };
  })()`);

  await cdp.evaluate('location.reload()');
  await sleep(500);
  assert(await waitForApp(cdp), 'app did not come back after reload');

  // Signed-out creation dialog: the sync toggle is off and disabled, the
  // irreversible warning stays visible, and the hint explains why it is off.
  await cdp.evaluate(`document.querySelector('.nav-item[data-nav="library"]').click()`);
  await sleep(300);
  const dialog = await cdp.evaluate(`(() => {
    document.querySelector('[data-action="new-playlist"]').click();
    const form = document.querySelector('#newPlaylistForm');
    if (!form) return { missing: true };
    const toggle = form.querySelector('input[name="syncMode"]');
    return {
      checked: Boolean(toggle?.checked),
      disabled: Boolean(toggle?.disabled),
      role: toggle?.getAttribute('role') || '',
      label: form.querySelector('#newPlaylistSyncLabel')?.textContent || '',
      hint: form.querySelector('#newPlaylistSyncHint')?.textContent || '',
      warning: form.querySelector('.sync-warning')?.textContent || '',
    };
  })()`);
  console.log('create dialog (signed out):', JSON.stringify(dialog));
  assert(!dialog.missing, 'new playlist dialog did not open');
  assert(dialog.label === 'Sync to YouTube Music', `toggle label was ${dialog.label}`);
  assert(!dialog.checked, 'sync toggle was not off by default');
  assert(dialog.disabled, 'sync toggle should be disabled while signed out');
  assert(dialog.role === 'switch', `toggle role was ${dialog.role}`);
  assert(/Stays on this PC|Sign in/i.test(dialog.hint), `signed-out hint was ${dialog.hint}`);
  assert(/cannot be changed after creation/i.test(dialog.warning), 'dialog does not warn that the mode is locked');
  await cdp.evaluate(`document.querySelector('#modalRoot [data-modal="cancel"]').click()`);

  // Signed-in dialog: the toggle is enabled, still defaults OFF, and flips its
  // description when switched on.
  const signedInDialog = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const previous = state.account.signedIn;
    state.account.signedIn = true;
    document.querySelector('[data-action="new-playlist"]').click();
    const form = document.querySelector('#newPlaylistForm');
    const toggle = form?.querySelector('input[name="syncMode"]');
    const before = {
      checked: Boolean(toggle?.checked),
      disabled: Boolean(toggle?.disabled),
      hint: form?.querySelector('#newPlaylistSyncHint')?.textContent || '',
    };
    toggle.click();
    const after = {
      checked: Boolean(toggle?.checked),
      hint: form?.querySelector('#newPlaylistSyncHint')?.textContent || '',
      isOn: Boolean(form?.querySelector('.sync-toggle')?.classList.contains('is-on')),
    };
    document.querySelector('#modalRoot [data-modal="cancel"]').click();
    state.account.signedIn = previous;
    return { before, after };
  })()`);
  console.log('create dialog (signed in):', JSON.stringify(signedInDialog));
  assert(!signedInDialog.before.checked, 'signed-in sync toggle was not off by default');
  assert(!signedInDialog.before.disabled, 'signed-in sync toggle stayed disabled');
  assert(/Stays on this PC/i.test(signedInDialog.before.hint), 'OFF description is wrong');
  assert(signedInDialog.after.checked, 'sync toggle did not switch on');
  assert(signedInDialog.after.isOn, 'sync toggle did not show its on state');
  assert(
    /Two-way sync with YouTube Music\. Adds, removes, and renames push immediately\./.test(
      signedInDialog.after.hint
    ),
    `ON description was ${signedInDialog.after.hint}`
  );

  // Local OFF playlist: badge, no sync status, and no sync request.
  await cdp.evaluate(`(() => {
    window.__probeSyncCalls = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = String(input?.url || input);
      if (/\\/api\\/playlists\\/[^/]+\\/sync/.test(url)) window.__probeSyncCalls += 1;
      return realFetch(input, init);
    };
  })()`);
  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${ids.off}"]').click()`);
  assert(await waitForRoute(cdp, 'local-playlist', ids.off), 'OFF playlist did not open');
  await sleep(300);
  const offView = await cdp.evaluate(`(() => ({
    badge: document.querySelector('.hero-badges .sync-badge')?.textContent || '',
    status: document.querySelector('.playlist-sync-host')?.textContent || '',
    calls: window.__probeSyncCalls,
  }))()`);
  console.log('OFF view:', JSON.stringify(offView));
  assert(offView.badge === 'Local Only', `OFF badge was ${offView.badge}`);
  assert(!offView.status, 'OFF playlist showed a sync status');
  assert(offView.calls === 0, 'OFF playlist requested a sync');

  // Inject synthetic ON and mirror entries for badge/menu/status checks.
  const injected = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    const stamp = Date.now();
    const on = 'local_probe_on_' + stamp;
    const mirror = 'local_probe_mirror_' + stamp;
    const ownedMirror = 'local_probe_owned_mirror_' + stamp;
    const track = {
      id: 'probe000002',
      title: 'Probe Synced Song',
      artist: 'Probe Artist',
      duration: 200,
      thumb: '',
      type: 'song',
    };
    state.library.playlists.unshift({
      id: on,
      name: 'Probe Synced',
      description: '',
      thumb: '',
      tracks: [track],
      syncMode: 'on',
      origin: 'user',
      remoteAccountId: '',
      remotePlaylistId: 'PLprobe_on',
      remoteOwned: true,
      remoteSaved: true,
      syncedTrackIds: [track.id],
      lastSyncedAt: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    state.library.playlists.unshift({
      id: mirror,
      name: 'Probe Mirror',
      description: '',
      thumb: '',
      tracks: [track],
      syncMode: 'remote',
      origin: 'youtube',
      remoteAccountId: '',
      remotePlaylistId: 'PLprobe_mirror',
      remoteOwned: false,
      remoteSaved: true,
      syncedTrackIds: [track.id],
      lastSyncedAt: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    state.library.playlists.unshift({
      id: ownedMirror,
      name: 'Probe Owned Mirror',
      description: '',
      thumb: '',
      tracks: [track],
      syncMode: 'remote',
      origin: 'youtube',
      remoteAccountId: '',
      remotePlaylistId: 'PLprobe_owned_mirror',
      remoteOwned: true,
      remoteSaved: true,
      syncedTrackIds: [track.id],
      lastSyncedAt: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    emit('library:changed');
    return { on, mirror, ownedMirror, track };
  })()`);

  await cdp.evaluate(`document.querySelector('.nav-item[data-nav="library"]').click()`);
  await sleep(300);
  const badges = await cdp.evaluate(`(() => {
    const read = (id) =>
      document.querySelector('.card.local-playlist[data-id="' + id + '"] .sync-badge')?.textContent || '';
    return {
      on: read(${JSON.stringify(injected.on)}),
      mirror: read(${JSON.stringify(injected.mirror)}),
      ownedMirror: read(${JSON.stringify(injected.ownedMirror)}),
    };
  })()`);
  console.log('badges:', JSON.stringify(badges));
  assert(badges.on === 'Synced', `ON badge was ${badges.on}`);
  assert(badges.mirror === 'From YouTube', `mirror badge was ${badges.mirror}`);
  assert(badges.ownedMirror === 'Synced', `owned mirror badge was ${badges.ownedMirror}`);

  const menus = await cdp.evaluate(`(() => {
    const open = (id) => {
      const card = document.querySelector('.card.local-playlist[data-id="' + id + '"]');
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) => button.textContent.trim());
    };
    const close = () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const on = open(${JSON.stringify(injected.on)});
    close();
    const mirror = open(${JSON.stringify(injected.mirror)});
    close();
    const ownedMirror = open(${JSON.stringify(injected.ownedMirror)});
    close();
    return { on, mirror, ownedMirror };
  })()`);
  console.log('menus:', JSON.stringify(menus));
  assert(menus.on.some((label) => /Edit playlist/.test(label)), 'ON playlist has no edit action');
  assert(menus.mirror.some((label) => /Remove from library/.test(label)), 'mirror has no remove action');
  assert(!menus.mirror.some((label) => /Edit playlist/.test(label)), 'mirror exposed an edit action');
  assert(!menus.mirror.some((label) => /Delete playlist/.test(label)), 'mirror exposed a delete action');
  assert(menus.ownedMirror.some((label) => /Edit playlist/.test(label)), 'owned mirror has no edit action');
  assert(menus.ownedMirror.some((label) => /Delete playlist/.test(label)), 'owned mirror has no delete action');
  assert(
    !menus.ownedMirror.some((label) => /Remove from library/.test(label)),
    'owned mirror only offered remove-from-library'
  );

  // ON playlist while signed out: synced badge plus an inline sign-in notice,
  // and still no sync request.
  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${injected.on}"]').click()`);
  assert(await waitForRoute(cdp, 'local-playlist', injected.on), 'ON playlist did not open');
  await sleep(400);
  const onView = await cdp.evaluate(`(() => ({
    badge: document.querySelector('.hero-badges .sync-badge')?.textContent || '',
    status: document.querySelector('.playlist-sync-host')?.textContent || '',
    calls: window.__probeSyncCalls,
  }))()`);
  console.log('ON view:', JSON.stringify(onView));
  assert(onView.badge === 'Synced', `ON badge was ${onView.badge}`);
  assert(/Sign in to sync/i.test(onView.status), `ON signed-out status was ${onView.status}`);
  assert(onView.calls === 0, 'signed-out ON playlist requested a sync');

  // Track menus follow ownership: an owned mirror can remove a track locally
  // (and push when signed in); a saved mirror owned by someone else cannot.
  const rowMenu = async (id) => {
    await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${id}"]').click()`);
    assert(await waitForRoute(cdp, 'local-playlist', id), `playlist ${id} did not open`);
    await sleep(250);
    return cdp.evaluate(`(() => {
      const row = document.querySelector('.track-row[data-action="play-track"]');
      if (!row) return [];
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const labels = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) =>
        button.textContent.trim()
      );
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return labels;
    })()`);
  };
  const readOnlyRowMenu = await rowMenu(injected.mirror);
  const ownedRowMenu = await rowMenu(injected.ownedMirror);
  console.log('row menus:', JSON.stringify({ readOnlyRowMenu, ownedRowMenu }));
  assert(
    !readOnlyRowMenu.some((label) => /Remove from this playlist/.test(label)),
    'read-only mirror exposed a track removal'
  );
  assert(
    ownedRowMenu.some((label) => /Remove from this playlist/.test(label)),
    'owned mirror did not expose a track removal'
  );

  // An owned YouTube playlist with no local mirror: the row menu offers track
  // removal, the picker lists account-only playlists, and the hero options menu
  // carries Delete with the download-aware confirmation copy.
  const remotePage = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    const track = {
      id: 'probe000021',
      title: 'Probe Remote Song',
      artist: 'Probe Artist',
      duration: 180,
      thumb: '',
      type: 'song',
    };
    state.page = {
      kind: 'playlist',
      id: 'PLprobe_remote_page',
      remotePlaylistId: 'PLprobe_remote_page',
      remoteOwned: true,
      savable: false,
      title: 'Probe Owned Remote',
      subtitle: '',
      description: '',
      thumb: '',
      meta: '',
      tracks: [track],
      shelves: [],
    };
    state.route = { name: 'playlist', params: { id: 'PLprobe_remote_page' } };
    state.accountPlaylists = [
      { id: 'VLPLprobe_account_only', title: 'Probe Account Only', thumb: '', trackCount: 3 },
    ];
    // The picker shows cloudDownload for a mirror only while it has offline
    // tracks; seed one so the owned mirror still differs from account-only rows.
    state.downloads = [{ id: 'probe000002', status: 'completed', exists: true }];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 120));
    const row = document.querySelector('.track-row[data-action="play-track"]');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const labels = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) =>
      button.textContent.trim()
    );
    document.querySelector('#menuRoot [data-menu="playlist"]').click();
    const picker = [...document.querySelectorAll('#modalRoot .picker-row')].map((button) => ({
      text: button.textContent.trim(),
      remoteId: button.dataset.remoteId || '',
      icon: button.querySelector('.picker-icon')?.dataset.icon || '',
    }));
    document.querySelector('#modalRoot [data-modal="cancel"]').click();
    const menuButton = document.querySelector('[data-action="remote-playlist-menu"]');
    menuButton?.click();
    const menuLabels = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) =>
      button.textContent.trim()
    );
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const hero = {
      menu: Boolean(menuButton),
      menuLabels,
      download: Boolean(document.querySelector('[data-action="download-remote-page"]')),
      saveDownload: Boolean(document.querySelector('[data-action="save-download-remote-playlist"]')),
      save: Boolean(document.querySelector('[data-action="save-remote-playlist"]')),
    };
    return { labels, picker, hero };
  })()`);
  console.log('owned remote page:', JSON.stringify(remotePage));
  assert(
    remotePage.labels.some((label) => /Remove from this playlist/.test(label)),
    'owned remote page did not expose a track removal'
  );
  assert(remotePage.hero.menu, 'owned remote page did not expose the options menu');
  assert(
    remotePage.hero.menuLabels.some((label) => /Delete playlist from YouTube Music/.test(label)),
    'options menu did not expose Delete'
  );
  assert(remotePage.hero.download, 'owned remote page did not offer Download');
  assert(!remotePage.hero.saveDownload, 'owned remote page offered Save & download');
  assert(!remotePage.hero.save, 'owned remote page offered Save to library');
  assert(
    remotePage.picker.some(
      (entry) => /Probe Account Only/.test(entry.text) && entry.remoteId === 'PLprobe_account_only'
    ),
    'picker did not list the account-only playlist'
  );
  const pickerIcon = (name) => remotePage.picker.find((entry) => entry.text.includes(name))?.icon;
  assert(pickerIcon('Probe Local') === 'folder', `OFF picker icon is ${pickerIcon('Probe Local')}`);
  assert(pickerIcon('Probe Synced') === 'sync', `ON picker icon is ${pickerIcon('Probe Synced')}`);
  assert(
    pickerIcon('Probe Owned Mirror') === 'cloudDownload',
    `owned mirror picker icon is ${pickerIcon('Probe Owned Mirror')}`
  );
  assert(
    pickerIcon('Probe Account Only') === 'cloud',
    `account-only picker icon is ${pickerIcon('Probe Account Only')}`
  );
  assert(
    !remotePage.picker.some((entry) => entry.text.includes('Probe Mirror')),
    'read-only mirror appeared in the picker'
  );

  // A playlist linked to the previous Google account is locked: download,
  // reorder, track changes and the picker are disabled, and the owner email is
  // masked everywhere it is shown.
  const lockedOwner = 'previous.account@gmail.com';
  const lockedMasked = 'previ•••@gmail.com';
  const locked = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    const id = 'local_probe_locked_mismatch';
    const previousEmail = state.account.email;
    const previousPage = state.page;
    state.account.email = 'current@gmail.com';
    state.library.playlists = state.library.playlists.filter((entry) => entry.id !== id);
    state.library.playlists.unshift({
      id,
      name: 'Probe Locked',
      description: '',
      thumb: '',
      tracks: [
        { id: 'probe000031', title: 'Locked A', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
        { id: 'probe000032', title: 'Locked B', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
      ],
      syncMode: 'on',
      origin: 'user',
      remoteAccountId: ${JSON.stringify(lockedOwner)},
      remotePlaylistId: 'PLprobe_locked_mismatch',
      remoteOwned: true,
      remoteSaved: true,
      syncedTrackIds: ['probe000031', 'probe000032'],
      lastSyncedAt: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 120));
    document.querySelector('.side-playlist[data-id="' + id + '"]').click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const hero = {
      badge: document.querySelector('.hero-badges .sync-badge')?.textContent.trim() || '',
      status: document.querySelector('.playlist-sync-host')?.textContent.trim() || '',
      downloadDisabled: Boolean(
        document.querySelector('.hero-actions button[disabled]')?.textContent.includes('Download')
      ),
      downloadAction: Boolean(document.querySelector('[data-action="download-local-playlist"]')),
      reorderLock: (() => {
        const button = document.querySelector('.hero-actions .reorder-lock');
        return {
          disabled: Boolean(button?.disabled),
          title: button?.getAttribute('title') || '',
        };
      })(),
      handles: document.querySelectorAll('.track-drag-handle').length,
    };
    const row = document.querySelector('.track-row[data-action="play-track"]');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const rowMenu = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) =>
      button.textContent.trim()
    );
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    // The add-to-playlist picker must not offer a locked playlist.
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    document.querySelector('#menuRoot [data-menu="playlist"]').click();
    const picker = [...document.querySelectorAll('#modalRoot .picker-row')].map((button) =>
      button.textContent.trim()
    );
    document.querySelector('#modalRoot [data-modal="cancel"]').click();

    document.querySelector('.nav-item[data-nav="library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const libraryCard = document.querySelector('.card.local-playlist[data-id="' + id + '"]');
    const cardBadge = libraryCard?.querySelector('.sync-badge')?.textContent.trim() || '';
    libraryCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const cardMenu = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) =>
      button.textContent.trim()
    );
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    state.account.email = previousEmail;
    state.library.playlists = state.library.playlists.filter((entry) => entry.id !== id);
    // Restore the owned remote page the following checks expect.
    state.page = previousPage;
    state.route = { name: 'playlist', params: { id: 'PLprobe_remote_page' } };
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { id, hero, rowMenu, picker, cardBadge, cardMenu };
  })()`);
  console.log('locked playlist:', JSON.stringify(locked));
  assert(locked.hero.badge === 'Locked', `locked badge was ${locked.hero.badge}`);
  assert(locked.hero.status.includes(lockedMasked), `locked status was ${locked.hero.status}`);
  assert(!locked.hero.status.includes(lockedOwner), 'locked status leaked the full owner email');
  assert(locked.hero.downloadDisabled, 'locked playlist did not disable Download');
  assert(!locked.hero.downloadAction, 'locked playlist exposed the Download action');
  assert(locked.hero.reorderLock.disabled, 'locked playlist enabled the reorder lock');
  assert(locked.hero.reorderLock.title.includes(lockedMasked), 'reorder lock did not explain the owner');
  assert(locked.hero.handles === 0, 'locked playlist rendered drag handles');
  assert(
    !locked.rowMenu.some((label) => /Remove from this playlist|Move up|Move down/.test(label)),
    'locked playlist exposed track edits'
  );
  assert(
    !locked.picker.some((entry) => entry.includes('Probe Locked')),
    'locked playlist appeared in the add-to-playlist picker'
  );
  assert(locked.cardBadge === 'Locked', `library card badge was ${locked.cardBadge}`);
  assert(
    locked.cardMenu.some((label) => /Remove from this PC/.test(label)),
    'locked playlist did not offer a local cleanup'
  );
  assert(
    !locked.cardMenu.some((label) => /Edit playlist|Delete playlist/.test(label)),
    'locked playlist exposed edit or remote delete'
  );

  const caseB = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    state.library.playlists = state.library.playlists.filter(
      (entry) => entry.remotePlaylistId !== 'PLprobe_remote_page'
    );
    state.downloads = [];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 80));
    document.querySelector('[data-action="remote-playlist-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    document.querySelector('#menuRoot [data-menu="delete-remote-playlist"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const text = document.querySelector('#modalRoot .modal-text')?.textContent || '';
    document.querySelector('#modalRoot [data-modal="cancel"]').click();
    return text;
  })()`);
  console.log('delete copy (no downloads):', caseB);
  assert(
    caseB === 'This playlist will be deleted from YouTube Music. This cannot be undone.',
    `no-download copy was ${caseB}`
  );

  const caseA = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    const mirror = {
      id: 'local_probe_remote_mirror',
      name: 'Probe Owned Remote',
      description: '',
      thumb: '',
      tracks: state.page.tracks.slice(),
      syncMode: 'remote',
      origin: 'youtube',
      remoteAccountId: '',
      remotePlaylistId: 'PLprobe_remote_page',
      remoteOwned: true,
      remoteSaved: true,
      syncedTrackIds: state.page.tracks.map((track) => track.id),
      lastSyncedAt: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    state.library.playlists.unshift(mirror);
    state.downloads = [
      {
        id: 'probe000021',
        title: 'Probe Remote Song',
        status: 'completed',
        playlistId: mirror.id,
        batchId: mirror.id,
      },
    ];
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 80));
    document.querySelector('[data-action="remote-playlist-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    document.querySelector('#menuRoot [data-menu="delete-remote-playlist"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const text = document.querySelector('#modalRoot .modal-text')?.textContent || '';
    document.querySelector('#modalRoot [data-modal="cancel"]').click();
    state.downloads = [];
    state.library.playlists = state.library.playlists.filter((entry) => entry.id !== mirror.id);
    emit('library:changed');
    return text;
  })()`);
  console.log('delete copy (with downloads):', caseA);
  assert(
    caseA ===
      'This playlist will be deleted from YouTube Music, and its downloaded songs will be removed from this PC. This cannot be undone.',
    `download copy was ${caseA}`
  );

  // Deleting a sync-on playlist must also drop its account-only sidebar row.
  // The local mirror disappears first; without a forced account refresh the
  // merged list keeps painting the YouTube copy from the stale cache.
  const ghostDelete = await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    const originalFetch = window.fetch;
    const id = 'local_probe_ghost';
    const ghostCard = {
      id: 'VLPLprobe_ghost',
      title: 'Ghost Sync',
      subtitle: '3 songs',
      thumb: '',
      type: 'playlist',
      trackCount: 3,
    };
    state.account.signedIn = true;
    state.account.email = 'probe@example.com';
    state.accountPlaylists = [ghostCard];
    state.library.playlists = state.library.playlists.filter((entry) => entry.id !== id);
    state.library.playlists.unshift({
      id,
      name: 'Ghost Sync',
      description: '',
      thumb: '',
      tracks: [
        { id: 'probe000041', title: 'Ghost A', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
        { id: 'probe000042', title: 'Ghost B', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
        { id: 'probe000043', title: 'Ghost C', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
      ],
      syncMode: 'on',
      origin: 'user',
      remoteAccountId: '',
      remotePlaylistId: 'PLprobe_ghost',
      remoteOwned: true,
      remoteSaved: true,
      syncedTrackIds: ['probe000041', 'probe000042', 'probe000043'],
      lastSyncedAt: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 120));
    const before = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => el.dataset.id);
    window.fetch = async (url, options) => {
      const value = String(url);
      if (value.includes('/api/playlists/remote/local_probe_ghost')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ deleted: true, remoteDeleted: true, localOnly: false, filesDeleted: 0 }),
        };
      }
      if (value.includes('/api/account/playlists')) {
        const forced = value.includes('force=true');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            playlists: forced ? [] : [ghostCard],
            empty: forced,
            cached: false,
          }),
        };
      }
      if (value.includes('/api/account/library')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ type: 'playlists', items: [], complete: true, empty: true }),
        };
      }
      return originalFetch(url, options);
    };
    document.querySelector('.nav-item[data-nav="library"]').click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const card = document.querySelector('.card.local-playlist[data-id="' + id + '"]');
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    document.querySelector('#menuRoot [data-menu="delete-playlist"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    document.querySelector('#modalRoot [data-modal="confirm-playlist-delete"]').click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const after = [...document.querySelectorAll('#playlistNav .side-playlist')].map((el) => el.dataset.id);
    const localStill = state.library.playlists.some((entry) => entry.id === id);
    window.fetch = originalFetch;
    state.accountPlaylists = [];
    state.account.signedIn = false;
    state.account.email = '';
    emit('library:changed');
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { before, after, localStill };
  })()`);
  console.log('delete sidebar:', JSON.stringify(ghostDelete));
  assert(ghostDelete.before.includes('local_probe_ghost'), 'sync-on playlist was missing before delete');
  assert(!ghostDelete.localStill, 'deleted sync-on playlist stayed in local state');
  assert(
    !ghostDelete.after.includes('local_probe_ghost') && !ghostDelete.after.includes('VLPLprobe_ghost'),
    'deleted sync-on playlist stayed in the sidebar'
  );

  // Queue removal keeps the current audio track playing but drops it from the
  // queue and points Next at its successor.
  const queue = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const player = await import('/js/player.js');
    const tracks = [
      { id: 'probe000011', title: 'Queue A', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
      { id: 'probe000012', title: 'Queue B', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
      { id: 'probe000013', title: 'Queue C', artist: 'Probe', duration: 100, thumb: '', type: 'song' },
    ];
    player.playQueue(tracks, 0, { type: 'playlist', id: ${JSON.stringify(injected.on)} });
    player.removeTrackFromQueue(tracks[0].id);
    const first = {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      detached: state.player.detachedCurrent,
      current: state.player.current?.id || '',
    };
    player.removeTrackFromQueue(tracks[1].id);
    const second = {
      queue: state.player.queue.map((track) => track.id),
      index: state.player.index,
      detached: state.player.detachedCurrent,
      current: state.player.current?.id || '',
    };
    player.clearQueue();
    return { first, second };
  })()`);
  console.log('queue:', JSON.stringify(queue));
  assert(
    JSON.stringify(queue.first.queue) === JSON.stringify(['probe000012', 'probe000013']),
    'removing the current track did not drop it from the queue'
  );
  assert(queue.first.current === 'probe000011', 'removing the current track changed playback');
  assert(queue.first.detached === true, 'removing the current track did not detach it');
  assert(queue.first.index === 0, 'removing the current track did not point Next at its successor');
  assert(
    JSON.stringify(queue.second.queue) === JSON.stringify(['probe000013']),
    'removing a later track did not drop it from the queue'
  );
  assert(queue.second.index === 0 && queue.second.detached === true, 'removing a later track moved the detached index');

  console.log('playlist-sync-ui probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('playlist-sync-ui probe failed:', error.stack || error.message);
    if (stderr.trim()) console.error('electron stderr:', stderr);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Best effort.
    }
    await sleep(400);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });

'use strict';

// Playlist reorder UI probe. Boots the dev app with seeded playlists and drives
// real pointer events through CDP to check the drag handle, optimistic DOM move,
// server persistence, same-position no-op, Escape cancel, the Move up/down menu
// fallback, read-only and duplicate disabling, and failure rollback.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9371;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'at-playlist-reorder-ui-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function track(id, title, setVideoId) {
  return {
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist' }],
    album: null,
    duration: 180,
    thumb: '',
    type: 'song',
    ...(setVideoId ? { setVideoId } : {}),
  };
}

const A = track('probe100001', 'Probe A', 'sv-a');
const B = track('probe100002', 'Probe B', 'sv-b');
const C = track('probe100003', 'Probe C', 'sv-c');
const D = track('probe100004', 'Probe D', 'sv-d');

const offId = 'local_probe_reorder_ui_off';
const onId = 'local_probe_reorder_ui_on';
const mirrorId = 'local_probe_reorder_ui_mirror';
const dupeId = 'local_probe_reorder_ui_dupe';
const dupeSetId = 'local_probe_reorder_ui_dupe_set';

fs.writeFileSync(
  path.join(profile, 'library.json'),
  JSON.stringify({
    playlists: [
      {
        id: offId,
        name: 'Probe Reorder OFF',
        description: '',
        thumb: '',
        tracks: [A, B, C, D],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: onId,
        name: 'Probe Reorder ON',
        description: '',
        thumb: '',
        tracks: [A, B, C, D],
        syncMode: 'on',
        origin: 'user',
        remotePlaylistId: 'PLprobe_reorder_ui_on',
        remoteOwned: true,
        remoteAccountId: 'probe@example.com',
        syncedTrackIds: [A.id, B.id, C.id, D.id],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: mirrorId,
        name: 'Probe Reorder Mirror',
        description: '',
        thumb: '',
        tracks: [A, B, C, D],
        syncMode: 'remote',
        origin: 'youtube',
        remotePlaylistId: 'PLprobe_reorder_ui_mirror',
        remoteOwned: false,
        remoteSaved: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: dupeId,
        name: 'Probe Reorder Duplicates',
        description: '',
        thumb: '',
        tracks: [track(A.id, 'Probe A one'), track(A.id, 'Probe A two'), B],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: dupeSetId,
        name: 'Probe Reorder Duplicates With Entry Ids',
        description: '',
        thumb: '',
        tracks: [track(A.id, 'Probe A one', 'sv-dup-1'), track(A.id, 'Probe A two', 'sv-dup-2'), B],
        syncMode: 'off',
        origin: 'user',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
    settings: {},
  })
);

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
    for (let attempt = 0; attempt < 40; attempt += 1) {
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
        if (/Execution context was destroyed|Cannot find context|Failed to fetch dynamically imported module|Importing a module script failed/i.test(error.message)) {
          await sleep(250);
          continue;
        }
        throw error;
      }
    }
    throw new Error('Execution context did not stabilize');
  };
  return { ws, ready, send, evaluate };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForApp(cdp) {
  return cdp.evaluate(`(async () => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      let state;
      try {
        ({ state } = await import('/js/state.js'));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      if (
        window.desktop &&
        document.querySelector('.nav-item[data-nav="home"]') &&
        state.route.name === 'home' &&
        state.home
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  })()`);
}

async function waitForRoute(cdp, id) {
  return cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === 'local-playlist' && state.route.params.id === ${JSON.stringify(id)}) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  })()`);
}

async function openPlaylist(cdp, id) {
  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${id}"]')?.click()`);
  assert(await waitForRoute(cdp, id), `playlist ${id} did not open`);
  await sleep(300);
}

async function rowOrder(cdp) {
  return cdp.evaluate(
    `[...document.querySelectorAll('#view .track-row')].map((row) => row.dataset.id)`
  );
}

async function serverOrder(base, id) {
  const library = await (await fetch(`${base}/api/library`)).json();
  return (library.playlists.find((entry) => entry.id === id)?.tracks || []).map((entry) => entry.id);
}

async function waitForServerOrder(base, id, expected, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const order = await serverOrder(base, id);
    if (order.join(',') === expected.join(',')) return;
    await sleep(100);
  }
  throw new Error(`${label}: server order is ${(await serverOrder(base, id)).join(',')}`);
}

async function handleRect(cdp, id) {
  return cdp.evaluate(`(() => {
    const row = document.querySelector('#view .track-row[data-id="${id}"]');
    const handle = row?.querySelector('.track-drag-handle');
    if (!handle) return null;
    const rect = handle.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width };
  })()`);
}

async function rowRect(cdp, id) {
  return cdp.evaluate(`(() => {
    const row = document.querySelector('#view .track-row[data-id="${id}"]');
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, top: rect.top, height: rect.height };
  })()`);
}

async function heroLock(cdp) {
  return cdp.evaluate(`(() => {
    const actions = document.querySelector('#view .hero-actions');
    const button = actions?.querySelector('.reorder-lock');
    if (!button) return { missing: true };
    const rect = button.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    const contentRect = document.querySelector('#view .hero-content')?.getBoundingClientRect();
    const list = document.querySelector('#view .track-list');
    const buttons = [...actions.querySelectorAll('.btn')];
    return {
      missing: false,
      disabled: Boolean(button.disabled),
      active: button.classList.contains('active'),
      pressed: button.getAttribute('aria-pressed'),
      title: button.title || '',
      farRight: Math.abs(rect.right - actionsRect.right) <= 1,
      edgeRight: Boolean(contentRect) && Math.abs(rect.right - contentRect.right) <= 1,
      lastButton: buttons.length ? buttons[buttons.length - 1] === button : false,
      rowLocks: document.querySelectorAll('#view .track-row .track-lock').length,
      unlocked: Boolean(list?.classList.contains('reorder-unlocked')),
      handles: document.querySelectorAll('#view .track-drag-handle').length,
    };
  })()`);
}

async function heroLockRect(cdp) {
  return cdp.evaluate(`(() => {
    const button = document.querySelector('#view .hero-actions .reorder-lock:not([disabled])');
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
}

async function ensureUnlocked(cdp) {
  const before = await heroLock(cdp);
  assert(!before.missing, 'no hero reorder lock');
  assert(!before.disabled, 'hero reorder lock is disabled');
  if (!before.active) {
    const point = await heroLockRect(cdp);
    assert(point, 'no clickable hero lock');
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
      button: 'none',
      buttons: 0,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(80);
  }
  const unlocked = await heroLock(cdp);
  assert(unlocked.active && unlocked.unlocked, 'hero lock did not unlock the playlist with a real click');
}

async function dragTo(cdp, fromId, toY, { escape = false } = {}) {
  await ensureUnlocked(cdp);
  const start = await handleRect(cdp, fromId);
  assert(start, `no drag handle for ${fromId}`);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: start.x,
    y: start.y,
    button: 'none',
    buttons: 0,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: start.x,
    y: start.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  for (const offset of [8, 20, 36, 60]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: start.x,
      y: Math.min(start.y, toY) - offset,
      button: 'left',
      buttons: 1,
    });
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: start.x,
    y: toY,
    button: 'left',
    buttons: 1,
  });
  await sleep(60);
  if (escape) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: start.x,
    y: toY,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(350);
}

async function lastToast(cdp) {
  return cdp.evaluate(
    `document.querySelector('#toastRoot .toast:last-child .toast-message')?.textContent || ''`
  );
}

async function menuLabels(cdp, id) {
  return cdp.evaluate(`(async () => {
    const row = document.querySelector('#view .track-row[data-id="${id}"]');
    if (!row) return { missing: true };
    row.querySelector('[data-action="track-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const labels = [...document.querySelectorAll('#menuRoot [data-menu]')].map((button) => ({
      menu: button.dataset.menu,
      label: button.textContent.trim(),
      disabled: Boolean(button.disabled),
    }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { labels };
  })()`);
}

async function main() {
  console.log('profile:', profile);
  const page = await appTarget();
  const base = new URL(page.url).origin;
  const cdp = connect(page);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  assert(await waitForApp(cdp), 'app did not become ready');

  await openPlaylist(cdp, offId);
  const handles = await cdp.evaluate(
    `document.querySelectorAll('#view .track-drag-handle').length`
  );
  assert(handles === 4, `expected 4 drag handles, got ${handles}`);
  assert((await rowOrder(cdp)).join(',') === [A.id, B.id, C.id, D.id].join(','), 'seeded order is wrong');
  console.log('OFF playlist: four handles, seeded order');

  // Locked by default: one closed padlock in the hero action row controls the
  // whole playlist. There is no per-row lock, and the row keeps its number
  // while the drag handle stays display:none even on hover.
  const locked = await heroLock(cdp);
  assert(!locked.missing, 'OFF playlist has no hero reorder lock');
  assert(!locked.disabled, 'OFF hero reorder lock is disabled');
  assert(!locked.active && locked.pressed === 'false', 'OFF playlist starts unlocked');
  assert(/unlock/i.test(locked.title), `locked tooltip is ${locked.title}`);
  assert(locked.farRight && locked.lastButton, 'hero lock is not the far-right action');
  assert(locked.edgeRight, 'hero lock is not anchored to the hero right edge');
  assert(locked.rowLocks === 0, `rows still render ${locked.rowLocks} locks`);
  assert(!locked.unlocked, 'track list starts unlocked');
  assert(locked.handles === 4, `expected 4 drag handles, got ${locked.handles}`);
  const firstRow = await rowRect(cdp, A.id);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: firstRow.x,
    y: firstRow.y,
    button: 'none',
    buttons: 0,
  });
  await sleep(180);
  const lockedHover = await cdp.evaluate(`(() => {
    const row = document.querySelector('#view .track-row[data-id="${A.id}"]');
    return getComputedStyle(row.querySelector('.track-drag-handle')).display;
  })()`);
  assert(lockedHover === 'none', 'locked handle appeared on row hover');
  console.log('locked: hero closed lock at far right, no row lock, handle hidden');

  // A real click on the hero lock unlocks the whole playlist. The mode is
  // persistent: it survives idling and pointerup, and only the button (or
  // leaving the playlist) locks it again.
  await ensureUnlocked(cdp);
  const unlocked = await heroLock(cdp);
  assert(unlocked.active && unlocked.pressed === 'true', 'hero lock did not stay pressed');
  assert(/lock song reordering/i.test(unlocked.title), `unlocked tooltip is ${unlocked.title}`);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: firstRow.x,
    y: firstRow.y,
    button: 'none',
    buttons: 0,
  });
  await sleep(180);
  const openHover = await cdp.evaluate(`(() => {
    const row = document.querySelector('#view .track-row[data-id="${A.id}"]');
    return {
      handle: getComputedStyle(row.querySelector('.track-drag-handle')).opacity,
      num: getComputedStyle(row.querySelector('.track-num-text')).opacity,
    };
  })()`);
  assert(Number(openHover.handle) > 0.9, `unlocked handle did not appear: ${openHover.handle}`);
  assert(Number(openHover.num) < 0.1, `row number did not fade: ${openHover.num}`);
  await sleep(3200);
  const stillUnlocked = await heroLock(cdp);
  assert(stillUnlocked.active && stillUnlocked.unlocked, 'hero lock auto-locked after 3 seconds');
  await cdp.evaluate(`(() => {
    document.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    document.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
  })()`);
  await sleep(80);
  const afterPointer = await heroLock(cdp);
  assert(afterPointer.active && afterPointer.unlocked, 'hero lock relocked on pointerup');
  console.log('unlocked: whole playlist stays unlocked, handle fades in on hover');

  // A playing track must not lose the reorder handles. The active row renders
  // EQ bars inside .track-num-text, and the handle is a sibling in .track-num;
  // patchActiveTrack must patch only the text span, never the whole number cell.
  await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    mod.state.player.current = {
      id: '${A.id}',
      title: 'Probe A',
      artist: 'Probe Artist',
      artists: [{ name: 'Probe Artist' }],
      album: null,
      duration: 180,
      thumb: '',
    };
    mod.state.player.playing = true;
    mod.emit('player:update');
  })()`);
  await sleep(120);
  const playingState = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row')];
    return {
      handles: document.querySelectorAll('#view .track-drag-handle').length,
      active: document.querySelectorAll('#view .track-row.active').length,
      activeEq: Boolean(document.querySelector('#view .track-row.active .track-num-text .eq-bars')),
      activeHandle: Boolean(document.querySelector('#view .track-row.active .track-drag-handle')),
      numbered: rows.filter((row) => {
        const text = row.querySelector('.track-num-text');
        const num = row.querySelector('.track-num');
        return Boolean(text) && text.textContent.trim() === num?.dataset.num;
      }).length,
    };
  })()`);
  assert(playingState.handles === 4, `playing track lost drag handles: ${playingState.handles}`);
  assert(playingState.active === 1 && playingState.activeEq, 'playing row did not render EQ bars');
  assert(playingState.activeHandle, 'playing row lost its drag handle');
  assert(playingState.numbered === 3, `other rows lost their numbers/handles: ${playingState.numbered}`);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: firstRow.x,
    y: firstRow.y,
    button: 'none',
    buttons: 0,
  });
  await sleep(180);
  const playingHover = await cdp.evaluate(
    `getComputedStyle(document.querySelector('#view .track-row[data-id="${A.id}"] .track-drag-handle')).opacity`
  );
  assert(Number(playingHover) > 0.9, `playing row handle did not appear: ${playingHover}`);
  await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    mod.state.player.current = null;
    mod.state.player.playing = false;
    mod.emit('player:update');
  })()`);
  await sleep(80);
  const stoppedState = await cdp.evaluate(`({
    handles: document.querySelectorAll('#view .track-drag-handle').length,
    active: document.querySelectorAll('#view .track-row.active').length,
    numbered: [...document.querySelectorAll('#view .track-row')].every((row) => {
      const text = row.querySelector('.track-num-text');
      const num = row.querySelector('.track-num');
      return Boolean(text) && text.textContent.trim() === num?.dataset.num;
    }),
  })`);
  assert(stoppedState.handles === 4, `stopping playback lost drag handles: ${stoppedState.handles}`);
  assert(stoppedState.active === 0, 'stopped row stayed active');
  assert(stoppedState.numbered, 'stopped row did not restore its number');
  console.log('playing track: EQ bars and drag handle coexist on the active row');

  // Count reorder requests without changing the response.
  await cdp.evaluate(`(() => {
    window.__probeReorderCalls = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (String(url).includes('/reorder')) window.__probeReorderCalls += 1;
      return realFetch(url, options);
    };
  })()`);

  // Drag C above A: optimistic DOM order changes immediately and the server
  // stores the same order.
  const aRect = await rowRect(cdp, A.id);
  await dragTo(cdp, C.id, aRect.top + 2);
  let order = await rowOrder(cdp);
  assert(order.join(',') === [C.id, A.id, B.id, D.id].join(','), `drag order is ${order.join(',')}`);
  const leftover = await cdp.evaluate(`({
    ghost: Boolean(document.querySelector('.track-drag-ghost')),
    line: Boolean(document.querySelector('.track-drop-line')),
    dragging: document.body.classList.contains('track-dragging'),
    row: Boolean(document.querySelector('.track-row.dragging')),
  })`);
  assert(!leftover.ghost && !leftover.line && !leftover.dragging && !leftover.row, 'drag UI was left behind');
  await waitForServerOrder(base, offId, [C.id, A.id, B.id, D.id], 'drag C to top');
  const dragCalls = await cdp.evaluate('window.__probeReorderCalls');
  assert(dragCalls === 1, `drag made ${dragCalls} reorder requests`);
  console.log('drag C to top: DOM and server order, one request, no leftovers');

  // A drop inside the same slot is a no-op and sends no request.
  const bRect = await rowRect(cdp, B.id);
  await dragTo(cdp, B.id, bRect.y + 4);
  order = await rowOrder(cdp);
  assert(order.join(',') === [C.id, A.id, B.id, D.id].join(','), 'same-position drag moved a row');
  await sleep(300);
  const sameCalls = await cdp.evaluate('window.__probeReorderCalls');
  assert(sameCalls === 1, `same-position drag sent a request (${sameCalls})`);
  console.log('same position: no DOM move, no request');

  // Escape cancels a drag.
  const dRect = await rowRect(cdp, D.id);
  await dragTo(cdp, D.id, aRect.top + 2, { escape: true });
  order = await rowOrder(cdp);
  assert(order.join(',') === [C.id, A.id, B.id, D.id].join(','), 'Escape changed the order');
  assert(
    !(await cdp.evaluate(`Boolean(document.querySelector('.track-drag-ghost'))`)),
    'Escape left the ghost behind'
  );
  console.log('Escape: drag cancelled, order unchanged');

  // Menu fallback: Move up on B (index 2) and Move down on B.
  let menu = await menuLabels(cdp, B.id);
  assert(menu.labels?.some((entry) => entry.menu === 'move-up'), 'Move up is missing');
  assert(menu.labels?.some((entry) => entry.menu === 'move-down'), 'Move down is missing');
  await cdp.evaluate(`(async () => {
    const row = document.querySelector('#view .track-row[data-id="${B.id}"]');
    row.querySelector('[data-action="track-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    document.querySelector('#menuRoot [data-menu="move-up"]').click();
  })()`);
  await sleep(500);
  order = await rowOrder(cdp);
  assert(order.join(',') === [C.id, B.id, A.id, D.id].join(','), `Move up order is ${order.join(',')}`);
  await waitForServerOrder(base, offId, [C.id, B.id, A.id, D.id], 'Move up');
  menu = await menuLabels(cdp, B.id);
  assert(menu.labels?.some((entry) => entry.menu === 'move-down'), 'Move down disappeared');
  await cdp.evaluate(`(async () => {
    const row = document.querySelector('#view .track-row[data-id="${B.id}"]');
    row.querySelector('[data-action="track-menu"]').click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    document.querySelector('#menuRoot [data-menu="move-down"]').click();
  })()`);
  await sleep(500);
  order = await rowOrder(cdp);
  assert(order.join(',') === [C.id, A.id, B.id, D.id].join(','), `Move down order is ${order.join(',')}`);
  await waitForServerOrder(base, offId, [C.id, A.id, B.id, D.id], 'Move down');
  console.log('menu fallback: Move up and Move down persist');

  // ON while signed out: the hero lock is active and the local order changes
  // without a remote push.
  await openPlaylist(cdp, onId);
  const onLock = await heroLock(cdp);
  assert(onLock.handles === 4, `ON playlist has ${onLock.handles} handles`);
  assert(!onLock.active && !onLock.disabled, 'signed-out ON lock is not ready');
  assert(/unlock/i.test(onLock.title), `ON lock tooltip is ${onLock.title}`);
  assert(onLock.rowLocks === 0, 'ON playlist still has row locks');
  const onARect = await rowRect(cdp, A.id);
  await dragTo(cdp, D.id, onARect.top + 2);
  order = await rowOrder(cdp);
  assert(order.join(',') === [D.id, A.id, B.id, C.id].join(','), `ON drag order is ${order.join(',')}`);
  await waitForServerOrder(base, onId, [D.id, A.id, B.id, C.id], 'signed-out ON drag');
  console.log('ON signed out: hero lock active, local order changed');

  // Read-only mirror: a greyed hero lock with the reason, no drag handle, no
  // menu move actions, and a click cannot unlock it.
  await openPlaylist(cdp, mirrorId);
  const mirrorLock = await heroLock(cdp);
  assert(!mirrorLock.missing, 'read-only mirror has no hero lock');
  assert(mirrorLock.disabled, 'read-only mirror lock is clickable');
  assert(/read-only/i.test(mirrorLock.title), `read-only tooltip is ${mirrorLock.title}`);
  assert(mirrorLock.handles === 0, `read-only mirror has ${mirrorLock.handles} drag handles`);
  assert(mirrorLock.rowLocks === 0, 'read-only mirror still has row locks');
  const mirrorMenu = await menuLabels(cdp, A.id);
  assert(!mirrorMenu.labels?.some((entry) => entry.menu === 'move-up'), 'read-only mirror exposed Move up');
  assert(!mirrorMenu.labels?.some((entry) => entry.menu === 'move-down'), 'read-only mirror exposed Move down');
  const beforeMirror = await rowOrder(cdp);
  await cdp.evaluate(`document.querySelector('#view .hero-actions .reorder-lock').click()`);
  await sleep(120);
  const afterMirror = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    return { key: state.reorderUnlockedId, order: [...document.querySelectorAll('#view .track-row')].map((row) => row.dataset.id) };
  })()`);
  assert(afterMirror.key === '', 'read-only mirror lock unlocked the playlist');
  assert(afterMirror.order.join(',') === beforeMirror.join(','), 'read-only mirror lock moved a row');
  console.log('read-only mirror: disabled hero lock, no handle, no menu move, click ignored');

  // Duplicate video ids without distinct setVideoIds disable reordering.
  await openPlaylist(cdp, dupeId);
  const dupe = await cdp.evaluate(`(async () => {
    const { state, playlistReorderState } = await import('/js/state.js');
    const playlist = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(dupeId)});
    const info = playlistReorderState(playlist);
    const button = document.querySelector('#view .hero-actions .reorder-lock');
    return {
      enabled: info.enabled,
      reason: info.reason,
      disabled: Boolean(button?.disabled),
      title: button?.title || '',
      handles: document.querySelectorAll('#view .track-drag-handle').length,
      rowLocks: document.querySelectorAll('#view .track-row .track-lock').length,
    };
  })()`);
  assert(dupe.enabled === false, 'duplicate playlist reordering is enabled');
  assert(/duplicate/i.test(dupe.reason), `duplicate reason is ${dupe.reason}`);
  assert(dupe.disabled, 'duplicate lock is not disabled');
  assert(/duplicate/i.test(dupe.title), `duplicate lock tooltip is ${dupe.title}`);
  assert(dupe.handles === 0, `duplicate playlist has ${dupe.handles} drag handles`);
  assert(dupe.rowLocks === 0, 'duplicate playlist still has row locks');
  console.log('duplicates without setVideoIds: disabled hero lock, no handle, tooltip');

  // Duplicate video ids with distinct entry ids enable the playlist lock, and
  // both copies share the one unlock state.
  await openPlaylist(cdp, dupeSetId);
  const dupeReady = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row')].filter(
      (row) => row.dataset.id === ${JSON.stringify(A.id)}
    );
    return {
      setVideoIds: rows.map((row) => row.dataset.setVideoId),
      handles: document.querySelectorAll('#view .track-drag-handle').length,
    };
  })()`);
  assert(dupeReady.setVideoIds.length === 2, `expected two duplicate rows, got ${dupeReady.setVideoIds.length}`);
  assert(
    dupeReady.setVideoIds.join(',') === 'sv-dup-1,sv-dup-2',
    `duplicate entry ids are ${dupeReady.setVideoIds.join(',')}`
  );
  assert(dupeReady.handles === 3, `duplicate playlist has ${dupeReady.handles} drag handles`);
  const dupeLocked = await heroLock(cdp);
  assert(!dupeLocked.disabled && !dupeLocked.active, 'duplicate playlist lock is not ready');
  await ensureUnlocked(cdp);
  const dupeUnlock = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    return {
      key: state.reorderUnlockedId,
      unlocked: document.querySelector('#view .track-list')?.classList.contains('reorder-unlocked'),
      active: document.querySelector('#view .hero-actions .reorder-lock')?.classList.contains('active'),
    };
  })()`);
  assert(dupeUnlock.key === `local:${dupeSetId}`, `duplicate unlock key is ${dupeUnlock.key}`);
  assert(dupeUnlock.unlocked && dupeUnlock.active, 'duplicate playlist did not unlock as a whole');
  console.log('duplicates with setVideoIds: one playlist unlock for both entries');

  // An owned live page with no local mirror: show the handle, let the server
  // create the mirror on the drop, then adopt it and switch to the local route.
  // The sidebar drops the account row and shows the saved-mirror icon.
  const liveRemoteId = 'PLprobe_reorder_live_owned';
  const livePublicId = 'PLprobe_reorder_live_public';
  const liveMirrorId = 'local_probe_reorder_live_mirror';
  const livePage = {
    kind: 'playlist',
    id: liveRemoteId,
    remotePlaylistId: liveRemoteId,
    title: 'Probe Live Owned',
    subtitle: '4 songs',
    description: 'Owned live playlist',
    meta: '',
    thumb: '',
    owned: true,
    remoteOwned: true,
    savable: false,
    tracks: [A, B, C, D],
    shelves: [],
  };
  const livePublicPage = {
    ...livePage,
    id: livePublicId,
    remotePlaylistId: livePublicId,
    title: 'Probe Live Public',
    owned: false,
    remoteOwned: false,
    savable: true,
  };
  const liveMirror = {
    id: liveMirrorId,
    name: 'Probe Live Owned',
    description: 'Owned live playlist',
    thumb: '',
    tracks: [A, B, C, D],
    syncMode: 'remote',
    origin: 'youtube',
    remotePlaylistId: liveRemoteId,
    remoteOwned: true,
    remoteSaved: true,
    remoteAccountId: '',
    syncedTrackIds: [A.id, B.id, C.id, D.id],
    lastSyncedAt: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await cdp.evaluate(`(() => {
    window.__probeRealFetchLive = window.fetch;
    window.__probeLiveReorderCalls = 0;
    const livePage = ${JSON.stringify(livePage)};
    const livePublicPage = ${JSON.stringify(livePublicPage)};
    const liveMirror = ${JSON.stringify(liveMirror)};
    window.fetch = async (url, options) => {
      const text = String(url);
      if (text.includes('/api/playlist/${liveRemoteId}')) {
        return new Response(JSON.stringify(livePage), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (text.includes('/api/playlist/${livePublicId}')) {
        return new Response(JSON.stringify(livePublicPage), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (text.includes('/api/playlists/${liveRemoteId}/reorder')) {
        window.__probeLiveReorderCalls += 1;
        const body = JSON.parse(options?.body || '{}');
        const tracks = livePage.tracks.slice();
        const from = tracks.findIndex(
          (entry) => entry.id === body.trackId && (!body.trackSetVideoId || entry.setVideoId === body.trackSetVideoId)
        );
        const [moved] = tracks.splice(from < 0 ? 0 : from, 1);
        let at = 0;
        if (body.predecessorId) {
          const pi = tracks.findIndex(
            (entry) =>
              entry.id === body.predecessorId &&
              (!body.predecessorSetVideoId || entry.setVideoId === body.predecessorSetVideoId)
          );
          at = pi + 1;
        }
        tracks.splice(at, 0, moved);
        return new Response(
          JSON.stringify({
            playlist: { ...liveMirror, tracks, updatedAt: Date.now() },
            pushed: true,
            localOnly: false,
            changed: true,
            mirrorCreated: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (text.includes('/api/playlists/${liveMirrorId}/sync')) {
        return new Response(JSON.stringify({ synced: true, changed: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return window.__probeRealFetchLive(url, options);
    };
  })()`);
  await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    state.accountPlaylists = [{ id: ${JSON.stringify(liveRemoteId)}, title: 'Probe Live Owned', trackCount: 4 }];
    emit('library:changed');
  })()`);
  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${liveRemoteId}"]')?.click()`);
  const liveOpened = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === 'playlist' && state.page?.remotePlaylistId === ${JSON.stringify(liveRemoteId)}) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  })()`);
  assert(liveOpened, 'owned live page did not open');
  const liveLock = await heroLock(cdp);
  assert(liveLock.handles === 4, `owned live page has ${liveLock.handles} handles`);
  assert(!liveLock.active && !liveLock.disabled, 'owned live page lock is not ready');
  assert(/unlock/i.test(liveLock.title), `owned live lock tooltip is ${liveLock.title}`);
  assert(liveLock.rowLocks === 0, 'owned live page still has row locks');
  const liveMenu = await menuLabels(cdp, B.id);
  assert(liveMenu.labels?.some((entry) => entry.menu === 'move-up'), 'owned live page has no Move up');
  assert(liveMenu.labels?.some((entry) => entry.menu === 'move-down'), 'owned live page has no Move down');
  await dragTo(cdp, D.id, (await rowRect(cdp, A.id)).top + 2);
  await sleep(700);
  const adopted = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const localRow = document.querySelector('.side-playlist[data-id="${liveMirrorId}"]');
    const mirror = state.library.playlists.find((entry) => entry.id === ${JSON.stringify(liveMirrorId)});
    return {
      route: state.route.name,
      routeId: state.route.params.id,
      domOrder: [...document.querySelectorAll('#view .track-row')].map((row) => row.dataset.id),
      stateOrder: (mirror?.tracks || []).map((track) => track.id),
      localRow: Boolean(localRow),
      icon: localRow?.querySelector('.side-playlist-icon')?.dataset.icon || '',
      accountRow: Boolean(document.querySelector('.side-playlist[data-id="${liveRemoteId}"]')),
      lockActive: document.querySelector('#view .hero-actions .reorder-lock')?.classList.contains('active'),
      listUnlocked: document.querySelector('#view .track-list')?.classList.contains('reorder-unlocked'),
      requests: window.__probeLiveReorderCalls,
    };
  })()`);
  const movedOrder = [D.id, A.id, B.id, C.id].join(',');
  assert(adopted.route === 'local-playlist', `live drop route is ${adopted.route}`);
  assert(adopted.routeId === liveMirrorId, `live drop route id is ${adopted.routeId}`);
  assert(adopted.domOrder.join(',') === movedOrder, `live drop DOM order is ${adopted.domOrder.join(',')}`);
  assert(adopted.stateOrder.join(',') === movedOrder, `live drop state order is ${adopted.stateOrder.join(',')}`);
  assert(adopted.localRow, 'live mirror did not appear in the sidebar');
  assert(adopted.icon === 'cloud', `live mirror sidebar icon is ${adopted.icon}`);
  assert(!adopted.accountRow, 'live account row stayed after mirror adoption');
  assert(adopted.lockActive && adopted.listUnlocked, 'reorder lock was lost when the mirror was adopted');
  assert(adopted.requests === 1, `live drop made ${adopted.requests} reorder requests`);
  console.log('owned live page: handle, drag, mirror adoption, sidebar swap');

  // A public live page has no drag handle and no Move up/down entries.
  await cdp.evaluate(`(async () => {
    const { state, emit } = await import('/js/state.js');
    state.accountPlaylists = [{ id: ${JSON.stringify(livePublicId)}, title: 'Probe Live Public', trackCount: 4 }];
    emit('library:changed');
  })()`);
  await cdp.evaluate(`document.querySelector('.side-playlist[data-id="${livePublicId}"]')?.click()`);
  const publicOpened = await cdp.evaluate(`(async () => {
    const { state } = await import('/js/state.js');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (state.route.name === 'playlist' && state.page?.remotePlaylistId === ${JSON.stringify(livePublicId)}) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  })()`);
  assert(publicOpened, 'public live page did not open');
  const publicAffordances = await cdp.evaluate(`(() => ({
    handles: document.querySelectorAll('#view .track-drag-handle').length,
    locks: document.querySelectorAll('#view .hero-actions .reorder-lock').length,
  }))()`);
  assert(publicAffordances.handles === 0, `public live page has ${publicAffordances.handles} handles`);
  assert(publicAffordances.locks === 0, `public live page has ${publicAffordances.locks} locks`);
  const publicMenu = await menuLabels(cdp, B.id);
  assert(
    !publicMenu.labels?.some((entry) => entry.menu === 'move-up'),
    'public live page exposed Move up'
  );
  console.log('public live page: no lock, no handle, no Move up/down');
  await cdp.evaluate(`window.fetch = window.__probeRealFetchLive`);

  // Failure rollback: intercept the next reorder with a 502 and check the DOM
  // returns to the previous order with the exact toast.
  await openPlaylist(cdp, offId);
  const beforeFailure = await rowOrder(cdp);
  await cdp.evaluate(`(() => {
    window.__probeRealFetch = window.fetch;
    window.fetch = async (url, options) => {
      if (String(url).includes('/reorder')) {
        return new Response(JSON.stringify({ error: 'Probe failure', code: 'network' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return window.__probeRealFetch(url, options);
    };
  })()`);
  await dragTo(cdp, beforeFailure[3], (await rowRect(cdp, beforeFailure[0])).top + 2);
  await sleep(500);
  order = await rowOrder(cdp);
  assert(order.join(',') === beforeFailure.join(','), `rollback order is ${order.join(',')}`);
  assert(
    (await lastToast(cdp)) === "Couldn't reorder. Please try again.",
    `rollback toast is ${await lastToast(cdp)}`
  );
  await cdp.evaluate(`window.fetch = window.__probeRealFetch`);
  console.log('failure: order restored, exact retry toast');

  // Session expiry maps to the sign-in toast.
  await cdp.evaluate(`(() => {
    window.fetch = async (url, options) => {
      if (String(url).includes('/reorder')) {
        return new Response(JSON.stringify({ error: 'Session expired. Please sign in again.', code: 'auth' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return window.__probeRealFetch(url, options);
    };
  })()`);
  await dragTo(cdp, beforeFailure[3], (await rowRect(cdp, beforeFailure[0])).top + 2);
  await sleep(500);
  assert(
    (await lastToast(cdp)) === 'Session expired. Please sign in again.',
    `expiry toast is ${await lastToast(cdp)}`
  );
  assert((await rowOrder(cdp)).join(',') === beforeFailure.join(','), 'expiry did not roll back');
  await cdp.evaluate(`window.fetch = window.__probeRealFetch`);
  console.log('session expiry: exact sign-in toast, order restored');

  // The currently playing row is draggable too: its EQ bars live inside
  // .track-num-text and its handle stays a sibling, so a drop moves the row and
  // keeps it active.
  await openPlaylist(cdp, offId);
  const playingOrder = await rowOrder(cdp);
  const playingId = playingOrder[0];
  await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    mod.state.player.current = {
      id: ${JSON.stringify(playingId)},
      title: 'Probe playing row',
      artist: 'Probe Artist',
      artists: [{ name: 'Probe Artist' }],
      album: null,
      duration: 180,
      thumb: '',
    };
    mod.state.player.playing = true;
    mod.emit('player:update');
  })()`);
  await sleep(120);
  const bottomRect = await rowRect(cdp, playingOrder[playingOrder.length - 1]);
  await dragTo(cdp, playingId, bottomRect.top + bottomRect.height - 2);
  await sleep(400);
  const playingMovedOrder = await rowOrder(cdp);
  assert(
    playingMovedOrder[playingMovedOrder.length - 1] === playingId,
    `playing row did not move: ${playingMovedOrder.join(',')}`
  );
  const playingAfterDrop = await cdp.evaluate(`({
    activeId: document.querySelector('#view .track-row.active')?.dataset.id || '',
    handles: document.querySelectorAll('#view .track-drag-handle').length,
    eq: Boolean(document.querySelector('#view .track-row.active .track-num-text .eq-bars')),
    handle: Boolean(document.querySelector('#view .track-row.active .track-drag-handle')),
  })`);
  assert(playingAfterDrop.activeId === playingId, 'moved playing row lost its active state');
  assert(playingAfterDrop.eq, 'moved playing row lost its EQ bars');
  assert(playingAfterDrop.handle, 'moved playing row lost its drag handle');
  assert(playingAfterDrop.handles === playingOrder.length, `playing drag lost handles: ${playingAfterDrop.handles}`);
  await cdp.evaluate(`(async () => {
    const mod = await import('/js/state.js');
    mod.state.player.current = null;
    mod.state.player.playing = false;
    mod.emit('player:update');
  })()`);
  console.log('playing row: drag moves it and keeps EQ bars plus handle');

  cdp.ws.close();
  child.kill();
  console.log('playlist reorder UI probe: all checks passed');
}

main().catch((error) => {
  console.error('playlist reorder UI probe failed:', error);
  if (stderr) console.error(stderr.slice(-4000));
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  process.exit(1);
});

'use strict';

// Throwaway CDP probe for the Full Player's no-lyrics centered layout.
// Requires the dev app on --remote-debugging-port=9222 with a throwaway
// profile. Run from desktop-app/: node test/fullplayer-nolyrics-probe.js
//
// Checks the 5 s delay, the collapsed right column, the tab pill fading out
// and becoming inert in centered mode, the cover click restoring the split,
// Queue/Lyrics tabs working again, Lyrics re-centering after the delay, and
// plain lyrics keeping the split forever.
const WebSocket = require('ws');

const PORT = 9222;

async function waitForPage(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('renderer page target not found');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.on('open', () =>
      resolve({
        send(method, params) {
          id += 1;
          const current = id;
          return new Promise((res, rej) => {
            pending.set(current, { res, rej });
            ws.send(JSON.stringify({ id: current, method, params }));
          });
        },
        close() {
          ws.close();
        },
      })
    );
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
    ws.on('error', reject);
  });
}

const CHECK = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel) => document.querySelector(sel);
  const failures = [];
  const check = (name, ok, detail) => { if (!ok) failures.push({ name, detail }); };

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 20000 && !document.querySelector('#pbPlay')) await sleep(200);

  const track = {
    id: 'nolyrics001',
    title: 'A Song Without Words',
    artist: 'Silent Fields',
    artists: [{ name: 'Silent Fields' }],
    album: { name: 'Quiet Hours' },
    duration: 180,
    thumb: '/assets/icon.png',
  };
  state.player.queue = [track];
  state.player.index = 0;
  state.player.current = track;
  state.player.playing = false;
  state.player.time = 12;
  state.player.duration = 180;
  state.player.lyrics = { found: true, source: 'LRCLIB', synced: [], plain: 'Placeholder words' };
  state.player.lyricsLoading = false;
  state.player.fullTab = 'lyrics';
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(900);

  const overlay = $('#fullPlayer');
  const grid = overlay.querySelector('.full-grid');
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
  };
  const ring = () => {
    const right = overlay.querySelector('.full-right');
    const stack = overlay.querySelector('.full-stack');
    const tabBar = overlay.querySelector('.full-tab-bar');
    const tabs = [...overlay.querySelectorAll('[data-ftab]')];
    const barStyle = getComputedStyle(tabBar);
    const barRect = tabBar.getBoundingClientRect();
    const hitAtBar = document.elementFromPoint(
      Math.round(barRect.x + barRect.width / 2),
      Math.round(barRect.y + barRect.height / 2)
    );
    return {
      centered: overlay.classList.contains('cover-centered'),
      columns: getComputedStyle(grid).gridTemplateColumns,
      right: box(right),
      stack: box(stack),
      tabBar: box(tabBar),
      tabs: tabs.map((t) => ({ tab: t.dataset.ftab, ...box(t) })),
      emptyVisible: Boolean(overlay.querySelector('.lyrics-empty')),
      coverNotePresent: Boolean(overlay.querySelector('.full-art-note')),
      bar: {
        visibility: barStyle.visibility,
        opacity: barStyle.opacity,
        pointerEvents: barStyle.pointerEvents,
        inert: tabBar.hasAttribute('inert') && tabBar.inert === true,
        ariaHidden: tabBar.getAttribute('aria-hidden'),
        tabIndexes: tabs.map((t) => t.tabIndex),
        transition: barStyle.transitionDuration,
        hitAtBar: hitAtBar?.closest?.('[data-ftab]')?.dataset.ftab || (hitAtBar?.closest?.('.full-tab-bar') ? 'bar' : 'other'),
      },
      hitTest: tabs.map((t) => {
        const r = t.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
        return { tab: t.dataset.ftab, hit: hit?.closest?.('[data-ftab]')?.dataset.ftab || null };
      }),
    };
  };
  const barShown = (view) =>
    view.bar.visibility === 'visible' &&
    view.bar.opacity === '1' &&
    view.bar.pointerEvents === 'auto' &&
    !view.bar.inert &&
    view.bar.ariaHidden !== 'true' &&
    view.bar.tabIndexes.every((value) => value === 0);
  const barHidden = (view) =>
    view.bar.visibility === 'hidden' &&
    view.bar.opacity === '0' &&
    view.bar.pointerEvents === 'none' &&
    view.bar.inert &&
    view.bar.ariaHidden === 'true' &&
    view.bar.tabIndexes.every((value) => value === -1);

  const opened = ring();
  check('split layout on open', !overlay.classList.contains('cover-centered'), opened);
  check('tab bar is visible, focusable and hit-testable on open', barShown(opened) && opened.hitTest.every((r) => r.hit === r.tab), opened.bar);
  state.player.lyrics = { found: false, source: 'LRCLIB', synced: [], plain: '' };
  state.player.lyricsLoading = false;
  s.emit('lyrics:update');
  await sleep(1400);
  const early = ring();
  check('stays split before the 5 s delay', !early.centered, early);
  check('empty message is visible during the delay', early.emptyVisible, early);

  await sleep(4600);
  const centered = ring();
  check('centers after the 5 s delay', centered.centered, centered);
  check('centered cover has no no-lyrics pill', !centered.coverNotePresent, centered);
  check('right column collapses', centered.right.w <= 1, centered.right);
  check('stack takes the centered width', centered.stack.w >= 300 && centered.stack.w <= 520, centered.stack);
  check('tab pill fits the viewport', centered.tabBar.right <= innerWidth && centered.tabBar.y >= 0, centered.tabBar);
  check('tab bar fades out in centered mode', barHidden(centered), centered.bar);
  check('hidden tab bar is not hit-testable', centered.hitTest.every((r) => r.hit !== r.tab) && centered.bar.hitAtBar === 'other', centered.bar);

  overlay.querySelector('.full-art').click();
  await sleep(700);
  const restored = ring();
  check('cover click restores the split', !restored.centered && restored.right.w > 200, restored);
  check('restored split keeps the right-panel no-lyrics state', restored.emptyVisible, restored);
  check('tab bar fades back in after the cover click', barShown(restored), restored.bar);
  check('restored tab bar is hit-testable', restored.hitTest.every((r) => r.hit === r.tab), restored.hitTest);

  overlay.querySelector('[data-ftab="queue"]').click();
  await sleep(450);
  const queueView = ring();
  check('Queue tab works after the split returns', !queueView.centered && queueView.right.w > 200, queueView);
  check('Queue renders rows', Boolean(overlay.querySelector('.full-tab-body .queue-list')), queueView.columns);

  overlay.querySelector('[data-ftab="lyrics"]').click();
  await sleep(700);
  const backEarly = ring();
  check('Lyrics removes centered mode at first', !backEarly.centered, backEarly);
  await sleep(5200);
  const backLate = ring();
  check('Lyrics re-centers after the delay', backLate.centered, backLate);
  check('tab bar hides again when Lyrics re-centers', barHidden(backLate), backLate.bar);

  state.player.lyrics = { found: true, source: 'LRCLIB', synced: [], plain: 'Plain words here' };
  s.emit('lyrics:update');
  await sleep(700);
  let plainView = ring();
  // The tab bar fades back in over --motion-full; let it settle before the
  // exact-opacity assertion.
  if (plainView.bar.opacity !== '1') {
    await sleep(500);
    plainView = ring();
  }
  check('plain lyrics keep the split', !overlay.classList.contains('cover-centered'), plainView);
  check('plain lyrics fade the tab bar back in', barShown(plainView), plainView.bar);

  await sleep(250);
  return { failures, early, centered, restored, queueView, backEarly, backLate, plainView };
})()`;

(async () => {
  const target = await waitForPage();
  const client = await connect(target.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 4500));

  const response = await client.send('Runtime.evaluate', {
    expression: CHECK,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  const result = response.result.value;
  console.log(JSON.stringify({ result, errors: response.exceptionDetails ? [response.exceptionDetails.text] : [] }, null, 2));
  await client.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  client.close();
  if (!result || result.failures.length) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

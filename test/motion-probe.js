'use strict';

// Throwaway CDP probe for the app-wide motion system. Requires the dev app on
// --remote-debugging-port=9222 with a throwaway profile. Run from desktop-app/:
//   node test/motion-probe.js
// Covers the motion tokens, route enter vs in-place swap, rapid navigation,
// menus, modals, hover lift/zoom, the like pop, panel/full-player tab swaps,
// the Full Player close fade, and the fact that only Settings -> Animations
// turns motion off (the OS reduced-motion preference must never collapse it).
// No real audio is played.
const WebSocket = require('ws');

const PORT = Number(process.env.JB_CDP_PORT || 9222);
const PROBE_W = Number(process.env.PROBE_W || 1440);
const PROBE_H = Number(process.env.PROBE_H || 900);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPage(timeoutMs = 40000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(400);
  }
  throw new Error('renderer page target not found');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.on('open', () =>
      resolve({
        errors,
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
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        errors.push(d.exception?.description || d.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
      }
    });
    ws.on('error', reject);
  });
}

const SETUP = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const anim = (el, pseudo = null) => (el ? getComputedStyle(el, pseudo).animationName : '');
  const adur = (el) => (el ? getComputedStyle(el).animationDuration : '');

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 25000 && !state.ready) await sleep(200);
  await sleep(500);

  // Keep the fake queue from resolving streams or prefetching.
  const realFetch = window.fetch;
  window.fetch = (input, init) => {
    if (String(input?.url || input).includes('/api/cache/audio/')) {
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return realFetch(input, init);
  };

  // ---- Tokens ----
  const root = getComputedStyle(document.documentElement);
  const tokens = {
    speed: root.getPropertyValue('--motion-speed').trim(),
    micro: root.getPropertyValue('--motion-micro-base').trim(),
    fast: root.getPropertyValue('--motion-fast-base').trim(),
    base: root.getPropertyValue('--motion-base-base').trim(),
    tab: root.getPropertyValue('--motion-tab-base').trim(),
    hover: root.getPropertyValue('--motion-hover-base').trim(),
    menu: root.getPropertyValue('--motion-menu-base').trim(),
    modal: root.getPropertyValue('--motion-modal-base').trim(),
    page: root.getPropertyValue('--motion-page-base').trim(),
    full: root.getPropertyValue('--motion-full-base').trim(),
    slow: root.getPropertyValue('--motion-slow-base').trim(),
    derived: {
      micro: root.getPropertyValue('--motion-micro').trim(),
      fast: root.getPropertyValue('--motion-fast').trim(),
      base: root.getPropertyValue('--motion-base').trim(),
      tab: root.getPropertyValue('--motion-tab').trim(),
      hover: root.getPropertyValue('--motion-hover').trim(),
      menu: root.getPropertyValue('--motion-menu').trim(),
      modal: root.getPropertyValue('--motion-modal').trim(),
      page: root.getPropertyValue('--motion-page').trim(),
      full: root.getPropertyValue('--motion-full').trim(),
      slow: root.getPropertyValue('--motion-slow').trim(),
    },
    ease: root.getPropertyValue('--motion-ease').trim(),
    easeHover: root.getPropertyValue('--motion-ease-hover').trim(),
    easeOverlay: root.getPropertyValue('--motion-ease-overlay').trim(),
  };
  results.tokens = tokens;
  const scaled = (key, baseMs) => tokens.derived[key].startsWith('calc(' + baseMs + ' *');
  check(
    'tiered motion tokens are installed',
    tokens.speed === '1' &&
      tokens.micro === '130ms' && tokens.fast === '160ms' && tokens.base === '180ms' &&
      tokens.tab === '200ms' && tokens.hover === '260ms' && tokens.menu === '260ms' &&
      tokens.modal === '280ms' && tokens.page === '320ms' && tokens.full === '340ms' &&
      tokens.slow === '260ms' &&
      scaled('micro', '130ms') && scaled('fast', '160ms') && scaled('base', '180ms') &&
      scaled('tab', '200ms') && scaled('hover', '260ms') && scaled('menu', '260ms') &&
      scaled('modal', '280ms') && scaled('page', '320ms') && scaled('full', '340ms') &&
      scaled('slow', '260ms') &&
      tokens.ease === 'cubic-bezier(0.2, 0.8, 0.2, 1)' &&
      tokens.easeHover === 'cubic-bezier(0.25, 0.46, 0.45, 0.94)' &&
      tokens.easeOverlay === 'cubic-bezier(0.22, 1, 0.36, 1)',
    tokens
  );

  // ---- Route enter ----
  $('[data-action="nav-library"]')?.click();
  for (let i = 0; i < 50 && state.route.name !== 'library'; i += 1) await sleep(100);
  await sleep(80);
  const enterPad = $('#view .page-pad');
  results.routeEnter = {
    route: state.route.name,
    className: enterPad?.className || '',
    animation: anim(enterPad),
    duration: adur(enterPad),
  };
  check(
    'a route change rises in with the page tier',
    state.route.name === 'library' && enterPad?.classList.contains('page-enter') &&
      anim(enterPad) === 'view-enter' && adur(enterPad) === '0.32s',
    results.routeEnter
  );

  // ---- Same-route tab swap ----
  $('.chip[data-action="library-tab"][data-tab="albums"]')?.click();
  await sleep(60);
  const swapPad = $('#view .page-pad');
  results.routeSwap = {
    className: swapPad?.className || '',
    animation: anim(swapPad),
    activeTab: $('.chip[data-action="library-tab"].active')?.dataset.tab || '',
  };
  check(
    'a same-route repaint only fades and keeps the route',
    swapPad?.classList.contains('page-swap') && anim(swapPad) === 'view-swap' &&
      results.routeSwap.activeTab === 'albums',
    results.routeSwap
  );

  // ---- Rapid navigation cannot stack pages or animations ----
  for (const action of ['nav-home', 'nav-library', 'nav-downloads', 'nav-settings', 'nav-library']) {
    $('[data-action="' + action + '"]')?.click();
    await sleep(35);
  }
  await sleep(700);
  results.rapid = {
    route: state.route.name,
    pads: $$('#view .page-pad').length,
    menuOpen: Boolean($('#menuRoot.open')),
    modalOpen: Boolean($('#modalRoot.open')),
  };
  check(
    'rapid navigation settles on exactly one painted page',
    results.rapid.route === 'library' && results.rapid.pads === 1 &&
      !results.rapid.menuOpen && !results.rapid.modalOpen,
    results.rapid
  );

  // ---- Fake current track (no media, no network) ----
  const mk = (id, title) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist' }],
    album: { id: 'MPREb_motion', name: 'Probe Album' },
    duration: 180,
    thumb: '',
    type: 'song',
  });
  const queue = [mk('motionAAAA1', 'Motion One'), mk('motionBBBB2', 'Motion Two'), mk('motionCCCC3', 'Motion Three')];
  state.player.queue = queue;
  state.player.index = 0;
  state.player.current = queue[0];
  state.player.playing = false;
  state.player.panelOpen = true;
  state.player.panelTab = 'queue';
  s.emit('player:track');
  await sleep(300);

  // ---- Like pop ----
  s.emit('like:changed', { id: queue[0].id, liked: true });
  await sleep(40);
  const likeBtn = $('#pbLike');
  results.like = {
    liked: likeBtn?.classList.contains('liked') || false,
    pop: likeBtn?.classList.contains('like-pop') || false,
    animation: anim(likeBtn),
    duration: adur(likeBtn),
  };
  check(
    'liking pops the heart once with the base step',
    results.like.liked && results.like.pop && results.like.animation === 'like-pop' &&
      results.like.duration === '0.18s',
    results.like
  );
  s.emit('like:changed', { id: queue[0].id, liked: false });

  // ---- Modal open / close ----
  $('#pbSleep')?.click();
  await sleep(60);
  const modalRoot = $('#modalRoot');
  const modal = modalRoot?.querySelector('.modal');
  results.modalOpen = {
    open: modalRoot?.classList.contains('open') || false,
    animation: anim(modal),
    backdrop: anim(modalRoot?.querySelector('.modal-backdrop')),
    duration: adur(modal),
  };
  check(
    'sleep modal animates in with the modal tier',
    results.modalOpen.open && results.modalOpen.animation === 'modal-in' &&
      results.modalOpen.backdrop === 'backdrop-in' && results.modalOpen.duration === '0.28s',
    results.modalOpen
  );
  $('#modalRoot [data-modal="cancel"]')?.click();
  await sleep(25);
  const closingModal = $('#modalRoot .modal');
  results.modalClosing = {
    open: modalRoot?.classList.contains('open') || false,
    closing: modalRoot?.classList.contains('closing') || false,
    animation: anim(closingModal),
  };
  check(
    'closing a modal removes open at once and paints the exit',
    !results.modalClosing.open && results.modalClosing.closing &&
      results.modalClosing.animation === 'modal-out',
    results.modalClosing
  );
  await sleep(340);
  results.modalGone = {
    closing: modalRoot?.classList.contains('closing') || false,
    children: modalRoot?.children.length || 0,
  };
  check(
    'the dismissed modal clears after the exit',
    !results.modalGone.closing && results.modalGone.children === 0,
    results.modalGone
  );

  // ---- no-animations clears in the same frame ----
  document.body.classList.add('no-animations');
  $('#pbSleep')?.click();
  await sleep(40);
  results.animationsOff = { animation: anim($('#modalRoot .modal')) };
  $('#modalRoot [data-modal="cancel"]')?.click();
  await sleep(10);
  results.animationsOffClose = {
    open: $('#modalRoot')?.classList.contains('open') || false,
    closing: $('#modalRoot')?.classList.contains('closing') || false,
    children: $('#modalRoot')?.children.length || 0,
  };
  check(
    'no-animations removes the closing modal without a painted beat',
    results.animationsOff.animation === 'none' && !results.animationsOffClose.open &&
      !results.animationsOffClose.closing && results.animationsOffClose.children === 0,
    { ...results.animationsOff, ...results.animationsOffClose }
  );
  document.body.classList.remove('no-animations');

  // ---- Menu open / close / rapid reopen ----
  $('#pbQueue')?.click();
  await sleep(250);
  const queueRow = $('.queue-list .queue-row[data-action="queue-jump"]');
  queueRow?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 320 }));
  await sleep(50);
  const menuRoot = $('#menuRoot');
  results.menuOpen = {
    open: menuRoot?.classList.contains('open') || false,
    animation: anim($('#menuRoot .context-menu')),
    actions: $$('#menuRoot [data-menu]').length,
  };
  check(
    'the track menu animates in with the menu tier',
    results.menuOpen.open && results.menuOpen.animation === 'menu-in' && results.menuOpen.actions >= 5,
    results.menuOpen
  );
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(25);
  results.menuClosing = {
    open: menuRoot?.classList.contains('open') || false,
    closing: menuRoot?.classList.contains('closing') || false,
    animation: anim($('#menuRoot .context-menu')),
  };
  check(
    'closing the menu removes open at once and paints the exit',
    !results.menuClosing.open && results.menuClosing.closing && results.menuClosing.animation === 'menu-out',
    results.menuClosing
  );
  queueRow?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 320 }));
  await sleep(45);
  results.menuReopen = {
    open: menuRoot?.classList.contains('open') || false,
    closing: menuRoot?.classList.contains('closing') || false,
    animation: anim($('#menuRoot .context-menu')),
  };
  check(
    'reopening during the exit replaces the closing menu',
    results.menuReopen.open && !results.menuReopen.closing && results.menuReopen.animation === 'menu-in',
    results.menuReopen
  );
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(320);
  results.menuGone = {
    closing: menuRoot?.classList.contains('closing') || false,
    children: menuRoot?.children.length || 0,
  };
  check(
    'the dismissed menu clears after the exit',
    !results.menuGone.closing && results.menuGone.children === 0,
    results.menuGone
  );

  // ---- Sidebar panel tab swap ----
  $('#panelTabs [data-ptab="lyrics"]')?.click();
  await sleep(60);
  const panelBody = $('#panelBody');
  results.panelSwap = {
    panel: panelBody?.dataset.panel || '',
    animation: anim(panelBody),
  };
  check(
    'sidebar tabs fade their new body in',
    results.panelSwap.panel === 'lyrics' && results.panelSwap.animation === 'view-swap',
    results.panelSwap
  );
  $('#panelTabs [data-ptab="queue"]')?.click();
  await sleep(220);

  // ---- Full Player tab swap ----
  state.player.fullOpen = true;
  state.player.fullTab = 'lyrics';
  state.player.lyrics = { found: false, synced: [], plain: '', source: '' };
  state.player.lyricsLoading = false;
  s.emit('fullplayer:update');
  await sleep(550);
  $('#fullPlayer .full-tab[data-ftab="queue"]')?.click();
  await sleep(60);
  const fullBody = $('#fullPlayer [data-full-body]');
  results.fullTabSwap = {
    panel: fullBody?.dataset.panel || '',
    animation: anim(fullBody),
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    pill: anim($('#fullPlayer .full-tab.active')),
  };
  check(
    'Full Player tabs swap with a fade and a pill pop',
    results.fullTabSwap.panel === 'queue' && results.fullTabSwap.animation === 'view-swap' &&
      results.fullTabSwap.active === 'queue' && results.fullTabSwap.pill === 'pill-in',
    results.fullTabSwap
  );
  for (const tab of ['related', 'lyrics', 'queue', 'lyrics']) {
    $('#fullPlayer .full-tab[data-ftab="' + tab + '"]')?.click();
    await sleep(30);
  }
  await sleep(450);
  results.fullTabRapid = {
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    bodies: $$('#fullPlayer [data-full-body]').length,
    panel: $('#fullPlayer [data-full-body]')?.dataset.panel || '',
  };
  check(
    'rapid Full Player tab clicks settle on one body',
    results.fullTabRapid.active === 'lyrics' && results.fullTabRapid.bodies === 1 &&
      results.fullTabRapid.panel === 'lyrics',
    results.fullTabRapid
  );
  state.player.fullOpen = false;
  s.emit('fullplayer:update');
  await sleep(60);
  const fullClosingPainted = $('#fullPlayer')?.classList.contains('closing') || false;
  await sleep(420);
  results.fullClosed = {
    closingPainted: fullClosingPainted,
    hidden: $('#fullPlayer')?.classList.contains('hidden') ?? null,
  };
  check(
    'Full Player fades out, then clears after the exit',
    results.fullClosed.closingPainted && results.fullClosed.hidden === true,
    results.fullClosed
  );

  window.fetch = realFetch;
  await sleep(200);
  return { results, failures };
})()
`;

const OS_MOTION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const root = document.documentElement;

  // The dynamic accent crossfade is JS, so an OS preference must not skip it.
  const util = await import('/js/util.js');
  util.applyAccent('#112233', '17, 34, 51');
  util.animateAccentTo('#22aa66', '34, 170, 102');
  await sleep(180);
  const accentMid = getComputedStyle(root).getPropertyValue('--accent').trim();
  await sleep(700);
  const accentEnd = getComputedStyle(root).getPropertyValue('--accent').trim();

  // Open/close with the OS preference set to reduce but the app toggle on.
  document.querySelector('#pbSleep')?.click();
  await sleep(60);
  const modal = document.querySelector('#modalRoot .modal');
  const animation = modal ? getComputedStyle(modal).animationName : '';
  const duration = modal ? getComputedStyle(modal).animationDuration : '';
  document.querySelector('#modalRoot [data-modal="cancel"]')?.click();
  await sleep(20);
  const closingAnimation = document.querySelector('#modalRoot .modal')
    ? getComputedStyle(document.querySelector('#modalRoot .modal')).animationName
    : '';
  await sleep(340);
  const rootEl = document.querySelector('#modalRoot');
  const closed = {
    open: rootEl?.classList.contains('open') || false,
    closing: rootEl?.classList.contains('closing') || false,
    children: rootEl?.children.length || 0,
  };

  // Now turn the app switch off: everything must snap, still under OS reduce.
  document.body.classList.add('no-animations');
  root.style.setProperty('--accent', '#22aa66');
  util.animateAccentTo('#ddaa33', '221, 170, 51');
  const accentOff = getComputedStyle(root).getPropertyValue('--accent').trim();
  document.querySelector('#pbSleep')?.click();
  await sleep(40);
  const offModal = document.querySelector('#modalRoot .modal');
  const offAnimation = offModal ? getComputedStyle(offModal).animationName : '';
  document.querySelector('#modalRoot [data-modal="cancel"]')?.click();
  await sleep(10);
  const offRoot = document.querySelector('#modalRoot');
  const closureOff = {
    closing: offRoot?.classList.contains('closing') || false,
    children: offRoot?.children.length || 0,
  };
  document.body.classList.remove('no-animations');

  return {
    reduce,
    accentMid,
    accentEnd,
    animation,
    duration,
    closingAnimation,
    closed,
    accentOff,
    offAnimation,
    closureOff,
  };
})()
`;

const HOVER_SETUP = String.raw`
(() => {
  const host = document.createElement('div');
  host.id = 'motion-hover-probe';
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:280px;';
  host.innerHTML =
    '<button class="card" id="motion-card" type="button">' +
    '<div class="card-art"><img class="art is-loaded" alt=""><span class="card-play"></span></div>' +
    '<div class="card-title">Motion probe</div></button>';
  document.body.appendChild(host);
  const card = document.getElementById('motion-card');
  const art = card.querySelector('.card-art img');
  const play = card.querySelector('.card-play');
  const artBox = card.querySelector('.card-art');
  const shadowLayer = getComputedStyle(card, '::before');
  return {
    transform: getComputedStyle(card).transform,
    artTransform: getComputedStyle(art).transform,
    playOpacity: getComputedStyle(play).opacity,
    playTransform: getComputedStyle(play).transform,
    shadow: getComputedStyle(artBox).boxShadow,
    artShadowTransition: getComputedStyle(artBox).transitionDuration,
    shadowOpacity: shadowLayer.opacity,
    shadowBox: shadowLayer.boxShadow,
    shadowTransition: shadowLayer.transitionDuration,
    cardDuration: getComputedStyle(card).transitionDuration,
    artDuration: getComputedStyle(art).transitionDuration,
    playDuration: getComputedStyle(play).transitionDuration,
  };
})()
`;

const HOVER_READ = String.raw`
(() => {
  const card = document.getElementById('motion-card');
  if (!card) return null;
  const art = card.querySelector('.card-art img');
  const play = card.querySelector('.card-play');
  const artBox = card.querySelector('.card-art');
  const shadowLayer = getComputedStyle(card, '::before');
  const out = {
    transform: getComputedStyle(card).transform,
    artTransform: getComputedStyle(art).transform,
    playOpacity: getComputedStyle(play).opacity,
    playTransform: getComputedStyle(play).transform,
    shadow: getComputedStyle(artBox).boxShadow,
    shadowOpacity: shadowLayer.opacity,
    shadowBox: shadowLayer.boxShadow,
  };
  document.getElementById('motion-hover-probe')?.remove();
  return out;
})()
`;

(async () => {
  const page = await waitForPage();
  const c = await connect(page.webSocketDebuggerUrl);
  const evalJs = async (expression) => {
    const res = await c.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  };
  try {
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Page.bringToFront').catch(() => {});
    // Motion checks depend on transitions and rAF running even when the OS
    // foreground is on another window while the probe runs.
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await c.send('Emulation.setDeviceMetricsOverride', { width: PROBE_W, height: PROBE_H, deviceScaleFactor: 1, mobile: false });
    // The host may have the OS preference on; pin it off for the motion checks
    // and emulate reduce separately below.
    await c.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    await c.send('Page.reload', { ignoreCache: true });
    await sleep(4500);
    const out = await evalJs(SETUP);
    for (const f of out.failures) console.log('FAIL ' + f.name + ' :: ' + JSON.stringify(f.detail));
    console.log(`motion checks: ${Object.keys(out.results).length} groups, ${out.failures.length} failure(s)`);

    // ---- Hover lift / artwork zoom / play-overlay reveal ----
    await c.send('DOM.enable');
    await c.send('CSS.enable');
    const hoverRest = await evalJs(HOVER_SETUP);
    const doc = await c.send('DOM.getDocument', { depth: -1 });
    const q = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#motion-card' });
    await c.send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: ['hover'] });
    await sleep(450);
    const hoverOn = await evalJs(HOVER_READ);
    const hoverOk =
      Boolean(hoverRest && hoverOn) &&
      hoverRest.playOpacity === '0' &&
      hoverRest.shadowOpacity === '0' &&
      hoverRest.shadowBox.includes('0.42') &&
      hoverRest.shadowTransition.includes('0.26s') &&
      (hoverRest.artShadowTransition === '0s' || hoverRest.artShadowTransition === '') &&
      hoverOn.transform === 'matrix(1, 0, 0, 1, 0, -4)' &&
      hoverOn.artTransform === 'matrix(1.06, 0, 0, 1.06, 0, 0)' &&
      hoverOn.playOpacity === '1' &&
      (hoverOn.playTransform === 'none' || hoverOn.playTransform === 'matrix(1, 0, 0, 1, 0, 0)') &&
      hoverOn.shadowOpacity === '1' &&
      hoverOn.shadowBox.includes('0.42') &&
      hoverOn.shadow === hoverRest.shadow &&
      hoverRest.cardDuration.includes('0.26s') &&
      hoverRest.artDuration.includes('0.26s') &&
      hoverRest.playDuration.includes('0.2s');
    if (!hoverOk) console.log('FAIL card hover :: ' + JSON.stringify({ rest: hoverRest, hover: hoverOn }));
    else
      console.log(
        'card hover: lift -4px, artwork 1.06, shadow layer opacity 0.26s, play overlay 0.9 -> 1 over 200ms'
      );

    // ---- OS reduce must not override the app switch ----
    await c.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await sleep(120);
    const osMotion = await evalJs(OS_MOTION);
    const osMotionOk =
      osMotion.reduce === true &&
      osMotion.accentEnd === '#22aa66' &&
      osMotion.accentMid !== osMotion.accentEnd &&
      osMotion.animation === 'modal-in' &&
      osMotion.duration === '0.28s' &&
      osMotion.closingAnimation === 'modal-out' &&
      osMotion.closed.open === false &&
      osMotion.closed.closing === false &&
      osMotion.closed.children === 0 &&
      osMotion.accentOff === '#ddaa33' &&
      osMotion.offAnimation === 'none' &&
      osMotion.closureOff.closing === false &&
      osMotion.closureOff.children === 0;
    if (!osMotionOk) console.log('FAIL OS motion preference :: ' + JSON.stringify(osMotion));
    else
      console.log(
        'OS reduce ignored: accent still crossfades, modal animates 280ms, app toggle still snaps everything'
      );
    await c.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });

    if (c.errors.length) {
      for (const error of c.errors) console.log('CONSOLE ' + error);
    }
    console.log(`console errors: ${c.errors.length}`);
    const failed = out.failures.length + (hoverOk ? 0 : 1) + (osMotionOk ? 0 : 1) + c.errors.length;
    process.exitCode = failed ? 1 : 0;
    console.log(failed ? 'MOTION PROBE FAILED' : 'MOTION PROBE PASSED');
  } finally {
    c.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

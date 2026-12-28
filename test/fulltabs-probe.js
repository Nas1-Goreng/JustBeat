'use strict';

// Throwaway CDP probe for the Full Player tabs, queue/related parity and lyrics
// follow. Requires the dev app started with --remote-debugging-port=9222 and a
// throwaway profile. Run from desktop-app/: node test/fulltabs-probe.js
const WebSocket = require('ws');

const PORT = 9222;

async function waitForPage(timeoutMs = 40000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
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

const EXPRESSION = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const pl = await import('/js/player.js');
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const bootStarted = Date.now();
  while (Date.now() - bootStarted < 20000 && !state.ready) await sleep(250);
  await sleep(500);

  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const trackMenuActions = ['play', 'next', 'queue', 'like', 'playlist', 'download', 'artist', 'album', 'copy'];

  // Keep fake queue jumps from touching the network or real media pipeline.
  const proto = HTMLMediaElement.prototype;
  const media = {
    load: Object.getOwnPropertyDescriptor(proto, 'load'),
    play: Object.getOwnPropertyDescriptor(proto, 'play'),
    pause: Object.getOwnPropertyDescriptor(proto, 'pause'),
    src: Object.getOwnPropertyDescriptor(proto, 'src'),
  };
  proto.load = function () {};
  proto.play = function () { return Promise.resolve(); };
  proto.pause = function () {};
  try {
    Object.defineProperty(proto, 'src', {
      configurable: true,
      get() { return this.__probeSrc || ''; },
      set(value) { this.__probeSrc = value; },
    });
  } catch {}
  const realFetch = window.fetch;
  window.fetch = () => new Promise(() => {});

  const mk = (id, title) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: { id: 'MPREb_probe', name: 'Probe Album' },
    duration: 180,
    thumb: '',
  });
  const A = 'trackAAAAA1';
  const B = 'trackBBBBB2';
  const C = 'trackCCCCC3';
  const D = 'trackDDDDD4';
  const E = 'trackEEEEE5';
  const R = ['relateAAA11', 'relateBBB22', 'relateCCC33'];
  const queue = [A, B, C, D, E].map((id, i) => mk(id, 'Queue Track ' + (i + 1)));
  const related = R.map((id, i) => mk(id, 'Related Track ' + (i + 1)));
  const long = (n) => 'Line ' + n + ' running and running and running and running and running and running along';
  const short = (n) => 'Short line ' + n;
  const makeLyrics = (source) => ({
    found: true,
    source,
    synced: Array.from({ length: 60 }, (_, i) => ({
      time: i * 3,
      text: i % 2 === 0 ? short(i + 1) : long(i + 1),
    })),
  });
  const lyrics = makeLyrics('Probe');
  const results = {};

  const activeIndex = (root) => Number(root.querySelector('.lyric-line.active')?.dataset.index ?? -1);
  const boxInfo = (root) => ({
    overflowX: getComputedStyle(root).overflowX,
    overflowY: getComputedStyle(root).overflowY,
    horizontalBar: root.offsetHeight - root.clientHeight,
    verticalBar: root.offsetWidth - root.clientWidth,
    clientWidth: root.clientWidth,
    scrollWidth: root.scrollWidth,
    contentFits: root.scrollWidth <= root.clientWidth + 1,
    scrollTop: Math.round(root.scrollTop),
    scrollHeight: root.scrollHeight,
    clientHeight: root.clientHeight,
  });
  const lineInfo = (root, index) => {
    const line = root.querySelector('.lyric-line[data-index="' + index + '"]');
    if (!line) return null;
    const lb = line.getBoundingClientRect();
    const rb = root.getBoundingClientRect();
    const visible = Math.max(0, Math.min(lb.bottom, rb.bottom) - Math.max(lb.top, rb.top));
    return {
      height: Math.round(line.offsetHeight),
      top: Math.round(line.offsetTop),
      bottom: Math.round(line.offsetTop + line.offsetHeight),
      visible: Math.round(visible),
      ratio: Number((visible / lb.height).toFixed(2)),
      centerOffset: Math.round((lb.top + lb.bottom) / 2 - (rb.top + rb.bottom) / 2),
    };
  };
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
  };
  const fullRoot = () => $('#fullPlayer');
  const fullBody = () => $('#fullPlayer [data-full-body]');
  const fullScroll = () => $('#fullPlayer .lyrics-scroll');
  const fullTabs = () => $$('#fullPlayer .full-tab');
  const fullTab = (name) => $('#fullPlayer .full-tab[data-ftab="' + name + '"]');
  const tabText = (name) => fullTab(name)?.textContent.replace(/\s+/g, ' ').trim() || '';
  const tabBadges = () => $$('#fullPlayer .full-tab [data-tab-count]').length;
  const lyricsFooter = () => $('#fullPlayer .lyrics-source-footer');
  const sidebarRows = () => $$('#panelBody .queue-row');
  const fullRows = () => $$('#fullPlayer [data-full-body] .queue-row');
  const clickTab = async (name, wait = 150) => {
    const button = $('#fullPlayer .full-tab[data-ftab="' + name + '"]');
    if (!button) throw new Error('missing tab ' + name);
    button.click();
    await sleep(wait);
  };
  const wheel = (root) => {
    root.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
  };
  const setTime = async (time, wait = 500) => {
    state.player.time = time;
    await sleep(wait);
  };

  // ---- Baseline: Full Player opens on Lyrics ----
  state.player.queue = queue;
  state.player.index = 1;
  state.player.current = queue[1];
  state.player.detachedCurrent = false;
  state.player.playing = true;
  state.player.context = { type: 'probe' };
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.related = related;
  state.player.time = 30;
  state.player.panelOpen = true;
  state.player.panelTab = 'queue';
  state.player.fullOpen = false;
  state.player.fullTab = 'lyrics';
  s.emit('panel:update');
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(600);

  results.tabs = {
    labels: fullTabs().map((button) => button.textContent.replace(/\s+/g, ' ').trim()),
    badges: tabBadges(),
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    role: $('#fullPlayer .full-tabs')?.getAttribute('role') || '',
    panel: fullBody()?.dataset.panel || '',
    barSources: $$('#fullPlayer .full-tab-bar .full-tab-source, #fullPlayer .full-tab-bar [data-full-source]')
      .length,
    footer: lyricsFooter()?.textContent || '',
  };
  check(
    'tab labels stay clean, with no counts or badges',
    results.tabs.labels.join('|') === 'Lyrics|Queue|Related' &&
      results.tabs.badges === 0 &&
      !results.tabs.labels.some((label) => /[0-9()]/.test(label)),
    results.tabs
  );
  check('default lyrics tab', results.tabs.active === 'lyrics' && results.tabs.panel === 'lyrics', results.tabs);
  check('tab bar has no source or meta text', results.tabs.barSources === 0, results.tabs);
  check('lyrics source footer closes the lyrics list', results.tabs.footer === 'Lyrics via Probe', results.tabs);

  results.controls = {
    actions: $$('#fullPlayer .full-actions [data-action]').map((el) => el.dataset.action),
    like: Boolean($('#fullPlayer .full-actions [data-action="like-current"]')),
    download: Boolean($('#fullPlayer .full-actions [data-action="download-current"]')),
    addToPlaylist: Boolean($('#fullPlayer .full-actions [data-action="add-to-playlist-current"]')),
    sleep: Boolean($('#fullPlayer .full-actions [data-action="full-sleep"]')),
    volume: Boolean($('#fullPlayer .full-actions [data-action="full-volume-toggle"]')),
    volumeSlider: Boolean($('#fullVolume')),
    queueButton: Boolean($('#fullPlayer .full-actions [data-action="open-queue"]')),
  };
  check(
    'lower queue toggle removed, like/download/add-to-playlist/sleep/volume intact',
    !results.controls.queueButton &&
      results.controls.like &&
      results.controls.download &&
      results.controls.addToPlaylist &&
      results.controls.sleep &&
      results.controls.volume &&
      results.controls.volumeSlider &&
      !results.controls.actions.includes('open-queue'),
    results.controls
  );

  // ---- Full Player action row: no divider, centered five-icon row ----
  const actionButtons = $$(
    '#fullPlayer .full-actions > button, #fullPlayer .full-actions > .full-volume > button'
  );
  const actionRects = actionButtons
    .map((el) => {
      const r = el.getBoundingClientRect();
      return {
        action: el.dataset.action,
        x: r.x,
        right: r.right,
        y: r.y,
        w: r.width,
        h: r.height,
        title: el.title,
        aria: el.getAttribute('aria-label') || '',
      };
    })
    .sort((a, b) => a.x - b.x);
  const actionGaps = actionRects.slice(1).map((item, i) => Number((item.x - actionRects[i].right).toFixed(1)));
  const addBtn = actionButtons.find((el) => el.dataset.action === 'add-to-playlist-current');
  const sleepBtn = $('#fullSleep');
  const stackBox = $('#fullPlayer .full-stack').getBoundingClientRect();
  const actionLeft = Math.min(...actionRects.map((item) => item.x));
  const actionRight = Math.max(...actionRects.map((item) => item.right));
  results.controls.row = {
    order: actionRects.map((item) => item.action),
    titles: Object.fromEntries(actionRects.map((item) => [item.action, item.title])),
    addAria: addBtn?.getAttribute('aria-label') || '',
    addIcon: Boolean(addBtn?.querySelector('svg')),
    separators: $$('#fullPlayer .full-actions .full-action-sep').length,
    gaps: actionGaps,
    gapConsistent: actionGaps.every((gap) => gap >= 6 && gap <= 8),
    buttonsCentered: Math.abs((actionLeft + actionRight) / 2 - (stackBox.left + stackBox.right) / 2) <= 1.5,
    insideStack: actionRects.every(
      (item) => item.x >= stackBox.left - 0.5 && item.right <= stackBox.right + 0.5
    ),
    insideViewport: actionRects.every((item) => item.x >= 0 && item.right <= innerWidth),
    sameMutedColor: getComputedStyle(addBtn).color === getComputedStyle(sleepBtn).color,
    addColor: getComputedStyle(addBtn).color,
    sleepColor: getComputedStyle(sleepBtn).color,
  };
  check(
    'action row has no divider and five evenly spaced, centered buttons',
    results.controls.row.order.join('|') ===
      'like-current|download-current|add-to-playlist-current|full-sleep|full-volume-toggle' &&
      results.controls.row.separators === 0 &&
      results.controls.row.gapConsistent &&
      results.controls.row.buttonsCentered &&
      results.controls.row.insideStack &&
      results.controls.row.insideViewport,
    results.controls.row
  );
  check(
    'add-to-playlist button uses the playlist-add icon and muted styling',
    results.controls.row.titles['add-to-playlist-current'] === 'Add to playlist' &&
      results.controls.row.addAria === 'Add to playlist' &&
      results.controls.row.addIcon &&
      results.controls.row.sameMutedColor,
    results.controls.row
  );

  // ---- Full Player add-to-playlist opens the shared picker for the current track ----
  const probePlaylist = {
    id: 'local_probe_phase4',
    name: 'Phase 4 Probe Mix',
    description: '',
    tracks: [],
    syncMode: 'off',
    origin: 'user',
    thumb: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  state.library.playlists.push(probePlaylist);
  const currentBeforeAdd = state.player.current.id;
  addBtn.click();
  await sleep(250);
  results.addToPlaylist = {
    open: $('#modalRoot').classList.contains('open'),
    heading: $('#modalRoot h2')?.textContent.trim() || '',
    track: $('#modalRoot .modal-text')?.textContent.trim() || '',
    expectedTrack: state.player.current.title,
    row: Boolean($('#modalRoot [data-modal="add-to-playlist"][data-name="Phase 4 Probe Mix"]')),
    newPlaylist: Boolean($('#modalRoot [data-modal="new-playlist"]')),
    overlayStillOpen: state.player.fullOpen && !fullRoot().classList.contains('hidden'),
    playingUnchanged: state.player.playing === true && state.player.current.id === currentBeforeAdd,
  };
  check(
    'add-to-playlist opens the picker for the current song without touching playback',
    results.addToPlaylist.open &&
      results.addToPlaylist.heading === 'Add to playlist' &&
      results.addToPlaylist.track === results.addToPlaylist.expectedTrack &&
      results.addToPlaylist.row &&
      results.addToPlaylist.newPlaylist &&
      results.addToPlaylist.overlayStillOpen &&
      results.addToPlaylist.playingUnchanged,
    results.addToPlaylist
  );
  $('#modalRoot [data-modal="add-to-playlist"][data-name="Phase 4 Probe Mix"]')?.click();
  await sleep(250);
  results.addToPlaylist.added = {
    modalClosed: !$('#modalRoot').classList.contains('open'),
    inPlaylist: probePlaylist.tracks.some((entry) => entry.id === currentBeforeAdd),
    toast: $$('#toastRoot .toast-message').some((node) => node.textContent === 'Added to Phase 4 Probe Mix'),
    fullOpen: state.player.fullOpen,
    current: state.player.current?.id || '',
    tabsStillVisible: getComputedStyle($('#fullPlayer .full-tab-bar')).visibility === 'visible',
  };
  check(
    'choosing a playlist adds the current song and closes the picker',
    results.addToPlaylist.added.modalClosed &&
      results.addToPlaylist.added.inPlaylist &&
      results.addToPlaylist.added.toast &&
      results.addToPlaylist.added.fullOpen &&
      results.addToPlaylist.added.current === currentBeforeAdd &&
      results.addToPlaylist.added.tabsStillVisible,
    results.addToPlaylist.added
  );
  const probeAt = state.library.playlists.indexOf(probePlaylist);
  if (probeAt >= 0) state.library.playlists.splice(probeAt, 1);

  // ---- Full Player moon opens the shared sleep modal ----
  $('#fullSleep')?.click();
  await sleep(300);
  results.fullSleep = {
    modal: Boolean($('#modalRoot.open .sleep-modal')),
    heading: $('#modalRoot .sleep-head h2')?.textContent || '',
    activeBefore: Boolean($('#pbSleep')?.classList.contains('active')),
  };
  check(
    'full player moon opens the sleep timer',
    results.fullSleep.modal && results.fullSleep.heading === 'Sleep timer' && !results.fullSleep.activeBefore,
    results.fullSleep
  );
  $('#modalRoot [data-modal="cancel"]')?.click();
  await sleep(200);

  // ---- Full Player volume control ----
  pl.setVolume(0.8, false);
  await sleep(120);
  const volumeWrap = () => $('#fullPlayer [data-full-volume]');
  const volumeButton = () => $('#fullPlayer [data-action="full-volume-toggle"]');
  volumeButton()?.click();
  await sleep(320);
  results.fullVolumeOpen = {
    open: Boolean(volumeWrap()?.classList.contains('open')),
    sliderWidth: Math.round($('#fullPlayer .full-volume-slider')?.getBoundingClientRect().width || 0),
    aria: volumeButton()?.getAttribute('aria-expanded') || '',
    icon: volumeButton()?.dataset.volIcon || '',
  };
  check(
    'full player volume expands in place',
    results.fullVolumeOpen.open &&
      results.fullVolumeOpen.sliderWidth >= 80 &&
      results.fullVolumeOpen.aria === 'true',
    results.fullVolumeOpen
  );

  const fullVolume = $('#fullVolume');
  fullVolume.value = '0.33';
  fullVolume.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(180);
  results.fullVolumeSync = {
    full: Number(Number(fullVolume.value).toFixed(2)),
    player: Number(Number(state.player.volume).toFixed(2)),
    bar: Number(Number($('#pbVolume').value).toFixed(2)),
  };
  check(
    'full volume drives the player and the bar',
    results.fullVolumeSync.full === 0.33 &&
      results.fullVolumeSync.player === 0.33 &&
      results.fullVolumeSync.bar === 0.33,
    results.fullVolumeSync
  );
  fullVolume.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(120);

  document.body.click();
  await sleep(180);
  results.fullVolumeOutside = { open: Boolean(volumeWrap()?.classList.contains('open')) };
  check('outside click closes the volume slider', results.fullVolumeOutside.open === false, results.fullVolumeOutside);

  volumeButton()?.click();
  await sleep(220);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(180);
  results.fullVolumeEsc = {
    open: Boolean(volumeWrap()?.classList.contains('open')),
    playerOpen: !$('#fullPlayer')?.classList.contains('hidden'),
  };
  check(
    'Escape closes volume without closing the player',
    results.fullVolumeEsc.open === false && results.fullVolumeEsc.playerOpen,
    results.fullVolumeEsc
  );

  pl.setVolume(0, false);
  await sleep(140);
  const mutedIcon = volumeButton()?.dataset.volIcon || '';
  pl.setVolume(0.8, false);
  await sleep(140);
  results.fullVolumeIcon = { muted: mutedIcon, restored: volumeButton()?.dataset.volIcon || '' };
  check(
    'volume icon reflects a muted level',
    results.fullVolumeIcon.muted === 'muted' && results.fullVolumeIcon.restored === 'on',
    results.fullVolumeIcon
  );

  // ---- Stable geometry across tabs ----
  const geometry = {};
  geometry.lyrics = { right: rect($('#fullPlayer .full-right')), body: rect(fullBody()) };
  await clickTab('queue');
  geometry.queue = { right: rect($('#fullPlayer .full-right')), body: rect(fullBody()) };
  results.queueMeta = {
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    label: tabText('queue'),
    badges: tabBadges(),
    rows: fullRows().length,
  };
  await clickTab('related');
  geometry.related = { right: rect($('#fullPlayer .full-right')), body: rect(fullBody()) };
  results.relatedMeta = {
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    label: tabText('related'),
    badges: tabBadges(),
    rows: fullRows().length,
  };
  await clickTab('lyrics');
  geometry.back = { right: rect($('#fullPlayer .full-right')), body: rect(fullBody()) };
  results.geometry = geometry;
  const sameSize = ['queue', 'related', 'back'].every(
    (key) =>
      Math.abs(geometry[key].right.w - geometry.lyrics.right.w) <= 1 &&
      Math.abs(geometry[key].right.h - geometry.lyrics.right.h) <= 1 &&
      Math.abs(geometry[key].body.w - geometry.lyrics.body.w) <= 1 &&
      Math.abs(geometry[key].body.h - geometry.lyrics.body.h) <= 1
  );
  check('panel size stable across tabs', sameSize, geometry);

  // ---- Tab pill stage: above the cover, right-aligned, content level ----
  const stage = {
    head: rect($('#fullPlayer .full-head')),
    cover: rect($('#fullPlayer .full-art')),
    right: rect($('#fullPlayer .full-right')),
    body: rect(fullBody()),
    bar: rect($('#fullPlayer .full-tab-bar')),
    viewport: { w: innerWidth, h: innerHeight },
  };
  results.stage = stage;
  const barRight = stage.bar.x + stage.bar.w;
  const panelRight = stage.right.x + stage.right.w;
  check(
    'tab pill sits above the cover and right-aligns with the panel',
    stage.bar.y >= stage.head.y + stage.head.h &&
      stage.bar.y + stage.bar.h <= stage.cover.y &&
      Math.abs(barRight - panelRight) <= 2 &&
      stage.bar.x >= 0 &&
      barRight <= stage.viewport.w,
    stage
  );
  check(
    'panel content starts level with the cover top',
    Math.abs(stage.body.y - stage.cover.y) <= 4,
    stage
  );
  check(
    'tab buttons share one clean width',
    fullTabs().every((button) => Math.abs(rect(button).w - rect(fullTabs()[0]).w) <= 1) &&
      results.tabs.labels.join('|') === 'Lyrics|Queue|Related',
    fullTabs().map((button) => rect(button))
  );

  // ---- Queue matches sidebar; safe remove; jump ----
  await clickTab('queue');
  const sidebarIds = sidebarRows().map((row) => row.dataset.id);
  const fullIds = fullRows().map((row) => row.dataset.id);
  results.queueMatch = {
    sidebarIds,
    fullIds,
    countMatches: sidebarIds.length === fullIds.length && sidebarIds.join('|') === fullIds.join('|'),
  };
  check('queue matches sidebar', results.queueMatch.countMatches, results.queueMatch);

  // Queue rows keep the same right-click menu after the Related extension.
  const queueMenuRow = $('#fullPlayer [data-full-body] .queue-row[data-id="' + C + '"]');
  const queueMenuBefore = state.player.current?.id || '';
  queueMenuRow.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  );
  await sleep(240);
  results.queueMenu = {
    open: Boolean($('#menuRoot.open .context-menu')),
    actions: $$('#menuRoot .context-menu [data-menu]').map((button) => button.dataset.menu),
    currentBefore: queueMenuBefore,
    currentAfter: state.player.current?.id || '',
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
  };
  check(
    'queue right-click still opens the track menu',
    results.queueMenu.open &&
      results.queueMenu.actions.join('|') === trackMenuActions.join('|') &&
      results.queueMenu.currentAfter === results.queueMenu.currentBefore &&
      results.queueMenu.tab === 'queue',
    results.queueMenu
  );
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(180);
  results.queueMenu.closed = !$('#menuRoot')?.classList.contains('open');
  check('Escape closes the queue track menu', results.queueMenu.closed, results.queueMenu);

  const removeD = $('#fullPlayer [data-full-body] [data-action="queue-remove-safe"][data-id="' + D + '"]');
  removeD?.click();
  await sleep(300);
  results.removeUpcoming = {
    queue: state.player.queue.map((track) => track.id),
    current: state.player.current?.id,
    index: state.player.index,
    playing: state.player.playing,
    detached: state.player.detachedCurrent,
    fullRows: fullRows().length,
    sidebarRows: sidebarRows().length,
    queueLabel: tabText('queue'),
    badges: tabBadges(),
  };
  check(
    'non-current removal keeps playback and syncs both views',
    results.removeUpcoming.queue.join('|') === [A, B, C, E].join('|') &&
      results.removeUpcoming.current === B &&
      results.removeUpcoming.index === 1 &&
      results.removeUpcoming.playing === true &&
      results.removeUpcoming.fullRows === 4 &&
      results.removeUpcoming.sidebarRows === 4,
    results.removeUpcoming
  );
  check(
    'queue tab label stays clean after a removal',
    results.removeUpcoming.queueLabel === 'Queue' && results.removeUpcoming.badges === 0,
    results.removeUpcoming
  );

  const removeB = $('#fullPlayer [data-full-body] [data-action="queue-remove-safe"][data-id="' + B + '"]');
  removeB?.click();
  await sleep(300);
  results.removeCurrent = {
    queue: state.player.queue.map((track) => track.id),
    current: state.player.current?.id,
    index: state.player.index,
    playing: state.player.playing,
    detached: state.player.detachedCurrent,
    fullRows: fullRows().length,
    sidebarRows: sidebarRows().length,
    queueLabel: tabText('queue'),
    badges: tabBadges(),
  };
  check(
    'current removal keeps the song playing (detached)',
    results.removeCurrent.queue.join('|') === [A, C, E].join('|') &&
      results.removeCurrent.current === B &&
      results.removeCurrent.playing === true &&
      results.removeCurrent.detached === true &&
      results.removeCurrent.fullRows === 3 &&
      results.removeCurrent.sidebarRows === 3,
    results.removeCurrent
  );
  check(
    'queue tab label stays clean after a detached removal',
    results.removeCurrent.queueLabel === 'Queue' && results.removeCurrent.badges === 0,
    results.removeCurrent
  );

  const rowE = $('#fullPlayer [data-full-body] .queue-row[data-id="' + E + '"]');
  rowE?.click();
  await sleep(350);
  results.queueJump = {
    index: state.player.index,
    current: state.player.current?.id,
    activeId: $('#fullPlayer [data-full-body] .queue-row.active')?.dataset.id || '',
    time: state.player.time,
  };
  check(
    'queue click jumps to the row',
    results.queueJump.current === E && results.queueJump.index === 2 && results.queueJump.activeId === E,
    results.queueJump
  );

  // ---- Related matches sidebar and plays ----
  state.player.related = related;
  await clickTab('related');
  state.player.panelTab = 'related';
  s.emit('related:update');
  await sleep(250);
  results.related = {
    sidebarIds: sidebarRows().map((row) => row.dataset.id),
    fullIds: fullRows().map((row) => row.dataset.id),
    label: tabText('related'),
    badges: tabBadges(),
  };
  results.related.match =
    results.related.sidebarIds.join('|') === results.related.fullIds.join('|') &&
    results.related.fullIds.join('|') === R.join('|');
  check('related matches sidebar', results.related.match, results.related);
  check(
    'related tab label stays clean as picks change',
    results.related.label === 'Related' && results.related.badges === 0,
    results.related
  );

  // The clean label is independent of how many related picks exist.
  state.player.related = [];
  s.emit('related:update');
  await sleep(220);
  results.related.zero = {
    label: tabText('related'),
    badges: tabBadges(),
  };
  check(
    'related label stays clean when the list is empty',
    results.related.zero.label === 'Related' && results.related.zero.badges === 0,
    results.related.zero
  );
  state.player.related = related;
  s.emit('related:update');
  await sleep(220);

  // ---- Right-click on a Related row opens the shared track menu ----
  const relatedMenuRow = $('#fullPlayer [data-full-body] .queue-row[data-id="' + R[2] + '"]');
  const menuBefore = {
    current: state.player.current?.id || '',
    route: state.route.name,
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
  };
  const relatedRowBox = relatedMenuRow.getBoundingClientRect();
  const ctxEvent = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: Math.round(relatedRowBox.x + 60),
    clientY: Math.round(relatedRowBox.y + relatedRowBox.height / 2),
  });
  relatedMenuRow.dispatchEvent(ctxEvent);
  await sleep(260);
  const relatedMenu = $('#menuRoot.open .context-menu');
  const relatedMenuRect = relatedMenu ? rect(relatedMenu) : null;
  results.relatedMenu = {
    open: Boolean(relatedMenu),
    prevented: ctxEvent.defaultPrevented,
    actions: $$('#menuRoot .context-menu [data-menu]').map((button) => button.dataset.menu),
    before: menuBefore,
    after: {
      current: state.player.current?.id || '',
      route: state.route.name,
      tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    },
    box: relatedMenuRect,
    viewport: { w: innerWidth, h: innerHeight },
  };
  check(
    'related right-click opens the track menu without playing or navigating',
    results.relatedMenu.open &&
      results.relatedMenu.prevented &&
      results.relatedMenu.actions.join('|') === trackMenuActions.join('|') &&
      results.relatedMenu.after.current === menuBefore.current &&
      results.relatedMenu.after.route === menuBefore.route &&
      results.relatedMenu.after.tab === 'related',
    results.relatedMenu
  );
  check(
    'related menu stays inside the window near a bottom-edge row',
    relatedMenuRect &&
      relatedMenuRect.y >= 12 &&
      relatedMenuRect.x >= 12 &&
      relatedMenuRect.x + relatedMenuRect.w <= innerWidth - 6 &&
      relatedMenuRect.y + relatedMenuRect.h <= innerHeight - 6,
    results.relatedMenu
  );
  // The menu's Play now resolves the Related list and the clicked index.
  $('#menuRoot .context-menu [data-menu="play"]')?.click();
  await sleep(350);
  results.relatedMenu.play = {
    current: state.player.current?.id || '',
    index: state.player.index,
    first: state.player.queue[0]?.id || '',
    length: state.player.queue.length,
    context: state.player.context?.type || '',
    menuOpen: $('#menuRoot')?.classList.contains('open'),
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
  };
  check(
    'related menu Play now uses the clicked pick and the related list',
    results.relatedMenu.play.current === R[2] &&
      results.relatedMenu.play.index === 2 &&
      results.relatedMenu.play.first === R[0] &&
      results.relatedMenu.play.length === R.length &&
      results.relatedMenu.play.context === 'related' &&
      !results.relatedMenu.play.menuOpen &&
      results.relatedMenu.play.tab === 'related',
    results.relatedMenu.play
  );
  // Restore the queue and the related picks (Play now cleared the picks while
  // it loaded the radio) for the following checks.
  state.player.queue = [A, B, C, D, E].map((id, i) => mk(id, 'Queue Track ' + (i + 1)));
  state.player.index = 4;
  state.player.current = state.player.queue[4];
  state.player.playing = false;
  state.player.detachedCurrent = false;
  state.player.related = related;
  s.emit('queue:update');
  s.emit('related:update');
  await sleep(260);

  const relatedRow = $('#fullPlayer [data-full-body] .queue-row[data-id="' + R[1] + '"]');
  relatedRow?.click();
  await sleep(350);
  results.related.play = {
    current: state.player.current?.id,
    first: state.player.queue[0]?.id,
    context: state.player.context?.type || '',
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
  };
  check(
    'related row starts radio and stays on Related',
    results.related.play.current === R[1] &&
      results.related.play.first === R[1] &&
      results.related.play.context === 'radio' &&
      results.related.play.tab === 'related',
    results.related.play
  );

  // ---- Follow/center behavior in Full Player ----
  state.player.queue = [mk(A, 'Queue Track 1'), mk(B, 'Queue Track 2')];
  state.player.index = 0;
  state.player.current = state.player.queue[0];
  state.player.detachedCurrent = false;
  state.player.playing = true;
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.time = 90;
  state.player.panelTab = 'lyrics';
  s.emit('player:track');
  await clickTab('lyrics');
  await sleep(500);
  let scroller = fullScroll();
  results.followInitial = {
    active: activeIndex(scroller),
    centered: lineInfo(scroller, 30),
    box: boxInfo(scroller),
  };
  check(
    'lyrics tab centers the active line',
    results.followInitial.active === 30 && Math.abs(results.followInitial.centered.centerOffset) <= 2,
    results.followInitial
  );
  check(
    'lyrics scroller has no horizontal bar',
    results.followInitial.box.overflowX === 'hidden' &&
      results.followInitial.box.contentFits &&
      results.followInitial.box.horizontalBar === 0,
    results.followInitial.box
  );

  // Manual scroll pauses follow; a far-off-screen line never resumes.
  const debug = { scroll: [], events: [] };
  const now = () => Math.round(performance.now());
  const onScroll = (event) =>
    debug.scroll.push({
      cls: String(event.target.className || '').slice(0, 40),
      top: Math.round(event.target.scrollTop),
      t: now(),
    });
  document.addEventListener('scroll', onScroll, true);
  const offs = ['panel:update', 'player:track', 'lyrics:update', 'fullplayer:update'].map((name) => {
    const handler = () => debug.events.push({ name, t: now(), top: Math.round(scroller.scrollTop) });
    return s.on(name, handler);
  });
  wheel(scroller);
  scroller.scrollTop = 0;
  await sleep(350);
  const pausedAt = Math.round(scroller.scrollTop);
  debug.afterPause = { top: pausedAt, scroll: debug.scroll.slice(0, 6), events: debug.events.slice() };
  await setTime(135, 3300);
  debug.afterTime = { top: Math.round(scroller.scrollTop), scroll: debug.scroll.slice(0, 8), events: debug.events.slice() };
  debug.scrollers = $$('.lyrics-scroll[data-lyrics-scroll]').map((list) => ({
    cls: String(list.className || '').slice(0, 30),
    sh: list.scrollHeight,
    ch: list.clientHeight,
    parentOverflow: getComputedStyle(list.parentElement).overflowY,
  }));
  results.debug = debug;
  document.removeEventListener('scroll', onScroll, true);
  offs.forEach((off) => off());
  results.offscreen = {
    active: activeIndex(scroller),
    scrollTop: Math.round(scroller.scrollTop),
    stayed: Math.round(scroller.scrollTop) === pausedAt,
    line: lineInfo(scroller, 45),
  };
  check(
    'off-screen active line stays paused',
    results.offscreen.active === 45 && results.offscreen.stayed,
    results.offscreen
  );

  // A meaningfully visible line resumes after 3 s and centers.
  const line45 = scroller.querySelector('.lyric-line[data-index="45"]');
  const lb = line45.getBoundingClientRect();
  const rb = scroller.getBoundingClientRect();
  wheel(scroller);
  scroller.scrollTop += lb.top - rb.top - (scroller.clientHeight - lb.height / 2);
  await sleep(350);
  const halfVisible = lineInfo(scroller, 45);
  await sleep(3400);
  results.visibleResume = {
    before: halfVisible,
    after: lineInfo(scroller, 45),
    scrollTop: Math.round(scroller.scrollTop),
  };
  check(
    'visible line resumes and centers after 3 s',
    results.visibleResume.before.visible >= 3 &&
      Math.abs(results.visibleResume.after.centerOffset) <= 3,
    results.visibleResume
  );

  // Returning to Lyrics clears a pending resume timer and centers at once.
  wheel(scroller);
  scroller.scrollTop = 0;
  await sleep(300);
  await clickTab('queue');
  // Lyric centering now eases over 400 ms; wait past it before measuring.
  await clickTab('lyrics', 650);
  results.returnTab = {
    active: activeIndex(fullScroll()),
    centered: lineInfo(fullScroll(), 45),
  };
  check(
    'returning to Lyrics recenters immediately',
    results.returnTab.active === 45 && Math.abs(results.returnTab.centered.centerOffset) <= 3,
    results.returnTab
  );

  // Closing and reopening the player also recenters.
  wheel(fullScroll());
  fullScroll().scrollTop = 0;
  await sleep(300);
  state.player.fullOpen = false;
  s.emit('fullplayer:update');
  await sleep(250);
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(500);
  results.reopen = {
    active: activeIndex(fullScroll()),
    centered: lineInfo(fullScroll(), 45),
  };
  check(
    'reopening centers the active line',
    results.reopen.active === 45 && Math.abs(results.reopen.centered.centerOffset) <= 3,
    results.reopen
  );

  // Track change resets follow even when the old view was scrolled away.
  wheel(fullScroll());
  fullScroll().scrollTop = 0;
  await sleep(300);
  state.player.current = mk('trackFFFFF6', 'Next Track');
  state.player.current.id = 'trackFFFFF6';
  state.player.lyrics = makeLyrics('Next');
  state.player.lyricsLoading = false;
  state.player.time = 60;
  s.emit('player:track');
  await sleep(700);
  results.trackChange = {
    active: activeIndex(fullScroll()),
    centered: lineInfo(fullScroll(), 20),
    footer: lyricsFooter()?.textContent || '',
  };
  check(
    'track change recenters the new lyrics',
    results.trackChange.active === 20 && Math.abs(results.trackChange.centered.centerOffset) <= 3,
    results.trackChange
  );

  // A wheel gesture must win before its scroll event arrives: it cancels a
  // smooth centering scroll already in flight and pauses follow immediately.
  let followScroller = fullScroll();
  state.player.time = 165;
  s.emit('player:time', { time: 165, duration: 180 });
  await sleep(90);
  const midSmooth = Math.round(followScroller.scrollTop);
  wheel(followScroller);
  const wheelAt = Math.round(followScroller.scrollTop);
  await sleep(900);
  results.smoothCancel = {
    mid: midSmooth,
    wheel: wheelAt,
    after: Math.round(followScroller.scrollTop),
    active: activeIndex(followScroller),
  };
  check(
    'wheel cancels an in-flight smooth centering scroll',
    results.smoothCancel.after === results.smoothCancel.wheel &&
      results.smoothCancel.active === 55,
    results.smoothCancel
  );

  // While paused the active line advances without dragging the list back.
  const pausedBefore = Math.round(followScroller.scrollTop);
  state.player.time = 168;
  s.emit('player:time', { time: 168, duration: 180 });
  await sleep(600);
  results.wheelPause = {
    before: pausedBefore,
    after: Math.round(followScroller.scrollTop),
    active: activeIndex(followScroller),
  };
  check(
    'wheel pauses lyric follow immediately',
    results.wheelPause.after === results.wheelPause.before && results.wheelPause.active === 56,
    results.wheelPause
  );

  // While paused a manual offset stays put even as the active line advances.
  followScroller.scrollTop = Math.max(0, followScroller.scrollTop - 60);
  const manualTop = Math.round(followScroller.scrollTop);
  state.player.time = 171;
  s.emit('player:time', { time: 171, duration: 180 });
  await sleep(600);
  results.manualStay = {
    manual: manualTop,
    after: Math.round(followScroller.scrollTop),
    active: activeIndex(followScroller),
  };
  check(
    'manual scroll stays while follow is paused',
    results.manualStay.after === results.manualStay.manual,
    results.manualStay
  );

  // Plain lyrics and instrumentals never auto-scroll.
  state.player.lyrics = {
    found: true,
    source: 'Plain',
    plain: Array.from({ length: 80 }, (_, i) => 'Plain line ' + (i + 1)).join('\n'),
  };
  state.player.lyricsLoading = false;
  state.player.time = 0;
  s.emit('lyrics:update');
  await sleep(400);
  const plainStart = Math.round(fullScroll()?.scrollTop || 0);
  await setTime(200, 900);
  results.plain = {
    start: plainStart,
    after: Math.round(fullScroll()?.scrollTop || 0),
    syncedScrollers: $$('#fullPlayer [data-lyrics-scroll]').length,
    plainClass: Boolean($('#fullPlayer .lyrics-scroll.plain')),
    footer: Boolean(lyricsFooter()),
  };
  check(
    'plain lyrics do not scroll and have no source footer',
    results.plain.start === results.plain.after &&
      results.plain.syncedScrollers === 0 &&
      results.plain.plainClass &&
      results.plain.footer === false,
    results.plain
  );

  state.player.lyrics = { found: true, source: 'Instrumental', instrumental: true, plain: '' };
  state.player.lyricsLoading = false;
  state.player.time = 0;
  s.emit('lyrics:update');
  await sleep(400);
  const instrumentalStart = Math.round(fullScroll()?.scrollTop || 0);
  await setTime(200, 800);
  results.instrumental = {
    start: instrumentalStart,
    after: Math.round(fullScroll()?.scrollTop || 0),
    lines: $$('#fullPlayer .lyric-line').length,
    footer: Boolean(lyricsFooter()),
  };
  check(
    'instrumental does not scroll and has no source footer',
    results.instrumental.start === results.instrumental.after &&
      results.instrumental.lines === 0 &&
      results.instrumental.footer === false,
    results.instrumental
  );

  // ---- No-lyrics centered cover mode ----
  const overlay = fullRoot();
  state.player.fullTab = 'lyrics';
  state.player.current = mk('trackNNNNN7', 'No Lyrics Track');
  state.player.lyrics = null;
  state.player.lyricsLoading = true;
  state.player.time = 0;
  s.emit('player:track');
  await sleep(400);
  state.player.lyrics = { found: false, synced: [], plain: '', source: '' };
  state.player.lyricsLoading = false;
  s.emit('lyrics:update');
  await sleep(600);
  const noLyricsStart = {
    centered: overlay.classList.contains('cover-centered'),
    empty: Boolean($('#fullPlayer .lyrics-empty')),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    artWidth: Math.round($('#fullPlayer .full-art').getBoundingClientRect().width),
  };
  results.noLyrics = { start: noLyricsStart };
  check(
    'no-lyrics message stays for a few seconds',
    noLyricsStart.empty && !noLyricsStart.centered && noLyricsStart.rightWidth > 100,
    noLyricsStart
  );

  // A cover click centers at once with a clean cover (no floating note pill).
  // Clicking again restores the split, its no-lyrics message and a fresh 5 s delay.
  const coverButton = $('#fullPlayer .full-art');
  const coverNote = () => $('#fullPlayer .full-art-note');
  results.coverToggle = {
    label: coverButton.getAttribute('aria-label'),
    pressed: coverButton.getAttribute('aria-pressed'),
  };
  coverButton.click();
  await sleep(450);
  const manualBar = $('#fullPlayer .full-tab-bar');
  const manualBarStyle = getComputedStyle(manualBar);
  results.coverToggle.manualNoLyrics = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    noteAbsent: coverNote() === null,
    pressed: coverButton.getAttribute('aria-pressed'),
    label: coverButton.getAttribute('aria-label'),
    barVisibility: manualBarStyle.visibility,
    barOpacity: manualBarStyle.opacity,
    barPointer: manualBarStyle.pointerEvents,
    barInert: manualBar.hasAttribute('inert'),
    barAriaHidden: manualBar.getAttribute('aria-hidden'),
    tabIndexes: $$('#fullPlayer .full-tab').map((button) => button.tabIndex),
  };
  check(
    'cover click centers immediately with a clean cover and hides the tab bar',
    results.coverToggle.manualNoLyrics.centered &&
      results.coverToggle.manualNoLyrics.rightWidth <= 2 &&
      results.coverToggle.manualNoLyrics.noteAbsent &&
      results.coverToggle.manualNoLyrics.pressed === 'true' &&
      results.coverToggle.manualNoLyrics.label === 'Show lyrics panel' &&
      results.coverToggle.manualNoLyrics.barVisibility === 'hidden' &&
      results.coverToggle.manualNoLyrics.barOpacity === '0' &&
      results.coverToggle.manualNoLyrics.barPointer === 'none' &&
      results.coverToggle.manualNoLyrics.barInert &&
      results.coverToggle.manualNoLyrics.barAriaHidden === 'true' &&
      results.coverToggle.manualNoLyrics.tabIndexes.every((value) => value === -1),
    results.coverToggle
  );

  coverButton.click();
  await sleep(450);
  const restoredBarStyle = getComputedStyle($('#fullPlayer .full-tab-bar'));
  results.coverToggle.restored = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    noteAbsent: coverNote() === null,
    empty: Boolean($('#fullPlayer .lyrics-empty')),
    pressed: coverButton.getAttribute('aria-pressed'),
    label: coverButton.getAttribute('aria-label'),
    barVisibility: restoredBarStyle.visibility,
    barOpacity: restoredBarStyle.opacity,
    barPointer: restoredBarStyle.pointerEvents,
    barInert: $('#fullPlayer .full-tab-bar').hasAttribute('inert'),
    barAriaHidden: $('#fullPlayer .full-tab-bar').getAttribute('aria-hidden'),
    tabIndexes: $$('#fullPlayer .full-tab').map((button) => button.tabIndex),
  };
  check(
    'second cover click restores the split with the no-lyrics panel and tab bar',
    !results.coverToggle.restored.centered &&
      results.coverToggle.restored.rightWidth > 100 &&
      results.coverToggle.restored.noteAbsent &&
      results.coverToggle.restored.empty &&
      results.coverToggle.restored.pressed === 'false' &&
      results.coverToggle.restored.label === 'Show cover only' &&
      results.coverToggle.restored.barVisibility === 'visible' &&
      results.coverToggle.restored.barOpacity === '1' &&
      results.coverToggle.restored.barPointer === 'auto' &&
      !results.coverToggle.restored.barInert &&
      results.coverToggle.restored.barAriaHidden !== 'true' &&
      results.coverToggle.restored.tabIndexes.every((value) => value === 0),
    results.coverToggle.restored
  );

  await sleep(3600);
  results.coverToggle.beforeDelay = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
  };
  check(
    'restoring the split restarts the 5 s delay',
    !results.coverToggle.beforeDelay.centered && results.coverToggle.beforeDelay.rightWidth > 100,
    results.coverToggle.beforeDelay
  );
  await sleep(2000);

  const noLyricsAfter = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    artWidth: Math.round($('#fullPlayer .full-art').getBoundingClientRect().width),
    grid: rect($('#fullPlayer .full-grid')),
    left: rect($('#fullPlayer .full-left')),
  };
  results.noLyrics.after = noLyricsAfter;
  check(
    'no-lyrics fades out and centers the cover',
    noLyricsAfter.centered &&
      noLyricsAfter.rightWidth <= 2 &&
      noLyricsAfter.artWidth > noLyricsStart.artWidth &&
      Math.abs(noLyricsAfter.left.x + noLyricsAfter.left.w / 2 - (noLyricsAfter.grid.x + noLyricsAfter.grid.w / 2)) <= 2,
    noLyricsAfter
  );

  // In cover-only mode the tab pill fades out with the panel and leaves the
  // tab order; clicking the artwork is the way back to the split.
  const floatingBar = $('#fullPlayer .full-tab-bar');
  const floatingRect = rect(floatingBar);
  const floatingStyle = getComputedStyle(floatingBar);
  const floatingTabs = $$('#fullPlayer .full-tab');
  const floatingCenter = (() => {
    const r = floatingBar.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.round(r.x + r.width / 2),
      Math.round(r.y + r.height / 2)
    );
    if (hit?.closest?.('[data-ftab]')) return 'tab';
    if (hit?.closest?.('.full-tab-bar')) return 'bar';
    return hit?.className || hit?.tagName || null;
  })();
  floatingTabs[0].focus();
  const focusStolen = document.activeElement === floatingTabs[0];
  document.activeElement?.blur?.();
  results.centeredTabs = {
    barVisibility: floatingStyle.visibility,
    barOpacity: floatingStyle.opacity,
    barPointer: floatingStyle.pointerEvents,
    barInert: floatingBar.hasAttribute('inert') && floatingBar.inert === true,
    barAriaHidden: floatingBar.getAttribute('aria-hidden'),
    tabIndexes: floatingTabs.map((button) => button.tabIndex),
    focusStolen,
    hitAtBarCenter: floatingCenter,
    barWidth: floatingRect.w,
    transitionProperty: floatingStyle.transitionProperty,
    transitionDuration: floatingStyle.transitionDuration,
  };
  check(
    'centered mode fades the tab bar out and makes it inert',
    results.centeredTabs.barVisibility === 'hidden' &&
      results.centeredTabs.barOpacity === '0' &&
      results.centeredTabs.barPointer === 'none' &&
      results.centeredTabs.barInert &&
      results.centeredTabs.barAriaHidden === 'true' &&
      results.centeredTabs.tabIndexes.every((value) => value === -1) &&
      !results.centeredTabs.focusStolen &&
      results.centeredTabs.hitAtBarCenter !== 'tab' &&
      results.centeredTabs.hitAtBarCenter !== 'bar' &&
      results.centeredTabs.transitionProperty.includes('opacity') &&
      parseFloat(results.centeredTabs.transitionDuration) >= 0.22,
    results.centeredTabs
  );

  coverButton.click();
  await sleep(650);
  const restoredBar = $('#fullPlayer .full-tab-bar');
  const centeredRestoredStyle = getComputedStyle(restoredBar);
  results.centeredTabs.restore = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    barVisibility: centeredRestoredStyle.visibility,
    barOpacity: centeredRestoredStyle.opacity,
    barPointer: centeredRestoredStyle.pointerEvents,
    barInert: restoredBar.hasAttribute('inert'),
    barAriaHidden: restoredBar.getAttribute('aria-hidden'),
    tabIndexes: $$('#fullPlayer .full-tab').map((button) => button.tabIndex),
    focusable: (() => {
      const button = $('#fullPlayer .full-tab[data-ftab="queue"]');
      button.focus();
      const ok = document.activeElement === button;
      button.blur();
      return ok;
    })(),
  };
  check(
    'cover click restores the split and fades the tab bar back in',
    !results.centeredTabs.restore.centered &&
      results.centeredTabs.restore.rightWidth > 100 &&
      results.centeredTabs.restore.barVisibility === 'visible' &&
      results.centeredTabs.restore.barOpacity === '1' &&
      results.centeredTabs.restore.barPointer === 'auto' &&
      !results.centeredTabs.restore.barInert &&
      results.centeredTabs.restore.barAriaHidden !== 'true' &&
      results.centeredTabs.restore.tabIndexes.every((value) => value === 0) &&
      results.centeredTabs.restore.focusable,
    results.centeredTabs.restore
  );

  await clickTab('queue', 500);
  results.centeredTabs.queue = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    rows: fullRows().length,
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
  };
  check(
    'queue works again after the split is restored',
    !results.centeredTabs.queue.centered &&
      results.centeredTabs.queue.rightWidth > 100 &&
      results.centeredTabs.queue.rows >= 1 &&
      results.centeredTabs.queue.tab === 'queue',
    results.centeredTabs.queue
  );

  await clickTab('lyrics', 500);
  results.centeredTabs.back = {
    tab: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
  };
  check(
    'lyrics returns to the split layout with a fresh delay',
    results.centeredTabs.back.tab === 'lyrics' &&
      !results.centeredTabs.back.centered &&
      results.centeredTabs.back.rightWidth > 100,
    results.centeredTabs.back
  );

  // Plain lyrics count as lyrics and restore the split layout.
  state.player.lyrics = { found: true, source: 'Plain', plain: 'Plain after center' };
  state.player.lyricsLoading = false;
  s.emit('lyrics:update');
  await sleep(600);
  results.plainRestores = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    artWidth: Math.round($('#fullPlayer .full-art').getBoundingClientRect().width),
  };
  check(
    'plain lyrics restore the split layout',
    !results.plainRestores.centered && results.plainRestores.rightWidth > 100,
    results.plainRestores
  );

  // With lyrics, the cover still toggles the panel; restoring it recenters the
  // active line even when the list had been scrolled away.
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.time = 90;
  s.emit('player:time', { time: 90, duration: 180 });
  s.emit('lyrics:update');
  await sleep(700);
  const toggleScroller = fullScroll();
  wheel(toggleScroller);
  toggleScroller.scrollTop = 0;
  await sleep(300);
  coverButton.click();
  await sleep(220);
  results.coverWithLyrics = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    noteAbsent: coverNote() === null,
    pressed: coverButton.getAttribute('aria-pressed'),
  };
  check(
    'cover click hides the lyrics panel',
    results.coverWithLyrics.centered &&
      results.coverWithLyrics.rightWidth <= 2 &&
      results.coverWithLyrics.noteAbsent &&
      results.coverWithLyrics.pressed === 'true',
    results.coverWithLyrics
  );

  coverButton.click();
  await sleep(800);
  results.coverWithLyrics.back = {
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
    active: activeIndex(fullScroll()),
    line: lineInfo(fullScroll(), 30),
  };
  check(
    'cover click restores the split and recenters follow',
    !results.coverWithLyrics.back.centered &&
      results.coverWithLyrics.back.rightWidth > 100 &&
      results.coverWithLyrics.back.active === 30 &&
      Math.abs(results.coverWithLyrics.back.line.centerOffset) <= 3,
    results.coverWithLyrics.back
  );

  // Centering again, then a track change must bring the split layout back.
  state.player.lyrics = { found: false, synced: [], plain: '', source: '' };
  state.player.lyricsLoading = false;
  s.emit('lyrics:update');
  await sleep(5300);
  const centeredAgain = overlay.classList.contains('cover-centered');
  state.player.current = mk('trackRRRRR8', 'Reset Track');
  state.player.lyrics = null;
  state.player.lyricsLoading = true;
  state.player.time = 0;
  s.emit('player:track');
  await sleep(450);
  results.trackReset = {
    centeredBefore: centeredAgain,
    centered: overlay.classList.contains('cover-centered'),
    rightWidth: Math.round($('#fullPlayer .full-right').getBoundingClientRect().width),
  };
  check(
    'track change restores the split layout',
    results.trackReset.centeredBefore && !results.trackReset.centered && results.trackReset.rightWidth > 100,
    results.trackReset
  );

  // ---- Session persistence of the selected tab ----
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  s.emit('lyrics:update');
  await sleep(300);
  await clickTab('queue');
  state.player.fullOpen = false;
  s.emit('fullplayer:update');
  await sleep(200);
  state.player.fullOpen = true;
  s.emit('fullplayer:update');
  await sleep(450);
  results.persistTab = {
    active: $('#fullPlayer .full-tab.active')?.dataset.ftab || '',
    panel: fullBody()?.dataset.panel || '',
    rows: fullRows().length,
  };
  check(
    'selected tab persists for the session',
    results.persistTab.active === 'queue' && results.persistTab.panel === 'queue',
    results.persistTab
  );

  // ---- Sidebar removal mirrors into the full queue ----
  state.player.queue = [mk(A, 'Queue Track 1'), mk(B, 'Queue Track 2'), mk(C, 'Queue Track 3')];
  state.player.index = 0;
  state.player.current = state.player.queue[0];
  state.player.detachedCurrent = false;
  state.player.playing = true;
  s.emit('queue:update');
  state.player.panelTab = 'queue';
  s.emit('panel:update');
  await sleep(350);
  const sidebarRemove = $('#panelBody [data-action="queue-remove"][data-index="2"]');
  sidebarRemove?.click();
  await sleep(350);
  results.sidebarSync = {
    queue: state.player.queue.map((track) => track.id),
    sidebar: sidebarRows().length,
    full: fullRows().length,
    fullIds: fullRows().map((row) => row.dataset.id),
  };
  check(
    'sidebar removal updates the full queue',
    results.sidebarSync.sidebar === 2 &&
      results.sidebarSync.full === 2 &&
      results.sidebarSync.fullIds.join('|') === [A, B].join('|'),
    results.sidebarSync
  );

  // ---- Scroller chrome ----
  state.player.fullTab = 'lyrics';
  state.player.current = mk(A, 'Queue Track 1');
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.time = 90;
  state.player.panelTab = 'lyrics';
  s.emit('player:track');
  await sleep(600);
  scroller = fullScroll();
  const lyricLines = $$('#fullPlayer .full-tab-body .lyric-line');
  const lastLine = lyricLines[lyricLines.length - 1];
  const footer = lyricsFooter();
  const lastBottom = lastLine ? lastLine.offsetTop + lastLine.offsetHeight : 0;
  const footerBottom = footer ? footer.offsetTop + footer.offsetHeight : 0;
  results.chrome = {
    ...boxInfo(scroller),
    sourceFooters: $$('#fullPlayer .lyrics-source-footer').length,
    footerText: footer?.textContent || '',
    footerGap: footer && lastLine ? Math.round(footer.offsetTop - lastBottom) : null,
    bottomGap: footer ? Math.round(scroller.scrollHeight - footerBottom) : null,
    activeHeight: lastLine?.offsetHeight || 0,
  };
  check(
    'scroller ends with a quiet source footer',
    results.chrome.sourceFooters === 1 &&
      results.chrome.footerText === 'Lyrics via Probe' &&
      results.chrome.footerGap >= 12 &&
      results.chrome.bottomGap <= 12,
    results.chrome
  );
  check(
    'scroller chrome is clean',
    results.chrome.overflowX === 'hidden' &&
      results.chrome.contentFits &&
      results.chrome.horizontalBar === 0,
    results.chrome
  );

  // One overlay scrollbar at the panel's far right: hidden at rest, visible on
  // a real scroll, gone after the idle delay, and no native gutter.
  state.player.queue = Array.from({ length: 24 }, (_, i) =>
    mk('probequeue' + String(i).padStart(2, '0'), 'Queue Row ' + (i + 1))
  );
  state.player.index = 0;
  state.player.current = state.player.queue[0];
  s.emit('player:track');
  await clickTab('queue');
  await sleep(400);
  const scrollHost = fullBody();
  const scrollBar = scrollHost.querySelector('.full-scrollbar');
  const scrollThumb = scrollBar?.querySelector('.full-scrollbar-thumb');
  const queueScroller = scrollHost.querySelector('.queue-list');
  const barInfo = {
    bar: scrollBar ? rect(scrollBar) : null,
    thumb: scrollThumb ? rect(scrollThumb) : null,
    panelRight: Math.round($('#fullPlayer .full-right').getBoundingClientRect().right),
    native: getComputedStyle(queueScroller).scrollbarWidth,
    overflow: queueScroller.scrollHeight > queueScroller.clientHeight + 1,
    visibleAtRest: scrollBar ? scrollBar.classList.contains('visible') : null,
  };
  // A programmatic scroll (lyric centering, scroll restoration) must stay quiet.
  queueScroller.scrollTop = 40;
  queueScroller.dispatchEvent(new Event('scroll'));
  await sleep(150);
  barInfo.hiddenOnProgrammatic = scrollBar ? !scrollBar.classList.contains('visible') : null;
  // A real wheel gesture followed by its scroll reveals the bar.
  queueScroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
  queueScroller.scrollTop = 80;
  queueScroller.dispatchEvent(new Event('scroll'));
  await sleep(150);
  barInfo.visibleOnScroll = scrollBar ? scrollBar.classList.contains('visible') : null;
  await sleep(2900);
  barInfo.hiddenAfterIdle = scrollBar ? !scrollBar.classList.contains('visible') : null;
  results.scrollbar = barInfo;
  check(
    'overlay scrollbar sits at the panel edge and fades when idle',
    barInfo.overflow &&
      Boolean(scrollThumb) &&
      Math.abs(barInfo.bar.x + barInfo.bar.w - barInfo.panelRight) <= 1 &&
      barInfo.native === 'none' &&
      barInfo.visibleAtRest === false &&
      barInfo.hiddenOnProgrammatic === true &&
      barInfo.visibleOnScroll === true &&
      barInfo.hiddenAfterIdle === true,
    barInfo
  );

  // The app's no-animations switch must disable the full player layout
  // transitions and toggle the centered tab bar visibility immediately.
  document.body.classList.add('no-animations');
  await sleep(120);
  const zeroTime = (value) => value.split(',').every((part) => parseFloat(part) === 0);
  results.noAnimations = {
    grid: getComputedStyle($('#fullPlayer .full-grid')).transitionDuration,
    art: getComputedStyle($('#fullPlayer .full-art')).transitionDuration,
    right: getComputedStyle($('#fullPlayer .full-right')).transitionDuration,
    tabBar: getComputedStyle($('#fullPlayer .full-tab-bar')).transitionDuration,
    tabBody: getComputedStyle($('#fullPlayer .full-tab-body')).transitionDuration,
  };
  const noAnimCover = $('#fullPlayer .full-art');
  noAnimCover.click();
  await sleep(80);
  const noAnimBarStyle = getComputedStyle($('#fullPlayer .full-tab-bar'));
  results.noAnimations.centered = {
    centered: overlay.classList.contains('cover-centered'),
    visibility: noAnimBarStyle.visibility,
    opacity: noAnimBarStyle.opacity,
    pointer: noAnimBarStyle.pointerEvents,
    transition: noAnimBarStyle.transitionDuration,
  };
  noAnimCover.click();
  await sleep(80);
  const noAnimRestoredStyle = getComputedStyle($('#fullPlayer .full-tab-bar'));
  results.noAnimations.restored = {
    centered: overlay.classList.contains('cover-centered'),
    visibility: noAnimRestoredStyle.visibility,
    opacity: noAnimRestoredStyle.opacity,
    transition: noAnimRestoredStyle.transitionDuration,
  };
  document.body.classList.remove('no-animations');
  check(
    'no-animations disables the full player transitions',
    zeroTime(results.noAnimations.grid) &&
      zeroTime(results.noAnimations.art) &&
      zeroTime(results.noAnimations.right) &&
      zeroTime(results.noAnimations.tabBar) &&
      zeroTime(results.noAnimations.tabBody),
    results.noAnimations
  );
  check(
    'no-animations hides and restores the centered tab bar without a transition',
    results.noAnimations.centered.centered &&
      results.noAnimations.centered.visibility === 'hidden' &&
      results.noAnimations.centered.opacity === '0' &&
      results.noAnimations.centered.pointer === 'none' &&
      zeroTime(results.noAnimations.centered.transition) &&
      !results.noAnimations.restored.centered &&
      results.noAnimations.restored.visibility === 'visible' &&
      results.noAnimations.restored.opacity === '1' &&
      zeroTime(results.noAnimations.restored.transition),
    results.noAnimations
  );

  // Restore probe stubs and clear the fake player.
  proto.load = media.load.value;
  proto.play = media.play.value;
  proto.pause = media.pause.value;
  if (media.src) Object.defineProperty(proto, 'src', media.src);
  window.fetch = realFetch;
  state.player.fullOpen = false;
  state.player.panelOpen = false;
  state.player.queue = [];
  state.player.index = -1;
  state.player.current = null;
  state.player.detachedCurrent = false;
  s.emit('fullplayer:update');
  s.emit('panel:update');

  results.failures = failures;
  results.pass = failures.length === 0;
  return results;
})()
`;

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Page.bringToFront').catch(() => {});
  // Optional fixed viewport so both supported window sizes can be checked.
  if (process.env.PROBE_W && process.env.PROBE_H) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: Number(process.env.PROBE_W),
      height: Number(process.env.PROBE_H),
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  // The motion system short-circuits under the OS preference. Pin full motion
  // so the transition-duration assertions describe the shipped animation.
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 3500));
  await client.send('Page.bringToFront').catch(() => {});
  await client.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 20,
    maxWidth: 320,
    maxHeight: 200,
    everyNthFrame: 1,
  });

  const raf = await client.send('Runtime.evaluate', {
    expression: `(async () => {
      const ran = await Promise.race([
        new Promise((r) => requestAnimationFrame(() => r(true))),
        new Promise((r) => setTimeout(() => r(false), 1500)),
      ]);
      return ran;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  console.log('frames running:', raf.result.value);

  let result = null;
  for (let attempt = 0; attempt < 10 && !result; attempt += 1) {
    try {
      result = await client.send('Runtime.evaluate', {
        expression: EXPRESSION,
        awaitPromise: true,
        returnByValue: true,
      });
    } catch (error) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!result) throw new Error('evaluate never succeeded');
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''));
  }
  console.log(JSON.stringify({ results: result.result.value, errors: client.errors }, null, 2));
  await client.send('Page.stopScreencast').catch(() => {});
  client.close();
})().catch((error) => {
  console.error('PROBE FAILED:', error.message);
  process.exit(1);
});

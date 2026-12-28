'use strict';

// Throwaway CDP probe for the desktop player bar and Now Playing panel.
// Requires the dev app on --remote-debugging-port=9222 with a throwaway
// profile. Run from desktop-app/: node test/playerbar-panel-probe.js
// Covers the seek knob and buffered track, the inline player-bar volume and
// Full Player volume popover, pill volume thumbs vs circular seek knobs, the
// clean sidebar panel (no action row) with its tabs/overlay scrollbar/footer,
// context menus, inline bar seek/volume sync and Full Player parity at
// 1440x900 and 1100x720. Screenshots go to %TEMP%/jb-phase5-shots.
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(os.tmpdir(), 'jb-phase5-shots');
const PORT = Number(process.env.JB_CDP_PORT || 9222);

const SETUP = `(async () => {
  const s = await import('/js/state.js');
  const state = s.state;
  window.__p5State = state;
  const started = Date.now();
  while (Date.now() - started < 15000 && !state.ready) await new Promise((r) => setTimeout(r, 100));
  const proto = HTMLMediaElement.prototype;
  proto.load = function () {};
  proto.play = function () { return Promise.resolve(); };
  proto.pause = function () {};
  try { Object.defineProperty(proto, 'src', { configurable: true, get() { return this.__probeSrc || ''; }, set(v) { this.__probeSrc = v; } }); } catch {}
  try {
    Object.defineProperty(proto, 'currentTime', {
      configurable: true,
      get() { return Number(this.__probeTime) || 0; },
      set(v) { this.__probeTime = Number(v) || 0; },
    });
  } catch {}
  window.fetch = () => new Promise(() => {});
  window.__p5 = {
    box(el) {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) };
    },
  };
  const mk = (id, title, extra) => ({
    id,
    title,
    artist: 'Probe Artist',
    artists: [{ name: 'Probe Artist', id: '' }],
    album: { id: 'MPREb_probe', name: 'Probe Album' },
    thumb: 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg',
    duration: 240,
    type: 'song',
    ...(extra || {}),
  });
  const names = ['Midnight Bloom','Neon Static','Golden Hour','Paper Planes','Velvet Sky','Echo Chamber','Slow Motion','City Lights','Amber Waves','Silver Lining'];
  const queue = Array.from({ length: 20 }, (_, i) => {
    const id = 'probe' + String(i + 1).padStart(6, '0');
    const title = i === 3
      ? 'Midnight Bloom (Extended Midnight Edition With An Extraordinarily Long Title That Truncates)'
      : names[i % 10] + (i > 9 ? ' (Reprise)' : '');
    return mk(id, title, { explicit: i === 3 || i === 7 });
  });
  const related = Array.from({ length: 20 }, (_, i) => mk('relate' + String(i).padStart(5, '0'), names[i % 10] + ' Radio', { explicit: i === 0 }));
  const texts = [
    'First line of the song',
    'Second line carries the melody all the way across the room without stopping',
    'Third line picks up the tempo',
    'Fourth line lands the chorus',
  ];
  const synced = Array.from({ length: 40 }, (_, i) => ({ time: i * 6, text: texts[i % 4] + ' - verse ' + (Math.floor(i / 4) + 1) }));
  const lyrics = { found: true, source: 'LRCLIB', plain: '', synced };
  window.__p5.lyrics = lyrics;
  window.__p5.synced = synced;
  state.player.queue = queue;
  state.player.index = 3;
  state.player.current = queue[3];
  state.player.detachedCurrent = false;
  state.player.playing = false;
  state.player.duration = 240;
  state.player.time = 42;
  state.player.buffered = 96;
  state.player.volume = 0.8;
  state.player.muted = false;
  state.player.lyrics = lyrics;
  state.player.lyricsLoading = false;
  state.player.related = related;
  state.player.panelOpen = true;
  state.player.panelTab = 'lyrics';
  state.player.fullOpen = false;
  state.player.fullTab = 'lyrics';
  state.player.context = { type: 'probe' };
  try { state.likedIds.clear(); } catch {}
  state.library.liked = [];
  state.library.playlists = [{
    id: 'local_phase5_pick',
    name: 'Phase 5 Picks',
    description: '',
    tracks: [],
    syncMode: 'off',
    origin: 'user',
    thumb: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }];
  s.emit('player:track');
  s.emit('player:time', { time: state.player.time, duration: state.player.duration, buffered: state.player.buffered });
  await new Promise((r) => setTimeout(r, 900));
  return { ready: Boolean(state.ready), queue: queue.length };
})()`;

const BASE = `(() => {
  const $ = (sel, r = document) => r.querySelector(sel);
  const $$ = (sel, r = document) => Array.from(r.querySelectorAll(sel));
  const B = (el) => window.__p5.box(el);
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const panel = $('#nowPanel');
  const scroll = $('.panel-scroll', panel);
  const body = $('#panelBody');
  const frame = $('.panel-body-frame', panel);
  const bar = $('[data-panel-scrollbar]', panel);
  const thumb = bar.firstElementChild;
  const panelRect = B(panel);
  const bodyRect = B(body);
  const frameRect = B(frame);
  const barRect = B(bar);
  const thumbRect = B(thumb);
  const removedPanelSelectors = ['#panelActions', '#panelLike', '#panelDownload', '#panelPlaylist', '#panelSleep', '#panelVolumeControl', '#panelMute', '#panelVolume', '[data-panel-volume]', '.volume-pop'];
  const panelScrollChildren = $$('.panel-scroll > *', panel).map((el) => el.id || el.className);
  const panelHeadButtons = $$('.panel-head button', panel).map((el) => el.id);
  const ptabs = $('#panelTabs');
  const ptabItems = $$('#panelTabs [data-ptab]').map((el) => ({
    tab: el.dataset.ptab,
    ...B(el),
    text: el.textContent.replace(/\\s+/g, ' ').trim(),
    active: el.classList.contains('active'),
    ariaSelected: el.getAttribute('aria-selected'),
    bg: cs(el).backgroundColor,
    color: cs(el).color,
    radius: cs(el).borderRadius,
    fontSize: cs(el).fontSize,
    fontWeight: cs(el).fontWeight,
    height: cs(el).height,
  }));
  const footer = $('#panelBody .lyrics-source-footer');
  const lines = $$('#panelBody .lyric-line');
  const activeLine = $('#panelBody .lyric-line.active');
  const activeBox = activeLine ? B(activeLine) : null;
  const seek = $('#pbSeek');
  const player = $('.player');
  const labelEls = [$('#pbCurrent'), seek, $('#pbDuration')];
  const labels = labelEls.map((el) => ({
    id: el.id,
    ...B(el),
    text: el.tagName === 'INPUT' ? '' : el.textContent,
    display: cs(el).display,
  }));
  const titleKids = (root) => $$(':scope > .title-text, :scope > .explicit-badge', root).map((el) => ({ cls: el.className, ...B(el) }));
  const knobRules = [];
  try {
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const r of rules) {
        if (!r.selectorText) continue;
        if (!/^\.range(::|$|\.|\b)|^\.full-seek \.range|^\.full-volume \.range/.test(r.selectorText)) continue;
        knobRules.push({
          selector: r.selectorText,
          width: r.style.width,
          height: r.style.height,
          opacity: r.style.opacity,
          borderRadius: r.style.borderRadius,
          background: r.style.background || r.style.backgroundColor || '',
          backgroundSize: r.style.backgroundSize || '',
          transform: r.style.transform || '',
          boxShadow: r.style.boxShadow || '',
        });
      }
    }
  } catch {}
  return {
    viewport: { w: innerWidth, h: innerHeight },
    fullOpen: window.__p5State?.player?.fullOpen ?? null,
    overflow: {
      docSW: document.documentElement.scrollWidth,
      docCW: document.documentElement.clientWidth,
      bodySW: document.body.scrollWidth,
      bodyCW: document.body.clientWidth,
      player: { sw: player.scrollWidth, cw: player.clientWidth },
      panel: { sw: panel.scrollWidth, cw: panel.clientWidth },
      body: { sw: body.scrollWidth, cw: body.clientWidth },
      frame: { sw: frame.scrollWidth, cw: frame.clientWidth },
    },
    panel: {
      rect: panelRect,
      overflow: cs(panel).overflow,
      padding: cs(panel).padding,
      bodyRect,
      frameRect,
      barRect,
      thumbRect,
      bodyNativeBar: body.offsetWidth - body.clientWidth,
      bodyShadowBar: body.offsetHeight - body.clientHeight,
      bodyClientW: body.clientWidth,
      bodyCss: { overflowY: cs(body).overflowY, overflowX: cs(body).overflowX, scrollbarWidth: cs(body).scrollbarWidth },
      barVisible: bar.classList.contains('visible'),
      barCss: { opacity: cs(bar).opacity, visibility: cs(bar).visibility, pointerEvents: cs(bar).pointerEvents, zIndex: cs(bar).zIndex, width: cs(bar).width, right: cs(bar).right },
      thumbCss: { w: B(thumb).w, bg: cs(thumb).backgroundColor, radius: cs(thumb).borderRadius },
      edgeGaps: {
        barToPanelRight: panelRect.right - barRect.right,
        thumbToPanelRight: panelRect.right - thumbRect.right,
        bodyToPanelRight: panelRect.right - bodyRect.right,
        barToPanelLeft: barRect.x - panelRect.x,
      },
    },
    sidebar: {
      removedPresent: removedPanelSelectors.filter((sel) => $(sel)),
      panelScrollChildren,
      panelHeadButtons,
      headAndAlbumButtons: $$('.panel-head button, #panelAlbum', panel).map((el) => el.id || el.dataset.ptab || el.dataset.action || '').filter((id) => id),
      dividerCount: $$('#nowPanel .divider, #nowPanel hr', panel).length,
    },
    panelTabs: {
      text: ptabs.textContent.replace(/\\s+/g, ' ').trim(),
      labels: ptabItems.map((i) => i.text),
      role: ptabs.getAttribute('role'),
      buttons: $$('#panelTabs button').length,
      bg: cs(ptabs).backgroundColor,
      borderColor: cs(ptabs).borderTopColor,
      borderWidth: cs(ptabs).borderTopWidth,
      borderStyle: cs(ptabs).borderTopStyle,
      radius: cs(ptabs).borderRadius,
      padding: cs(ptabs).padding,
      gap: cs(ptabs).gap,
      backdrop: cs(ptabs).backdropFilter,
      shadow: cs(ptabs).boxShadow,
      ...B(ptabs),
      scrollWidth: ptabs.scrollWidth,
      clientWidth: ptabs.clientWidth,
      items: ptabItems,
    },
    lyrics: {
      lines: lines.length,
      activeIndex: activeLine ? Number(activeLine.dataset.index) : -1,
      activeBox,
      bodyCenter: bodyRect.y + bodyRect.h / 2,
      centerOffset: activeBox ? Math.round((activeBox.y + activeBox.h / 2) - (bodyRect.y + bodyRect.h / 2)) : null,
      scrollTop: Math.round(body.scrollTop),
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      maxScroll: body.scrollHeight - body.clientHeight,
      footer: footer
        ? {
            text: footer.textContent.trim(),
            color: cs(footer).color,
            fontSize: cs(footer).fontSize,
            borderTop: cs(footer).borderTop,
            ...B(footer),
            prevIsLine: Boolean(footer.previousElementSibling?.classList.contains('lyric-line')),
            lastChild: footer === $('.lyrics-scroll', $('#panelBody'))?.lastElementChild,
            inTabBar: Boolean(footer.closest('#panelTabs')),
          }
        : null,
    },
    bar: {
      rect: B(player),
      grid: cs(player).gridTemplateColumns,
      gap: cs(player).gap,
      padding: cs(player).padding,
      progress: B($('.player-progress')),
      center: B($('.player-center')),
      right: B($('.player-right')),
      rightChildren: $$('.player-right > *').map((el) => ({ id: el.id || el.className, ...B(el), display: cs(el).display })),
      seek: {
        ...B(seek),
        value: seek.value,
        max: seek.max,
        seekVar: seek.style.getPropertyValue('--seek'),
        bufferedVar: seek.style.getPropertyValue('--buffered'),
        cssHeight: cs(seek).height,
        bg: cs(seek).backgroundImage.slice(0, 220),
        radius: cs(seek).borderRadius,
      },
      labels,
      labelsCenterSpread: Number((Math.max(...labels.map((l) => (l.y + l.bottom) / 2)) - Math.min(...labels.map((l) => (l.y + l.bottom) / 2))).toFixed(2)),
      current: $('#pbCurrent').textContent,
      duration: $('#pbDuration').textContent,
      controls: $$('.player-controls button').map((el) => {
        const svg = el.querySelector('svg');
        return { id: el.id, ...B(el), title: el.title, aria: el.getAttribute('aria-label') || '', active: el.classList.contains('active'), iconW: svg ? svg.getAttribute('width') : null, iconH: svg ? svg.getAttribute('height') : null, color: cs(el).color };
      }),
      pbLyrics: { active: $('#pbLyrics').classList.contains('active'), aria: $('#pbLyrics').getAttribute('aria-pressed'), title: $('#pbLyrics').title },
      pbQueue: { active: $('#pbQueue').classList.contains('active'), aria: $('#pbQueue').getAttribute('aria-pressed'), title: $('#pbQueue').title },
      pbAddPlaylistAbsent: !$('#pbAddPlaylist'),
      inlineVolume: (() => {
        const wrap = $('#pbVolumeControl');
        const mute = $('#pbMute');
        const slider = $('#pbVolume');
        const sr = B(slider);
        const wr = B(wrap);
        return {
          exists: Boolean(wrap && mute && slider),
          parentIsRight: wrap?.parentElement === $('.player-right'),
          controlClass: wrap?.className || '',
          sliderTag: slider?.tagName || '',
          sliderClass: slider?.className || '',
          tabIndex: slider ? slider.tabIndex : -1,
          sliderValue: slider?.value || '',
          sliderVar: slider?.style.getPropertyValue('--vol') || '',
          sliderBox: sr,
          wrapBox: wr,
          cssHeight: slider ? cs(slider).height : '',
          cssBgSize: slider ? cs(slider).backgroundSize : '',
          cssRadius: slider ? cs(slider).borderRadius : '',
          hasPopover: Boolean($('[data-bar-volume], .bar-volume-pop, .volume-pop')),
          openClass: wrap?.classList.contains('open') || false,
          ariaHaspopup: mute?.getAttribute('aria-haspopup'),
          ariaExpanded: mute?.getAttribute('aria-expanded'),
          ariaPressed: mute?.getAttribute('aria-pressed'),
        };
      })(),
      pbMute: { exists: Boolean($('#pbMute')), title: $('#pbMute')?.title || '', icon: $('#pbMute')?.dataset.volIcon || '', ariaExpanded: $('#pbMute')?.getAttribute('aria-expanded'), ariaHaspopup: $('#pbMute')?.getAttribute('aria-haspopup'), ariaPressed: $('#pbMute')?.getAttribute('aria-pressed') },
      pbSleep: { active: $('#pbSleep').classList.contains('active'), title: $('#pbSleep').title, icon: $('#pbSleep').dataset.sleepIcon || '' },
      pbExpand: { disabled: $('#pbExpand').disabled, title: $('#pbExpand').title },
      titleKids: titleKids($('#pbTitle')),
      panelTitleKids: titleKids($('#panelTitle')),
      badgeRect: B($('#pbTitle .explicit-badge')),
      panelBadgeRect: B($('#panelTitle .explicit-badge')),
      badgeInsideTitle: Boolean($('#pbTitle .title-text .explicit-badge')),
    },
    knobRules,
  };
})()`;

const VOL_STATE = `(() => {
  const $ = (sel) => document.querySelector(sel);
  const B = (el) => window.__p5.box(el);
  const bar = $('#pbVolume');
  const mute = $('#pbMute');
  const fullWrap = $('#fullPlayer [data-full-volume]');
  const fullBtn = fullWrap?.querySelector('[data-action="full-volume-toggle"]');
  const fullSlider = $('#fullVolume');
  const fullRect = fullWrap ? B(fullWrap) : null;
  const barRect = bar ? B(bar) : null;
  return {
    viewport: { w: innerWidth, h: innerHeight },
    focus: document.activeElement?.id || document.activeElement?.tagName || '',
    bar: {
      icon: mute?.dataset.volIcon || '',
      title: mute?.title || '',
      ariaPressed: mute?.getAttribute('aria-pressed'),
      ariaExpanded: mute?.getAttribute('aria-expanded'),
      ariaHaspopup: mute?.getAttribute('aria-haspopup'),
      sliderValue: bar?.value || '',
      sliderVar: bar?.style.getPropertyValue('--vol') || '',
      sliderTabIndex: bar ? bar.tabIndex : -99,
      sliderBox: barRect,
      wrapBox: B($('#pbVolumeControl')),
      visible: Boolean(barRect && barRect.w > 0 && barRect.h > 0),
      openClass: $('#pbVolumeControl')?.classList.contains('open') || false,
      hasPop: Boolean($('[data-bar-volume], .bar-volume-pop, .volume-pop')),
    },
    full: (() => {
      if (!fullWrap) return null;
      return {
        open: fullWrap.classList.contains('open'),
        aria: fullBtn?.getAttribute('aria-expanded') || '',
        icon: fullBtn?.dataset.volIcon || '',
        title: fullBtn?.title || '',
        sliderValue: fullSlider?.value || '',
        sliderVar: fullSlider?.style.getPropertyValue('--vol') || '',
        sliderTabIndex: fullSlider ? fullSlider.tabIndex : -1,
        sliderWidth: fullSlider ? B(fullSlider).w : 0,
        sliderBox: B(fullSlider),
        popRect: fullRect,
        insideViewport: fullRect ? fullRect.x >= 0 && fullRect.y >= 0 && fullRect.right <= innerWidth && fullRect.bottom <= innerHeight : false,
      };
    })(),
  };
})()`;

const SYNC_STATE = `(async () => {
  const pl = await import('/js/player.js');
  const s = await import('/js/state.js');
  const $ = (sel) => document.querySelector(sel);
  const state = s.state;
  return {
    stateVolume: Number(state.player.volume.toFixed(3)),
    muted: Boolean(state.player.muted),
    getVolume: Number(Number(pl.getVolume()).toFixed(3)),
    bar: { value: $('#pbVolume').value, vol: $('#pbVolume').style.getPropertyValue('--vol'), icon: $('#pbMute').dataset.volIcon || '', title: $('#pbMute').title, ariaPressed: $('#pbMute').getAttribute('aria-pressed') },
    full: $('#fullVolume') ? { value: $('#fullVolume').value, vol: $('#fullVolume').style.getPropertyValue('--vol'), icon: document.querySelector('#fullPlayer [data-action="full-volume-toggle"]')?.dataset.volIcon || '' } : null,
  };
})()`;

const seekState = `(() => {
  const $ = (sel) => document.querySelector(sel);
  const s = window.__p5State;
  return {
    value: $('#pbSeek').value,
    seekVar: $('#pbSeek').style.getPropertyValue('--seek'),
    bufferedVar: $('#pbSeek').style.getPropertyValue('--buffered'),
    current: $('#pbCurrent').textContent,
    duration: $('#pbDuration').textContent,
    playerTime: Number((s?.player?.time ?? -1).toFixed(2)),
    playerBuffered: Number((s?.player?.buffered ?? -1).toFixed(2)),
    fullSeekVar: $('#fullSeek') ? $('#fullSeek').style.getPropertyValue('--seek') : null,
    fullBufferedVar: $('#fullSeek') ? $('#fullSeek').style.getPropertyValue('--buffered') : null,
  };
})()`;

const FULL_STATE = `(() => {
  const $ = (sel, r = document) => r.querySelector(sel);
  const $$ = (sel, r = document) => Array.from(r.querySelectorAll(sel));
  const B = (el) => window.__p5.box(el);
  const cs = (el) => (el ? getComputedStyle(el) : null);
  const bar = $('#fullPlayer .full-tab-bar');
  const tabs = $$('#fullPlayer .full-tab').map((el) => ({
    tab: el.dataset.ftab,
    text: el.textContent.replace(/\\s+/g, ' ').trim(),
    active: el.classList.contains('active'),
    ariaSelected: el.getAttribute('aria-selected'),
    bg: cs(el).backgroundColor,
    color: cs(el).color,
    radius: cs(el).borderRadius,
    fontSize: cs(el).fontSize,
    fontWeight: cs(el).fontWeight,
    height: cs(el).height,
    ...B(el),
  }));
  const actions = $$('#fullPlayer .full-actions > button, #fullPlayer .full-actions > .full-volume > button').map((el) => ({
    action: el.dataset.action || '',
    id: el.id || '',
    ...B(el),
    title: el.title,
    aria: el.getAttribute('aria-label') || '',
    color: cs(el).color,
    bg: cs(el).backgroundColor,
    iconW: el.querySelector('svg')?.getAttribute('width') || '',
    iconH: el.querySelector('svg')?.getAttribute('height') || '',
  })).sort((a, b) => a.x - b.x);
  const fullSeek = $('#fullSeek');
  const footer = $('#fullPlayer .lyrics-source-footer');
  return {
    fullOpen: Boolean($('#fullPlayer') && !$('#fullPlayer').classList.contains('hidden')),
    tabBar: {
      text: bar?.textContent.replace(/\\s+/g, ' ').trim() || '',
      bg: cs(bar).backgroundColor,
      borderColor: cs(bar).borderTopColor,
      borderWidth: cs(bar).borderTopWidth,
      borderStyle: cs(bar).borderTopStyle,
      radius: cs(bar).borderRadius,
      padding: cs(bar).padding,
      gap: cs($('#fullPlayer .full-tabs')).gap,
      backdrop: cs(bar).backdropFilter,
      shadow: cs(bar).boxShadow,
      ...B(bar),
    },
    tabs,
    actions: {
      list: actions,
      order: actions.map((a) => a.action || a.id),
      gaps: actions.slice(1).map((a, i) => Number((a.x - actions[i].right).toFixed(1))),
      row: B($('#fullPlayer .full-actions')),
      separators: $$('#fullPlayer .full-actions .full-action-sep').length,
    },
    seek: fullSeek ? {
      ...B(fullSeek),
      value: fullSeek.value,
      seekVar: fullSeek.style.getPropertyValue('--seek'),
      bufferedVar: fullSeek.style.getPropertyValue('--buffered'),
      cssHeight: cs(fullSeek).height,
      bg: cs(fullSeek).backgroundImage.slice(0, 220),
    } : null,
    footer: footer ? footer.textContent.trim() : '',
    fullSleep: (() => {
      const btn = $('#fullSleep');
      return btn ? { title: btn.title, active: btn.classList.contains('active'), icon: btn.dataset.sleepIcon || '' } : null;
    })(),
    overflow: { docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth },
  };
})()`;

async function target() {
  const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  return list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const consoleErrors = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        consoleErrors.push(d.exception?.description || d.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
      }
    });
    ws.on('open', () => resolve({
      consoleErrors,
      send(method, params = {}) {
        return new Promise((r, j) => {
          const n = ++id;
          pending.set(n, { resolve: r, reject: j });
          ws.send(JSON.stringify({ id: n, method, params }));
        });
      },
      close: () => ws.close(),
    }));
    ws.on('error', reject);
  });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const t = await target();
  if (!t) throw new Error('no target');
  const c = await connect(t.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.bringToFront').catch(() => {});
  // Panel transitions and screenshots need rendered frames even when the OS
  // foreground is on another window while the probe runs.
  await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  const evalJs = async (expression) => {
    const res = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  };
  const shot = async (name) => {
    const png = await c.send('Page.captureScreenshot', { format: 'png', fromSurface: false });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(png.data, 'base64'));
  };
  const out = {};
  for (const [w, h, tag] of [[1440, 900, '1440'], [1100, 720, '1100']]) {
    const R = { checks: [], failures: [], fns: {} };
    const chk = (name, ok, detail) => {
      R.checks.push({ name, ok: Boolean(ok) });
      if (!ok) R.failures.push({ name, detail });
    };
    out[tag] = R;
    await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await c.send('Page.reload', { ignoreCache: true });
    await sleep(4400);
    await evalJs(SETUP);
    out[tag].setup = await evalJs('(() => ({ ready: Boolean(window.__p5 && window.__p5.lyrics), size: [innerWidth, innerHeight] }))()');
    chk('setup at expected viewport', out[tag].setup.size[0] === w && out[tag].setup.size[1] === h, out[tag].setup);

    // ---------- Baseline sidebar + bar ----------
    const base = await evalJs(BASE);
    R.baseline = base;
    await shot('sidebar-lyrics-' + tag + '.png');

    chk('no horizontal overflow (baseline)',
      base.overflow.docSW <= base.overflow.docCW + 1 &&
      base.overflow.bodySW <= base.overflow.bodyCW + 1 &&
      base.overflow.player.sw <= base.overflow.player.cw + 1 &&
      base.overflow.panel.sw <= base.overflow.panel.cw + 1 &&
      base.overflow.body.sw <= base.overflow.body.cw + 1 &&
      // The overlay scrollbar intentionally hangs 14px into the frame's right padding so it sits on the panel edge without taking a gutter.
      base.overflow.frame.sw <= base.overflow.frame.cw + 14,
      base.overflow);
    chk('panel native scrollbar hidden and overlay bar placed at right edge',
      base.panel.bodyNativeBar === 0 &&
      base.panel.barVisible === false &&
      base.panel.edgeGaps.barToPanelRight >= 0 &&
      base.panel.edgeGaps.barToPanelRight <= 8 &&
      base.panel.edgeGaps.thumbToPanelRight >= 2 &&
      base.panel.edgeGaps.thumbToPanelRight <= 18 &&
      base.panel.thumbCss.w === 4,
      { native: base.panel.bodyNativeBar, gaps: base.panel.edgeGaps, thumb: base.panel.thumbCss, css: base.panel.bodyCss });
    chk('sidebar panel has no action row: only artwork, meta, clean tabs and tab content',
      base.sidebar.removedPresent.length === 0 &&
      base.sidebar.panelScrollChildren.join('|') === 'panel-art|panelTitle|panelArtist|panelAlbum|panelTabs|panel-body-frame' &&
      base.sidebar.panelHeadButtons.join('|') === 'panelQueue|panelClose' &&
      base.sidebar.headAndAlbumButtons.join('|') === 'panelQueue|panelClose|panelAlbum' &&
      base.sidebar.dividerCount === 0,
      base.sidebar);
    chk('panel tabs are clean pills with aria state',
      base.panelTabs.labels.join('|') === 'Lyrics|Queue|Related' &&
      base.panelTabs.buttons === 3 &&
      base.panelTabs.role === 'tablist' &&
      base.panelTabs.items[0].active && base.panelTabs.items[0].ariaSelected === 'true' &&
      base.panelTabs.items[1].ariaSelected === 'false' &&
      base.panelTabs.items[2].ariaSelected === 'false' &&
      !/[0-9]|LRCLIB|Lyrics via/.test(base.panelTabs.text) &&
      base.panelTabs.scrollWidth <= base.panelTabs.clientWidth + 1,
      base.panelTabs);
    chk('sidebar lyrics footer shows LRCLIB source after the last line',
      base.lyrics.footer &&
      base.lyrics.footer.text === 'Lyrics via LRCLIB' &&
      base.lyrics.footer.lastChild &&
      base.lyrics.footer.prevIsLine &&
      !base.lyrics.footer.inTabBar &&
      base.lyrics.footer.borderTop.includes('1px'),
      base.lyrics.footer);
    chk('lyrics auto-centered on active line',
      base.lyrics.activeIndex === 7 && Math.abs(base.lyrics.centerOffset) <= 90,
      { activeIndex: base.lyrics.activeIndex, offset: base.lyrics.centerOffset, scrollTop: base.lyrics.scrollTop });
    chk('bar seek shows 13px knob, seek/buffered vars and 0:42 / 4:00',
      base.knobRules.some((r) => r.selector === '.range::-webkit-slider-thumb' && r.width === '13px' && r.height === '13px' && r.opacity === '1' && r.borderRadius === '50%') &&
      base.bar.seek.seekVar === '17.5%' &&
      base.bar.seek.bufferedVar === '40%' &&
      base.bar.current === '0:42' &&
      base.bar.duration === '4:00' &&
      base.bar.labelsCenterSpread <= 1.5 &&
      base.bar.rect.bottom === h &&
      base.bar.seek.w >= 240,
      { knob: base.knobRules, seek: base.bar.seek, labels: base.bar.labels, spread: base.bar.labelsCenterSpread, bar: base.bar.rect, current: base.bar.current, duration: base.bar.duration });
    {
      const rangeBase = base.knobRules.find((r) => r.selector === '.range');
      const seekThumbRule = base.knobRules.find((r) => r.selector === '.range::-webkit-slider-thumb');
      const fullSeekThumb = base.knobRules.find((r) => r.selector === '.full-seek .range::-webkit-slider-thumb');
      const volRule = base.knobRules.find((r) => r.selector === '.range.volume');
      const pillThumb = base.knobRules.find((r) => r.selector === '.range.volume::-webkit-slider-thumb');
      const pillHover = base.knobRules.find((r) => /^\.range\.volume:hover/.test(r.selector));
      const pillActive = base.knobRules.find((r) => r.selector === '.range.volume:active::-webkit-slider-thumb');
      chk('volume sliders use a flattened pill thumb while seek knobs stay circular',
        rangeBase && rangeBase.height === '4px' && rangeBase.borderRadius === '99px' &&
        seekThumbRule && seekThumbRule.width === '13px' && seekThumbRule.height === '13px' && seekThumbRule.borderRadius === '50%' &&
        fullSeekThumb && fullSeekThumb.width === '13px' && fullSeekThumb.height === '13px' &&
        volRule && volRule.height === '16px' && /100% 4px/.test(volRule.backgroundSize) &&
        pillThumb && pillThumb.width === '22px' && pillThumb.height === '8px' && pillThumb.borderRadius === '999px' && pillThumb.opacity === '1' &&
        pillHover && /scale/.test(pillHover.transform) && Boolean(pillHover.boxShadow) &&
        pillActive && /scale/.test(pillActive.transform) && Boolean(pillActive.boxShadow) &&
        /^\.range\.volume:hover/.test(pillHover.selector),
        { rangeBase, seekThumbRule, fullSeekThumb, volRule, pillThumb, pillHover, pillActive, all: base.knobRules });
    }
    chk('bar buttons: Lyrics/Queue aria, Sleep moon, inline volume, Expand; no Add-to-playlist',
      base.bar.pbAddPlaylistAbsent &&
      base.bar.pbLyrics.active && base.bar.pbLyrics.aria === 'true' &&
      base.bar.pbQueue.active === false && base.bar.pbQueue.aria === 'false' &&
      base.bar.inlineVolume.exists &&
      base.bar.inlineVolume.parentIsRight &&
      base.bar.inlineVolume.controlClass === 'volume-control' &&
      base.bar.inlineVolume.sliderTag === 'INPUT' &&
      base.bar.inlineVolume.sliderClass === 'range volume' &&
      base.bar.inlineVolume.tabIndex === 0 &&
      base.bar.inlineVolume.sliderValue === '0.8' &&
      base.bar.inlineVolume.sliderVar === '80%' &&
      base.bar.inlineVolume.sliderBox.w === 86 && base.bar.inlineVolume.sliderBox.h === 16 &&
      base.bar.inlineVolume.cssHeight === '16px' &&
      base.bar.inlineVolume.cssBgSize === '100% 4px' &&
      base.bar.inlineVolume.cssRadius === '99px' &&
      !base.bar.inlineVolume.hasPopover &&
      base.bar.inlineVolume.ariaHaspopup === null &&
      base.bar.inlineVolume.ariaExpanded === null &&
      base.bar.inlineVolume.ariaPressed === 'false' &&
      base.bar.inlineVolume.openClass === false &&
      base.bar.pbMute.exists && base.bar.pbMute.title === 'Mute' && base.bar.pbMute.icon === 'on:18' &&
      base.bar.pbSleep.active === false && base.bar.pbSleep.title === 'Sleep timer' &&
      base.bar.pbExpand.disabled === false && base.bar.pbExpand.title === 'Open full player' &&
      base.bar.rightChildren.filter((c) => c.display !== 'none').map((c) => c.id).join('|') === 'pbLyrics|pbQueue|pbSleep|pbVolumeControl|pbExpand' &&
      (() => {
        const vis = base.bar.rightChildren.filter((c) => c.display !== 'none');
        return vis.every((c, i) => c.x >= 0 && c.right <= w && c.y >= 0 && c.bottom <= h && (i === 0 || c.x >= vis[i - 1].right));
      })(),
      base.bar);
    chk('explicit E badge sits right after the truncated title in bar and panel',
      base.bar.titleKids.map((k) => k.cls).join('|') === 'title-text|explicit-badge' &&
      base.bar.panelTitleKids.map((k) => k.cls).join('|') === 'title-text|explicit-badge' &&
      base.bar.badgeRect && base.bar.badgeRect.w > 0 &&
      base.bar.panelBadgeRect && base.bar.panelBadgeRect.w > 0 &&
      base.bar.badgeInsideTitle === false,
      { bar: base.bar.titleKids, panel: base.bar.panelTitleKids, badge: base.bar.badgeRect, panelBadge: base.bar.panelBadgeRect });

    // ---------- Inline bar volume: mute toggle + always-visible slider ----------
    R.volInitial = await evalJs(VOL_STATE);
    chk('bar inline volume is always visible and tabbable; mute is a plain toggle (no popover)',
      R.volInitial.bar.visible &&
      R.volInitial.bar.sliderTabIndex === 0 &&
      R.volInitial.bar.sliderValue === '0.8' &&
      R.volInitial.bar.sliderVar === '80%' &&
      R.volInitial.bar.icon === 'on:18' &&
      R.volInitial.bar.title === 'Mute' &&
      R.volInitial.bar.ariaPressed === 'false' &&
      R.volInitial.bar.ariaExpanded === null &&
      R.volInitial.bar.ariaHaspopup === null &&
      !R.volInitial.bar.openClass &&
      !R.volInitial.bar.hasPop,
      R.volInitial.bar);

    await evalJs(`document.querySelector('#pbMute').click()`);
    await sleep(220);
    R.mutedClick = await evalJs(SYNC_STATE);
    R.mutedUi = await evalJs(VOL_STATE);
    chk('bar mute click mutes playback state, swaps to volume_off and shows 0 on the slider',
      R.mutedClick.muted === true &&
      R.mutedClick.stateVolume === 0.8 &&
      R.mutedClick.bar.icon === 'muted:18' &&
      R.mutedClick.bar.title === 'Unmute' &&
      R.mutedUi.bar.ariaPressed === 'true' &&
      R.mutedUi.bar.sliderValue === '0' &&
      R.mutedUi.bar.sliderVar === '0%' &&
      R.mutedUi.bar.visible &&
      R.mutedUi.bar.sliderTabIndex === 0,
      { state: R.mutedClick, ui: R.mutedUi.bar });

    await evalJs(`document.querySelector('#pbMute').click()`);
    await sleep(220);
    R.unmutedClick = await evalJs(SYNC_STATE);
    R.unmutedUi = await evalJs(VOL_STATE);
    chk('second mute click restores previous volume, icon and slider fill',
      R.unmutedClick.muted === false &&
      R.unmutedClick.bar.icon === 'on:18' &&
      R.unmutedClick.bar.title === 'Mute' &&
      R.unmutedUi.bar.ariaPressed === 'false' &&
      R.unmutedUi.bar.sliderValue === '0.8' &&
      R.unmutedUi.bar.sliderVar === '80%',
      { state: R.unmutedClick, ui: R.unmutedUi.bar });

    await evalJs(`(() => {
      const v = document.querySelector('#pbVolume');
      v.focus();
      v.value = '0.35';
      v.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(170);
    R.barVolumeMid = await evalJs(SYNC_STATE);
    R.barVolumeFocus = await evalJs(VOL_STATE);
    chk('dragging the inline bar slider updates master gain, value, --vol and keeps focus while dragging',
      R.barVolumeMid.stateVolume === 0.35 &&
      R.barVolumeMid.getVolume === 0.35 &&
      R.barVolumeMid.muted === false &&
      R.barVolumeMid.bar.value === '0.35' &&
      R.barVolumeMid.bar.vol === '35%' &&
      R.barVolumeMid.bar.icon === 'on:18' &&
      R.barVolumeFocus.focus === 'pbVolume' &&
      R.barVolumeFocus.bar.sliderTabIndex === 0 &&
      R.barVolumeFocus.bar.visible,
      { state: R.barVolumeMid, ui: R.barVolumeFocus });

    await evalJs(`document.querySelector('#pbVolume').dispatchEvent(new Event('change', { bubbles: true }))`);
    await sleep(170);
    R.barVolumeAfter = await evalJs(SYNC_STATE);
    chk('releasing the inline bar slider commits the volume and keeps the inline control in sync',
      R.barVolumeAfter.stateVolume === 0.35 &&
      R.barVolumeAfter.getVolume === 0.35 &&
      R.barVolumeAfter.bar.value === '0.35' &&
      R.barVolumeAfter.bar.vol === '35%',
      R.barVolumeAfter);

    // ---------- Bar Sleep moon + Like ----------
    await evalJs(`document.querySelector('#pbSleep').click()`);
    await sleep(320);
    R.sleepModal = await evalJs(`(() => {
      const m = document.querySelector('#modalRoot.open .sleep-modal');
      return { open: Boolean(m), heading: m?.querySelector('.sleep-head h2')?.textContent.trim() || '' };
    })()`);
    await evalJs(`document.querySelector('#modalRoot [data-modal="cancel"]')?.click()`);
    await sleep(280);
    chk('bar moon opens the shared sleep modal and cancels cleanly',
      R.sleepModal.open && R.sleepModal.heading === 'Sleep timer',
      R.sleepModal);

    R.sleepStart = await evalJs(`(async () => {
      const st = await import('/js/sleep-timer.js');
      const res = st.startSleepTimer({ mode: 'time', minutes: 5, action: 'pause', waitForTrackEnd: false, fadeOut: false });
      await new Promise((r) => setTimeout(r, 320));
      const barBtn = document.querySelector('#pbSleep');
      const text = document.querySelector('#sleep-timer-text');
      return {
        res,
        barActive: barBtn.classList.contains('active'),
        barTitle: barBtn.title,
        barIcon: barBtn.dataset.sleepIcon || '',
        text: text.textContent,
        textHidden: text.classList.contains('hidden'),
      };
    })()`);
    await shot('sidebar-sleep-' + tag + '.png');
    R.sleepEnd = await evalJs(`(async () => {
      const st = await import('/js/sleep-timer.js');
      st.cancelSleepTimer();
      await new Promise((r) => setTimeout(r, 260));
      const barBtn = document.querySelector('#pbSleep');
      return {
        snapshot: st.getSleepSnapshot(),
        barActive: barBtn.classList.contains('active'),
        barTitle: barBtn.title,
        barIcon: barBtn.dataset.sleepIcon || '',
        textHidden: document.querySelector('#sleep-timer-text').classList.contains('hidden'),
      };
    })()`);
    chk('active sleep timer fills the bar moon with tooltip and countdown label, then restores',
      R.sleepStart.res?.ok === true &&
      R.sleepStart.barActive &&
      R.sleepStart.barIcon.startsWith('active:18') &&
      /^Sleep timer: /.test(R.sleepStart.barTitle) &&
      !R.sleepStart.textHidden && /^\d{2}:\d{2}$/.test(R.sleepStart.text),
      R.sleepStart);
    chk('sleep timer cancel restores the idle bar moon and hides the bar label',
      R.sleepEnd.snapshot.active === false &&
      R.sleepEnd.barActive === false &&
      R.sleepEnd.barIcon.startsWith('idle:18') &&
      R.sleepEnd.barTitle === 'Sleep timer' &&
      R.sleepEnd.textHidden,
      R.sleepEnd);

    await evalJs(`document.querySelector('#pbLike').click()`);
    await sleep(280);
    R.likeOn = await evalJs(`(async () => {
      const s = await import('/js/state.js');
      const bar = document.querySelector('#pbLike');
      return {
        barLiked: bar.classList.contains('liked'),
        barTitle: bar.title,
        panelLikeExists: Boolean(document.querySelector('#panelLike')),
        inLiked: s.state.likedIds.has(s.state.player.current.id),
      };
    })()`);
    await evalJs(`document.querySelector('#pbLike').click()`);
    await sleep(280);
    R.likeOff = await evalJs(`(async () => {
      const s = await import('/js/state.js');
      const bar = document.querySelector('#pbLike');
      return {
        barLiked: bar.classList.contains('liked'),
        barTitle: bar.title,
        inLiked: s.state.likedIds.has(s.state.player.current.id),
      };
    })()`);
    chk('bar Like toggles optimistic heart state while the sidebar has no Like action',
      R.likeOn.barLiked && R.likeOn.barTitle === 'Unlike' && R.likeOn.inLiked && !R.likeOn.panelLikeExists &&
      !R.likeOff.barLiked && R.likeOff.barTitle === 'Like' && !R.likeOff.inLiked,
      { on: R.likeOn, off: R.likeOff });

    // ---------- Panel tabs + Queue / Related context menus ----------
    await evalJs(`document.querySelector('#panelTabs [data-ptab="queue"]').click()`);
    await sleep(340);
    R.queueTab = await evalJs(`(() => {
      const $ = (q, r = document) => r.querySelector(q);
      const $$ = (q, r = document) => Array.from(r.querySelectorAll(q));
      const B = (el) => window.__p5.box(el);
      const rows = $$('#panelBody .queue-row');
      const body = $('#panelBody');
      return {
        active: $('#panelTabs [data-ptab].active')?.dataset.ptab || '',
        aria: $$('#panelTabs [data-ptab]').map((b) => b.getAttribute('aria-selected')).join(','),
        bodyPanel: body.dataset.panel,
        rows: rows.length,
        firstRow: rows[0] ? { action: rows[0].dataset.action, context: rows[0].dataset.context, index: rows[0].dataset.index, id: rows[0].dataset.id } : null,
        barVisible: $('[data-panel-scrollbar]')?.classList.contains('visible') || false,
        pbQueue: { active: $('#pbQueue').classList.contains('active'), aria: $('#pbQueue').getAttribute('aria-pressed') },
        pbLyrics: { active: $('#pbLyrics').classList.contains('active'), aria: $('#pbLyrics').getAttribute('aria-pressed') },
        overflow: { sw: body.scrollWidth, cw: body.clientWidth },
        scrollTop: Math.round(body.scrollTop),
        bodyBox: B(body),
      };
    })()`);
    await shot('sidebar-queue-' + tag + '.png');
    chk('Queue tab switches pill aria, body and bar toggle; scrollbar stays hidden',
      R.queueTab.active === 'queue' && R.queueTab.aria === 'false,true,false' && R.queueTab.bodyPanel === 'queue' &&
      R.queueTab.rows === 20 && R.queueTab.firstRow?.action === 'queue-jump' && R.queueTab.firstRow?.context === 'queue' &&
      R.queueTab.barVisible === false && R.queueTab.pbQueue.active && R.queueTab.pbQueue.aria === 'true' &&
      R.queueTab.pbLyrics.active === false && R.queueTab.pbLyrics.aria === 'false' &&
      R.queueTab.overflow.sw <= R.queueTab.overflow.cw + 1,
      R.queueTab);

    R.queueMenu = await evalJs(`(async () => {
      const s = await import('/js/state.js');
      const $ = (q, r = document) => r.querySelector(q);
      const $$ = (q, r = document) => Array.from(r.querySelectorAll(q));
      const row = $$('#panelBody .queue-row')[2];
      const before = { current: s.state.player.current?.id, route: s.state.route.name, shuffled: s.state.player.shuffle };
      const r = row.getBoundingClientRect();
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 50), clientY: Math.round(r.y + r.height / 2) });
      row.dispatchEvent(ev);
      await new Promise((ok) => setTimeout(ok, 280));
      const menu = $('#menuRoot.open .context-menu');
      const mr = menu ? menu.getBoundingClientRect() : null;
      const out = {
        open: Boolean(menu),
        prevented: ev.defaultPrevented,
        actions: $$('#menuRoot .context-menu [data-menu]').map((b) => b.dataset.menu),
        labels: $$('#menuRoot .context-menu [data-menu]').map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
        before,
        after: { current: s.state.player.current?.id, route: s.state.route.name, shuffled: s.state.player.shuffle },
        inside: mr ? mr.x >= 0 && mr.y >= 0 && mr.right <= innerWidth && mr.bottom <= innerHeight : false,
        box: mr ? { x: Math.round(mr.x), y: Math.round(mr.y), w: Math.round(mr.width), h: Math.round(mr.height) } : null,
      };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((ok) => setTimeout(ok, 200));
      out.closed = !$('#menuRoot')?.classList.contains('open');
      return out;
    })()`);
    chk('sidebar Queue right-click opens the shared track menu without changing playback',
      R.queueMenu.open && R.queueMenu.prevented &&
      R.queueMenu.actions.join('|') === 'play|next|queue|like|playlist|download|artist|album|copy' &&
      R.queueMenu.before.current === R.queueMenu.after.current &&
      R.queueMenu.before.route === R.queueMenu.after.route &&
      R.queueMenu.before.shuffled === R.queueMenu.after.shuffled &&
      R.queueMenu.inside && R.queueMenu.closed,
      R.queueMenu);

    await evalJs(`document.querySelector('#panelTabs [data-ptab="related"]').click()`);
    await sleep(340);
    R.relatedTab = await evalJs(`(() => {
      const $ = (q, r = document) => r.querySelector(q);
      const $$ = (q, r = document) => Array.from(r.querySelectorAll(q));
      const rows = $$('#panelBody .queue-row');
      const first = rows[0];
      const strong = first?.querySelector('.queue-info strong');
      const kids = strong ? Array.from(strong.children).map((el) => el.className) : [];
      return {
        active: $('#panelTabs [data-ptab].active')?.dataset.ptab || '',
        bodyPanel: $('#panelBody').dataset.panel,
        rows: rows.length,
        first: first ? { action: first.dataset.action, context: first.dataset.context, index: first.dataset.index, id: first.dataset.id } : null,
        firstTitleKids: kids,
        firstBadge: Boolean(first?.querySelector('.explicit-badge')),
        badgeOutsideTitleText: Boolean(first?.querySelector('.explicit-badge')) && !first?.querySelector('.title-text .explicit-badge'),
        barVisible: $('[data-panel-scrollbar]')?.classList.contains('visible') || false,
      };
    })()`);
    R.relatedMenu = await evalJs(`(async () => {
      const s = await import('/js/state.js');
      const $ = (q, r = document) => r.querySelector(q);
      const $$ = (q, r = document) => Array.from(r.querySelectorAll(q));
      const row = $$('#panelBody .queue-row')[1];
      const before = { current: s.state.player.current?.id, route: s.state.route.name };
      const r = row.getBoundingClientRect();
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + r.height / 2) });
      row.dispatchEvent(ev);
      await new Promise((ok) => setTimeout(ok, 300));
      const menu = $('#menuRoot.open .context-menu');
      const mr = menu ? menu.getBoundingClientRect() : null;
      const out = {
        open: Boolean(menu),
        prevented: ev.defaultPrevented,
        actions: $$('#menuRoot .context-menu [data-menu]').map((b) => b.dataset.menu),
        before,
        after: { current: s.state.player.current?.id, route: s.state.route.name },
        inside: mr ? mr.x >= 0 && mr.y >= 0 && mr.right <= innerWidth && mr.bottom <= innerHeight : false,
      };
      return out;
    })()`);
    await shot('sidebar-related-menu-' + tag + '.png');
    await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(220);
    chk('Related tab lists related rows with explicit badge and right-click menu',
      R.relatedTab.active === 'related' && R.relatedTab.bodyPanel === 'related' && R.relatedTab.rows === 20 &&
      R.relatedTab.first?.action === 'play-related' && R.relatedTab.first?.context === 'related' &&
      R.relatedTab.firstTitleKids.join('|') === 'title-text|explicit-badge' && R.relatedTab.badgeOutsideTitleText &&
      R.relatedTab.barVisible === false &&
      R.relatedMenu.open && R.relatedMenu.prevented &&
      R.relatedMenu.actions.join('|') === 'play|next|queue|like|playlist|download|artist|album|copy' &&
      R.relatedMenu.before.current === R.relatedMenu.after.current &&
      R.relatedMenu.before.route === R.relatedMenu.after.route && R.relatedMenu.inside,
      { relatedTab: R.relatedTab, relatedMenu: R.relatedMenu });

    await evalJs(`document.querySelector('#panelTabs [data-ptab="lyrics"]').click()`);
    await sleep(500);
    R.afterReturn = await evalJs(`(() => {
      const body = document.querySelector('#panelBody');
      const active = body.querySelector('.lyric-line.active');
      const br = body.getBoundingClientRect();
      const ar = active?.getBoundingClientRect();
      return {
        active: document.querySelector('#panelTabs [data-ptab].active')?.dataset.ptab || '',
        bodyPanel: body.dataset.panel,
        activeIndex: active ? Number(active.dataset.index) : -1,
        centerOffset: ar ? Math.round((ar.top + ar.bottom) / 2 - (br.top + br.bottom) / 2) : null,
        footer: body.querySelector('.lyrics-source-footer')?.textContent.trim() || '',
        barVisible: document.querySelector('[data-panel-scrollbar]')?.classList.contains('visible') || false,
        scrollbarOpacity: getComputedStyle(document.querySelector('[data-panel-scrollbar]')).opacity,
      };
    })()`);
    chk('returning to Lyrics re-centers and keeps overlay scrollbar hidden',
      R.afterReturn.active === 'lyrics' && R.afterReturn.bodyPanel === 'lyrics' && R.afterReturn.activeIndex === 7 &&
      Math.abs(R.afterReturn.centerOffset) <= 90 && R.afterReturn.footer === 'Lyrics via LRCLIB' &&
      R.afterReturn.barVisible === false && R.afterReturn.scrollbarOpacity === '0',
      R.afterReturn);

    // ---------- Sidebar overlay scrollbar: reveal/hide/hover/drag ----------
    const wheelScroll = `((delta) => {
      const body = document.querySelector('#panelBody');
      const r = body.getBoundingClientRect();
      body.dispatchEvent(new WheelEvent('wheel', { deltaY: delta, bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
      const before = body.scrollTop;
      body.scrollTo({ top: before + delta, behavior: 'instant' });
      if (Math.abs(body.scrollTop - before) < 2) body.scrollTo({ top: Math.max(0, before - delta), behavior: 'instant' });
      return { before, after: body.scrollTop };
    })`;
    const READ_BAR = `(() => {
      const $ = (q) => document.querySelector(q);
      const B = (el) => window.__p5.box(el);
      const body = $('#panelBody');
      const panel = $('#nowPanel');
      const bar = $('[data-panel-scrollbar]');
      const thumb = bar.firstElementChild;
      const pr = B(panel);
      const br = B(bar);
      const tr = B(thumb);
      const bodr = B(body);
      return {
        visible: bar.classList.contains('visible'),
        dragging: bar.classList.contains('dragging'),
        opacity: getComputedStyle(bar).opacity,
        pointerEvents: getComputedStyle(bar).pointerEvents,
        thumbPointer: getComputedStyle(thumb).pointerEvents,
        scrollTop: Math.round(body.scrollTop),
        maxScroll: body.scrollHeight - body.clientHeight,
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        thumb: tr,
        thumbTransform: thumb.style.transform,
        thumbHeight: thumb.style.height,
        bar: br,
        panelRight: pr.right,
        thumbToPanelRight: pr.right - tr.right,
        barToPanelRight: pr.right - br.right,
        scrollWidth: body.scrollWidth,
        clientWidth: body.clientWidth,
        docSW: document.documentElement.scrollWidth,
        docCW: document.documentElement.clientWidth,
      };
    })()`;

    // Scrollbar visibility is a --motion-slow opacity fade; wait for it to
    // settle instead of sampling mid-transition.
    const waitBar = async (predicate, timeout = 1600) => {
      let value = await evalJs(READ_BAR);
      const started = Date.now();
      while (!predicate(value) && Date.now() - started < timeout) {
        await sleep(100);
        value = await evalJs(READ_BAR);
      }
      return value;
    };

    R.scrollBefore = await evalJs(READ_BAR);
    R.wheel1 = await evalJs(wheelScroll + '(140)');
    await sleep(400);
    R.scrollShown = await waitBar((v) => v.visible && v.opacity === '1', 1200);
    await shot('sidebar-scrolled-' + tag + '.png');
    chk('manual wheel reveals overlay thumb at right edge, no horizontal overflow',
      R.scrollShown.visible && R.scrollShown.opacity === '1' && R.scrollShown.pointerEvents === 'none' &&
      R.scrollShown.thumbPointer === 'auto' &&
      R.scrollShown.scrollTop > R.scrollBefore.scrollTop &&
      R.scrollShown.thumbToPanelRight >= 2 && R.scrollShown.thumbToPanelRight <= 18 &&
      R.scrollShown.barToPanelRight >= 0 && R.scrollShown.barToPanelRight <= 8 &&
      R.scrollShown.thumb.w === 4 && R.scrollShown.thumb.h >= 32 &&
      R.scrollShown.scrollWidth <= R.scrollShown.clientWidth + 1 && R.scrollShown.docSW <= R.scrollShown.docCW + 1,
      R.scrollShown);
    await sleep(2350);
    R.scrollHidden = await waitBar((v) => !v.visible && v.opacity === '0', 800);
    chk('overlay thumb fades after 2s idle', R.scrollHidden.visible === false && R.scrollHidden.opacity === '0', R.scrollHidden);

    // hover holds it
    await evalJs(wheelScroll + '(120)');
    await sleep(330);
    await evalJs(`document.querySelector('#panelBody').dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }))`);
    await sleep(2250);
    R.hoverHold = await evalJs(READ_BAR);
    await evalJs(`document.querySelector('#panelBody').dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }))`);
    await sleep(2350);
    R.hoverGone = await waitBar((v) => !v.visible && v.opacity === '0', 800);
    chk('pointer hover holds the thumb open and leave fades it after 2s',
      R.hoverHold.visible === true && R.hoverGone.visible === false && R.hoverGone.opacity === '0',
      { hold: R.hoverHold.visible, gone: R.hoverGone.visible, opacity: R.hoverGone.opacity });

    // programmatic centering hides bar
    await evalJs(wheelScroll + '(120)');
    await sleep(330);
    R.beforeCenter = await evalJs(READ_BAR);
    await evalJs(`document.querySelector('#panelTabs [data-ptab="related"]').click()`);
    await sleep(260);
    await evalJs(`document.querySelector('#panelTabs [data-ptab="lyrics"]').click()`);
    // The hide is a --motion-slow opacity fade; let it finish before reading.
    await sleep(480);
    R.afterCenter = await waitBar((v) => !v.visible && v.opacity === '0', 3200);
    R.centerInfo = await evalJs(`(() => {
      const body = document.querySelector('#panelBody');
      const active = body.querySelector('.lyric-line.active');
      const br = body.getBoundingClientRect();
      const ar = active?.getBoundingClientRect();
      return { activeIndex: active ? Number(active.dataset.index) : -1, centerOffset: ar ? Math.round((ar.top + ar.bottom) / 2 - (br.top + br.bottom) / 2) : null };
    })()`);
    chk('auto lyric centering hides the overlay scrollbar',
      R.beforeCenter.visible === true && R.afterCenter.visible === false && R.afterCenter.opacity === '0' &&
      R.centerInfo.activeIndex === 7 && Math.abs(R.centerInfo.centerOffset) <= 90,
      { before: R.beforeCenter.visible, after: R.afterCenter, center: R.centerInfo });

    // thumb drag
    await evalJs(wheelScroll + '(90)');
    await sleep(350);
    R.dragBefore = await waitBar((v) => v.visible && v.opacity === '1', 1200);
    R.dragMid = await evalJs(`(async () => {
      const bar = document.querySelector('[data-panel-scrollbar]');
      const thumb = bar.firstElementChild;
      const body = document.querySelector('#panelBody');
      const tr = thumb.getBoundingClientRect();
      const startY = tr.top + tr.height / 2;
      thumb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 41, clientY: startY, clientX: tr.left + tr.width / 2 }));
      await new Promise((r) => setTimeout(r, 60));
      const before = body.scrollTop;
      const down = { dragging: bar.classList.contains('dragging'), visible: bar.classList.contains('visible'), scrollTop: Math.round(before) };
      thumb.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, pointerId: 41, clientY: startY + 55, clientX: tr.left + tr.width / 2 }));
      await new Promise((r) => setTimeout(r, 80));
      const mid = { dragging: bar.classList.contains('dragging'), scrollTop: Math.round(body.scrollTop), moved: Math.round(body.scrollTop - before), transform: thumb.style.transform };
      thumb.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 41, clientY: startY + 55, clientX: tr.left + tr.width / 2 }));
      await new Promise((r) => setTimeout(r, 350));
      const up = { dragging: bar.classList.contains('dragging'), visible: bar.classList.contains('visible'), scrollTop: Math.round(body.scrollTop) };
      return { down, mid, up };
    })()`);
    R.dragShot = await evalJs(READ_BAR);
    await shot('sidebar-drag-' + tag + '.png');
    await sleep(2350);
    R.dragHidden = await evalJs(READ_BAR);
    chk('thumb drag scrolls immediately (instant) and hides after drag idle',
      R.dragMid.down.dragging && R.dragMid.mid.moved > 20 &&
      R.dragMid.mid.dragging && R.dragMid.up.dragging === false &&
      R.dragMid.up.scrollTop > R.dragMid.down.scrollTop &&
      R.dragMid.up.visible === true &&
      R.dragHidden.visible === false && R.dragHidden.opacity === '0',
      R.dragMid);

    // ---------- Footer variants ----------
    R.footerVariants = await evalJs(`(async () => {
      const s = await import('/js/state.js');
      const state = s.state;
      const $ = (q) => document.querySelector(q);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const read = () => ({
        footer: Boolean($('#panelBody .lyrics-source-footer')),
        footerText: $('#panelBody .lyrics-source-footer')?.textContent.trim() || '',
        plain: Boolean($('#panelBody .lyrics-scroll.plain')),
        plainLines: document.querySelectorAll('#panelBody .lyrics-scroll.plain p').length,
        lines: document.querySelectorAll('#panelBody .lyric-line').length,
        empty: Boolean($('#panelBody .lyrics-empty')),
        loading: Boolean($('#panelBody .lyrics-loading')),
        tabBarText: $('#panelTabs').textContent.replace(/\\s+/g, ' ').trim(),
        tabBarFooter: Boolean($('#panelTabs .lyrics-source-footer')),
      });
      const out = {};
      state.player.lyrics = { found: true, source: 'LRCLIB', plain: 'Plain line one\\nPlain line two' };
      s.emit('panel:update');
      await wait(300);
      out.plain = read();
      state.player.lyrics = { found: true, source: 'YouTube Music', instrumental: true, synced: [{ time: 0, text: '' }, { time: 5, text: 'â™ª' }] };
      s.emit('panel:update');
      await wait(280);
      out.instrumental = read();
      state.player.lyrics = { found: false, source: '', plain: '', synced: [] };
      s.emit('panel:update');
      await wait(280);
      out.empty = read();
      state.player.lyricsLoading = true;
      s.emit('panel:update');
      await wait(280);
      out.loading = read();
      state.player.lyricsLoading = false;
      state.player.lyrics = window.__p5.lyrics;
      state.player.time = 42;
      s.emit('panel:update');
      await wait(420);
      state.player.lyrics = window.__p5.lyrics;
      s.emit('player:time', { time: 42, duration: 240, buffered: 96 });
      await wait(180);
      out.restored = read();
      return out;
    })()`);
    {
      const fv = R.footerVariants;
      chk('lyrics footer: only synced source shows it; plain/instrumental/empty/loading omit it',
        fv.plain.footer === false && fv.plain.plain && fv.plain.plainLines === 2 &&
        fv.instrumental.footer === false && fv.instrumental.lines === 2 &&
        fv.empty.footer === false && fv.empty.empty &&
        fv.loading.footer === false && fv.loading.loading &&
        fv.restored.footer === true && fv.restored.footerText === 'Lyrics via LRCLIB' &&
        Object.values(fv).every((v) => !v.tabBarFooter && v.tabBarText === 'Lyrics Queue Related'),
        fv);
    }

    // ---------- Bar seeking + buffered ----------
    await evalJs(`(async () => { const s = await import('/js/state.js'); s.state.player.time = 42; s.emit('player:time', { time: 42, duration: 240, buffered: 96 }); })()`);
    await sleep(180);
    R.seekBefore = await evalJs(seekState);
    await evalJs(`(() => {
      const k = document.querySelector('#pbSeek');
      k.value = '250';
      k.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(120);
    R.seekDuring = await evalJs(seekState);
    await evalJs(`document.querySelector('#pbSeek').dispatchEvent(new Event('change', { bubbles: true }))`);
    await sleep(180);
    R.seekAfter = await evalJs(seekState);
    await evalJs(`(async () => { const s = await import('/js/state.js'); s.state.player.buffered = 96; s.emit('player:time', { time: s.state.player.time, duration: 240, buffered: 96 }); })()`);
    await sleep(160);
    R.seekRestored = await evalJs(seekState);
    chk('seek drag updates label/--seek live and commits on change with buffered overlay',
      R.seekBefore.seekVar === '17.5%' && R.seekBefore.bufferedVar === '40%' &&
      R.seekDuring.seekVar === '25%' && R.seekDuring.current === '1:00' && R.seekDuring.playerTime === 42 &&
      Math.abs(R.seekAfter.playerTime - 60) < 0.6 && R.seekAfter.current === '1:00' &&
      R.seekRestored.value === '250' && R.seekRestored.seekVar === '25%' &&
      R.seekRestored.bufferedVar === '40%' && R.seekRestored.current === '1:00' && R.seekRestored.duration === '4:00',
      { before: R.seekBefore, during: R.seekDuring, after: R.seekAfter, restored: R.seekRestored });

    // ---------- Full Player consistency ----------
    await evalJs(`document.querySelector('#pbExpand').click()`);
    await sleep(950);
    R.full = await evalJs(FULL_STATE);
    await shot('full-consistency-' + tag + '.png');
    chk('Full Player reuses the same tab pill styling as the sidebar',
      R.full.fullOpen &&
      R.full.tabBar.text.replace(/\\s+/g, '').startsWith('LyricsQueueRelated') &&
      R.full.tabBar.bg === base.panelTabs.bg &&
      R.full.tabBar.borderColor === base.panelTabs.borderColor &&
      R.full.tabBar.borderWidth === base.panelTabs.borderWidth &&
      R.full.tabBar.radius === base.panelTabs.radius &&
      R.full.tabBar.padding === base.panelTabs.padding &&
      R.full.tabBar.backdrop === base.panelTabs.backdrop &&
      R.full.tabBar.shadow === base.panelTabs.shadow &&
      R.full.tabBar.gap === base.panelTabs.gap &&
      R.full.tabs[0].bg === base.panelTabs.items[0].bg &&
      R.full.tabs[0].color === base.panelTabs.items[0].color &&
      R.full.tabs[1].color === base.panelTabs.items[1].color &&
      R.full.tabs[0].fontSize === base.panelTabs.items[0].fontSize &&
      R.full.tabs[0].fontWeight === base.panelTabs.items[0].fontWeight &&
      R.full.tabs[0].height === base.panelTabs.items[0].height &&
      R.full.tabs[0].radius === base.panelTabs.items[0].radius,
      { panel: base.panelTabs, full: R.full.tabBar, fullTabs: R.full.tabs, panelItems: base.panelTabs.items });
    chk('Full Player action row keeps Like/Download/Add to playlist/Sleep/Volume, 38px quiet buttons and 7px gaps; full seek mirrors bar vars',
      R.full.actions.order.join('|') === 'like-current|download-current|add-to-playlist-current|full-sleep|full-volume-toggle' &&
      R.full.actions.gaps.every((g) => g === 7) &&
      R.full.actions.separators === 0 &&
      R.full.actions.list.every((a) => a.color === R.full.actions.list[0].color && a.w === 38 && a.h === 38) &&
      R.full.actions.list[0].title === 'Like' &&
      R.full.actions.list[1].title === 'Download' &&
      R.full.actions.list[2].title === 'Add to playlist' &&
      R.full.actions.list[3].title === 'Sleep timer' &&
      R.full.actions.list[4].title === 'Volume' &&
      R.full.seek.seekVar === '25%' && R.full.seek.bufferedVar === '40%' &&
      R.full.overflow.docSW <= R.full.overflow.docCW + 1,
      { actions: R.full.actions, seek: R.full.seek });

    // Full Player Add-to-playlist opens the shared picker; no bar/panel copies exist
    await evalJs(`document.querySelector('#fullPlayer [data-action="add-to-playlist-current"]').click()`);
    await sleep(320);
    R.picker = await evalJs(`(() => {
      const modal = document.querySelector('#modalRoot.open');
      return {
        open: Boolean(modal),
        heading: modal?.querySelector('h2')?.textContent.trim() || '',
        track: modal?.querySelector('.modal-text')?.textContent.trim() || '',
        current: document.querySelector('#pbTitle .title-text')?.textContent.trim() || '',
        barCopies: document.querySelectorAll('#player [data-action="add-to-playlist-current"], #nowPanel [data-action="add-to-playlist-current"]').length,
      };
    })()`);
    await shot('full-picker-' + tag + '.png');
    await evalJs(`document.querySelector('#modalRoot [data-modal="cancel"]')?.click()`);
    await sleep(280);
    chk('Full Player Add to playlist opens the shared picker and no bar/panel copy exists',
      R.picker.open && R.picker.heading === 'Add to playlist' &&
      R.picker.track.length > 0 && R.picker.track === R.picker.current &&
      R.picker.barCopies === 0 &&
      await evalJs(`document.querySelector('#fullPlayer') && !document.querySelector('#fullPlayer').classList.contains('hidden')`),
      R.picker);

    // Full player volume popover + inline bar slider sync
    await evalJs(`document.querySelector('#fullPlayer [data-action="full-volume-toggle"]').click()`);
    await sleep(340);
    R.fullVolumeOpen = await evalJs(VOL_STATE);
    chk('Full Player volume opens in place inside viewport', R.fullVolumeOpen.full?.open && R.fullVolumeOpen.full.aria === 'true' && R.fullVolumeOpen.full.sliderWidth >= 80 && R.fullVolumeOpen.full.insideViewport, R.fullVolumeOpen.full);
    await evalJs(`(() => { const v = document.querySelector('#fullVolume'); v.value = '0.25'; v.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(180);
    R.fullVolumeSync = await evalJs(SYNC_STATE);
    await evalJs(`document.querySelector('#fullVolume').dispatchEvent(new Event('change', { bubbles: true }))`);
    await sleep(160);
    chk('Full Player volume drives master gain and stays in sync with the inline bar slider',
      R.fullVolumeSync.stateVolume === 0.25 && R.fullVolumeSync.getVolume === 0.25 &&
      R.fullVolumeSync.bar.value === '0.25' && R.fullVolumeSync.bar.vol === '25%' &&
      R.fullVolumeSync.full.value === '0.25' && R.fullVolumeSync.full.vol === '25%',
      R.fullVolumeSync);
    await evalJs(`(() => { const v = document.querySelector('#pbMute'); v.click(); })()`);
    await sleep(220);
    R.fullMuted = await evalJs(SYNC_STATE);
    R.fullMutedUi = await evalJs(VOL_STATE);
    chk('bar mute while Full Player is open syncs both volume icons and slider values',
      R.fullMuted.muted === true &&
      R.fullMuted.bar.icon === 'muted:18' && R.fullMutedUi.bar.ariaPressed === 'true' &&
      R.fullMutedUi.full.icon === 'muted' && R.fullMutedUi.full.sliderValue === '0' &&
      R.fullMutedUi.bar.sliderValue === '0',
      { state: R.fullMuted, ui: R.fullMutedUi });
    await evalJs(`document.querySelector('#pbMute').click()`);
    await sleep(220);
    R.fullUnmuted = await evalJs(SYNC_STATE);
    R.fullUnmutedUi = await evalJs(VOL_STATE);
    chk('bar unmute restores both volume icons and slider values at the saved volume',
      R.fullUnmuted.muted === false &&
      R.fullUnmuted.bar.icon === 'on:18' && R.fullUnmutedUi.bar.ariaPressed === 'false' &&
      R.fullUnmutedUi.full.icon === 'on' && R.fullUnmutedUi.full.sliderValue === '0.25' &&
      R.fullUnmutedUi.bar.sliderValue === '0.25' &&
      R.fullUnmutedUi.bar.sliderVar === '25%' && R.fullUnmutedUi.full.sliderVar === '25%',
      { state: R.fullUnmuted, ui: R.fullUnmutedUi });
    await evalJs(`document.querySelector('#fullPlayer [data-action="full-volume-toggle"]').click()`);
    await sleep(240);
    R.fullVolReopen = await evalJs(VOL_STATE);
    await evalJs(`document.querySelector('#fullPlayer [data-action="full-volume-toggle"]').click()`);
    await sleep(240);
    R.fullVolClosed = await evalJs(VOL_STATE);
    chk('Full Player volume toggle opens and closes the inline slider and keeps bar/Full Player in sync',
      R.fullVolReopen.full?.open === true && R.fullVolReopen.full.aria === 'true' &&
      R.fullVolClosed.full?.open === false && R.fullVolClosed.full.aria === 'false' &&
      R.fullVolClosed.bar.sliderValue === '0.25' && R.fullVolClosed.bar.sliderVar === '25%',
      { reopened: R.fullVolReopen.full, closed: R.fullVolClosed.full, bar: R.fullVolClosed.bar });
    await evalJs(`document.querySelector('#fullPlayer [data-action="close-full"]').click()`);
    await sleep(520);
    R.barAfterFull = await evalJs(VOL_STATE);
    R.barAfterFullSync = await evalJs(SYNC_STATE);
    chk('closing Full Player leaves the always-visible inline bar volume in sync and focusable',
      R.barAfterFull.full?.open === false &&
      (await evalJs(`document.querySelector('#fullPlayer').classList.contains('hidden')`)) &&
      R.barAfterFull.bar.visible &&
      R.barAfterFull.bar.sliderTabIndex === 0 &&
      R.barAfterFull.bar.sliderValue === '0.25' &&
      R.barAfterFull.bar.sliderVar === '25%' &&
      R.barAfterFullSync.stateVolume === 0.25 &&
      R.barAfterFullSync.muted === false,
      { ui: R.barAfterFull.bar, state: R.barAfterFullSync });
    R.finalOverflow = await evalJs(`(() => ({
      docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth,
      bodySW: document.body.scrollWidth, bodyCW: document.body.clientWidth,
      playerSW: document.querySelector('#player').scrollWidth, playerCW: document.querySelector('#player').clientWidth,
      panelSW: document.querySelector('#nowPanel').scrollWidth, panelCW: document.querySelector('#nowPanel').clientWidth,
    }))()`);
    chk('no horizontal overflow after all interactions',
      R.finalOverflow.docSW <= R.finalOverflow.docCW + 1 &&
      R.finalOverflow.bodySW <= R.finalOverflow.bodyCW + 1 &&
      R.finalOverflow.playerSW <= R.finalOverflow.playerCW + 1 &&
      R.finalOverflow.panelSW <= R.finalOverflow.panelCW + 1,
      R.finalOverflow);
    R.consoleErrors = c.consoleErrors.splice(0);
    await c.send('Emulation.clearDeviceMetricsOverride');
  }
  fs.writeFileSync(path.join(OUT, 'phase5.json'), JSON.stringify(out, null, 2));
  const summary = {};
  for (const tag of Object.keys(out)) {
    const r = out[tag];
    summary[tag] = {
      passed: r.checks.filter((x) => x.ok).length,
      total: r.checks.length,
      failures: r.failures,
      consoleErrors: r.consoleErrors,
    };
  }
  console.log(JSON.stringify(summary, null, 2));
  c.close();
}
main().catch((e) => { console.error(e); process.exit(1); });

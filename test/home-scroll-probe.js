'use strict';

// CDP probe for native Home scrolling and compositor-friendly card hover.
// Requires the dev app started with --remote-debugging-port=9222 and a
// throwaway profile. Run from desktop-app/: node test/home-scroll-probe.js
// Optional: PROBE_W / PROBE_H pin the viewport (1440x900 or 1100x720).
const WebSocket = require('ws');

const PORT = Number(process.env.JB_CDP_PORT || 9222);
const W = Number(process.env.PROBE_W || 1440);
const H = Number(process.env.PROBE_H || 900);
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

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

const READY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await import('/js/state.js');
  const state = s.state;
  const started = Date.now();
  while (Date.now() - started < 25000 && !state.ready) await sleep(200);
  if (state.route.name !== 'home') {
    const app = await import('/js/app.js');
    if (app.navigate) app.navigate('home');
  }
  const homeStarted = Date.now();
  while (Date.now() - homeStarted < 25000) {
    if (state.route.name === 'home' && !state.homeLoading && (state.home || state.homeError)) break;
    await sleep(200);
  }
  await sleep(900);
  const view = document.querySelector('#view');
  const page = view?.querySelector('.home-page');
  return {
    route: state.route.name,
    homeError: state.homeError || null,
    hasHome: Boolean(state.home),
    shelves: page ? page.querySelectorAll('.shelf-row').length : 0,
    quickCards: page ? page.querySelectorAll('.quick-card').length : 0,
    cards: page ? page.querySelectorAll('.card').length : 0,
    scrollTop: view ? Math.round(view.scrollTop) : -1,
    scrollHeight: view ? view.scrollHeight : 0,
    view: view ? (() => { const r = view.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
    inner: { w: innerWidth, h: innerHeight },
  };
})()
`;

const STYLE_AUDIT = String.raw`
(() => {
  const view = document.querySelector('#view');
  const page = document.querySelector('.home-page');
  const quick = page.querySelector('.quick-row');
  const quickCard = page.querySelector('.quick-card');
  const shelf = page.querySelector('.shelf-row');
  const card = shelf?.querySelector('.card');
  const cardArt = card?.querySelector('.card-art');
  const speedCard = page.querySelector('.speed-card');
  const cardOpen = page.querySelector('.card-open');
  const sections = [...page.querySelectorAll(':scope > .section')];
  const cs = (el, pseudo) => (el ? getComputedStyle(el, pseudo || null) : null);
  const imgs = [...page.querySelectorAll('img.art')];
  const layer = (el) => {
    const c = cs(el, '::before');
    return c
      ? {
          content: c.content,
          boxShadow: c.boxShadow,
          opacity: c.opacity,
          transitionProperty: c.transitionProperty,
          transitionDuration: c.transitionDuration,
          position: c.position,
          zIndex: c.zIndex,
        }
      : null;
  };
  const parentWillChange = [...page.querySelectorAll('*')].filter((el) => cs(el).willChange !== 'auto');
  return {
    view: {
      scrollBehavior: cs(view).scrollBehavior,
      overscrollBehavior: cs(view).overscrollBehavior,
      overflowY: cs(view).overflowY,
      overflowX: cs(view).overflowX,
    },
    quickRow: {
      scrollSnapType: cs(quick).scrollSnapType,
      scrollBehavior: cs(quick).scrollBehavior,
      overflowX: cs(quick).overflowX,
      overflowY: cs(quick).overflowY,
      overscrollBehavior: cs(quick).overscrollBehavior,
    },
    shelfRow: {
      scrollSnapType: cs(shelf).scrollSnapType,
      scrollBehavior: cs(shelf).scrollBehavior,
      overflowX: cs(shelf).overflowX,
      overflowY: cs(shelf).overflowY,
    },
    quickCard: {
      snapAlign: cs(quickCard).scrollSnapAlign,
      transitionProperty: cs(quickCard).transitionProperty,
      transitionDuration: cs(quickCard).transitionDuration,
      transitionTimingFunction: cs(quickCard).transitionTimingFunction,
      boxShadow: cs(quickCard).boxShadow,
      cardLayer: layer(quickCard),
    },
    card: {
      transitionProperty: cs(card).transitionProperty,
      transitionDuration: cs(card).transitionDuration,
      isolation: cs(card).isolation,
      position: cs(card).position,
      layer: layer(card),
    },
    cardArt: {
      transitionProperty: cs(cardArt).transitionProperty,
      transitionDuration: cs(cardArt).transitionDuration,
      boxShadow: cs(cardArt).boxShadow,
    },
    speedCard: {
      transitionProperty: cs(speedCard).transitionProperty,
      transitionDuration: cs(speedCard).transitionDuration,
      layer: layer(speedCard),
    },
    cardOpen: cardOpen
      ? {
          backdropFilter: cs(cardOpen).backdropFilter,
          background: cs(cardOpen).backgroundColor,
        }
      : null,
    sections: sections.map((el) => ({
      title: el.querySelector('h2')?.textContent || '',
      contentVisibility: cs(el).contentVisibility,
      containIntrinsicSize: cs(el).containIntrinsicSize,
    })),
    images: {
      total: imgs.length,
      lazy: imgs.filter((img) => img.loading === 'lazy').length,
      async: imgs.filter((img) => img.decoding === 'async').length,
      maxresInSrc: imgs.filter((img) => /maxresdefault|=s1600|=w1280/.test(img.getAttribute('src') || '')).length,
    },
    parentWillChange: parentWillChange.map((el) => el.className || el.tagName),
  };
})()
`;

const START_REC = (targetSel) => String.raw`
(() => {
  const el = document.querySelector(${JSON.stringify(targetSel)});
  const rec = { t0: performance.now(), frames: [], samples: [], running: true, el };
  window.__homeScrollBench = rec;
  const frame = (t) => {
    if (!rec.running) return;
    rec.frames.push(t);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  rec.timer = setInterval(() => {
    rec.samples.push({
      t: Math.round(performance.now() - rec.t0),
      top: Math.round(rec.el.scrollTop),
      left: Math.round(rec.el.scrollLeft),
    });
  }, 50);
  return true;
})()
`;

const STOP_REC = String.raw`
(() => {
  const rec = window.__homeScrollBench;
  rec.running = false;
  clearInterval(rec.timer);
  const frames = rec.frames.map((t, i) => (i ? t - rec.frames[i - 1] : 0)).slice(1);
  const sorted = [...frames].sort((a, b) => a - b);
  const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
  return {
    frames: frames.length,
    avg: +(frames.reduce((a, b) => a + b, 0) / Math.max(1, frames.length)).toFixed(1),
    p50: Math.round(pct(0.5) * 10) / 10,
    p95: Math.round(pct(0.95) * 10) / 10,
    max: Math.round(Math.max(0, ...frames)),
    over20: frames.filter((f) => f > 20).length,
    over32: frames.filter((f) => f > 32).length,
    over50: frames.filter((f) => f > 50).length,
    samples: rec.samples,
    finalTop: Math.round(rec.el.scrollTop),
    finalLeft: Math.round(rec.el.scrollLeft),
  };
})()
`;

async function wheelRun(client, opts) {
  const {
    targetSel,
    viewScroll,
    x,
    y,
    deltaX = 0,
    deltaY = 0,
    ticks = 16,
    interval = 16,
    tail = 900,
  } = opts;
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 40, y: H - 120, button: 'none', pointerType: 'mouse' });
  await evaluate(
    client,
    `(() => {
      const view = document.querySelector('#view');
      view.scrollTo({ top: ${viewScroll}, behavior: 'instant' });
      document.querySelector(${JSON.stringify(targetSel)}).scrollTo({ left: 0, top: 0, behavior: 'instant' });
    })()`
  );
  await sleep(250);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse' });
  await sleep(350);
  await evaluate(client, START_REC(targetSel));
  for (let i = 0; i < ticks; i += 1) {
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
      button: 'none',
      pointerType: 'mouse',
    });
    await sleep(interval);
  }
  await sleep(tail);
  return evaluate(client, STOP_REC);
}

const positiveDistinct = (samples, key) => {
  const values = new Set(
    samples.map((s) => s[key]).filter((v) => v > 20)
  );
  return values.size;
};

(async () => {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : ' :: ' + JSON.stringify(detail)}`);
  };
  try {
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    await client.send('Page.bringToFront').catch(() => {});
    await client.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await client.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await sleep(4200);
    const ready = await evaluate(client, READY);
    console.log('READY', JSON.stringify(ready));
    if (!ready.hasHome || ready.homeError || !ready.shelves || !ready.quickCards) {
      throw new Error('Home did not render with shelves and quick cards: ' + JSON.stringify(ready));
    }
    const initialScrollHeight = ready.scrollHeight;

    // ---- CSS / structure contract ----
    const audit = await evaluate(client, STYLE_AUDIT);
    console.log('AUDIT', JSON.stringify(audit, null, 2));

    check('view keeps programmatic smooth + contained overscroll', audit.view.scrollBehavior === 'smooth' && audit.view.overscrollBehavior === 'contain', audit.view);
    check('quick row is native (no smooth, no snap, vertical clipped)', audit.quickRow.scrollBehavior !== 'smooth' && audit.quickRow.scrollSnapType === 'none' && audit.quickRow.overflowY === 'hidden' && audit.quickRow.overscrollBehavior === 'auto', audit.quickRow);
    check('shelf rows are native (no smooth, no snap, vertical clipped)', audit.shelfRow.scrollBehavior !== 'smooth' && audit.shelfRow.scrollSnapType === 'none' && audit.shelfRow.overflowY === 'hidden', audit.shelfRow);
    check('quick card alignment has no scroll-snap-align', audit.quickCard.snapAlign === 'none', audit.quickCard.snapAlign);
    check('quick card hover never transitions box-shadow', !/box-shadow|filter|backdrop/.test(audit.quickCard.transitionProperty) && /transform/.test(audit.quickCard.transitionProperty), audit.quickCard.transitionProperty);
    check('card lift transitions transform only (no box-shadow)', /transform/.test(audit.card.transitionProperty) && !/box-shadow|filter/.test(audit.card.transitionProperty), audit.card.transitionProperty);
    check('card art shadow is static (no transition)', audit.cardArt.transitionDuration === '0s' && !/box-shadow/.test(audit.cardArt.transitionProperty) && audit.cardArt.boxShadow.includes('0.25'), audit.cardArt);
    check('card hover shadow is an opacity-faded pseudo layer', audit.card.layer && audit.card.layer.boxShadow.includes('0.42') && /opacity/.test(audit.card.layer.transitionProperty) && audit.card.layer.transitionDuration.includes('0.26s') && audit.card.isolation === 'isolate', audit.card);
    check('speed card hover shadow is an opacity-faded pseudo layer', audit.speedCard.layer && audit.speedCard.layer.boxShadow.includes('0.32') && /opacity/.test(audit.speedCard.layer.transitionProperty) && !/box-shadow/.test(audit.speedCard.transitionProperty) && /transform/.test(audit.speedCard.transitionProperty), { transition: audit.speedCard.transitionProperty, layer: audit.speedCard.layer });
    check('card-open does not use backdrop-filter', !audit.cardOpen || audit.cardOpen.backdropFilter === 'none', audit.cardOpen);
    check('home sections use content-visibility auto with intrinsic height', audit.sections.length >= 3 && audit.sections.every((s) => s.contentVisibility === 'auto' && /^auto \d+px$/.test(s.containIntrinsicSize)), audit.sections);
    check('home images are lazy and async', audit.images.total > 0 && audit.images.lazy === audit.images.total && audit.images.async === audit.images.total, audit.images);
    check('no permanent will-change on home cards', audit.parentWillChange.length === 0, audit.parentWillChange);

    // ---- Real hover states ----
    const quickRect = await evaluate(client, `(() => { const r = document.querySelector('.quick-card').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
    const quickPoint = { x: quickRect.x + Math.round(quickRect.w / 2), y: quickRect.y + Math.round(quickRect.h / 2) };
    await evaluate(client, `document.querySelector('#view').scrollTo({ top: 0, behavior: 'instant' })`);
    await sleep(250);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: quickPoint.x, y: quickPoint.y, button: 'none', pointerType: 'mouse' });
    await sleep(420);
    const quickHover = await evaluate(
      client,
      `(() => {
        const el = document.elementFromPoint(${quickPoint.x}, ${quickPoint.y})?.closest('.quick-card');
        if (!el) return { hovered: false };
        const c = getComputedStyle(el);
        return {
          hovered: el.matches(':hover'),
          transform: c.transform,
          transitionProperty: c.transitionProperty,
          boxShadow: c.boxShadow,
          imgTransform: getComputedStyle(el.querySelector('img')).transform,
        };
      })()`
    );
    check('quick card hover lifts/scales without animating box-shadow', quickHover.hovered && quickHover.transform === 'matrix(1, 0, 0, 1, 0, -4)' && quickHover.imgTransform === 'matrix(1.06, 0, 0, 1.06, 0, 0)' && !/box-shadow/.test(quickHover.transitionProperty) && quickHover.boxShadow.includes('0.35'), quickHover);

    // Put the first regular shelf card under the cursor.
    const shelfLayout = await evaluate(
      client,
      `(() => {
        const v = document.querySelector('#view');
        const shelf = document.querySelector('.shelf-row');
        const top = shelf.getBoundingClientRect().top + v.scrollTop - 150;
        v.scrollTo({ top: Math.max(0, Math.round(top)), behavior: 'instant' });
        const card = shelf.querySelector('.card');
        const art = card.querySelector('.card-art');
        const sr = shelf.getBoundingClientRect();
        const ar = art.getBoundingClientRect();
        return {
          viewTop: Math.round(v.scrollTop),
          shelf: { x: Math.round(sr.x), y: Math.round(sr.y), w: Math.round(sr.width), h: Math.round(sr.height) },
          art: { x: Math.round(ar.x), y: Math.round(ar.y), w: Math.round(ar.width), h: Math.round(ar.height) },
        };
      })()`
    );
    await sleep(350);
    const cardPoint = { x: shelfLayout.art.x + Math.round(shelfLayout.art.w / 2), y: shelfLayout.art.y + Math.round(shelfLayout.art.h / 2) };
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cardPoint.x, y: cardPoint.y, button: 'none', pointerType: 'mouse' });
    await sleep(420);
    const cardHover = await evaluate(
      client,
      `(() => {
        const card = document.querySelector('.shelf-row .card');
        const art = card.querySelector('.card-art');
        const img = art.querySelector('img');
        const layer = getComputedStyle(card, '::before');
        return {
          hovered: card.matches(':hover'),
          transform: getComputedStyle(card).transform,
          imgTransform: img ? getComputedStyle(img).transform : 'none',
          artShadow: getComputedStyle(art).boxShadow,
          artShadowTransition: getComputedStyle(art).transitionDuration,
          layerOpacity: layer.opacity,
          layerShadow: layer.boxShadow,
          layerTransitionProperty: layer.transitionProperty,
          layerTransitionDuration: layer.transitionDuration,
        };
      })()`
    );
    check(
      'regular card hover lifts/scales and fades its shadow layer',
      cardHover.hovered &&
        cardHover.transform === 'matrix(1, 0, 0, 1, 0, -4)' &&
        cardHover.imgTransform === 'matrix(1.06, 0, 0, 1.06, 0, 0)' &&
        cardHover.layerOpacity === '1' &&
        cardHover.layerShadow.includes('0.42') &&
        /opacity/.test(cardHover.layerTransitionProperty) &&
        cardHover.layerTransitionDuration.includes('0.26s') &&
        cardHover.artShadowTransition === '0s',
      cardHover
    );

    // ---- Horizontal wheel on Quick picks (was trapped by mandatory snap) ----
    await evaluate(client, `document.querySelector('#view').scrollTo({ top: 0, behavior: 'instant' })`);
    await sleep(250);
    const quickBench = await wheelRun(client, {
      targetSel: '.quick-row',
      viewScroll: 0,
      x: quickPoint.x,
      y: quickPoint.y,
      deltaX: 120,
      deltaY: 0,
      ticks: 16,
      tail: 800,
    });
    console.log('quick horizontal', JSON.stringify({ ...quickBench, samples: quickBench.samples.map((s) => s.left) }));
    check('quick row scrolls natively with horizontal wheel (no snap-back)', quickBench.finalLeft >= 500 && positiveDistinct(quickBench.samples, 'left') >= 3, { finalLeft: quickBench.finalLeft, distinct: positiveDistinct(quickBench.samples, 'left') });

    // ---- Horizontal wheel on a shelf row ----
    await sleep(300);
    const shelfBench = await wheelRun(client, {
      targetSel: '.shelf-row',
      viewScroll: shelfLayout.viewTop,
      x: shelfLayout.shelf.x + Math.round(shelfLayout.shelf.w / 2),
      y: shelfLayout.shelf.y + 90,
      deltaX: 120,
      deltaY: 0,
      ticks: 16,
      tail: 800,
    });
    console.log('shelf horizontal', JSON.stringify({ ...shelfBench, samples: shelfBench.samples.map((s) => s.left) }));
    check('shelf row scrolls natively with horizontal wheel', shelfBench.finalLeft >= 500 && positiveDistinct(shelfBench.samples, 'left') >= 3, { finalLeft: shelfBench.finalLeft, distinct: positiveDistinct(shelfBench.samples, 'left') });

    // ---- Vertical wheel through Home while cards hover under the cursor ----
    const verticalBench = await wheelRun(client, {
      targetSel: '#view',
      viewScroll: 0,
      x: quickPoint.x,
      y: quickPoint.y,
      deltaX: 0,
      deltaY: 120,
      ticks: 20,
      tail: 900,
    });
    console.log('vertical', JSON.stringify({ ...verticalBench, samples: verticalBench.samples.map((s) => s.top) }));
    check('vertical view scrolls natively with wheel', verticalBench.finalTop >= 800 && positiveDistinct(verticalBench.samples, 'top') >= 3, { finalTop: verticalBench.finalTop, distinct: positiveDistinct(verticalBench.samples, 'top') });

    // ---- Vertical wheel over a horizontal shelf chains to #view ----
    const chainBefore = await evaluate(
      client,
      `(() => {
        const v = document.querySelector('#view');
        const s = document.querySelector('.shelf-row');
        const top = Math.round(s.getBoundingClientRect().top + v.scrollTop - 200);
        v.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
        s.scrollTo({ left: 0, behavior: 'instant' });
        const r = s.getBoundingClientRect();
        return { top: Math.round(v.scrollTop), shelfLeft: Math.round(s.scrollLeft), shelfScrollTop: Math.round(s.scrollTop), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 90) };
      })()`
    );
    await sleep(300);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: chainBefore.x, y: chainBefore.y, button: 'none', pointerType: 'mouse' });
    for (let i = 0; i < 4; i += 1) {
      await client.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: chainBefore.x, y: chainBefore.y, deltaX: 0, deltaY: 120, button: 'none', pointerType: 'mouse' });
      await sleep(25);
    }
    await sleep(600);
    const chainAfter = await evaluate(
      client,
      `(() => { const v = document.querySelector('#view'); const s = document.querySelector('.shelf-row'); return { top: Math.round(v.scrollTop), shelfLeft: Math.round(s.scrollLeft), shelfScrollTop: Math.round(s.scrollTop) }; })()`
    );
    check(
      'vertical wheel over shelf chains to the page scroller',
      chainAfter.top > chainBefore.top + 150 && chainAfter.shelfLeft === 0 && chainAfter.shelfScrollTop === 0,
      { before: chainBefore, after: chainAfter }
    );

    // Frame pacing while wheel-scrolling with hover transitions running.
    for (const [name, bench] of [
      ['quick horizontal', quickBench],
      ['shelf horizontal', shelfBench],
      ['vertical', verticalBench],
    ]) {
      check(
        `${name} wheel keeps frame pacing smooth`,
        bench.frames > 20 && bench.avg <= 20 && bench.p95 <= 40 && bench.over50 <= 1,
        { frames: bench.frames, avg: bench.avg, p95: bench.p95, max: bench.max, over20: bench.over20, over32: bench.over32, over50: bench.over50 }
      );
    }

    // ---- Off-screen shelves render cleanly and the scrollbar stays stable ----
    const heights = [];
    for (const frac of [0.25, 0.5, 0.75, 1]) {
      await evaluate(client, `(() => { const v = document.querySelector('#view'); v.scrollTo({ top: Math.round((v.scrollHeight - v.clientHeight) * ${frac}), behavior: 'instant' }); })()`);
      await sleep(320);
      heights.push(await evaluate(client, `(() => { const v = document.querySelector('#view'); return { top: Math.round(v.scrollTop), scrollHeight: v.scrollHeight }; })()`));
    }
    console.log('scroll heights', JSON.stringify({ initialScrollHeight, heights }));
    const allHeights = [initialScrollHeight, ...heights.map((h) => h.scrollHeight)];
    const heightSpread = Math.max(...allHeights) - Math.min(...allHeights);
    check('scroll height stays within 12px as off-screen Home sections render', heightSpread <= 12, { initialScrollHeight, heights, spread: heightSpread });
    check('page scrolls to the bottom through every section', heights[heights.length - 1].top > 500 && heights[heights.length - 1].top >= heights[0].top, heights);

    const lastShelf = await evaluate(
      client,
      `(() => {
        const shelves = [...document.querySelectorAll('.shelf-row')];
        const s = shelves[shelves.length - 1];
        const c = s.querySelector('.card');
        const art = c.querySelector('.card-art');
        const r = art.getBoundingClientRect();
        return { shelves: shelves.length, cardW: Math.round(r.width), cardH: Math.round(r.height), cv: getComputedStyle(s.closest('.section')).contentVisibility };
      })()`
    );
    check('last shelf card has real geometry once scrolled into view', lastShelf.shelves >= 3 && lastShelf.cardW > 80 && lastShelf.cardH > 80 && lastShelf.cv === 'auto', lastShelf);

    check('no renderer console errors', client.errors.length === 0, client.errors);
    console.log(failures.length ? `HOME SCROLL PROBE FAILED (${failures.length})` : 'HOME SCROLL PROBE PASSED');
    if (failures.length) process.exitCode = 1;
  } finally {
    client.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

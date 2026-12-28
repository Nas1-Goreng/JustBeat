'use strict';

// Electron/CDP probe for the daily, history-driven Quick picks + Home splash UI:
//  - Personalized `/api/home` renders `quickKicker` labels ("You play this",
//    "More like ...") instead of the generic subtitle and the hint reads
//    "From your plays · refreshed daily".
//  - Unpersonalized `/api/home` keeps the generic subtitle and the hint reads
//    "Fresh daily from YouTube Music".
//  - A stale `quickPicksDay` (local calendar day changed) refetches `/api/home`
//    when returning to Home or when the window regains focus on Home.
//  - Plays/listening flushes (`stats:changed`) do NOT mark Home stale, so a
//    same-day revisit or focus makes no request and leaves the Home DOM alone.
//    No polling timer is involved.
//  - The Home hero has no "JUST BEAT"/"FOR WINDOWS" eyebrow or brand text above
//    the greeting. It keeps the greeting (`h1`) and a normal-flow muted splash
//    row: one Sparkles icon on the left and text from
//    `/data/splash-texts.json` on the right (current greeting bucket + allTime
//    + matching hourGated lines). No accent colour, rotation, bobbing, animation
//    or transition on the row or its children.
//  - The splash JSON loads with non-empty morning/afternoon/evening/lateNight
//    and allTime arrays; exact server greetings map to buckets ("Still up?" ->
//    lateNight, "Good morning" -> morning, "Good afternoon" -> afternoon,
//    "Good evening" -> evening); hour ranges match; hourGated matches only its
//    listed hours; allTime lines can be picked in every bucket; pickSplashLine
//    avoids the previous pick.
//  - A failed splash fetch falls back to the old static subtitle in viewHome()
//    without throwing or logging a console error.
//  - The visible pick stays stable across same-greeting renders and changes to
//    a non-repeating line when the greeting changes (Good morning -> Good
//    afternoon -> Good evening across the probe's three `/api/home` payloads).
//  - Layout checks at 1440x900 and 1100x720: no horizontal overflow, icon left
//    of text with an 8px gap and centred on the first text line, wrapping
//    allowed, row/icon/text muted with no motion, greeting/splash intact and
//    balanced hero top spacing.
// `/api/home` is answered in-process through CDP Fetch; no write reaches the
// server. Uses a throwaway profile and APPDATA outside the repo.
// Run from desktop-app/: node test/quick-picks-ui-probe.js

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const electron = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.JB_PROBE_PORT || 9376);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-quick-picks-ui-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function todayKey(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function makePick(stage, index, title, kicker, subtitle) {
  const id = `qp${stage}${String(index).padStart(8, '0')}`;
  return {
    id,
    title,
    artist: `Probe Artist ${index + 1}`,
    artists: [{ name: `Probe Artist ${index + 1}`, id: `UCprobe${index + 1}` }],
    album: { id: `MPREb_${index + 1}`, name: `Probe Album ${index + 1}` },
    duration: 180 + index,
    thumb: '',
    type: 'song',
    explicit: false,
    subtitle,
    ...(kicker ? { quickKicker: kicker } : {}),
  };
}

function homePayload(stage, day) {
  const personalized = stage !== 2;
  const picks = Array.from({ length: 10 }, (_, index) => {
    if (stage === 1) {
      const kicker = index === 0 ? 'You play this' : index === 1 ? 'More like Probe Band' : '';
      return makePick(stage, index, `Daily track ${index + 1}`, kicker, 'Song');
    }
    if (stage === 2) {
      return makePick(stage, index, `First track ${index + 1}`, '', 'Song');
    }
    return makePick(stage, index, `Second track ${index + 1}`, 'More like Probe Band', 'Song');
  });
  const greeting = stage === 1 ? 'Good morning' : stage === 2 ? 'Good afternoon' : stage === 3 ? 'Good evening' : 'Probe';
  return {
    greeting,
    quickPicks: picks,
    quickPicksDay: day,
    quickPicksPersonalized: personalized,
    shelves: [],
    jumpBack: [],
  };
}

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

let activeCdp = null;
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ pass: false, probe: 'quick-picks-ui', error: 'probe watchdog timed out' }));
  killTree();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
  } catch {
    // Best effort.
  }
  process.exit(1);
}, 180000);
watchdog.unref();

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
  const consoleErrors = [];
  const state = { homeStubbed: 0, day: todayKey() };
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools connection did not open')), 10000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
  });
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  ws.onclose = () => {
    for (const entry of pending.values()) entry.reject(new Error('DevTools connection closed'));
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Fetch.requestPaused') {
      const { requestId, request } = message.params;
      if (/\/api\/home(?:[?#]|$)/.test(request.url)) {
        state.homeStubbed += 1;
        const body = Buffer.from(JSON.stringify(homePayload(state.homeStubbed, state.day))).toString('base64');
        send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body,
        }).catch(() => {});
      } else {
        send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value || a.description || '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails?.text || 'exception');
    }
  };
  const evaluate = async (expression) => {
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
  };
  return { ws, ready, send, evaluate, consoleErrors, state };
}

const PROBE_BODY = String.raw`
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const quickTitles = () =>
    [...document.querySelectorAll('#view .quick-card strong')].map((el) => el.textContent.trim());
  const quickKickers = () =>
    [...document.querySelectorAll('#view .quick-card .quick-kicker')].map((el) => el.textContent.trim());
  const hint = () => document.querySelector('#view .section-hint')?.textContent.trim() || '';
  const waitFor = async (predicate, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await sleep(60);
    }
    return false;
  };
  const { state, emit } = await import('/js/state.js');
  const views = await import('/js/views.js');
  const icons = await import('/js/icons.js');

  const bucketOrder = ['morning', 'afternoon', 'evening', 'lateNight'];
  const expectedGreetingBucket = {
    'Still up?': 'lateNight',
    'Good morning': 'morning',
    'Good afternoon': 'afternoon',
    'Good evening': 'evening',
  };
  const splashData = views.getSplashTextData();
  const hourGated = Array.isArray(splashData?.hourGated) ? splashData.hourGated : [];
  const allowedByBucket = {};
  for (const bucket of bucketOrder) {
    const set = new Set();
    if (splashData && typeof splashData === 'object') {
      for (let hour = 0; hour < 24; hour++) {
        for (const line of views.buildSplashPool(splashData, bucket, hour)) set.add(line);
      }
    }
    allowedByBucket[bucket] = set;
  }
  const allowedForGreeting = (greeting) => allowedByBucket[expectedGreetingBucket[greeting]] || new Set();

  const parseSvg = (markup) => new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
  const expectedSparklesPath = parseSvg(icons.icon('sparkles', 15)).querySelector('path')?.getAttribute('d') || '';

  const resolveColor = (name) => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:var(' + name + ')';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  };
  const mutedColor = resolveColor('--muted');
  const accentColor = resolveColor('--accent');
  const durationZero = (value) => String(value || '').split(',').every((token) => parseFloat(token) === 0);
  const noMotionStyle = (style) =>
    Boolean(
      style &&
        style.animationName === 'none' &&
        durationZero(style.animationDuration) &&
        durationZero(style.transitionDuration) &&
        durationZero(style.transitionDelay) &&
        style.transform === 'none' &&
        style.rotate === 'none' &&
        style.translate === 'none' &&
        style.scale === 'none'
    );

  const inspectHero = (expectedGreeting) => {
    const hero = document.querySelector('#view .home-hero');
    const copy = hero?.querySelector('.home-hero-copy');
    const heading = hero?.querySelector('h1');
    const row = hero?.querySelector('[data-home-splash]');
    const iconWrap = row?.querySelector('.home-splash-icon');
    const svg = iconWrap?.querySelector('svg.icon');
    const textEl = row?.querySelector('.home-splash-text');
    const statsEl = hero?.querySelector('.home-stats');
    const heroRect = hero?.getBoundingClientRect();
    const copyRect = copy?.getBoundingClientRect();
    const headingRect = heading?.getBoundingClientRect();
    const rowRect = row?.getBoundingClientRect();
    const iconRect = svg?.getBoundingClientRect();
    const textRect = textEl?.getBoundingClientRect();
    const statsRect = statsEl?.getBoundingClientRect();
    const rowStyle = row ? getComputedStyle(row) : null;
    const iconWrapStyle = iconWrap ? getComputedStyle(iconWrap) : null;
    const svgStyle = svg ? getComputedStyle(svg) : null;
    const textStyle = textEl ? getComputedStyle(textEl) : null;
    const lineHeight = textStyle ? parseFloat(textStyle.lineHeight) : 0;
    const iconCenter = iconRect ? iconRect.top + iconRect.height / 2 : NaN;
    const firstLineCenter = rowRect ? rowRect.top + lineHeight / 2 : NaN;
    const gap = iconRect && textRect ? Math.round((textRect.left - iconRect.right) * 10) / 10 : -1;
    const svgPaths = svg ? [...svg.querySelectorAll('path')] : [];
    const animations = row && typeof row.getAnimations === 'function' ? row.getAnimations({ subtree: true }).length : -1;
    const styles = [rowStyle, iconWrapStyle, svgStyle, textStyle];
    const animationNames = [rowStyle, iconWrapStyle, svgStyle, textStyle].map((style) => style?.animationName || '');
    const positionStatic = styles.every((style) => style && style.position === 'static');
    const durationsZero = [rowStyle, iconWrapStyle, svgStyle, textStyle].every(
      (style) => style && durationZero(style.animationDuration) && durationZero(style.transitionDuration) && durationZero(style.transitionDelay)
    );
    const transformsNone = [rowStyle, iconWrapStyle, svgStyle, textStyle].every(
      (style) => style && style.transform === 'none' && style.rotate === 'none' && style.translate === 'none' && style.scale === 'none'
    );
    const zeroMotion = styles.every(noMotionStyle) && animationNames.every((name) => name === 'none') && durationsZero && transformsNone && animations === 0;
    const topGap = heroRect && headingRect ? Math.round(headingRect.top - heroRect.top) : -1;
    const textWrap = textStyle?.overflowWrap || '';
    return {
      exists: Boolean(hero && heading && row && svg && textEl),
      rowExists: Boolean(row),
      eyebrowCount: hero ? hero.querySelectorAll('.eyebrow').length : -1,
      hasBrandText: hero ? /just beat|for windows/i.test(hero.textContent || '') : true,
      headingFirstInCopy: Boolean(copy && copy.firstElementChild === heading),
      heading: heading?.textContent.trim() || '',
      expectedHeading: expectedGreeting,
      stats: hero ? hero.querySelectorAll('.stat-pill').length : 0,
      visible: Boolean(heroRect && headingRect && rowRect && heroRect.height > 0 && headingRect.height > 0 && rowRect.height > 0),
      topGap,
      headingAboveRow: Boolean(headingRect && rowRect && headingRect.bottom <= rowRect.top + 1),
      tag: row?.tagName || '',
      rowDisplay: rowStyle?.display || '',
      positionStatic,
      rowChildren: row ? [...row.children].map((el) => el.className) : [],
      iconCount: row ? row.querySelectorAll('svg.icon').length : -1,
      iconIsSparkles: Boolean(
        svg &&
          svg.classList.contains('icon') &&
          svg.getAttribute('aria-hidden') === 'true' &&
          svg.getAttribute('width') === '15' &&
          svg.getAttribute('height') === '15' &&
          svg.getAttribute('fill') === 'currentColor' &&
          svgPaths.length === 1 &&
          svgPaths[0].getAttribute('d') === expectedSparklesPath
      ),
      iconLeftOfText: Boolean(iconRect && textRect && iconRect.left < textRect.left && gap >= 4 && gap <= 12),
      iconGap: gap,
      iconAlignedFirstLine: Boolean(
        rowRect &&
          iconRect &&
          lineHeight > 0 &&
          iconRect.top >= rowRect.top - 1 &&
          iconRect.bottom <= rowRect.top + lineHeight + 2 &&
          Math.abs(iconCenter - firstLineCenter) <= 2.5
      ),
      iconCenterDelta: Number.isFinite(iconCenter) && Number.isFinite(firstLineCenter) ? Math.round((iconCenter - firstLineCenter) * 100) / 100 : null,
      lineHeight,
      splashText: textEl?.textContent.trim() || '',
      mutedColor,
      accentColor,
      rowColor: rowStyle?.color || '',
      iconColor: svgStyle?.color || '',
      iconFill: svgStyle?.fill || '',
      textColor: textStyle?.color || '',
      colorsAreMuted: Boolean(
        rowStyle && svgStyle && textStyle && rowStyle.color === mutedColor && svgStyle.color === mutedColor && textStyle.color === mutedColor
      ),
      colorNotAccent: Boolean(
        rowStyle && svgStyle && textStyle && rowStyle.color !== accentColor && svgStyle.color !== accentColor && textStyle.color !== accentColor && svgStyle.fill !== accentColor
      ),
      zeroMotion,
      animations,
      animationNames,
      rowTransitionDuration: rowStyle?.transitionDuration || '',
      iconTransitionDuration: svgStyle?.transitionDuration || '',
      textTransitionDuration: textStyle?.transitionDuration || '',
      rowWidth: Math.round(rowRect?.width || 0),
      rowHeight: Number.isFinite(rowRect?.height) ? Math.round(rowRect.height * 100) / 100 : 0,
      copyWidth: Math.round(copyRect?.width || 0),
      rowWithinCopy: Boolean(rowRect && copyRect && rowRect.left >= copyRect.left - 1 && rowRect.right <= copyRect.right + 1),
      textWraps: Boolean(textStyle && textStyle.whiteSpace !== 'nowrap' && (textWrap === 'anywhere' || textWrap === 'break-word')),
      overflowWrap: textWrap,
      whiteSpace: textStyle?.whiteSpace || '',
      textFits: Boolean(
        textEl &&
          rowRect &&
          textEl.scrollWidth <= textEl.clientWidth + 1 &&
          textEl.scrollHeight <= rowRect.height + 1 &&
          textRect.right <= rowRect.right + 1
      ),
      statsNoOverlap: Boolean(copyRect && statsRect && copyRect.right <= statsRect.left - 1 && statsRect.right <= (heroRect?.right || 0) + 1),
    };
  };

  const heroCoreOk = (heroInfo, expectedGreeting) =>
    heroInfo.exists &&
    heroInfo.eyebrowCount === 0 &&
    !heroInfo.hasBrandText &&
    heroInfo.headingFirstInCopy &&
    heroInfo.heading === expectedGreeting &&
    heroInfo.stats === 3 &&
    heroInfo.visible &&
    heroInfo.topGap >= 28 &&
    heroInfo.topGap <= 40 &&
    heroInfo.headingAboveRow &&
    heroInfo.tag === 'P' &&
    heroInfo.rowDisplay === 'flex' &&
    heroInfo.positionStatic &&
    heroInfo.iconCount === 1 &&
    heroInfo.iconIsSparkles &&
    heroInfo.iconLeftOfText &&
    heroInfo.iconAlignedFirstLine &&
    heroInfo.colorsAreMuted &&
    heroInfo.colorNotAccent &&
    heroInfo.zeroMotion &&
    heroInfo.animations === 0 &&
    heroInfo.rowWithinCopy &&
    heroInfo.textWraps &&
    heroInfo.textFits &&
    heroInfo.statsNoOverlap &&
    allowedForGreeting(expectedGreeting).has(heroInfo.splashText);

  const initialHero = inspectHero('Good morning');
  const initial = {
    cards: document.querySelectorAll('#view .quick-card').length,
    titles: quickTitles(),
    kickers: quickKickers(),
    hint: hint(),
    day: state.home?.quickPicksDay || '',
    personalized: state.home?.quickPicksPersonalized,
    customized: document.querySelectorAll('#view .quick-card .quick-info strong').length,
    animation: getComputedStyle(document.querySelector('#view .quick-card .quick-kicker')).whiteSpace,
    overflow: getComputedStyle(document.querySelector('#view .quick-card .quick-kicker')).textOverflow,
    hero: initialHero,
  };
  results.initial = initial;
  check(
    'Home hero has no JUST BEAT/FOR WINDOWS eyebrow or brand text and keeps Good morning, three stats and balanced spacing',
    initialHero.exists &&
      initialHero.eyebrowCount === 0 &&
      !initialHero.hasBrandText &&
      initialHero.headingFirstInCopy &&
      initialHero.heading === 'Good morning' &&
      initialHero.stats === 3 &&
      initialHero.visible &&
      initialHero.topGap >= 28 &&
      initialHero.topGap <= 40 &&
      initialHero.headingAboveRow,
    initialHero
  );
  check(
    'Home splash row shows one Sparkles icon left of muted text in normal flow with no accent or motion and aligned to the first line',
    initialHero.rowExists &&
      initialHero.tag === 'P' &&
      initialHero.rowDisplay === 'flex' &&
      initialHero.positionStatic &&
      initialHero.iconCount === 1 &&
      initialHero.iconIsSparkles &&
      initialHero.iconLeftOfText &&
      initialHero.iconAlignedFirstLine &&
      initialHero.colorsAreMuted &&
      initialHero.colorNotAccent &&
      initialHero.zeroMotion &&
      initialHero.animations === 0 &&
      initialHero.rowWithinCopy &&
      initialHero.textWraps &&
      initialHero.textFits &&
      initialHero.statsNoOverlap &&
      initial.hero.splashText === initialHero.splashText &&
      allowedForGreeting('Good morning').has(initialHero.splashText),
    initialHero
  );
  check('eight quick cards render', initial.cards === 8, initial.cards);
  check('first card title renders', initial.titles[0] === 'Daily track 1', initial.titles);
  check('quickKicker overrides the generic subtitle', initial.kickers[0] === 'You play this' && initial.kickers[1] === 'More like Probe Band', initial.kickers);
  check('fresh quick card keeps its subtitle', initial.kickers[2] === 'Song', initial.kickers[2]);
  check('personalized hint is shown', initial.hint === 'From your plays · refreshed daily', initial.hint);
  check('quick kicker ellipsizes long labels', initial.animation === 'nowrap' && initial.overflow === 'ellipsis', { whiteSpace: initial.animation, textOverflow: initial.overflow });
  check('quickPicksDay comes from the server payload', /^\d{4}-\d{2}-\d{2}$/.test(initial.day), initial.day);
  check('personalized flag is recorded', initial.personalized === true, initial.personalized);

  // Splash JSON load + pure picker checks.
  const dataKeys = splashData && typeof splashData === 'object' && !Array.isArray(splashData) ? Object.keys(splashData).sort() : [];
  const requiredKeys = ['allTime', 'morning', 'afternoon', 'evening', 'lateNight'];
  const allowedKeys = [...requiredKeys, 'hourGated'];
  const isNonEmptyTextList = (value) =>
    Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry.trim().length > 0);
  const dataShape = {
    loaded: Boolean(splashData),
    keys: dataKeys,
    counts: splashData
      ? {
          allTime: Array.isArray(splashData.allTime) ? splashData.allTime.length : -1,
          morning: Array.isArray(splashData.morning) ? splashData.morning.length : -1,
          afternoon: Array.isArray(splashData.afternoon) ? splashData.afternoon.length : -1,
          evening: Array.isArray(splashData.evening) ? splashData.evening.length : -1,
          lateNight: Array.isArray(splashData.lateNight) ? splashData.lateNight.length : -1,
          hourGated: Array.isArray(splashData.hourGated) ? splashData.hourGated.length : -1,
        }
      : {},
  };
  results.splashData = dataShape;
  check(
    'splash-texts.json loads with non-empty morning, afternoon, evening, lateNight and allTime arrays and only valid keys',
    dataShape.loaded &&
      requiredKeys.every((key) => dataKeys.includes(key)) &&
      dataKeys.every((key) => allowedKeys.includes(key)) &&
      [...requiredKeys].every((key) => isNonEmptyTextList(splashData[key])),
    dataShape
  );
  const hourGatedShapeOk =
    !('hourGated' in (splashData || {})) ||
    (Array.isArray(splashData.hourGated) &&
      splashData.hourGated.every(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          Array.isArray(entry.hours) &&
          entry.hours.length > 0 &&
          entry.hours.every((hour) => Number.isInteger(hour) && hour >= 0 && hour < 24) &&
          isNonEmptyTextList(entry.texts)
      ));
  check('splash hourGated entries use hour lists and non-empty text arrays', hourGatedShapeOk, splashData?.hourGated);

  const greetingMapping = {
    'Still up?': { bucket: 'lateNight', hours: [0, 4] },
    'Good morning': { bucket: 'morning', hours: [5, 11] },
    'Good afternoon': { bucket: 'afternoon', hours: [12, 17] },
    'Good evening': { bucket: 'evening', hours: [18, 23] },
  };
  const mappingResults = {};
  let mappingOk = true;
  for (const [greeting, config] of Object.entries(greetingMapping)) {
    const checks = [0, 4, 5, 11, 12, 17, 18, 23].map((hour) => ({
      hour,
      bucket: views.splashBucketForGreeting(greeting, hour),
    }));
    mappingResults[greeting] = { bucket: views.splashBucketForGreeting(greeting, 12), expected: config.bucket, checks };
    if (!checks.every((entry) => entry.bucket === config.bucket)) mappingOk = false;
  }
  const hourRangeChecks = Array.from({ length: 24 }, (_, hour) => {
    const expected = hour < 5 ? 'lateNight' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    return { hour, actual: views.splashBucketForHour(hour), expected, fallback: views.splashBucketForGreeting('Unknown greeting', hour) };
  });
  const hourRangesOk = hourRangeChecks.every((entry) => entry.actual === entry.expected && entry.fallback === entry.expected);
  results.splashMapping = { greetingMapping: mappingResults, hourRangeChecks };
  check('exact greetings map to the four splash buckets at every hour', mappingOk, mappingResults);
  check('hour fallback buckets cover 0-4 lateNight, 5-11 morning, 12-17 afternoon, 18-23 evening', hourRangesOk, hourRangeChecks);

  let poolOk = true;
  let poolFailure = null;
  let allTimeEverywhere = true;
  if (splashData && typeof splashData === 'object') {
    for (const bucket of bucketOrder) {
      if (!Array.isArray(splashData[bucket])) {
        poolOk = false;
        poolFailure = { bucket, reason: 'missing bucket array' };
        break;
      }
      for (let hour = 0; hour < 24; hour++) {
        const pool = views.buildSplashPool(splashData, bucket, hour);
        const matchingGated = hourGated
          .filter((entry) => Array.isArray(entry.hours) && entry.hours.includes(hour))
          .flatMap((entry) => entry.texts);
        const expected = [...new Set([...splashData[bucket], ...(splashData.allTime || []), ...matchingGated])];
        if (JSON.stringify(pool) !== JSON.stringify(expected)) {
          poolOk = false;
          poolFailure = { bucket, hour, pool, expected };
          break;
        }
        if (!(splashData.allTime || []).every((line) => pool.includes(line))) allTimeEverywhere = false;
      }
      if (!poolOk) break;
    }
  } else {
    poolOk = false;
  }
  check('merged splash pool is bucket + allTime + matching hourGated at every hour and allTime is eligible everywhere', poolOk && allTimeEverywhere, poolFailure);
  const malformedPool = views.buildSplashPool(
    { allTime: ['All time line'], morning: ['Morning line'], hourGated: [{ hours: [-1, 24, 2.5, 'abc', null, ''], texts: ['Gated line'] }] },
    'morning',
    2
  );
  check(
    'hourGated ignores invalid or out-of-range hours',
    JSON.stringify(malformedPool) === JSON.stringify(['Morning line', 'All time line']),
    malformedPool
  );

  const pickResults = {};
  let pickerOk = true;
  if (splashData && typeof splashData === 'object' && Array.isArray(splashData.allTime)) {
    for (const bucket of bucketOrder) {
      const pool = views.buildSplashPool(splashData, bucket, 15);
      const picked = new Set();
      for (let seed = 0; seed < 240; seed++) picked.add(views.pickSplashLine(pool, null, () => seed / 240));
      const missingAll = (splashData.allTime || []).filter((line) => !picked.has(line));
      const missingBucket = (splashData[bucket] || []).filter((line) => !picked.has(line));
      pickResults[bucket] = { poolSize: pool.length, picked: [...picked], missingAll, missingBucket };
      if (missingAll.length || missingBucket.length) pickerOk = false;
    }
  } else {
    pickerOk = false;
  }
  results.splashPicks = pickResults;
  check('allTime lines can be picked deterministically in every bucket alongside that bucket lines', pickerOk, pickResults);

  const repeatFailures = [];
  let repeatChecked = 0;
  if (splashData && typeof splashData === 'object' && Array.isArray(splashData.morning) && Array.isArray(splashData.allTime)) {
    const pool = views.buildSplashPool(splashData, 'morning', 15);
    for (const previous of pool) {
      for (let seed = 0; seed <= 40; seed++) {
        const next = views.pickSplashLine(pool, previous, () => seed / 40);
        repeatChecked += 1;
        if (next === previous || !pool.includes(next)) {
          repeatFailures.push({ previous, seed, next });
          break;
        }
      }
    }
  }
  const edgePicks = {
    deterministic: views.pickSplashLine(['A', 'B', 'C'], null, () => 0.5),
    avoidsPrevious: views.pickSplashLine(['A', 'B', 'C'], 'B', () => 0.5),
    clampedUpper: views.pickSplashLine(['A', 'B', 'C'], null, () => 1),
    clampedLower: views.pickSplashLine(['A', 'B', 'C'], null, () => -1),
    invalidRandom: views.pickSplashLine(['A', 'B', 'C'], null, () => NaN),
    empty: views.pickSplashLine([], null),
    single: views.pickSplashLine(['only'], 'only', () => 0.5),
  };
  results.picker = { repeatChecked, repeatFailures, edgePicks };
  check(
    'pickSplashLine avoids consecutive repeats and handles empty, single-item and out-of-range random values',
    repeatFailures.length === 0 &&
      repeatChecked > 0 &&
      edgePicks.deterministic === 'B' &&
      edgePicks.avoidsPrevious === 'C' &&
      edgePicks.avoidsPrevious !== 'B' &&
      edgePicks.clampedUpper === 'C' &&
      edgePicks.clampedLower === 'A' &&
      edgePicks.invalidRandom === 'A' &&
      edgePicks.empty === '' &&
      edgePicks.single === 'only',
    results.picker
  );

  // Stale day: returning Home makes one fresh request.
  state.home.quickPicksDay = '2000-01-01';
  document.querySelector('.nav-item[data-nav="settings"]').click();
  await sleep(180);
  document.querySelector('.nav-item[data-nav="home"]').click();
  const secondReady = await waitFor(() => quickTitles()[0] === 'First track 1' && hint() === 'Fresh daily from YouTube Music');
  const secondHero = inspectHero('Good afternoon');
  const second = {
    ready: secondReady,
    titles: quickTitles(),
    kickers: quickKickers(),
    hint: hint(),
    day: state.home?.quickPicksDay || '',
    personalized: state.home?.quickPicksPersonalized,
    hero: secondHero,
  };
  results.dayRefresh = second;
  check('stale quickPicksDay refetches on Home return', second.ready, second);
  check('unpersonalized hint is shown', second.hint === 'Fresh daily from YouTube Music', second.hint);
  check('unpersonalized cards keep their generic subtitle', second.kickers[0] === 'Song', second.kickers[0]);
  check('refetched payload updates the day key', second.day === initial.day, second.day);
  check(
    'Home hero keeps Good afternoon, no eyebrow/brand text, muted motionless splash row and balanced spacing',
    heroCoreOk(secondHero, 'Good afternoon') && Math.abs(secondHero.topGap - initialHero.topGap) <= 1,
    secondHero
  );
  check(
    'greeting change from Good morning to Good afternoon picks a new non-repeating splash line',
    secondHero.splashText.length > 0 &&
      secondHero.splashText !== initialHero.splashText &&
      allowedForGreeting('Good afternoon').has(secondHero.splashText),
    { previous: initialHero.splashText, next: secondHero.splashText }
  );

  // Listening activity during the day must not reload or repaint Home.
  const homeNodeBeforeStats = document.querySelector('#view .home-page');
  emit('stats:changed');
  emit('stats:changed');
  window.dispatchEvent(new Event('focus'));
  await sleep(500);
  const stableSplashNode = document.querySelector('#view [data-home-splash] .home-splash-text');
  const afterStats = {
    titles: quickTitles(),
    hint: hint(),
    sameNode: document.querySelector('#view .home-page') === homeNodeBeforeStats,
    animationClass: document.querySelector('#view .home-page')?.className || '',
    splashText: stableSplashNode?.textContent.trim() || '',
  };
  results.statsIgnored = afterStats;
  check('stats:changed does not refetch or repaint Home', afterStats.sameNode && afterStats.titles[0] === 'First track 1', afterStats);
  check('stats:changed keeps the fresh same-day hint', afterStats.hint === 'Fresh daily from YouTube Music', afterStats.hint);
  check('stats:changed leaves the splash pick unchanged', afterStats.sameNode && afterStats.splashText === secondHero.splashText, afterStats.splashText);

  // Unchanged same-day revisit must not trigger another request; same greeting keeps the same pick.
  document.querySelector('.nav-item[data-nav="settings"]').click();
  await sleep(180);
  document.querySelector('.nav-item[data-nav="home"]').click();
  await sleep(500);
  const unchangedHero = inspectHero('Good afternoon');
  results.unchanged = {
    titles: quickTitles(),
    hint: hint(),
    animationClass: document.querySelector('#view .home-page')?.className || '',
    hero: unchangedHero,
  };
  check('unchanged same-day Home revisit keeps the loaded picks', results.unchanged.titles[0] === 'First track 1', results.unchanged);
  check(
    'same-greeting revisit keeps the same splash line and row layout',
    heroCoreOk(unchangedHero, 'Good afternoon') && unchangedHero.splashText === secondHero.splashText,
    { previous: secondHero.splashText, current: unchangedHero.splashText }
  );

  // Date rollover while Home is open: focus refreshes the picks silently.
  const homeNodeBeforeDay = document.querySelector('#view .home-page');
  state.home.quickPicksDay = '2000-01-02';
  window.dispatchEvent(new Event('focus'));
  const thirdReady = await waitFor(() => quickTitles()[0] === 'Second track 1' && hint() === 'From your plays · refreshed daily');
  const thirdHero = inspectHero('Good evening');
  const third = {
    ready: thirdReady,
    titles: quickTitles(),
    kickers: quickKickers(),
    hint: hint(),
    personalized: state.home?.quickPicksPersonalized,
    replaced: document.querySelector('#view .home-page') !== homeNodeBeforeDay,
    animationClass: document.querySelector('#view .home-page')?.className || '',
    animationName: getComputedStyle(document.querySelector('#view .home-page')).animationName,
    hero: thirdHero,
  };
  results.dayRefreshOnFocus = third;
  check('stale quickPicksDay refetches on focus while on Home', third.ready, third);
  check('refetched picks show history kickers', third.kickers[0] === 'More like Probe Band', third.kickers[0]);
  check('refetched hint turns personalized', third.hint === 'From your plays · refreshed daily', third.hint);
  check('day refresh swaps once without the page fade animation', third.animationClass === 'page-pad home-page' && third.animationName === 'none', third);
  check(
    'Home hero keeps Good evening, no eyebrow/brand text, muted motionless splash row and balanced spacing',
    heroCoreOk(thirdHero, 'Good evening') && Math.abs(thirdHero.topGap - initialHero.topGap) <= 1,
    thirdHero
  );
  check(
    'greeting change from Good afternoon to Good evening picks a new non-repeating splash line',
    thirdHero.splashText.length > 0 &&
      thirdHero.splashText !== secondHero.splashText &&
      allowedForGreeting('Good evening').has(thirdHero.splashText),
    { previous: secondHero.splashText, next: thirdHero.splashText }
  );

  // Failed splash JSON fetch: fresh module instance uses the old static subtitle, no throw.
  let fallback = null;
  const realFetch = window.fetch;
  try {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input?.url || String(input || '');
      if (url.includes('/data/splash-texts.json')) return Promise.reject(new Error('probe splash fetch failure'));
      return realFetch.call(this, input, init);
    };
    const fresh = await import('/js/views.js?fallback=' + Date.now());
    const loaded = await fresh.initSplashTexts();
    const fallbackHtml = fresh.viewHome();
    const holder = document.createElement('div');
    holder.innerHTML = fallbackHtml;
    const row = holder.querySelector('.home-splash');
    const icon = row?.querySelector('.home-splash-icon svg.icon');
    fallback = {
      loadedNull: loaded === null,
      dataNull: fresh.getSplashTextData() === null,
      fallbackConstant: fresh.SPLASH_FALLBACK_TEXT,
      rowExists: Boolean(row),
      rowText: row?.querySelector('.home-splash-text')?.textContent.trim() || '',
      iconExists: Boolean(icon),
      iconMatchesSparkles: Boolean(icon && icon.querySelector('path')?.getAttribute('d') === expectedSparklesPath),
      heading: holder.querySelector('.home-hero-copy h1')?.textContent.trim() || '',
      mainDataUntouched: views.getSplashTextData() === splashData,
    };
  } catch (error) {
    fallback = { error: String(error?.stack || error) };
  } finally {
    window.fetch = realFetch;
  }
  results.splashFallback = fallback;
  check(
    'failed splash JSON load falls back to the old static subtitle in a muted Sparkles row without throwing',
    fallback &&
      !fallback.error &&
      fallback.loadedNull &&
      fallback.dataNull &&
      fallback.fallbackConstant === 'Your music, your soundtrack. Pick up where you left off.' &&
      fallback.rowExists &&
      fallback.rowText === fallback.fallbackConstant &&
      fallback.iconExists &&
      fallback.iconMatchesSparkles &&
      fallback.heading === 'Good evening' &&
      fallback.mainDataUntouched,
    fallback
  );

  return { results, failures, pass: failures.length === 0 };
})()
`;

function layoutExpression(width, height, expectedHeading, expectedSplashText, expectedTopGap, expectedMuted, expectedAccent, longestSplashText) {
  return `
(() => {
  const failures = [];
  const results = {};
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail: detail === undefined ? null : detail });
  };
  const hero = document.querySelector('#view .home-hero');
  const copy = hero?.querySelector('.home-hero-copy');
  const row = hero?.querySelector('[data-home-splash]');
  const icon = row?.querySelector('.home-splash-icon svg.icon');
  const textEl = row?.querySelector('.home-splash-text');
  const heading = hero?.querySelector('h1');
  const statsEl = hero?.querySelector('.home-stats');
  const view = document.querySelector('#view');
  const rect = (el) => el?.getBoundingClientRect();
  const heroRect = rect(hero);
  const copyRect = rect(copy);
  const rowRect = rect(row);
  const iconRect = rect(icon);
  const textRect = rect(textEl);
  const headingRect = rect(heading);
  const statsRect = rect(statsEl);
  const textStyle = textEl ? getComputedStyle(textEl) : null;
  const iconStyle = icon ? getComputedStyle(icon) : null;
  const rowStyle = row ? getComputedStyle(row) : null;
  const lineHeight = textStyle ? parseFloat(textStyle.lineHeight) : 0;
  const firstLineCenter = rowRect ? rowRect.top + lineHeight / 2 : NaN;
  const iconCenter = iconRect ? iconRect.top + iconRect.height / 2 : NaN;
  const viewportOk = window.innerWidth === ${width} && window.innerHeight === ${height};
  const noOverflow =
    document.documentElement.scrollWidth <= window.innerWidth + 1 &&
    view.scrollWidth <= view.clientWidth + 1 &&
    view.scrollHeight >= view.clientHeight;
  const withinHero = Boolean(heroRect && copyRect && statsRect && copyRect.left >= heroRect.left - 1 && statsRect.right <= heroRect.right + 1);
  const statsNoOverlap = Boolean(heroRect && copyRect && statsRect && copyRect.right <= statsRect.left - 1);
  const rowWithinCopy = Boolean(rowRect && copyRect && rowRect.left >= copyRect.left - 1 && rowRect.right <= copyRect.right + 1);
  const headingAboveRow = Boolean(headingRect && rowRect && headingRect.bottom <= rowRect.top + 1);
  const iconGap = iconRect && textRect ? Math.round((textRect.left - iconRect.right) * 10) / 10 : -1;
  const iconLeftOfText = Boolean(iconRect && textRect && iconRect.left < textRect.left && iconGap >= 4 && iconGap <= 12);
  const iconAligned = Boolean(
    rowRect &&
      iconRect &&
      lineHeight > 0 &&
      iconRect.top >= rowRect.top - 1 &&
      iconRect.bottom <= rowRect.top + lineHeight + 2 &&
      Math.abs(iconCenter - firstLineCenter) <= 2.5
  );
  const wrap = textStyle ? textStyle.overflowWrap : '';
  const whiteSpace = textStyle ? textStyle.whiteSpace : '';
  const wrapsAllowed = whiteSpace !== 'nowrap' && (wrap === 'anywhere' || wrap === 'break-word');
  const textInRow = Boolean(
    textEl &&
      rowRect &&
      textRect &&
      textEl.scrollWidth <= textEl.clientWidth + 1 &&
      textEl.scrollHeight <= rowRect.height + 1 &&
      textRect.right <= rowRect.right + 1
  );
  const rowHeightOk = Boolean(rowRect && lineHeight > 0 && rowRect.height >= lineHeight - 0.5);
  const visible = Boolean(heroRect && headingRect && rowRect && heroRect.height > 0 && headingRect.height > 0 && rowRect.height > 0);
  const topGap = heroRect && headingRect ? Math.round(headingRect.top - heroRect.top) : -1;
  const headingText = heading?.textContent.trim() || '';
  const splashText = textEl?.textContent.trim() || '';
  const lines = lineHeight > 0 && rowRect ? Math.round((rowRect.height / lineHeight) * 10) / 10 : 0;
  const rowColor = rowStyle ? rowStyle.color : '';
  const iconColor = iconStyle ? iconStyle.color : '';
  const iconFill = iconStyle ? iconStyle.fill : '';
  const textColor = textStyle ? textStyle.color : '';
  const mutedOk =
    rowColor === ${JSON.stringify(expectedMuted)} &&
    iconColor === ${JSON.stringify(expectedMuted)} &&
    textColor === ${JSON.stringify(expectedMuted)} &&
    rowColor !== ${JSON.stringify(expectedAccent)} &&
    iconFill !== ${JSON.stringify(expectedAccent)};
  const animationFree = Boolean(
    rowStyle &&
      iconStyle &&
      textStyle &&
      rowStyle.animationName === 'none' &&
      iconStyle.animationName === 'none' &&
      textStyle.animationName === 'none' &&
      parseFloat(rowStyle.transitionDuration) === 0 &&
      parseFloat(iconStyle.transitionDuration) === 0 &&
      parseFloat(textStyle.transitionDuration) === 0 &&
      row.getAnimations({ subtree: true }).length === 0
  );
  results.viewport = { width: window.innerWidth, height: window.innerHeight, expectedWidth: ${width}, expectedHeight: ${height} };
  results.heading = headingText;
  results.splashText = splashText;
  results.topGap = topGap;
  results.lines = lines;
  results.iconGap = iconGap;
  results.iconCenterDelta = Number.isFinite(iconCenter) && Number.isFinite(firstLineCenter) ? Math.round((iconCenter - firstLineCenter) * 100) / 100 : null;
  results.text = { overflowWrap: wrap, whiteSpace, transform: textStyle?.transform || '', color: textColor };
  results.splash = { color: rowColor, iconColor, iconFill, transitionDuration: rowStyle?.transitionDuration || '', animationName: rowStyle?.animationName || '' };
  results.geometry = {
    hero: { x: Math.round(heroRect?.x || 0), y: Math.round(heroRect?.y || 0), w: Math.round(heroRect?.width || 0), h: Math.round(heroRect?.height || 0) },
    copy: { x: Math.round(copyRect?.x || 0), w: Math.round(copyRect?.width || 0), h: Math.round(copyRect?.height || 0) },
    stats: { x: Math.round(statsRect?.x || 0), w: Math.round(statsRect?.width || 0), h: Math.round(statsRect?.height || 0) },
    row: { x: Math.round(rowRect?.x || 0), y: Math.round((rowRect?.y || 0) * 100) / 100, w: Math.round(rowRect?.width || 0), h: Math.round((rowRect?.height || 0) * 100) / 100 },
    icon: { x: Math.round((iconRect?.x || 0) * 10) / 10, y: Math.round((iconRect?.y || 0) * 100) / 100, w: Math.round((iconRect?.width || 0) * 100) / 100, h: Math.round((iconRect?.height || 0) * 100) / 100 },
    text: { x: Math.round((textRect?.x || 0) * 10) / 10, y: Math.round((textRect?.y || 0) * 100) / 100, w: Math.round((textRect?.width || 0) * 10) / 10, h: Math.round((textRect?.height || 0) * 100) / 100 },
  };
  check('${width}x${height}: viewport applied', viewportOk, results.viewport);
  check('${width}x${height}: no horizontal overflow', noOverflow, {
    documentScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    viewScrollWidth: view.scrollWidth,
    viewClientWidth: view.clientWidth,
  });
  check('${width}x${height}: hero copy and stats stay inside the hero without overlap', withinHero && statsNoOverlap && Boolean(copyRect && copyRect.width > 0), results.geometry);
  check('${width}x${height}: splash row stays inside hero copy above the fold', visible && rowWithinCopy && headingAboveRow && rowHeightOk, { visible, rowWithinCopy, headingAboveRow, rowHeightOk, geometry: results.geometry });
  check('${width}x${height}: Sparkles icon sits left of the text with an 8px gap', iconLeftOfText, { iconGap, geometry: results.geometry });
  check('${width}x${height}: Sparkles icon stays centred on the first text line', iconAligned, { iconCenter, firstLineCenter, lineHeight, geometry: results.geometry });
  check('${width}x${height}: splash text can wrap and stays inside its row', wrapsAllowed && textInRow, {
    wrap,
    whiteSpace,
    scrollWidth: textEl?.scrollWidth,
    clientWidth: textEl?.clientWidth,
    scrollHeight: textEl?.scrollHeight,
    rowHeight: rowRect?.height,
    geometry: results.geometry,
  });
  check('${width}x${height}: splash and icon stay muted with no animation or transition', mutedOk && animationFree, {
    rowColor,
    iconColor,
    iconFill,
    textColor,
    rowAnimation: rowStyle?.animationName,
    rowTransition: rowStyle?.transitionDuration,
    textTransform: textStyle?.transform,
  });
  check(
    '${width}x${height}: greeting, splash pick and hero top spacing stay intact after resize',
    headingText === ${JSON.stringify(expectedHeading)} &&
      splashText === ${JSON.stringify(expectedSplashText)} &&
      topGap >= 28 &&
      topGap <= 40 &&
      Math.abs(topGap - ${Number(expectedTopGap)}) <= 1,
    { headingText, splashText, topGap, expectedHeading: ${JSON.stringify(expectedHeading)}, expectedSplashText: ${JSON.stringify(expectedSplashText)}, expectedTopGap: ${Number(expectedTopGap)} }
  );
  const originalText = textEl ? textEl.textContent : '';
  let wrapStress = null;
  if (textEl && ${JSON.stringify(longestSplashText)}) {
    try {
      textEl.textContent = ${JSON.stringify(longestSplashText)};
      const stressCopy = rect(copy);
      const stressStats = rect(statsEl);
      const stressRow = rect(row);
      const stressIcon = rect(icon);
      const stressText = rect(textEl);
      const stressStyle = getComputedStyle(textEl);
      const stressLineHeight = parseFloat(stressStyle.lineHeight);
      const stressLines = stressLineHeight > 0 && stressRow ? Math.round((stressRow.height / stressLineHeight) * 10) / 10 : 0;
      const stressNoOverflow =
        document.documentElement.scrollWidth <= window.innerWidth + 1 &&
        view.scrollWidth <= view.clientWidth + 1;
      const stressWithinCopy = Boolean(
        stressRow &&
          stressCopy &&
          stressRow.left >= stressCopy.left - 1 &&
          stressRow.right <= stressCopy.right + 1 &&
          (!stressStats || stressCopy.right <= stressStats.left - 1)
      );
      const stressIconAligned = Boolean(
        stressRow &&
          stressIcon &&
          stressLineHeight > 0 &&
          stressIcon.top >= stressRow.top - 1 &&
          stressIcon.bottom <= stressRow.top + stressLineHeight + 2
      );
      const stressFits = Boolean(
        stressRow &&
          stressText &&
          textEl.scrollWidth <= textEl.clientWidth + 1 &&
          textEl.scrollHeight <= stressRow.height + 1 &&
          stressText.right <= stressRow.right + 1
      );
      wrapStress = {
        text: ${JSON.stringify(longestSplashText)},
        lines: stressLines,
        rowWidth: Math.round(stressRow?.width || 0),
        textHeight: Math.round((stressText?.height || 0) * 100) / 100,
        noOverflow: stressNoOverflow,
        withinCopy: stressWithinCopy,
        iconAligned: stressIconAligned,
        fits: stressFits,
      };
      check(
        '${width}x${height}: longest splash line wraps safely with the icon still aligned on the first line',
        stressFits && stressWithinCopy && stressNoOverflow && stressIconAligned && stressLines >= ${width <= 1100 ? 2 : 1},
        wrapStress
      );
    } finally {
      textEl.textContent = originalText;
    }
  } else {
    check('${width}x${height}: longest splash line wraps safely with the icon still aligned on the first line', false, 'missing splash text element or longest line');
  }
  return { results: Object.assign(results, { wrapStress }), failures, pass: failures.length === 0 };
})()
`;
}

async function main() {
  const page = await appTarget();
  const cdp = connect(page);
  activeCdp = cdp;
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  let booted = false;
  for (let i = 0; i < 80 && !booted; i += 1) {
    try {
      booted = await cdp.evaluate(
        "(async () => { try { const s = await import('/js/state.js'); return Boolean(s.state && document.querySelector('#pbPlay') && document.querySelector('#view')); } catch { return false; } })()"
      );
    } catch {
      // App still loading modules.
    }
    if (!booted) await sleep(250);
  }
  if (!booted) throw new Error('app shell did not boot');
  await sleep(400);

  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*api/home*' }] });
  cdp.consoleErrors.length = 0;
  await cdp.send('Page.bringToFront').catch(() => {});
  await cdp.send('Page.reload', { ignoreCache: true }).catch(() => {});

  let ready = false;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline && !ready) {
    try {
      ready = await cdp.evaluate(
        `Boolean(document.querySelectorAll('#view .quick-card').length === 8 && document.querySelector('#view .quick-card strong'))`
      );
    } catch {
      // Navigation is still replacing the execution context.
    }
    if (!ready) await sleep(150);
  }

  const failures = [];
  let report = null;
  const layout = {};
  if (!ready) {
    failures.push({ name: 'home quick picks render', detail: 'timed out waiting for #view .quick-card' });
  } else {
    await sleep(200);
    report = await cdp.evaluate(PROBE_BODY);
    failures.push(...report.failures);
  }
  if (report) {
    const expectedHeading = report.results?.dayRefreshOnFocus?.hero?.heading || '';
    const expectedSplashText = report.results?.dayRefreshOnFocus?.hero?.splashText || '';
    const expectedTopGap = report.results?.initial?.hero?.topGap ?? -1;
    const expectedMuted = report.results?.initial?.hero?.mutedColor || '';
    const expectedAccent = report.results?.initial?.hero?.accentColor || '';
    const splashPath = path.join(__dirname, '..', 'renderer', 'data', 'splash-texts.json');
    const splashSource = JSON.parse(fs.readFileSync(splashPath, 'utf8'));
    const longestSplashText = [
      ...(splashSource.allTime || []),
      ...(splashSource.morning || []),
      ...(splashSource.afternoon || []),
      ...(splashSource.evening || []),
      ...(splashSource.lateNight || []),
      ...(splashSource.hourGated || []).flatMap((entry) => entry.texts || []),
    ].reduce((longest, text) => (typeof text === 'string' && text.length > longest.length ? text : longest), '');
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1100, height: 720 },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await sleep(220);
      const measured = await cdp.evaluate(
        layoutExpression(
          viewport.width,
          viewport.height,
          expectedHeading,
          expectedSplashText,
          expectedTopGap,
          expectedMuted,
          expectedAccent,
          longestSplashText
        )
      );
      layout[`${viewport.width}x${viewport.height}`] = measured.results;
      failures.push(...measured.failures);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await sleep(120);
  }
  if (cdp.state.homeStubbed !== 3) {
    failures.push({ name: 'expected three /api/home requests (boot, stale-day navigation, stale-day focus)', detail: cdp.state.homeStubbed });
  }
  if (cdp.consoleErrors.length) {
    failures.push({ name: 'no renderer console or page errors', detail: cdp.consoleErrors });
  }

  console.log(JSON.stringify({
    pass: failures.length === 0,
    probe: 'quick-picks-ui',
    homeStubbed: cdp.state.homeStubbed,
    failures,
    results: report ? report.results : null,
    layout,
    consoleErrors: cdp.consoleErrors,
  }, null, 2));
  if (failures.length) {
    process.exitCode = 1;
  } else {
    console.log('quick picks UI probe: all checks passed');
  }
  cdp.ws.close();
}

function killTree() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

main()
  .catch((error) => {
    process.exitCode = 1;
    console.error(JSON.stringify({ pass: false, probe: 'quick-picks-ui', error: error.message }));
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
  })
  .finally(async () => {
    clearTimeout(watchdog);
    try {
      if (activeCdp) activeCdp.ws.close();
    } catch {
      // Already closed.
    }
    killTree();
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch {
      // Best effort.
    }
  });

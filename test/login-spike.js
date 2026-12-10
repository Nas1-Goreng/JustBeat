'use strict';

// Throwaway spike: can Google sign-in complete in an Electron BrowserWindow,
// and do the harvested YouTube cookies authenticate youtubei.js music calls?
// Not part of the app. Run with:
//   node_modules\electron\dist\electron.exe test\login-spike.js
// Optional env:
//   SPIKE_CHROME_UA=1     spoof a plain Chrome UA (test this only after a block)
//   SPIKE_KEEP_PROFILE=1  reuse the temp profile instead of wiping it
// Press F5 in the sign-in window to retry the cookie check manually.

const { app, BrowserWindow, Menu, session, dialog, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmusic.youtube.com';
const PARTITION = 'persist:ytmusic-spike';
const PROFILE_DIR = path.join(
  process.env.TEMP || os.tmpdir(),
  'opencode',
  'justbeat-login-spike'
);
const REPORT_PATH = path.join(__dirname, 'login-spike-report.json');
const LOG_PATH = path.join(__dirname, 'login-spike.log');
const KEEP_PROFILE = process.env.SPIKE_KEEP_PROFILE === '1';
const SPOOF_UA = process.env.SPIKE_CHROME_UA === '1';

if (!KEEP_PROFILE) {
  try {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  } catch {
    // A locked old profile is not fatal; Electron will reuse it.
  }
}
fs.mkdirSync(PROFILE_DIR, { recursive: true });
app.setPath('userData', PROFILE_DIR);
try {
  fs.writeFileSync(LOG_PATH, '');
} catch {
  // Logging is best-effort.
}

let win = null;
let captureBusy = false;
let captured = false;
let validationFailed = false;
const attached = new WeakSet();

function log(...args) {
  const parts = args.map((arg) => {
    if (typeof arg === 'string') return arg;
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  });
  const line = `[spike ${new Date().toISOString()}] ${parts.join(' ')}`;
  try {
    fs.appendFileSync(LOG_PATH, `${line}\n`);
  } catch {
    // Logging is best-effort.
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeUrl(raw) {
  try {
    const url = new URL(raw);
    return url.origin + url.pathname;
  } catch {
    return String(raw || '').slice(0, 200);
  }
}

function txt(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    const out = value.toString();
    return out === '[object Object]' ? String(value.text || '') : out;
  } catch {
    return '';
  }
}

function errText(err) {
  const text = String((err && err.message) || err || 'unknown error');
  return text.split('\n').slice(0, 3).join(' | ').slice(0, 500);
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms} ms`)),
      ms
    );
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function chromeUserAgent() {
  const major = String(process.versions.chrome || '131').split('.')[0];
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function showMessage(contents, options) {
  const parent = (contents && BrowserWindow.fromWebContents(contents)) || win;
  return parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1024,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    title: 'Just Beat sign-in spike',
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      // Fall through to deny.
    }
    if (/(^|\.)(google\.com|youtube\.com)$/.test(host)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 700,
          autoHideMenuBar: true,
          webPreferences: {
            partition: PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  if (SPOOF_UA) {
    win.webContents.setUserAgent(chromeUserAgent());
    log('using spoofed Chrome UA');
  } else {
    log('using default Electron UA:', win.webContents.getUserAgent());
  }

  attachCapture(win.webContents, 'main');
  win.on('closed', () => {
    win = null;
  });
  win.loadURL(LOGIN_URL);
}

function attachCapture(contents, label) {
  if (attached.has(contents)) return;
  attached.add(contents);

  const trigger = () => {
    capture(contents).catch((err) => log(`${label} capture error:`, errText(err)));
    inspectLoginPage(contents).catch(() => {});
  };

  contents.on('did-finish-load', () => {
    log(`${label} loaded`, safeUrl(contents.getURL()));
    trigger();
  });
  contents.on('did-navigate', (_event, url) => {
    log(`${label} navigate`, safeUrl(url));
  });
  contents.on('did-navigate-in-page', (_event, url) => {
    log(`${label} in-page`, safeUrl(url));
  });
  contents.on('did-fail-load', (_event, code, description, url) => {
    log(`${label} load failed`, code, description, safeUrl(url));
  });
  contents.on('render-process-gone', (_event, details) => {
    log(`${label} renderer gone:`, details && details.reason);
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F5') {
      event.preventDefault();
      log('manual check triggered');
      capture(contents).catch((err) => log('manual capture error:', errText(err)));
    }
  });
}

async function inspectLoginPage(contents) {
  if (!contents || contents.isDestroyed()) return;
  if (!/^https:\/\/accounts\.google\.com\//.test(contents.getURL())) return;
  await delay(1500);
  if (!contents || contents.isDestroyed()) return;
  let text = '';
  try {
    text = await contents.executeJavaScript(
      'document.body ? document.body.innerText : ""'
    );
  } catch {
    return;
  }
  if (
    /browser or app may not be secure|couldn.t sign you in|unsupported browser/i.test(
      text
    )
  ) {
    log(
      'GOOGLE BLOCKED SIGN-IN:',
      String(text).replace(/\s+/g, ' ').slice(0, 300)
    );
  }
}

async function collectCookies() {
  const ses = session.fromPartition(PARTITION);
  const all = await ses.cookies.get({});
  const youtube = all.filter(
    (cookie) =>
      cookie.domain === 'youtube.com' || /(^|\.)youtube\.com$/.test(cookie.domain)
  );
  const rank = (cookie) =>
    cookie.domain === 'music.youtube.com'
      ? 3
      : cookie.domain === 'www.youtube.com'
        ? 2
        : 1;
  const byName = new Map();
  for (const cookie of youtube) {
    const previous = byName.get(cookie.name);
    if (!previous || rank(cookie) > rank(previous)) byName.set(cookie.name, cookie);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function readYtcfg(contents) {
  if (!contents || contents.isDestroyed()) return null;
  try {
    const value = await contents.executeJavaScript(`(() => {
      const out = { visitorData: '', dataSyncId: '' };
      try {
        if (window.ytcfg && typeof window.ytcfg.get === 'function') {
          out.visitorData = window.ytcfg.get('VISITOR_DATA') || '';
          out.dataSyncId = window.ytcfg.get('DATASYNC_ID') || '';
        }
        if (!out.visitorData && window.yt && window.yt.config_) {
          out.visitorData = window.yt.config_.VISITOR_DATA || '';
          out.dataSyncId = out.dataSyncId || window.yt.config_.DATASYNC_ID || '';
        }
      } catch (err) {
        out.error = String((err && err.message) || err);
      }
      return out;
    })()`);
    if (value && (value.visitorData || value.dataSyncId)) return value;
  } catch {
    // Page is navigating or ytcfg is not ready.
  }
  return null;
}

async function capture(contents) {
  if (
    captureBusy ||
    captured ||
    validationFailed ||
    !contents ||
    contents.isDestroyed()
  ) {
    return;
  }

  let url;
  try {
    url = contents.getURL();
  } catch {
    return;
  }
  if (new URL(url).hostname !== 'music.youtube.com') return;

  captureBusy = true;
  try {
    let cookies = [];
    let names = new Set();
    for (let i = 0; i < 10; i += 1) {
      cookies = await collectCookies();
      names = new Set(cookies.map((cookie) => cookie.name));
      if (names.has('SAPISID') || names.has('__Secure-3PAPISID')) break;
      await delay(1000);
    }

    const domains = [...new Set(cookies.map((cookie) => cookie.domain))];
    log(
      'cookies:',
      cookies.length,
      '| domains:',
      domains.join(',') || '(none)',
      '| names:',
      [...names].sort().join(',') || '(none)'
    );
    const hasSapisid =
      names.has('SAPISID') || names.has('__Secure-3PAPISID');
    if (!hasSapisid) {
      log('no SAPISID yet; sign-in may still be in progress');
      return;
    }

    log('auth cookie found, waiting for ytcfg');
    let cfg = null;
    for (let i = 0; i < 20 && !cfg; i += 1) {
      cfg = await readYtcfg(contents);
      if (!cfg) await delay(500);
    }
    if (!contents || contents.isDestroyed()) return;
    if (!cfg) log('ytcfg unavailable; continuing without visitor data');

    const sessionData = {
      cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
      visitorData: (cfg && cfg.visitorData) || '',
      dataSyncId: (cfg && cfg.dataSyncId) || '',
    };
    log(
      'visitorData:',
      sessionData.visitorData ? `${sessionData.visitorData.length} chars` : 'missing',
      '| dataSyncId:',
      sessionData.dataSyncId ? `${sessionData.dataSyncId.length} chars` : 'missing'
    );

    const results = await validate(sessionData);
    const report = {
      ranAt: new Date().toISOString(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      capturedAt: safeUrl(url),
      userAgentSpoofed: SPOOF_UA,
      cookies: {
        count: cookies.length,
        names: [...names].sort(),
        hasSapisid,
      },
      visitorData: sessionData.visitorData
        ? { length: sessionData.visitorData.length }
        : null,
      dataSyncId: sessionData.dataSyncId
        ? { length: sessionData.dataSyncId.length }
        : null,
      results,
      verdict:
        results.account.ok && results.library.ok
          ? 'cookie sign-in works'
          : 'cookie sign-in did not validate',
    };
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    log('report written to', REPORT_PATH);
    log('verdict:', report.verdict);

    if (report.verdict === 'cookie sign-in works') {
      captured = true;
      await showMessage(contents, {
        type: 'info',
        title: 'Sign-in works',
        message:
          'Google sign-in works in Electron, and the cookies authenticate YouTube Music.',
        detail: [
          results.account.name
            ? `Account: ${results.account.name}${results.account.handle ? ` (${results.account.handle})` : ''}`
            : 'Account: signed in',
          `Library: ${results.library.sectionCount} sections, ${results.library.itemCount} items`,
          results.home.ok
            ? `Home: ${results.home.sectionCount} personalized sections`
            : `Home: failed (${results.home.error})`,
          '',
          `Report: ${REPORT_PATH}`,
        ].join('\n'),
        buttons: ['Close'],
        noLink: true,
      });
      app.quit();
    } else {
      validationFailed = true;
      await showMessage(contents, {
        type: 'warning',
        title: 'Sign-in captured but did not validate',
        message: results.client.ok
          ? 'Cookies were captured, but the account check failed.'
          : 'Cookies were captured, but the Innertube client could not start.',
        detail: [
          `account.getInfo: ${results.account.ok ? 'ok' : results.account.error}`,
          `music.getLibrary: ${results.library.ok ? 'ok' : results.library.error}`,
          `music.getHomeFeed: ${results.home.ok ? 'ok' : results.home.error}`,
          '',
          `Report: ${REPORT_PATH}`,
        ].join('\n'),
        buttons: ['Close'],
        noLink: true,
      });
    }
  } finally {
    captureBusy = false;
  }
}

function describeSections(items) {
  return (items || []).map((item) => {
    const contents = item.contents || [];
    const title =
      (item.header && item.header.title && txt(item.header.title)) ||
      txt(item.title);
    return {
      type: item.type,
      title,
      count: contents.length,
      itemTypes: [...new Set(contents.map((entry) => entry.type))],
      sample: contents.slice(0, 4).map((entry) => txt(entry.title)),
    };
  });
}

async function validate(sessionData) {
  const results = {
    client: { ok: false, error: '' },
    account: { ok: false, error: '' },
    library: { ok: false, error: '' },
    home: { ok: false, error: '' },
    brand: null,
  };

  let Innertube;
  try {
    ({ Innertube } = await import('youtubei.js'));
  } catch (err) {
    results.client.error = `youtubei.js import failed: ${errText(err)}`;
    return results;
  }

  let yt;
  try {
    yt = await withTimeout(
      Innertube.create({
        cookie: sessionData.cookie,
        visitor_data: sessionData.visitorData || undefined,
        retrieve_player: false,
        lang: 'en',
        location: 'US',
      }),
      45000,
      'Innertube.create'
    );
    results.client.ok = true;
  } catch (err) {
    results.client.error = errText(err);
    return results;
  }

  try {
    const info = await withTimeout(
      yt.account.getInfo(),
      30000,
      'account.getInfo'
    );
    const contents = (info.contents && info.contents.contents) || [];
    const account = contents.find((entry) => entry.type === 'AccountItem');
    results.account = {
      ok: true,
      name: txt(account && account.account_name),
      byline: txt(account && account.account_byline),
      handle: txt(account && account.channel_handle),
      hasChannel: !!(account && account.has_channel),
    };
  } catch (err) {
    results.account.error = errText(err);
  }

  try {
    const library = await withTimeout(
      yt.music.getLibrary(),
      45000,
      'music.getLibrary'
    );
    const sections = describeSections(library.contents);
    results.library = {
      ok: true,
      sectionCount: sections.length,
      itemCount: sections.reduce((total, section) => total + section.count, 0),
      sections,
    };
  } catch (err) {
    results.library.error = errText(err);
  }

  try {
    const home = await withTimeout(
      yt.music.getHomeFeed(),
      45000,
      'music.getHomeFeed'
    );
    const sections = describeSections(home.sections);
    results.home = {
      ok: true,
      sectionCount: sections.length,
      itemCount: sections.reduce((total, section) => total + section.count, 0),
      sections,
    };
  } catch (err) {
    results.home.error = errText(err);
  }

  if (sessionData.dataSyncId) {
    try {
      const brand = await withTimeout(
        Innertube.create({
          cookie: sessionData.cookie,
          visitor_data: sessionData.visitorData || undefined,
          on_behalf_of_user: sessionData.dataSyncId,
          retrieve_player: false,
          lang: 'en',
          location: 'US',
        }),
        45000,
        'Innertube.create (brand)'
      );
      const channels = await withTimeout(
        brand.account.getInfo(true),
        30000,
        'account.getInfo(true)'
      );
      results.brand = {
        ok: true,
        channelCount: channels.length,
        names: channels.map((channel) => txt(channel.account_name)),
      };
    } catch (err) {
      results.brand = { ok: false, error: errText(err) };
    }
  }

  return results;
}

process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

process.on('uncaughtException', (err) => {
  const text = errText(err);
  if (/EPIPE|broken pipe/i.test(text)) return;
  log('uncaught exception:', text);
});
process.on('unhandledRejection', (err) => {
  const text = errText(err);
  if (/EPIPE|broken pipe/i.test(text)) return;
  log('unhandled rejection:', text);
});

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'window') attachCapture(contents, 'window');
});

app.whenReady().then(() => {
  log('profile:', PROFILE_DIR);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([{ role: 'editMenu' }, { role: 'viewMenu' }])
  );
  createWindow();
});

app.on('window-all-closed', () => {
  app.quit();
});

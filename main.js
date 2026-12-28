'use strict';

const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  dialog,
  shell,
  Menu,
  globalShortcut,
  clipboard,
  session,
  safeStorage,
} = require('electron');

const {
  Store,
  sanitizeSettings,
  sanitizeHistory,
  sanitizeStats,
} = require('./lib/store');
const { DownloadManager } = require('./lib/downloads');
const account = require('./lib/account');
const discord = require('./lib/discord');
const music = require('./lib/ytmusic');
const { resolveAllowedOpenPath } = require('./lib/pathguard');
const { startServer } = require('./server');

// A terminal that launched the app can close its stdout/stderr pipe. Swallow the
// resulting EPIPE instead of letting a log line become an uncaught exception.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on('error', () => {});
}

// electron-updater is only needed for update checks/downloads; loading it on
// demand keeps its dependency tree out of startup before the window is shown.
let autoUpdater = null;
function getAutoUpdater() {
  if (!autoUpdater) {
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
  }
  return autoUpdater;
}

// Test builds and probes set MOCK_OS_POWER=true (or pass --mock-os-power) so the
// sleep timer's Sleep/Shutdown actions are logged but never reach the OS.
const MOCK_OS_POWER =
  process.env.MOCK_OS_POWER === 'true' || process.argv.includes('--mock-os-power');
if (MOCK_OS_POWER) {
  console.log('[system-power] Mock mode enabled; OS power commands will only be logged.');
}

// Automated probes cannot drive the native file picker. When this environment
// variable names a JSON file, app:import-data reads that file instead of
// opening the dialog but still runs the full validation, sanitize and reload
// path. No other code path reads it.
const TEST_IMPORT_PATH = process.env.JB_TEST_IMPORT_PATH || '';

const AUTH_PARTITION = 'persist:ytmusic-auth';
const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmusic.youtube.com';
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_WAIT_NOTICE_MS = 60 * 1000;
const LOGIN_CAPTURE_DELAY_MS = 1000;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let serverHandle = null;
let store = null;
let loginWindow = null;
let loginPromise = null;
let loginState = null;
let loginSuccessHandled = false;
let autoUpdaterStarted = false;
let updateProgressKey = -1;
const updateState = {
  status: 'idle',
  version: '',
  releaseName: '',
  releaseNotes: '',
  percent: 0,
  error: '',
};

function stateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return { width: 1480, height: 940 };
  }
}

function saveWindowState() {
  if (!mainWindow) return;
  const bounds = mainWindow.getNormalBounds();
  try {
    fs.writeFileSync(
      stateFile(),
      JSON.stringify({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        maximized: mainWindow.isMaximized(),
      })
    );
  } catch {
    // Non-fatal.
  }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function updateStoredAccount(info) {
  if (!store) return;
  store.update((data) => {
    data.account = {
      name: info?.name || '',
      email: info?.email || '',
      channelHandle: info?.channelHandle || '',
      savedAt: Number(info?.savedAt) || 0,
    };
  });
}

function accountStatus() {
  return {
    ...account.getAccountInfo(),
    useLoginForBrowse: store?.data?.settings?.useLoginForBrowse !== false,
    encryption: account.encryptionStatus(),
  };
}

function notifyAccountChanged() {
  send('account:changed', accountStatus());
}

function notifyDiscordChanged(status) {
  send('discord:changed', status || discord.getStatus());
}

function applyBrowseAuth() {
  const session =
    store?.data?.settings?.useLoginForBrowse !== false ? account.loadSession() : null;
  music.setAuth(session);
}

function clearBrowseCaches() {
  try {
    serverHandle?.clearBrowseCaches?.();
  } catch {
    // The server may not be running yet during boot.
  }
}

function clearAccountPlaylistCache() {
  try {
    serverHandle?.clearAccountPlaylistCache?.();
  } catch {
    // The server may not be running yet during boot.
  }
}

function isAuthFailure(error) {
  return /Page contents not found|You must be signed in|not signed in|\b401\b/i.test(
    String(error?.message || '')
  );
}

async function clearAuthPartition() {
  try {
    await session.fromPartition(AUTH_PARTITION).clearStorageData();
  } catch {
    // The partition may not exist yet.
  }
}

async function collectAuthCookies() {
  const ses = session.fromPartition(AUTH_PARTITION);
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
      } catch {
        // ytcfg is not ready yet.
      }
      return out;
    })()`);
    if (value && (value.visitorData || value.dataSyncId)) return value;
  } catch {
    // The page is navigating or ytcfg is not ready.
  }
  return null;
}

const LOGIN_NOTICE_CSS = `
#at-login-notice {
  position: fixed;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 14px;
  background: #1c1b1f;
  color: #f7f1f4;
  font: 13px/1.45 "Segoe UI", system-ui, sans-serif;
  box-shadow: 0 14px 44px rgba(0, 0, 0, 0.48);
}
#at-login-notice.error { border-color: #ff8f9c; }
#at-login-notice.loading {
  inset: 0;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: #0b0a0d;
  font-size: 15px;
  font-weight: 600;
  box-shadow: none;
}
#at-login-notice.loading::before {
  content: "";
  width: 18px;
  height: 18px;
  border: 2px solid rgba(255, 255, 255, 0.18);
  border-top-color: #f2c46d;
  border-radius: 50%;
  animation: at-login-spin 0.8s linear infinite;
}
@keyframes at-login-spin {
  to { transform: rotate(360deg); }
}
#at-login-notice button {
  flex: none;
  margin-left: auto;
  padding: 7px 13px;
  border: 0;
  border-radius: 999px;
  background: #f2c46d;
  color: #2a1c08;
  font: inherit;
  font-weight: 650;
  cursor: pointer;
}
#at-login-notice button.ghost {
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: transparent;
  color: #f7f1f4;
}
`;

const LOGIN_COVER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
html, body {
  margin: 0;
  height: 100%;
  overflow: hidden;
  background: #0b0a0d;
  color: #f7f1f4;
  font: 600 15px/1.45 "Segoe UI", system-ui, sans-serif;
}
body {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
}
.at-spinner {
  width: 18px;
  height: 18px;
  border: 2px solid rgba(255, 255, 255, 0.18);
  border-top-color: #f2c46d;
  border-radius: 50%;
  animation: at-spin 0.8s linear infinite;
}
@keyframes at-spin {
  to { transform: rotate(360deg); }
}
</style>
</head>
<body><div class="at-spinner"></div><div>Signing you in…</div></body>
</html>`;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function ensureLoginCover(state) {
  if (!state || state.settled) return null;
  if (state.cover) return state.cover;
  const win = state.window;
  if (!win || win.isDestroyed() || !win.contentView) return null;
  let view = null;
  try {
    view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    view.setBackgroundColor('#0b0a0d');
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
    win.contentView.addChildView(view);
  } catch (error) {
    console.warn('[account] Could not show the sign-in cover:', error.message);
    try {
      view?.webContents.close();
    } catch {
      // Already gone.
    }
    return null;
  }
  state.cover = view;
  state.coverFit = () => {
    if (!state.cover || win.isDestroyed()) return;
    if (!state.coverShown) {
      state.cover.setBounds({ x: 0, y: 0, width: 1, height: 1 });
      return;
    }
    const [width, height] = win.getContentSize();
    state.cover.setBounds({ x: 0, y: 0, width, height });
  };
  win.on('resize', state.coverFit);
  const coverUrl = `data:text/html;charset=utf-8,${encodeURIComponent(LOGIN_COVER_HTML)}`;
  view.webContents.loadURL(coverUrl).catch((error) => {
    console.warn('[account] Could not load the sign-in cover:', error.message);
  });
  return view;
}

function coverLoginWindow(state) {
  if (!state || state.settled || state.coverShown) return;
  if (!ensureLoginCover(state)) return;
  state.coverShown = true;
  clearTimeout(state.noticeTimer);
  state.noticeTimer = null;
  state.coverFit();
}

function uncoverLoginWindow(state) {
  if (!state?.coverShown) return;
  state.coverShown = false;
  state.coverFit?.();
}

function destroyLoginCover(state) {
  const view = state?.cover;
  if (!view) return;
  state.cover = null;
  state.coverShown = false;
  const win = state.window;
  if (state.coverFit && win && !win.isDestroyed()) {
    win.removeListener('resize', state.coverFit);
  }
  state.coverFit = null;
  try {
    win?.contentView?.removeChildView(view);
  } catch {
    // The window may already be gone.
  }
  try {
    view.webContents.close();
  } catch {
    // Already gone.
  }
}

function showLoginNotice(
  contents,
  message,
  { error = false, retry = false, dismiss = false, loading = false } = {}
) {
  if (!contents || contents.isDestroyed()) return;
  if (!loading) uncoverLoginWindow(loginState);
  contents.insertCSS(LOGIN_NOTICE_CSS).catch(() => {});
  const options = { message: String(message || ''), error, retry, dismiss, loading };
  contents
    .executeJavaScript(`(() => {
      const opts = ${JSON.stringify(options)};
      let el = document.getElementById('at-login-notice');
      if (!el) {
        el = document.createElement('div');
        el.id = 'at-login-notice';
        const parent = document.body || document.documentElement;
        if (!parent) return false;
        parent.appendChild(el);
      }
      el.className = opts.loading ? 'loading' : opts.error ? 'error' : '';
      el.textContent = opts.message;
      if (opts.retry) {
        const button = document.createElement('button');
        button.textContent = 'Try again';
        button.addEventListener('click', () => {
          el.remove();
          window.location.reload();
        });
        el.appendChild(button);
      } else if (opts.dismiss) {
        const button = document.createElement('button');
        button.className = 'ghost';
        button.textContent = 'Keep waiting';
        button.addEventListener('click', () => el.remove());
        el.appendChild(button);
      }
      return true;
    })()`)
    .catch(() => {});
}

function authHost(url) {
  return /(^|\.)(google\.com|youtube\.com|googleusercontent\.com|gstatic\.com)$/.test(hostOf(url));
}

function guardLoginNavigation(contents, win) {
  if (!contents) return;
  const guard = (event, url) => {
    if (!/^https:\/\//i.test(url)) {
      console.warn('[account] Blocked non-HTTPS login navigation');
      event.preventDefault();
      return;
    }
    const state = loginState;
    if (!state || state.window !== win) return;
    if (hostOf(url) === 'music.youtube.com') coverLoginWindow(state);
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
}

function handleLoginSuccess(win, url) {
  if (loginSuccessHandled) return;
  const state = loginState;
  if (!state || state.settled || state.captured) return;
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  if (hostOf(url || win.webContents.getURL()) !== 'music.youtube.com') return;
  loginSuccessHandled = true;
  showLoginNotice(win.webContents, 'Signing you in…', { loading: true });
  if (state.captureTimer) clearTimeout(state.captureTimer);
  state.captureTimer = setTimeout(() => {
    state.captureTimer = null;
    captureLogin(win.webContents).finally(() => {
      if (loginState === state && !state.settled && !state.captured) {
        loginSuccessHandled = false;
      }
    });
  }, LOGIN_CAPTURE_DELAY_MS);
}

function wireLoginContents(contents, win) {
  if (!contents) return;
  guardLoginNavigation(contents, win);
  contents.on('did-start-navigation', (details) => {
    if (!details || !details.isMainFrame || details.isSameDocument) return;
    if (hostOf(details.url) === 'music.youtube.com') coverLoginWindow(loginState);
  });
  contents.on('dom-ready', () => {
    if (hostOf(contents.getURL()) === 'music.youtube.com') {
      showLoginNotice(contents, 'Signing you in…', { loading: true });
    }
  });
  contents.on('did-finish-load', () => handleLoginSuccess(win, contents.getURL()));
  contents.on('did-navigate', (_event, url) => {
    if (hostOf(url) === 'music.youtube.com') {
      handleLoginSuccess(win, url);
    } else {
      uncoverLoginWindow(loginState);
    }
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) handleLoginSuccess(win, url);
  });
  contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
    if (isMainFrame) handleLoginSuccess(win, url);
  });
  contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (code === -3) return;
    console.warn('[account] Login page failed to load:', code, description, url);
    if (isMainFrame) uncoverLoginWindow(loginState);
  });
}

async function captureLogin(contents) {
  const state = loginState;
  if (!state || state.settled || state.captured || state.busy) return;
  if (!contents || contents.isDestroyed()) return;
  state.busy = true;
  try {
    let cookies = [];
    let names = new Set();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      cookies = await collectAuthCookies();
      names = new Set(cookies.map((cookie) => cookie.name));
      if (account.hasMinimumCookies(names)) break;
      await delay(1000);
      if (!loginState || loginState !== state || state.settled) return;
      if (!contents || contents.isDestroyed()) return;
    }
    if (!account.hasMinimumCookies(names)) {
      showLoginNotice(contents, 'Sign-in is not complete yet. Finish signing in to YouTube Music.', {
        error: true,
        retry: true,
      });
      return;
    }

    let cfg = null;
    for (let attempt = 0; attempt < 20 && !cfg; attempt += 1) {
      cfg = await readYtcfg(contents);
      if (!cfg?.visitorData) {
        cfg = null;
        await delay(500);
      }
      if (!loginState || loginState !== state || state.settled) return;
      if (!contents || contents.isDestroyed()) return;
    }
    if (!cfg?.visitorData) {
      showLoginNotice(contents, 'YouTube Music did not provide visitor data. Try reloading the page.', {
        error: true,
        retry: true,
      });
      return;
    }

    const dataSyncId = account.normalizeDataSyncId(cfg.dataSyncId);
    if (!dataSyncId) {
      showLoginNotice(contents, 'YouTube Music did not provide the account data sync id.', {
        error: true,
        retry: true,
      });
      return;
    }

    const candidate = {
      cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
      visitorData: cfg.visitorData,
      dataSyncId,
      userAgent: contents.getUserAgent(),
      savedAt: Date.now(),
    };
    if (!account.hasRequiredCookies(candidate.cookie)) {
      showLoginNotice(contents, 'The YouTube login cookies are incomplete. Try signing in again.', {
        error: true,
        retry: true,
      });
      return;
    }
    if (!candidate.userAgent) {
      showLoginNotice(contents, 'Could not read the browser user agent. Try reloading the page.', {
        error: true,
        retry: true,
      });
      return;
    }

    showLoginNotice(contents, 'Checking your YouTube Music account…', { loading: true });
    const info = await music.verifySession(candidate);
    if (!loginState || loginState !== state || state.settled || contents.isDestroyed()) return;
    const saved = account.saveSession({
      ...candidate,
      accountName: info.name,
      accountEmail: info.email,
      accountChannelHandle: info.channelHandle,
    });
    state.captured = true;
    showLoginNotice(contents, 'Signed in. Closing this window…', { loading: true });
    settleLogin(state, { ok: true, account: saved });
  } catch (error) {
    if (loginState === state && !state.settled) {
      showLoginNotice(contents, `Could not finish sign-in: ${error.message}`, {
        error: true,
        retry: true,
      });
    }
  } finally {
    state.busy = false;
  }
}

function settleLogin(state, result, { clearPartition = false } = {}) {
  if (!state || state.settled) return;
  state.settled = true;
  clearTimeout(state.timeout);
  clearTimeout(state.noticeTimer);
  if (state.captureTimer) clearTimeout(state.captureTimer);
  destroyLoginCover(state);
  if (loginState === state) loginState = null;
  if (loginWindow === state.window) loginWindow = null;
  if (state.window && !state.window.isDestroyed()) {
    state.window.close();
  }
  if (result.ok && result.account) {
    updateStoredAccount(result.account);
    applyBrowseAuth();
    clearBrowseCaches();
  }
  const finish = () => {
    loginPromise = null;
    if (typeof state.resolve === 'function') state.resolve(result);
    notifyAccountChanged();
  };
  if (clearPartition) {
    clearAuthPartition().finally(finish);
  } else {
    finish();
  }
}

function startLogin() {
  if (loginPromise) {
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.focus();
    return loginPromise;
  }

  const state = {
    window: null,
    resolve: null,
    settled: false,
    busy: false,
    captured: false,
    cancelled: false,
    cover: null,
    coverShown: false,
    coverFit: null,
    timeout: null,
    noticeTimer: null,
    captureTimer: null,
  };
  loginPromise = new Promise((resolve) => {
    state.resolve = resolve;
  });
  loginState = state;
  loginSuccessHandled = false;

  clearAuthPartition()
    .catch(() => {})
    .then(() => {
      if (state.settled) return;
      let win;
      try {
        win = new BrowserWindow({
          width: 500,
          height: 700,
          minWidth: 420,
          minHeight: 560,
          parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
          modal: false,
          show: false,
          frame: true,
          autoHideMenuBar: true,
          backgroundColor: '#0b0a0d',
          title: 'Sign in to YouTube Music',
          webPreferences: {
            partition: AUTH_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
            spellcheck: false,
          },
        });
      } catch (error) {
        settleLogin(
          state,
          { ok: false, error: `Could not open the sign-in window: ${error.message}` },
          { clearPartition: true }
        );
        return;
      }

      state.window = win;
      loginWindow = win;
      win.setMenuBarVisibility(false);
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (authHost(url)) {
          console.log('[account] setWindowOpenHandler denied auth popup; navigating login window');
          win.loadURL(url).catch(() => {
            // Ignore navigation errors; did-navigate still fires for valid URLs.
          });
          return { action: 'deny' };
        }
        console.log('[account] setWindowOpenHandler denied non-auth popup; opening externally');
        if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => {});
        return { action: 'deny' };
      });
      win.once('ready-to-show', () => win.show());
      win.on('close', () => {
        state.cancelled = true;
      });
      win.on('closed', () => {
        if (loginWindow === win) loginWindow = null;
        if (!state.settled) {
          settleLogin(state, { ok: false, cancelled: true }, { clearPartition: true });
        }
      });
      win.webContents.on('render-process-gone', (_event, details) => {
        console.warn('[account] Login renderer exited:', details.reason);
      });
      wireLoginContents(win.webContents, win);
      ensureLoginCover(state);

      state.timeout = setTimeout(() => {
        settleLogin(
          state,
          { ok: false, error: 'Sign-in timed out. Please try again.' },
          { clearPartition: true }
        );
      }, LOGIN_TIMEOUT_MS);
      state.noticeTimer = setTimeout(() => {
        if (!state.settled && !state.captured && win && !win.isDestroyed()) {
          showLoginNotice(win.webContents, 'Still waiting for sign-in...', { dismiss: true });
        }
      }, LOGIN_WAIT_NOTICE_MS);

      win.loadURL(LOGIN_URL).catch((error) => {
        if (state.settled) return;
        if (
          state.cancelled ||
          win.isDestroyed() ||
          win.webContents.isDestroyed() ||
          error.code === 'ERR_ABORTED'
        ) {
          settleLogin(state, { ok: false, cancelled: true }, { clearPartition: true });
          return;
        }
        settleLogin(
          state,
          { ok: false, error: `Could not open the sign-in page: ${error.message}` },
          { clearPartition: true }
        );
      });
    });

  return loginPromise;
}

async function logoutInternal() {
  if (loginState) {
    settleLogin(loginState, { ok: false, cancelled: true }, { clearPartition: true });
  }
  await clearAuthPartition();
  account.clearSession();
  updateStoredAccount(account.signedOutInfo());
  applyBrowseAuth();
  clearBrowseCaches();
  clearAccountPlaylistCache();
  const info = accountStatus();
  send('account:changed', info);
  return { ok: true, account: info };
}

async function switchAccount() {
  await logoutInternal();
  return startLogin();
}

async function verifySavedSession(saved) {
  try {
    const info = await music.verifySession(saved);
    if (
      info.name !== saved.accountName ||
      info.email !== saved.accountEmail ||
      info.channelHandle !== saved.accountChannelHandle
    ) {
      const updated = {
        ...saved,
        accountName: info.name,
        accountEmail: info.email,
        accountChannelHandle: info.channelHandle,
        savedAt: Date.now(),
      };
      const publicInfo = account.saveSession(updated);
      updateStoredAccount(publicInfo);
      applyBrowseAuth();
      clearBrowseCaches();
      notifyAccountChanged();
    }
  } catch (error) {
    if (isAuthFailure(error)) {
      await clearAuthPartition();
      account.clearSession();
      updateStoredAccount(account.signedOutInfo());
      applyBrowseAuth();
      clearBrowseCaches();
      clearAccountPlaylistCache();
      notifyAccountChanged();
    } else {
      console.warn('[account] Saved session could not be verified:', error.message);
    }
  }
}

async function createWindow() {
  const saved = loadWindowState();
  const iconPath = path.join(__dirname, 'build', 'icon.ico');

  mainWindow = new BrowserWindow({
    width: Math.max(saved.width || 1480, 1100),
    height: Math.max(saved.height || 940, 720),
    x: saved.x,
    y: saved.y,
    minWidth: 1100,
    minHeight: 720,
    frame: false,
    show: false,
    backgroundColor: '#0b0a0d',
    title: 'Just Beat',
    icon: fs.existsSync(iconPath) ? iconPath : path.join(__dirname, 'renderer', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // The sleep timer must fire while the window is minimized or occluded;
      // Chromium's background timer throttling would delay it.
      backgroundThrottling: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  if (saved.maximized) mainWindow.maximize();

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    if (input.key !== 'F11' && input.code !== 'F11') return;
    event.preventDefault();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  const sendWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    send('win:state', {
      maximized: mainWindow.isMaximized(),
      fullscreen: mainWindow.isFullScreen(),
    });
  };
  mainWindow.on('maximize', sendWindowState);
  mainWindow.on('unmaximize', sendWindowState);
  mainWindow.on('enter-full-screen', sendWindowState);
  mainWindow.on('leave-full-screen', sendWindowState);
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  mainWindow.on('close', saveWindowState);
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (loginState) {
      settleLogin(loginState, { ok: false, cancelled: true }, { clearPartition: true });
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${serverHandle.port}`)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  await mainWindow.loadURL(`http://127.0.0.1:${serverHandle.port}`);
}

async function boot() {
  Menu.setApplicationMenu(null);
  app.setAppUserModelId('io.github.nas1goreng.justbeat');

  store = new Store(path.join(app.getPath('userData'), 'library.json'));
  account.init({ dir: app.getPath('userData'), safeStorage });
  discord.init({
    dir: app.getPath('userData'),
    safeStorage,
    openExternal: (url) => shell.openExternal(url),
    getSettings: () => store?.data?.settings || {},
    onChange: (status) => notifyDiscordChanged(status),
  });
  const savedSession = account.loadSession();
  if (savedSession) {
    updateStoredAccount({
      name: savedSession.accountName,
      email: savedSession.accountEmail,
      channelHandle: savedSession.accountChannelHandle,
      savedAt: savedSession.savedAt,
    });
  } else {
    updateStoredAccount(account.signedOutInfo());
  }
  applyBrowseAuth();

  const defaultDownloadDir = path.join(app.getPath('music'), 'Just Beat');
  if (!store.data.settings.downloadDir) {
    store.patchSettings({ downloadDir: defaultDownloadDir });
  }
  try {
    fs.mkdirSync(store.data.settings.downloadDir, { recursive: true });
  } catch {
    store.patchSettings({ downloadDir: defaultDownloadDir });
  }

  const downloads = new DownloadManager(
    store,
    () => store.data.settings.downloadDir || defaultDownloadDir,
    () => path.join(app.getPath('userData'), 'covers')
  );
  serverHandle = await startServer({
    store,
    downloads,
    cacheDir: path.join(app.getPath('userData'), 'image-cache'),
    coversDir: path.join(app.getPath('userData'), 'covers'),
    audioCacheDir: path.join(app.getPath('userData'), 'audio-cache'),
    accountPlaylistsCachePath: path.join(app.getPath('userData'), 'account-playlists-cache.json'),
  });
  global.downloads = downloads;

  // A signed-out start must not leave a previous account's sidebar cache on
  // disk. Expiry and explicit sign-out delete it through the same handle.
  if (!savedSession) clearAccountPlaylistCache();

  await createWindow();
  registerMediaKeys();

  if (savedSession) {
    verifySavedSession(savedSession).catch((error) => {
      console.warn('[account] Saved session verification failed:', error.message);
    });
  }
}

function updateSnapshot() {
  return { ...updateState, currentVersion: app.getVersion() };
}

function pushUpdateEvent(type, payload = {}) {
  send('updates:event', { type, ...payload, currentVersion: app.getVersion() });
}

function normalizeReleaseNotes(notes) {
  let text = '';
  if (Array.isArray(notes)) {
    text = notes
      .map((entry) => {
        if (!entry) return '';
        if (typeof entry === 'string') return entry;
        const heading = entry.version ? `v${entry.version}` : '';
        return [heading, entry.note || entry.releaseNotes || ''].filter(Boolean).join('\n');
      })
      .filter(Boolean)
      .join('\n\n');
  } else if (notes) {
    text = String(notes);
  }
  return text.slice(0, 40000);
}

function releaseInfo(info) {
  return {
    version: String(info?.version || ''),
    releaseName: String(info?.releaseName || ''),
    releaseNotes: normalizeReleaseNotes(info?.releaseNotes),
  };
}

function initAutoUpdater() {
  if (autoUpdaterStarted) return;
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) return;
  autoUpdaterStarted = true;
  const updater = getAutoUpdater();

  updater.on('update-available', (info) => {
    if (updateState.status === 'downloading' || updateState.status === 'downloaded') return;
    const release = releaseInfo(info);
    Object.assign(updateState, {
      status: 'available',
      ...release,
      percent: 0,
      error: '',
    });
    updateProgressKey = -1;
    pushUpdateEvent('available', { info: release });
  });

  updater.on('update-not-available', (info) => {
    if (updateState.status === 'downloading' || updateState.status === 'downloaded') return;
    updateState.status = 'none';
    updateState.version = String(info?.version || '');
    updateState.percent = 0;
    updateState.error = '';
    pushUpdateEvent('none', { version: updateState.version });
  });

  updater.on('download-progress', (progress) => {
    if (updateState.status === 'downloaded') return;
    const percent = Math.max(0, Math.min(100, Math.floor(Number(progress?.percent) || 0)));
    updateState.status = 'downloading';
    updateState.percent = percent;
    updateState.error = '';
    if (percent === updateProgressKey) return;
    updateProgressKey = percent;
    pushUpdateEvent('progress', {
      percent,
      transferred: Number(progress?.transferred) || 0,
      total: Number(progress?.total) || 0,
    });
  });

  updater.on('update-downloaded', (info) => {
    const release = releaseInfo(info);
    updateState.status = 'downloaded';
    updateState.version = release.version || updateState.version;
    updateState.percent = 100;
    updateState.error = '';
    pushUpdateEvent('downloaded', { info: { version: updateState.version } });
  });

  updater.on('error', (error) => {
    if (updateState.status === 'downloaded') return;
    const message = error?.message || String(error);
    const wasDownloading = updateState.status === 'downloading';
    const retryable = wasDownloading || Boolean(updateState.version);
    updateState.status = retryable ? 'available' : 'error';
    updateState.error = message;
    console.warn('[updates] Update failed:', message);
    pushUpdateEvent('error', { message, downloading: wasDownloading });
  });

  updater.checkForUpdates().catch((error) => {
    console.warn('[updates] Could not check for updates:', error?.message || String(error));
  });
}

function registerMediaKeys() {
  const keys = [
    ['MediaPlayPause', 'media:playpause'],
    ['MediaNextTrack', 'media:next'],
    ['MediaPreviousTrack', 'media:previous'],
    ['MediaStop', 'media:stop'],
  ];
  for (const [key, channel] of keys) {
    try {
      globalShortcut.register(key, () => send(channel));
    } catch {
      // Another application may own the media key.
    }
  }
}

ipcMain.on('win:minimize', () => mainWindow?.minimize());
ipcMain.on('win:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('win:close', () => mainWindow?.close());

ipcMain.handle('win:isMaximized', () => mainWindow?.isMaximized() ?? false);
ipcMain.handle('win:isFullScreen', () => mainWindow?.isFullScreen() ?? false);

ipcMain.handle('dialog:chooseFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your download folder',
    defaultPath: store?.data?.settings?.downloadDir || app.getPath('music'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const folder = result.filePaths[0];
  store?.patchSettings({ downloadDir: folder });
  return folder;
});

// shell:openPath is a privileged bridge. Only the download folder and the
// app's own data folders may be opened, and never an executable. Anything else
// is a renderer bug or a compromised page, so reject it before Electron hands
// the path to the OS shell.
function allowedOpenDirs() {
  const dirs = [];
  const downloadDir = store?.data?.settings?.downloadDir;
  if (typeof downloadDir === 'string' && downloadDir.trim()) dirs.push(downloadDir);
  for (const name of ['userData', 'logs']) {
    try {
      dirs.push(app.getPath(name));
    } catch {
      // The logs path needs a ready app on some platforms.
    }
  }
  return dirs;
}

ipcMain.handle('shell:openPath', async (event, target) => {
  const resolved = resolveAllowedOpenPath(target, allowedOpenDirs());
  if (!resolved) {
    console.warn('[shell] Blocked openPath request');
    return 'Path is not allowed';
  }
  return shell.openPath(resolved);
});

ipcMain.handle('shell:openExternal', async (event, url) => {
  if (!/^https?:\/\//.test(String(url || ''))) return false;
  await shell.openExternal(url);
  return true;
});

ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:get-version', () => app.getVersion());

ipcMain.handle('app:export-data', async () => {
  if (!store) return { success: false, error: 'unavailable' };
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')}`;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Just Beat backup',
    defaultPath: path.join(app.getPath('documents'), `JustBeat-Backup-${stamp}.json`),
    filters: [{ name: 'JSON backup', extensions: ['json'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  try {
    // Flush a pending debounced save so the copy matches what is on screen.
    store.flush();
    if (path.resolve(result.filePath) !== path.resolve(store.file)) {
      fs.copyFileSync(store.file, result.filePath);
    }
    return { success: true, filePath: result.filePath };
  } catch (error) {
    console.warn('[backup] Export failed:', error.message);
    return { success: false, error: 'write-failed' };
  }
});

ipcMain.handle('app:import-data', async () => {
  if (!store) return { success: false, error: 'unavailable' };
  let sourcePath = '';
  if (TEST_IMPORT_PATH) {
    sourcePath = TEST_IMPORT_PATH;
  } else {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Just Beat backup',
      filters: [{ name: 'JSON backup', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    sourcePath = result.filePaths[0];
  }
  let raw = '';
  let data = null;
  try {
    raw = fs.readFileSync(sourcePath, 'utf8');
    data = JSON.parse(raw);
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !Array.isArray(data.playlists) ||
      !Array.isArray(data.liked)
    ) {
      return { success: false, error: 'invalid' };
    }
  } catch {
    return { success: false, error: 'invalid' };
  }
  try {
    // Normalize settings, stats and listening history before they reach
    // library.json. Unknown settings keys, wrong types and out-of-range values
    // fall back to defaults; history keeps real legacy dates/timing only.
    data.settings = sanitizeSettings(data.settings);
    data.history = sanitizeHistory(data.history);
    data.stats = sanitizeStats(data.stats);
    fs.mkdirSync(path.dirname(store.file), { recursive: true });
    const tmp = `${store.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, store.file);
    // Swap the in-memory store before its pending debounced save can write the
    // old library over the restored file.
    store.reload();
    if (global.downloads?.syncSettings) global.downloads.syncSettings();
    // Cache limits, auth-aware browsing and memoized caches must follow the
    // restored settings immediately, not only on the next PATCH.
    if (serverHandle?.syncSettingsFromStore) await serverHandle.syncSettingsFromStore();
    return { success: true };
  } catch (error) {
    console.warn('[backup] Import failed:', error.message);
    return { success: false, error: 'write-failed' };
  }
});

ipcMain.handle('updates:state', () => updateSnapshot());
ipcMain.handle('updates:check', async () => {
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    return { ok: false, dev: true, version: app.getVersion() };
  }
  try {
    const result = await getAutoUpdater().checkForUpdates();
    return {
      ok: true,
      available: Boolean(result?.isUpdateAvailable),
      version: app.getVersion(),
      latestVersion: result?.updateInfo?.version || '',
    };
  } catch (error) {
    return {
      ok: false,
      version: app.getVersion(),
      error: error?.message || String(error),
    };
  }
});
ipcMain.handle('app:start-update-download', async () => {
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    return { ok: false, dev: true };
  }
  if (updateState.status === 'downloading') return { ok: true, status: 'downloading' };
  if (updateState.status === 'downloaded') return { ok: true, status: 'downloaded' };
  updateState.status = 'downloading';
  updateState.percent = 0;
  updateState.error = '';
  updateProgressKey = -1;
  pushUpdateEvent('progress', { percent: 0 });
  getAutoUpdater().downloadUpdate().catch((error) => {
    console.warn('[updates] Download failed:', error?.message || String(error));
  });
  return { ok: true, status: 'downloading' };
});
ipcMain.handle('app:install-update', () => {
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) return false;
  if (updateState.status !== 'downloaded') return false;
  setImmediate(() => getAutoUpdater().quitAndInstall(false, true));
  return true;
});
ipcMain.handle('account:status', () => accountStatus());
ipcMain.handle('account:login', () => startLogin());
ipcMain.handle('account:logout', () => logoutInternal());
ipcMain.handle('account:switch', () => switchAccount());
ipcMain.handle('discord:status', () => discord.getStatus());
ipcMain.handle('discord:login', () => discord.startLogin());
ipcMain.handle('discord:logout', () => discord.logout());
ipcMain.handle('discord:update-presence', (event, payload) => discord.updatePresence(payload));
ipcMain.handle('clipboard:writeText', (event, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});
ipcMain.handle('app:system-power-status', () => ({
  mocked: MOCK_OS_POWER,
  platform: process.platform,
}));
ipcMain.handle('app:system-power', (event, payload) => {
  const action = payload?.action;
  if (action !== 'shutdown' && action !== 'sleep') {
    return { ok: false, error: 'invalid-action' };
  }
  const command =
    action === 'shutdown'
      ? 'shutdown /s /t 0'
      : 'rundll32.exe powrprof.dll,SetSuspendState 0,1,0';
  if (MOCK_OS_POWER) {
    console.log(`[Mock System Power] Would have executed: ${command}`);
    return { ok: true, mocked: true };
  }
  if (process.platform !== 'win32') {
    console.warn(`[system-power] ${action} is only supported on Windows.`);
    return { ok: false, error: 'unsupported-platform' };
  }
  exec(command, { windowsHide: true }, (error) => {
    if (error) console.warn(`[system-power] "${command}" failed:`, error.message);
  });
  console.log(`[system-power] Executed "${command}"`);
  return { ok: true, action, dryRun: false };
});
ipcMain.handle('app:paths', () => ({
  userData: app.getPath('userData'),
  music: app.getPath('music'),
  downloadDir: store?.data?.settings?.downloadDir || '',
  testImportPath: TEST_IMPORT_PATH,
}));

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('before-quit', () => discord.shutdown());

app.whenReady()
  .then(async () => {
    await boot();
    initAutoUpdater();
  })
  .catch((error) => {
    dialog.showErrorBox('Just Beat failed to start', error?.stack || String(error));
    app.quit();
  });

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  globalShortcut.unregisterAll();
  store?.flush();
  serverHandle?.server?.close();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverHandle) createWindow();
});

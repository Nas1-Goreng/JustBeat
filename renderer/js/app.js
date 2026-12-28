import { icon, iconFill, hydrateIcons } from './icons.js';
import {
  artImg,
  artPrimary,
  hydrateArtwork,
  imageSrc,
  initArtwork,
  setArtwork,
} from './artwork.js';
import {
  state,
  on,
  emit,
  loadLibrary,
  applyTheme,
  isLiked,
  toggleLike,
  patchSettings,
  invalidateSettingsPatches,
  flushSettingsWrites,
  resetSettingsWrites,
  createPlaylist,
  updatePlaylist,
  deletePlaylist,
  addToPlaylist,
  addTracksToPlaylist,
  removeFromPlaylist,
  addToAccountPlaylist,
  addTracksToAccountPlaylist,
  removeFromAccountPlaylist,
  trackRemovalInfo,
  deleteDownload,
  deleteDownloads,
  deleteAccountPlaylist,
  toggleSavedAlbum,
  toggleSavedArtist,
  saveRemotePlaylist,
  refreshDownloads,
  queuePlaylistDownloads,
  cancelAllDownloads,
  addSearchHistory,
  removeSearchHistory,
  clearHistory,
  setRoute,
  goBack,
  goForward,
  applyAccountStatus,
  loadAccount,
  loadAccountPlaylists,
  loadAccountPlaylistsFromCache,
  loadAccountHistory,
  loadAccountLiked,
  loadAccountLibrary,
  signInAccount,
  signOutAccount,
  switchAccount,
  applyDiscordStatus,
  loadDiscord,
  signInDiscord,
  signOutDiscord,
  syncDiscordPresence,
  discordArtistThumb,
  ensureDiscordArtistThumb,
  artistThumb,
  ensureArtistThumb,
  sanitizeHistoryTrack,
  isPlaylistEditing,
  whenPlaylistIdle,
  syncPlaylist,
  playlistAccountMismatch,
  playlistAccountLockReason,
  canSyncPlaylists,
  isOwnedPlaylistPage,
  playlistReorderState,
  livePageReorderState,
  setPlaylistReorderUnlocked,
  setPlaylistDragging,
  movePlaylistTrackLocally,
  movePageTrackLocally,
  restorePlaylistOrder,
  enqueuePlaylistReorder,
  adoptPlaylistMirror,
} from './state.js';
import {
  accentFromImage,
  api,
  esc,
  fmtTime,
  fmtBytes,
  maskEmail,
  placeholderGradient,
  debounce,
  qs,
  qsa,
  copyText,
  skeletonRows,
  skeletonCards,
  isTrackId,
  lyricTypography,
  motionMs,
} from './util.js';
import * as player from './player.js';
import { listeningStatsModel, safeArtistAccent, safeTrackAccent } from './stats.js';
import * as views from './views.js';
import * as sleepTimer from './sleep-timer.js';
import * as fullBg from './full-bg.js';
import * as kawarpPreview from './kawarp-preview.js';
import { buildArtistCatalog, createArtistCatalogLoader } from './artist-catalog.js';

const $ = (selector, root = document) => qs(selector, root);

let suggestionToken = 0;
let searchDebounce = null;
let seekDragging = false;
let barVolumeDragging = false;
let fullVolumeOpen = false;
let fullVolumeDragging = false;
let lastActiveLyric = -2;
let noLyricsCenterTimer = null;
let fullCoverCentered = false;
let coverCenteredByUser = false;
const NO_LYRICS_CENTER_DELAY_MS = 5000;
const LYRIC_FOLLOW_RESUME_MS = 3000;
const LYRIC_VISIBLE_RATIO = 0.1;
const LYRIC_VISIBLE_MIN_PX = 3;
// Pair a genuine wheel/touch/drag/key gesture with the scroll it causes. Keep
// the window generous: a compositor hitch can delay the scroll event well past
// a couple of frames, and a missed pause makes follow snap the list back.
const LYRIC_INPUT_WINDOW_MS = 1000;
// Programmatic lyric centering is a short ease-out scroll so the active line
// glides into place instead of jumping. One animation per scroller; a new line
// retargets from the current offset and manual input cancels it.
const LYRIC_SCROLL_DURATION_MS = 400;
const lyricScrollAnimations = new WeakMap();
const LYRIC_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);
let lyricFollow = true;
let lyricResumeTimer = null;
let lyricFollowPausedBy = null;
let lyricInputAt = 0;
let lyricPointerAnchor = null;
let menuState = null;
let modalResolve = null;
let pendingTrackForPlaylist = null;
let pendingPlaylistTracks = null;
let pendingArtistAction = null;
const artistIdsByName = new Map();
let accentPatchTimer = null;
let eqPatchTimer = null;
const rangeSettingTimers = new Map();
let initialized = false;
let trackDrag = null;
let suppressTrackClickUntil = 0;
const playlistSyncs = new Set();
let routeLoadToken = 0;
let searchLoadToken = 0;
let homeLoadToken = 0;
let pendingHomeRefresh = false;

function homeDayKey(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function homeDayChanged() {
  return Boolean(state.home?.quickPicksDay && state.home.quickPicksDay !== homeDayKey());
}

// Daily Quick picks only rotate when the local calendar day changes (or when
// Home is explicitly invalidated, e.g. Clear listening history/account switch).
// Plays and listening flushes during the day must not reload or repaint Home.
function homePicksNeedRefresh() {
  return homeDayChanged();
}
let moodLoadToken = 0;
let pollingDownloads = false;
const lastAnnouncedDownloadStatus = new Map();
let lastViewRouteKey = '';

const isPlayable = (item) =>
  ['song', 'video', 'non_music_track', 'episode'].includes(item?.type) && isTrackId(item?.id);
const isCardLink = (item) => ['album', 'artist', 'playlist', 'podcast_show', 'local', 'mix'].includes(item?.type);

// Shipped defaults for the Settings sections added in the full-player background,
// lyrics typography and sleep-default pass. They mirror lib/store.js and
// renderer/js/state.js and back the section-only "Reset to defaults" actions.
const SETTINGS_DEFAULTS = Object.freeze({
  kawarpReactive: true,
  kawarpAnimationSpeed: 1,
  kawarpBlurPasses: 8,
  kawarpWarpIntensity: 0.65,
  kawarpAudioReactivity: 0.6,
  kawarpSaturation: 1.5,
  lyricsAutoFollow: true,
  lyricsFontSize: 'medium',
  lyricsFontSizeCustom: null,
  lyricsLineSpacing: 'normal',
  lyricsLineSpacingCustom: null,
  sleepDefaultFadeSeconds: 10,
  sleepDefaultAction: 'pause',
  sleepDefaultWaitTrackEnd: true,
  sleepDefaultCountSkipped: true,
  motionSpeed: 1,
  downloadMaxConcurrent: 2,
  sidebarWidth: 'normal',
  showExplicitBadge: true,
  showTrackNumbers: true,
});
const KAWARP_SETTING_KEYS = [
  'kawarpReactive',
  'kawarpAnimationSpeed',
  'kawarpBlurPasses',
  'kawarpWarpIntensity',
  'kawarpAudioReactivity',
  'kawarpSaturation',
];
const LYRIC_SETTING_KEYS = [
  'lyricsAutoFollow',
  'lyricsFontSize',
  'lyricsFontSizeCustom',
  'lyricsLineSpacing',
  'lyricsLineSpacingCustom',
];
const SLEEP_DEFAULT_KEYS = [
  'sleepDefaultFadeSeconds',
  'sleepDefaultAction',
  'sleepDefaultWaitTrackEnd',
  'sleepDefaultCountSkipped',
];
const MOTION_SETTING_KEYS = ['motionSpeed'];
const DOWNLOAD_CONCURRENCY_KEYS = ['downloadMaxConcurrent'];
const INTERFACE_SETTING_KEYS = ['sidebarWidth', 'showExplicitBadge', 'showTrackNumbers'];
const SETTINGS_DETAIL_IDS = new Set(Object.keys(views.SETTINGS_DETAIL_PAGES));
let listeningStatsRange = '30d';
let listeningStatsSource = 'all';
const ARTIST_CATALOG_LOAD_ERROR = 'Could not load the artist catalog.';
const artistCatalogLoader = createArtistCatalogLoader();
let artistCatalog = null;
let artistCatalogLoading = false;
let artistCatalogError = '';
let artistCatalogToken = 0;
let artistFlowId = '';
let artistReturnState = null;
let artistPagePending = null;
let settingsReturnFocusPage = '';
let lastSettingsPage = '';

function isArtistRouteName(name) {
  return name === 'artist' || name === 'artist-songs';
}

function settingsPageId(route = state.route) {
  if (route?.name !== 'settings') return '';
  const page = route.params?.page;
  return SETTINGS_DETAIL_IDS.has(page) ? page : '';
}
// These controls patch the DOM in place instead of rebuilding Settings, so a
// slider drag never resets the live preview or scroll position.
const IN_PLACE_TOGGLE_KEYS = new Set([
  'kawarpReactive',
  'lyricsAutoFollow',
  'sleepDefaultWaitTrackEnd',
  'sleepDefaultCountSkipped',
  'showExplicitBadge',
  'showTrackNumbers',
]);
const IN_PLACE_SELECT_KEYS = new Set(['sleepDefaultAction', 'sidebarWidth']);
const RANGE_INTEGER_KEYS = new Set([
  'kawarpBlurPasses',
  'lyricsFontSizeCustom',
  'sleepDefaultFadeSeconds',
  'downloadMaxConcurrent',
]);

function settingsGroupDefaults(keys) {
  const patch = {};
  keys.forEach((key) => {
    patch[key] = SETTINGS_DEFAULTS[key];
  });
  return patch;
}

// Lyric typography lives in CSS variables on the root so every lyric surface
// (sidebar, Full Player and the Settings preview) repaints in place without a
// re-render or a layout transition.
function applyLyricSettings() {
  const typography = lyricTypography(state.settings);
  const root = document.documentElement;
  root.style.setProperty('--lyric-base', `${typography.base}px`);
  root.style.setProperty('--lyric-full', `${typography.full}px`);
  root.style.setProperty('--lyric-spacing', String(typography.spacing));
  if (state.settings.lyricsAutoFollow === false) {
    clearLyricResumeTimer();
    lyricFollow = false;
    lyricFollowPausedBy = null;
    // Stop an in-flight centering animation right where it is instead of
    // letting it keep scrolling after auto-follow was turned off.
    lyricScrollers().forEach(cancelLyricScrollMotion);
  }
}

function lyricAutoFollowEnabled() {
  return state.settings.lyricsAutoFollow !== false;
}

// Motion speed is a unitless multiplier on the root. CSS derives every motion
// token from it (`--motion-*: calc(base * var(--motion-speed))`) and JS asks
// util.motionMs() for its own timers, so values above 1 move slower and below
// 1 move faster, live, without rebuilding any surface.
function clampMotionSpeed(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 1;
  return Math.min(2, Math.max(0.5, Math.round(numeric * 100) / 100));
}

function applyMotionSettings() {
  const speed = clampMotionSpeed(state.settings.motionSpeed);
  document.documentElement.style.setProperty('--motion-speed', String(speed));
}

// Interface width presets and visibility classes live on the root/body so a
// settings change repaints in place. The chosen width is written to
// `--sidebar-pref`; `--sidebar-w` derives from it so the responsive breakpoint
// can cap the wide preset on narrow windows without horizontal overflow.
function applyInterfaceSettings() {
  const width = ['slim', 'normal', 'wide'].includes(state.settings.sidebarWidth)
    ? state.settings.sidebarWidth
    : 'normal';
  const px = width === 'slim' ? 220 : width === 'wide' ? 310 : 236;
  document.documentElement.style.setProperty('--sidebar-pref', `${px}px`);
  document.documentElement.dataset.sidebarWidth = width;
  document.body.classList.toggle('hide-explicit', state.settings.showExplicitBadge === false);
  document.body.classList.toggle('hide-track-numbers', state.settings.showTrackNumbers === false);
}

function clampDownloadConcurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 2;
  return Math.min(10, Math.max(1, Math.round(number)));
}

function rangeSettingValue(key) {
  if (key === 'lyricsFontSizeCustom') return lyricTypography(state.settings).base;
  if (key === 'lyricsLineSpacingCustom') return lyricTypography(state.settings).spacing;
  return state.settings[key];
}

// A slider drag persists through a short debounce. A preset, reset or preset
// button click for the same key must cancel that pending write first so the
// stale drag value cannot land after the click.
function cancelRangePatches(keys) {
  keys.forEach((key) => {
    const timer = rangeSettingTimers.get(key);
    if (timer) clearTimeout(timer);
    rangeSettingTimers.delete(key);
  });
  // Also invalidate any coalesced or in-flight write for these keys so a slow
  // slider PATCH cannot land after the preset/reset that replaced it.
  invalidateSettingsPatches(keys);
}

function updateRangeFill(input, value) {
  if (!input) return;
  const min = Number(input.min);
  const max = Number(input.max);
  const numeric = Number(value);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min || !Number.isFinite(numeric)) {
    return;
  }
  const percent = Math.min(100, Math.max(0, ((numeric - min) / (max - min)) * 100));
  input.style.setProperty('--fill', `${Math.round(percent * 10) / 10}%`);
}

// Reflect the live settings object into the Appearance/Playback controls that
// the in-place handlers own. Called on settings:changed and after each drag.
function patchExpandedSettingsUi() {
  if (state.route.name !== 'settings') return;
  const root = $('#view');
  if (!root) return;
  IN_PLACE_TOGGLE_KEYS.forEach((key) => {
    const control = root.querySelector(`.toggle[data-key="${key}"]`);
    if (!control) return;
    const value = state.settings[key] !== false;
    control.classList.toggle('on', value);
    control.setAttribute('aria-checked', String(value));
  });
  root.querySelectorAll('[data-action="settings-range"]').forEach((input) => {
    // Never fight an active drag or keyboard adjustment: the user's own
    // input handler already owns this control until it loses focus.
    if (document.activeElement === input) return;
    const key = input.dataset.key;
    const value = Number(rangeSettingValue(key));
    if (!Number.isFinite(value)) return;
    input.value = String(value);
    updateRangeFill(input, value);
    const label = root.querySelector(`[data-range-value="${key}"]`);
    if (label) label.textContent = views.formatSettingValue(key, value);
  });
  const speed = Number(state.settings.kawarpAnimationSpeed);
  root.querySelectorAll('[data-action="kawarp-speed-preset"]').forEach((button) => {
    const active = Number.isFinite(speed) && Math.abs(Number(button.dataset.value) - speed) < 0.001;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const typography = lyricTypography(state.settings);
  const fontSize = state.settings.lyricsFontSize || 'medium';
  root.querySelectorAll('[data-action="lyrics-font-preset"]').forEach((button) => {
    const active = !typography.customFont && button.dataset.value === fontSize;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const lineSpacing = state.settings.lyricsLineSpacing || 'normal';
  root.querySelectorAll('[data-action="lyrics-spacing-preset"]').forEach((button) => {
    const active = !typography.customSpacing && button.dataset.value === lineSpacing;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const sleepAction = root.querySelector('select[data-key="sleepDefaultAction"]');
  if (sleepAction) {
    const value =
      state.settings.sleepDefaultAction === 'sleep' || state.settings.sleepDefaultAction === 'shutdown'
        ? state.settings.sleepDefaultAction
        : 'pause';
    sleepAction.value = value;
  }
  const motionSpeed = clampMotionSpeed(state.settings.motionSpeed);
  root.querySelectorAll('[data-action="motion-speed-preset"]').forEach((button) => {
    const active = Math.abs(Number(button.dataset.value) - motionSpeed) < 0.001;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const sidebarWidth = ['slim', 'normal', 'wide'].includes(state.settings.sidebarWidth)
    ? state.settings.sidebarWidth
    : 'normal';
  root.querySelectorAll('[data-action="sidebar-width-preset"]').forEach((button) => {
    const active = button.dataset.value === sidebarWidth;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const concurrency = clampDownloadConcurrency(state.settings.downloadMaxConcurrent);
  root.querySelectorAll('[data-download-concurrency-warning]').forEach((warning) => {
    const level = concurrency >= 5 ? 'danger' : concurrency >= 3 ? 'info' : '';
    warning.classList.toggle('info', level === 'info');
    warning.classList.toggle('danger', level === 'danger');
    if (level) warning.removeAttribute('hidden');
    else warning.setAttribute('hidden', '');
    warning.dataset.level = level;
    const tag = warning.querySelector('.concurrency-warning-tag');
    if (tag) tag.textContent = level === 'danger' ? '5–10' : level === 'info' ? '3–4' : '';
  });
  // Lyric typography values shown next to the blocks update live while a
  // custom slider drags, without rebuilding Settings.
  root.querySelectorAll('[data-setting-display="lyricsFontSize"]').forEach((node) => {
    const text = `${typography.base} px`;
    if (node.textContent !== text) node.textContent = text;
  });
  root.querySelectorAll('[data-setting-display="lyricsLineSpacing"]').forEach((node) => {
    const text = String(typography.spacing);
    if (node.textContent !== text) node.textContent = text;
  });
  // Equalizer controls: keep a failed save's rollback and preset changes in
  // sync with the confirmed gains without touching a focused slider.
  const eq = state.settings.eq || {};
  const gains = Array.isArray(eq.gains) ? eq.gains : [];
  root.querySelectorAll('[data-action="eq-band"]').forEach((input) => {
    if (document.activeElement === input) return;
    const index = Number(input.dataset.index);
    const value = Number(gains[index] ?? 0);
    if (!Number.isFinite(value)) return;
    if (Number(input.value) !== value) input.value = String(value);
    const label = root.querySelector(`#eqValue${index}`);
    if (label) label.textContent = `${value > 0 ? '+' : ''}${value} dB`;
  });
  const preamp = Number(eq.preamp ?? 0);
  const preampInput = root.querySelector('[data-action="eq-preamp"]');
  if (preampInput && Number.isFinite(preamp)) {
    if (document.activeElement !== preampInput) {
      if (Number(preampInput.value) !== preamp) preampInput.value = String(preamp);
      updateRangeFill(preampInput, preamp);
    }
  }
  const preampLabel = root.querySelector('#eqPreampValue');
  if (preampLabel && Number.isFinite(preamp)) {
    const text = `${preamp > 0 ? '+' : ''}${preamp} dB`;
    if (preampLabel.textContent !== text) preampLabel.textContent = text;
  }
  syncEqPresetUi(root, eq);
}

function syncEqPresetUi(root, eq = {}) {
  const preset = eq.preset || 'Custom';
  const known = Object.prototype.hasOwnProperty.call(views.EQ_PRESETS, preset);
  root.querySelectorAll('[data-action="eq-preset"]').forEach((button) => {
    const active = known && button.dataset.value === preset;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const custom = root.querySelector('[data-eq-custom-pill]');
  if (custom) {
    const isCustom = preset === 'Custom';
    custom.classList.toggle('active', isCustom);
    if (isCustom) custom.removeAttribute('hidden');
    else custom.setAttribute('hidden', '');
  }
}

// A failed debounced save rolls state.settings back, but the control that
// triggered it may still hold focus (so patchExpandedSettingsUi skips it to
// protect an active drag or keyboard adjustment). Put the confirmed value back
// into that control and its label explicitly once the save has failed.
function restoreSettingControl(key) {
  if (state.route.name !== 'settings') return;
  const root = $('#view');
  if (!root) return;
  if (key === 'downloadMaxConcurrent') {
    const value = clampDownloadConcurrency(state.settings.downloadMaxConcurrent);
    const slider = root.querySelector('[data-action="settings-range"][data-key="downloadMaxConcurrent"]');
    if (slider) {
      if (slider.value !== String(value)) slider.value = String(value);
      updateRangeFill(slider, value);
    }
    const rangeLabel = root.querySelector('[data-range-value="downloadMaxConcurrent"]');
    if (rangeLabel) rangeLabel.textContent = views.formatSettingValue('downloadMaxConcurrent', value);
    patchExpandedSettingsUi();
    return;
  }
  if (key === 'eq') {
    const eq = state.settings.eq || {};
    const gains = Array.isArray(eq.gains) ? eq.gains : [];
    root.querySelectorAll('[data-action="eq-band"]').forEach((input) => {
      const index = Number(input.dataset.index);
      const value = Number(gains[index] ?? 0);
      if (!Number.isFinite(value)) return;
      if (Number(input.value) !== value) input.value = String(value);
      const label = root.querySelector(`#eqValue${index}`);
      if (label) label.textContent = `${value > 0 ? '+' : ''}${value} dB`;
    });
    const preamp = Number(eq.preamp ?? 0);
    const preampInput = root.querySelector('[data-action="eq-preamp"]');
    if (preampInput && Number.isFinite(preamp)) {
      if (Number(preampInput.value) !== preamp) preampInput.value = String(preamp);
      updateRangeFill(preampInput, preamp);
    }
    const preampLabel = root.querySelector('#eqPreampValue');
    if (preampLabel && Number.isFinite(preamp)) {
      preampLabel.textContent = `${preamp > 0 ? '+' : ''}${preamp} dB`;
    }
    syncEqPresetUi(root, eq);
    patchExpandedSettingsUi();
    return;
  }
  if (key === 'accent' || key === 'customAccent') {
    const picker = root.querySelector('#customAccent');
    const value = state.settings.customAccent || '#f2c46d';
    if (picker && picker.value !== value) picker.value = value;
    return;
  }
  const input = root.querySelector(`[data-action="settings-range"][data-key="${key}"]`);
  if (!input) return;
  const value = Number(rangeSettingValue(key));
  if (!Number.isFinite(value)) return;
  if (input.value !== String(value)) input.value = String(value);
  updateRangeFill(input, value);
  const label = root.querySelector(`[data-range-value="${key}"]`);
  if (label) label.textContent = views.formatSettingValue(key, value);
  patchExpandedSettingsUi();
}

// Apply a live control drag to the CSS variables, preview instances and DOM in
// place. The debounced PATCH persists the same value without rebuilding Settings.
function syncLiveSettingPreview() {
  fullBg.syncSettings();
  kawarpPreview.syncPreview();
  applyLyricSettings();
  applyMotionSettings();
  applyInterfaceSettings();
  patchExpandedSettingsUi();
}

async function applyEqPreset(preset) {
  if (!Object.prototype.hasOwnProperty.call(views.EQ_PRESETS, preset)) return false;
  const gains = [...views.EQ_PRESETS[preset]];
  clearTimeout(eqPatchTimer);
  eqPatchTimer = null;
  invalidateSettingsPatches(['eq']);
  return patchSettings({ eq: { ...state.settings.eq, preset, gains } });
}

function toast(message, kind = 'info', options = {}) {
  const root = $('#toastRoot');
  if (!root) return;
  const detail = options.detail || null;
  const clickable = kind === 'error' && options.clickable !== false;
  const node = document.createElement('div');
  node.className = `toast ${kind}${clickable ? ' clickable' : ''}`;
  node.innerHTML = `${icon(kind === 'error' ? 'info' : kind === 'success' ? 'check' : 'sparkles', 17)}<span class="toast-message">${esc(message)}</span>${
    clickable ? '<span class="toast-details">Details</span>' : ''
  }`;
  root.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));

  let hidden = false;
  let timer = null;
  const hide = () => {
    if (hidden) return;
    hidden = true;
    node.classList.remove('show');
    setTimeout(() => node.remove(), motionMs(250));
  };
  const schedule = (delay) => {
    clearTimeout(timer);
    timer = setTimeout(hide, delay);
  };

  if (clickable) {
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', `${message} Open error details.`);
    const open = () => {
      clearTimeout(timer);
      hide();
      openErrorDetails(message, detail);
    };
    node.addEventListener('click', open);
    node.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      // Otherwise the app-level Space shortcut also toggles playback.
      event.stopPropagation();
      open();
    });
    node.addEventListener('mouseenter', () => clearTimeout(timer));
    node.addEventListener('mouseleave', () => schedule(3000));
    node.addEventListener('focus', () => clearTimeout(timer));
    node.addEventListener('blur', () => schedule(3000));
  }

  schedule(options.duration ?? (clickable ? 15000 : 3600));
}

let errorDetailsCopy = '';

async function openErrorDetails(message, detail = {}) {
  detail = detail || {};
  let server = null;
  if (detail.streamId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const response = await fetch(`/api/stream-status/${encodeURIComponent(detail.streamId)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.ok) {
        const status = await response.json();
        if (status && status.ok === false) server = status;
      }
    } catch {
      // The stream status is diagnostic only; open the popup with local details.
    } finally {
      clearTimeout(timer);
    }
  }

  const payload = {
    message,
    code: server?.code || detail.code || '',
    streamId: detail.streamId || server?.id || '',
    title: detail.title || '',
    artist: detail.artist || '',
    upstreamStatus: server?.upstreamStatus ?? detail.upstreamStatus ?? '',
    upstreamHost: server?.upstreamHost || '',
    quality: server?.quality || '',
    attempts: server?.attempts ?? '',
    resolves: server?.resolves ?? '',
    mediaError: detail.mediaError || null,
    at: server?.at || detail.at || new Date().toISOString(),
  };
  const rows = [];
  if (payload.streamId) rows.push(['Video ID', payload.streamId]);
  if (payload.title) rows.push(['Track', payload.title]);
  if (payload.artist) rows.push(['Artist', payload.artist]);
  if (payload.code) rows.push(['Code', payload.code]);
  if (payload.upstreamStatus !== '') rows.push(['Upstream status', String(payload.upstreamStatus)]);
  if (payload.quality) rows.push(['Quality', payload.quality]);
  if (payload.attempts !== '') rows.push(['Stream attempts', String(payload.attempts)]);
  if (payload.resolves !== '') rows.push(['Resolve attempts', String(payload.resolves)]);
  if (payload.mediaError) {
    rows.push([
      'Media error',
      [payload.mediaError.code, payload.mediaError.message].filter(Boolean).join(' / '),
    ]);
  }
  if (server?.message) rows.push(['Server message', server.message]);
  if (payload.at) {
    const when = new Date(payload.at);
    rows.push(['Time', Number.isNaN(when.getTime()) ? payload.at : when.toLocaleString()]);
  }

  const title = payload.streamId ? 'Stream failed' : 'Error details';
  const subject = payload.title ? `“${payload.title}”` : 'This action';
  const byline = payload.artist ? ` by ${payload.artist}` : '';
  const intro = payload.streamId ? `${subject}${byline} could not be played.` : message;
  errorDetailsCopy = [
    'Just Beat error details',
    `Message: ${message}`,
    `Code: ${payload.code || 'n/a'}`,
    `Track: ${payload.title || 'n/a'}${byline}`,
    `Video ID: ${payload.streamId || 'n/a'}`,
    `Upstream status: ${payload.upstreamStatus === '' ? 'n/a' : payload.upstreamStatus}`,
    `Upstream host: ${payload.upstreamHost || 'n/a'}`,
    `Quality: ${payload.quality || 'n/a'}`,
    `Attempts: ${payload.attempts === '' ? 'n/a' : payload.attempts}`,
    `Resolve attempts: ${payload.resolves === '' ? 'n/a' : payload.resolves}`,
    `Media error: ${payload.mediaError ? `${payload.mediaError.code} ${payload.mediaError.message || ''}`.trim() : 'n/a'}`,
    `Time: ${payload.at}`,
    '',
    JSON.stringify(payload, null, 2),
  ].join('\n');

  openModal(`
    <div class="error-detail-head">${icon('info', 20)}<h2>${esc(title)}</h2></div>
    <p class="modal-text">${esc(intro)} Click outside this card or press Esc to close.</p>
    <dl class="error-detail-grid">
      ${rows
        .map(
          ([label, value]) =>
            `<div class="error-detail-row"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`
        )
        .join('')}
    </dl>
    <pre class="error-detail-json">${esc(JSON.stringify(payload, null, 2))}</pre>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-modal="copy-error">Copy details</button>
      <button type="button" class="btn primary" data-modal="cancel">Close</button>
    </div>
  `);
}

function renderView({ preserveScroll = false, animate = true } = {}) {
  const view = $('#view');
  if (!view) return;
  // A full render replaces the rows a pointer drag is anchored to. Drop the
  // ghost; the playlist unlock itself is cleared by a route change.
  if (trackDrag) cleanupTrackDrag();
  const scroll = view.scrollTop;
  const route = state.route;
  let html = '';

  switch (route.name) {
    case 'explore':
      html = views.viewExplore();
      break;
    case 'mood':
      html = views.viewMood({
        mood: state.explore.mood,
        loading: state.explore.moodLoading,
        error: state.explore.moodError,
        title: state.explore.moodTitle || route.params.title || '',
      });
      break;
    case 'search':
      html = views.viewSearch();
      break;
    case 'library':
      html = views.viewLibrary();
      break;
    case 'liked':
      html = views.viewLiked();
      break;
    case 'downloads':
      html = views.viewDownloads();
      break;
    case 'settings':
      html = views.viewSettings(route.params, {
        statsRange: listeningStatsRange,
        statsSource: listeningStatsSource,
      });
      break;
    case 'local-playlist':
      html = views.viewLocalPlaylist(state.page);
      break;
    case 'album':
    case 'artist':
    case 'artist-songs':
    case 'playlist':
      if (state.pageLoading) {
        html = `<div class="page-pad"><div class="skeleton-hero"></div>${skeletonCards(4)}${skeletonRows(6)}</div>`;
      } else if (state.pageError) {
        html = views.viewError(state.pageError);
      } else if (!state.page) {
        html = `<div class="page-pad">${skeletonRows(8)}</div>`;
      } else if (route.name === 'album') {
        html = views.viewAlbum(state.page);
      } else if (route.name === 'artist') {
        html = views.viewArtist(state.page, artistCatalogViewOptions());
      } else if (route.name === 'artist-songs') {
        html = views.viewArtistSongs(state.page, artistCatalogViewOptions());
      } else {
        html = views.viewRemotePlaylist(state.page);
      }
      break;
    case 'home':
    default:
      html = views.viewHome();
      break;
  }

  view.innerHTML = html;
  if (route.name === 'settings' && settingsPageId(route) === 'stats') {
    // The model falls back to All sources when the stored source is gone
    // (cleared history, restored backup). Keep the module-local filter in sync.
    const sourceSelect = view.querySelector('[data-stats-source]');
    if (sourceSelect) listeningStatsSource = sourceSelect.value;
    // Snapshot the model that produced this DOM. Playing a row records history
    // synchronously, which can reorder a freshly computed model; stats queues
    // must keep the row order the user is looking at until the next render.
    statsViewModel = currentStatsModel();
  } else {
    statsViewModel = null;
  }
  // A route load rises in; a same-route repaint (library tab, background
  // refresh) only fades, so the scroll position and surrounding chrome stay
  // put. Both keyframes animate transform/opacity only, so nothing reflows.
  const routeKey = `${route.name}:${JSON.stringify(route.params || {})}`;
  const routeChanged = routeKey !== lastViewRouteKey;
  const previousWasSettings = lastViewRouteKey.startsWith('settings:');
  const page = view.querySelector('.page-pad');
  if (page && animate) page.classList.add(routeChanged ? 'page-enter' : 'page-swap');
  lastViewRouteKey = routeKey;
  hydrateArtwork(view);
  if (route.name === 'album') hydrateAlbumArtistArt();
  if (route.name === 'settings' && settingsPageId(route) === 'stats') scheduleStatsHydration();
  if (preserveScroll) view.scrollTo({ top: scroll, behavior: 'instant' });
  updateNav();
  updateSearchInput();
  applyLyricSettings();
  if (route.name === 'settings') {
    const pageId = settingsPageId(route);
    hydrateDiscordPreviewArtwork();
    // The live preview canvas only exists while its page is mounted. Attach
    // starts it; leaving the Background page (or Settings) disposes Kawarp.
    kawarpPreview.attach(view.querySelector('[data-kawarp-preview]'));
    kawarpPreview.setTrack(state.player.current);
    kawarpPreview.setActive(Boolean(pageId === 'background'));
    kawarpPreview.syncPreview();
    if (routeChanged) {
      if (pageId) {
        if (previousWasSettings || settingsReturnFocusPage === pageId) {
          view.querySelector('#settingsDetailTitle')?.focus({ preventScroll: true });
        }
      } else if (previousWasSettings || lastSettingsPage) {
        const targetPage = settingsReturnFocusPage || lastSettingsPage;
        const card = targetPage
          ? view.querySelector(`[data-action="settings-open"][data-page="${targetPage}"]`)
          : null;
        (card || view.querySelector('#settingsRootTitle'))?.focus({ preventScroll: true });
      }
    }
    lastSettingsPage = pageId;
  } else {
    lastSettingsPage = '';
    kawarpPreview.setActive(false);
    kawarpPreview.dispose();
  }
}

// The settings preview can show live artist artwork. Fetch it lazily only
// while the Settings page is visible so the small image is accurate even when
// Discord is signed out and no presence update is running.
function hydrateDiscordPreviewArtwork() {
  if (state.route.name !== 'settings') return;
  if (!document.querySelector('[data-discord-preview]')) return;
  if (state.settings.discordSmallImage !== 'artist') return;
  const track = state.player.current;
  if (!track?.title || discordArtistThumb(track)) return;
  ensureDiscordArtistThumb(track)
    .then((thumb) => {
      if (!thumb || state.route.name !== 'settings') return;
      if (!document.querySelector('[data-discord-preview]')) return;
      replaceDiscordPreviewNode();
    })
    .catch(() => {});
}

function replaceDiscordPreviewNode() {
  const node = document.querySelector('[data-discord-preview]');
  if (!node) return null;
  node.outerHTML = views.discordPreviewCard();
  const next = document.querySelector('[data-discord-preview]');
  if (next) hydrateArtwork(next);
  return next;
}

function patchDiscordPreview() {
  if (state.route.name !== 'settings') return;
  if (!document.querySelector('[data-discord-preview]')) return;
  replaceDiscordPreviewNode();
  hydrateDiscordPreviewArtwork();
}

function patchSettingsTrackLabels() {
  if (state.route.name !== 'settings') return;
  const root = $('#view');
  if (!root) return;
  const current = state.player.current;
  const title = String(current?.title || '').trim();
  const artists = Array.isArray(current?.artists)
    ? current.artists.map((artist) => artist?.name).filter(Boolean).join(', ')
    : '';
  const artist = String(current?.artist || artists || current?.subtitle || '').trim();
  root.querySelectorAll('[data-settings-track-chip]').forEach((chip) => {
    const mode = chip.dataset.settingsTrackChip || 'lyrics';
    if (title) {
      chip.innerHTML = `<span data-settings-track-title>${esc(title)}</span>${
        artist ? `<span class="settings-track-artist"> · <span data-settings-track-artist>${esc(artist)}</span></span>` : ''
      }`;
    } else {
      chip.textContent = mode === 'lyrics' ? 'Sample lyrics' : 'No track playing · gradient preview';
    }
  });
}

// Discord status updates can arrive repeatedly while presence syncs. Rebuilding
// the whole Settings view for each one made the page flash, so only the status
// line, the optional warning and the preview are patched in place. A real
// session change (login, logout or expiry) still swaps the card.
function patchDiscordSettingsCard() {
  if (state.route.name !== 'settings') return;
  const summary = document.querySelector('[data-discord-summary]');
  if (summary) summary.textContent = state.discord?.loggedIn ? 'Connected' : 'Not connected';
  const card = document.querySelector('.discord-card');
  if (!card) return;
  if ((card.dataset.discordSignedIn === 'true') !== Boolean(state.discord?.loggedIn)) {
    renderView({ preserveScroll: true });
    return;
  }
  const connection = card.querySelector('[data-discord-connection]');
  if (connection) connection.textContent = views.discordConnectionLine();
  const note = card.querySelector('[data-discord-gateway-note]');
  if (note) note.innerHTML = views.discordGatewayNote();
  const root = $('#view') || document;
  for (const [key, value] of [
    ['discordRpcEnabled', Boolean(state.settings.discordRpcEnabled)],
    ['discordShowPaused', state.settings.discordShowPaused !== false],
  ]) {
    const control = root.querySelector(`.toggle[data-key="${key}"]`);
    if (!control) continue;
    control.classList.toggle('on', value);
    control.setAttribute('aria-checked', value ? 'true' : 'false');
  }
  // Keep the activity selects on the confirmed value too: a failed select save
  // rolls state.settings back and the rejected option must not stay displayed.
  root.querySelectorAll('select[data-key]').forEach((control) => {
    const key = control.dataset.key;
    if (!key || !key.startsWith('discord')) return;
    if (!Object.prototype.hasOwnProperty.call(state.settings, key)) return;
    const value = String(state.settings[key] ?? '');
    if (control.value !== value) control.value = value;
  });
}

function patchDiscordPreviewProgress(time, duration) {
  if (state.route.name !== 'settings' || !state.player.current?.title) return;
  const node = document.querySelector('[data-discord-preview]');
  if (!node) return;
  const total = Number(duration) || Number(state.player.current.duration) || 0;
  const position = Math.max(0, Math.min(Number(time) || 0, total || 0));
  const bar = node.querySelector('.discord-preview-progress i');
  if (bar) {
    bar.style.width =
      total > 0 ? `${Math.max(2, Math.min(100, (position / total) * 100)).toFixed(1)}%` : '35%';
  }
  const times = node.querySelectorAll('.discord-preview-times span');
  if (times.length === 2) {
    times[0].textContent = fmtTime(position);
    times[1].textContent = fmtTime(total || 243);
  }
}

function patchSidebarCounts(playlistCount) {
  const stats = $('#sidebarStats');
  if (stats) {
    const count = Number.isFinite(playlistCount) ? playlistCount : sidebarEntries().length;
    stats.innerHTML = `<span>${state.library.liked.length} liked</span><i></i><span>${count} playlist${
      count === 1 ? '' : 's'
    }</span>`;
  }
}

function setNavIcon(button, filled) {
  const holder = button?.querySelector('[data-icon]');
  if (!holder) return;
  const name = holder.dataset.icon;
  const size = Number(holder.dataset.iconSize) || 19;
  holder.innerHTML = (filled ? iconFill : icon)(name, size);
}

function setButtonIcon(button, name, size, filled) {
  if (!button) return;
  button.innerHTML = (filled ? iconFill : icon)(name, size);
}

function setHeartIcon(button, liked, size = 18) {
  if (!button) return;
  const wasLiked = button.classList.contains('liked');
  button.innerHTML = (liked ? iconFill : icon)('heart', size);
  button.classList.toggle('liked', liked);
  // Only the off -> on transition pops; re-adding the class after a reflow
  // restarts the keyframes, so rapid like/unlike never leaves it stuck.
  if (liked && !wasLiked) {
    button.classList.remove('like-pop');
    void button.offsetWidth;
    button.classList.add('like-pop');
  }
}

const SIDEBAR_SYSTEM_PLAYLISTS = new Set(['LM', 'SE', 'WL']);

function sidebarPlaylistId(value) {
  const id = String(value || '').trim();
  return id.startsWith('VL') ? id.slice(2) : id;
}

// Shared by the sidebar and the add-to-playlist picker so a playlist never
// shows one icon in the list and another in the picker.
function playlistModeIcon(playlist) {
  return views.playlistModeIcon(playlist);
}

// One flat list: local entries win when their remote id matches an account
// playlist, so an ON playlist or a saved mirror is never shown twice. The icon
// separates the three local modes: folder for local-only, sync for ON, cloud
// download for a saved mirror. Account-only entries keep the plain cloud icon
// and the remote playlist route.
function sidebarEntries() {
  const entries = [];
  const seenRemoteIds = new Set();
  for (const playlist of state.library.playlists || []) {
    if (!playlist?.id) continue;
    const remoteId = sidebarPlaylistId(playlist.remotePlaylistId);
    if (remoteId) seenRemoteIds.add(remoteId);
    entries.push({
      key: `local:${playlist.id}`,
      id: playlist.id,
      title: String(playlist.name || 'Playlist'),
      count: Array.isArray(playlist.tracks) ? playlist.tracks.length : 0,
      action: 'open-local-playlist',
      iconName: playlistModeIcon(playlist),
      cloud: false,
      routeName: 'local-playlist',
      remoteId,
      playlist,
    });
  }
  for (const playlist of state.accountPlaylists || []) {
    if (!playlist?.id) continue;
    const remoteId = sidebarPlaylistId(playlist.id);
    if (!remoteId || SIDEBAR_SYSTEM_PLAYLISTS.has(remoteId) || seenRemoteIds.has(remoteId)) continue;
    seenRemoteIds.add(remoteId);
    entries.push({
      key: `account:${remoteId}`,
      id: String(playlist.id),
      title: String(playlist.title || playlist.name || 'Playlist'),
      count: Math.max(0, Number(playlist.trackCount) || 0),
      action: 'open-remote-playlist',
      iconName: 'cloud',
      cloud: true,
      routeName: 'playlist',
      remoteId,
      playlist: null,
    });
  }
  entries.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
  });
  return entries;
}

function sidebarEntryActive(entry) {
  if (state.route.name !== entry.routeName) return false;
  const current = sidebarPlaylistId(state.route.params?.id);
  return entry.cloud ? current === entry.remoteId : state.route.params?.id === entry.id;
}

function renderSidebar() {
  const nav = $('#playlistNav');
  const entries = sidebarEntries();
  if (nav) {
    nav.innerHTML = entries.length
      ? entries
          .map((entry) => {
            const active = sidebarEntryActive(entry);
            return `<button class="side-playlist${active ? ' active' : ''}" data-action="${entry.action}" data-id="${esc(
              entry.id
            )}" data-side-key="${esc(entry.key)}" title="${esc(entry.title)}">
              <span class="side-playlist-icon" data-icon="${entry.iconName}" data-icon-size="15">${icon(
                entry.iconName,
                15
              )}</span>
              <span class="side-playlist-text">
                <span class="side-playlist-name">${esc(entry.title)}</span>
                ${entry.playlist ? views.sidebarDownloadProgress(entry.playlist) : ''}
              </span>
              <span class="side-playlist-count">${entry.count}${
                entry.playlist ? views.sidebarDownloadCheck(entry.playlist) : ''
              }</span>
            </button>`;
          })
          .join('')
      : `<span class="side-empty">No playlists yet</span>`;
  }
  patchSidebarCounts(entries.length);
}

// The downloads poll runs every 2.5 s. Patch the bar and check in place so the
// sidebar keeps hover/focus and the row never flickers on a progress tick.
function patchSidebarDownloads() {
  const entries = sidebarEntries();
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  qsa('#playlistNav .side-playlist').forEach((button) => {
    const entry = byKey.get(button.dataset.sideKey);
    if (!entry?.playlist) return;
    const iconName = views.playlistModeIcon(entry.playlist);
    const iconEl = button.querySelector('.side-playlist-icon');
    if (iconEl && iconEl.dataset.icon !== iconName) {
      iconEl.dataset.icon = iconName;
      iconEl.innerHTML = icon(iconName, 15);
    }
    const stats = views.sidebarDownloadState(entry.playlist);
    const progress = button.querySelector('.side-playlist-progress');
    if (progress) {
      progress.hidden = !stats.show;
      progress.setAttribute('aria-valuemax', String(stats.total));
      progress.setAttribute('aria-valuenow', String(stats.downloaded));
      if (stats.show) progress.title = `${stats.downloaded} of ${stats.total} downloaded`;
      else progress.removeAttribute('title');
      const fill = progress.firstElementChild;
      if (fill) fill.style.width = `${stats.percent}%`;
    }
    const done = button.querySelector('.side-playlist-done');
    if (done) done.hidden = !stats.complete;
  });
}

function updateNav() {
  const map = {
    home: 'home',
    explore: 'explore',
    search: 'search',
    library: 'library',
    'local-playlist': 'library',
    mood: 'explore',
    downloads: 'downloads',
    settings: 'settings',
  };
  const active = map[state.route.name] || '';
  qsa('.nav-item[data-nav]').forEach((button) => {
    const isActive = button.dataset.nav === active;
    button.classList.toggle('active', isActive);
    setNavIcon(button, isActive);
  });
  const likedNav = $('#navLiked');
  if (likedNav) {
    const isActive = state.route.name === 'liked';
    likedNav.classList.toggle('active', isActive);
    setNavIcon(likedNav, isActive);
  }
  qsa('.side-playlist').forEach((button) => {
    const local = button.dataset.action === 'open-local-playlist';
    const active = local
      ? state.route.name === 'local-playlist' && state.route.params.id === button.dataset.id
      : state.route.name === 'playlist' &&
        sidebarPlaylistId(state.route.params.id) === sidebarPlaylistId(button.dataset.id);
    button.classList.toggle('active', active);
  });
  const back = $('#backBtn');
  const forward = $('#forwardBtn');
  if (back) back.disabled = state.navIndex <= 0;
  if (forward) forward.disabled = state.navIndex >= state.navStack.length - 1;
}

function updateSearchInput() {
  const input = $('#globalSearch');
  if (!input) return;
  if (state.route.name === 'search' && state.search.query && input.value !== state.search.query) {
    input.value = state.search.query;
  }
  $('#searchClear')?.classList.toggle('hidden', !input.value);
}

function renderPlayerBar() {
  const p = state.player;
  const track = p.current;
  setArtwork($('#pbArt'), track, 'player');
  $('#pbTitle').innerHTML = track ? views.titleContent(track) : 'Nothing playing';
  $('#pbArtist').innerHTML = track
    ? views.artistLinks(track) || esc('Unknown artist')
    : esc('Pick a song from your library');
  $('#pbPlay').innerHTML = iconFill(p.playing ? 'pause' : 'play', 22);
  $('#pbPlay').setAttribute('aria-label', p.playing ? 'Pause' : 'Play');
  const liked = track ? isLiked(track.id) : false;
  const barLike = $('#pbLike');
  if (barLike) {
    setHeartIcon(barLike, liked, 18);
    barLike.disabled = !track;
    barLike.title = liked ? 'Unlike' : 'Like';
  }
  const barMore = $('#pbMore');
  if (barMore) barMore.disabled = !track;
  const shuffle = $('#pbShuffle');
  if (shuffle) {
    shuffle.classList.toggle('active', p.shuffle);
    setButtonIcon(shuffle, 'shuffle', 18, p.shuffle);
  }
  const repeat = $('#pbRepeat');
  if (repeat) {
    const activeRepeat = p.repeat !== 'off';
    repeat.classList.toggle('active', activeRepeat);
    setButtonIcon(repeat, p.repeat === 'one' ? 'repeatOne' : 'repeat', 18, activeRepeat);
    repeat.title = p.repeat === 'off' ? 'Repeat off' : p.repeat === 'all' ? 'Repeat all' : 'Repeat one';
  }
  patchBarVolumeUi();
  const lyricsOn = p.panelOpen && p.panelTab === 'lyrics';
  const lyrics = $('#pbLyrics');
  if (lyrics) {
    lyrics.classList.toggle('active', lyricsOn);
    lyrics.setAttribute('aria-pressed', String(lyricsOn));
    setButtonIcon(lyrics, 'mic', 18, lyricsOn);
  }
  const queueOn = p.panelOpen && p.panelTab === 'queue';
  const queueButton = $('#pbQueue');
  if (queueButton) {
    queueButton.classList.toggle('active', queueOn);
    queueButton.setAttribute('aria-pressed', String(queueOn));
    setButtonIcon(queueButton, 'queue', 18, queueOn);
  }
  document.body.classList.toggle('has-track', Boolean(track));
  document.body.classList.toggle('panel-closed', !p.panelOpen);
  const expand = $('#pbExpand');
  if (expand) expand.disabled = !track;
  patchSleepUi();
  updateProgress(p.time, p.duration, p.buffered);
}

// Keep CSS custom properties compact so slider fills never show float noise
// such as 55.00000000000001%.
function cssPercent(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0%';
  return `${Number(n.toFixed(digits))}%`;
}

function patchVolumeButtonIcon(button, key, size) {
  if (!button) return;
  const cacheKey = `${key}:${size}`;
  if (button.dataset.volIcon === cacheKey) return;
  button.dataset.volIcon = cacheKey;
  button.innerHTML = icon(key === 'muted' ? 'volumeX' : 'volume', size);
}

function volumeIconState() {
  const p = state.player;
  return p.muted || p.volume === 0 ? 'muted' : 'on';
}

// One volume model feeds the inline player-bar slider and the Full Player
// popover slider. Both write player.setVolume(), so the master gain and both
// sliders stay in lockstep.
function patchBarVolumeUi() {
  const p = state.player;
  const muted = Boolean(p.muted);
  const button = $('#pbMute');
  if (button) {
    patchVolumeButtonIcon(button, volumeIconState(), 18);
    button.title = muted ? 'Unmute' : 'Mute';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(p.muted));
  }
  const slider = $('#pbVolume');
  if (slider) {
    if (!barVolumeDragging) slider.value = String(p.muted ? 0 : p.volume);
    slider.style.setProperty('--vol', cssPercent((p.muted ? 0 : p.volume) * 100));
  }
}

function patchSleepUi() {
  const button = $('#pbSleep');
  const fullButton = $('#fullSleep');
  const text = $('#sleep-timer-text');
  const snapshot = sleepTimer.getSleepSnapshot();
  patchSleepButton(button, snapshot, 18);
  patchSleepButton(fullButton, snapshot, 20);
  if (text) {
    const label = snapshot.active ? sleepTimer.sleepBarLabel() : '';
    if (text.textContent !== label) text.textContent = label;
    text.classList.toggle('hidden', !snapshot.active);
  }
  if (!snapshot.active) hidePowerCountdown();
}

function patchSleepButton(button, snapshot, size) {
  if (!button) return;
  const iconState = snapshot.active ? 'active' : 'idle';
  button.classList.toggle('active', Boolean(snapshot.active));
  button.title = sleepTimer.sleepStatusLabel();
  const key = `${iconState}:${size}`;
  if (button.dataset.sleepIcon !== key) {
    button.dataset.sleepIcon = key;
    button.innerHTML = snapshot.active ? iconFill('moon', size) : icon('moon', size);
  }
}

function updateProgress(time, duration, buffered = state.player.buffered) {
  const current = fmtTime(time);
  const total = fmtTime(duration);
  const seekPct = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0;
  const bufferedEnd = Math.max(Number(time) || 0, Number(buffered) || 0);
  const bufferedPct = duration > 0 ? Math.max(seekPct, Math.min(100, (bufferedEnd / duration) * 100)) : 0;
  if ($('#pbCurrent')) $('#pbCurrent').textContent = current;
  if ($('#pbDuration')) $('#pbDuration').textContent = total;
  const seek = $('#pbSeek');
  if (seek) {
    seek.style.setProperty('--buffered', cssPercent(bufferedPct));
    if (!seekDragging) {
      const value = duration > 0 ? Math.min(1000, (time / duration) * 1000) : 0;
      seek.value = String(value);
      seek.style.setProperty('--seek', cssPercent(seekPct));
    }
  }
  if ($('#fullCurrent')) $('#fullCurrent').textContent = current;
  if ($('#fullDuration')) $('#fullDuration').textContent = total;
  const fullSeek = $('#fullSeek');
  if (fullSeek) {
    fullSeek.style.setProperty('--buffered', cssPercent(bufferedPct));
    if (!seekDragging) {
      const value = duration > 0 ? Math.min(1000, (time / duration) * 1000) : 0;
      fullSeek.value = String(value);
      fullSeek.style.setProperty('--seek', cssPercent(seekPct));
    }
  }
}

function patchLibraryCounts() {
  const head = $('.library-head p');
  if (!head) return;
  head.textContent = `${state.library.liked.length} liked songs · ${state.library.playlists.length} playlists · ${
    state.library.savedAlbums.length
  } albums · ${state.library.savedArtists.length} artists`;
}

function likedListVisible() {
  return state.route.name === 'liked' || (state.route.name === 'library' && state.libraryTab === 'liked');
}

function patchLike(id, liked) {
  if (!id) return;
  qsa(`.track-like[data-id="${CSS.escape(id)}"]`).forEach((button) => {
    setHeartIcon(button, liked, 17);
    button.title = liked ? 'Remove from liked songs' : 'Add to liked songs';
  });
  if (state.player.current?.id === id) {
    const barLike = $('#pbLike');
    if (barLike) {
      setHeartIcon(barLike, liked, 18);
      barLike.title = liked ? 'Unlike' : 'Like';
    }
    const fullLike = $('#fullPlayer [data-action="like-current"]');
    if (fullLike) {
      setHeartIcon(fullLike, liked, 20);
      fullLike.title = liked ? 'Unlike' : 'Like';
    }
  }
  patchSidebarCounts();
  patchLibraryCounts();
  patchLikedPage(id, liked);
}

function patchLikedPage(id, liked) {
  if (!likedListVisible()) return;
  const count = state.library.liked.length;
  if (state.route.name === 'liked') {
    const heroSub = $('.page-hero .hero-sub');
    if (heroSub) heroSub.textContent = `${count} song${count === 1 ? '' : 's'}`;
  } else {
    const sub = $('.library-liked-head p');
    if (sub) sub.textContent = `${count} songs in your collection`;
  }
  if (liked) {
    if (!$(`.track-row[data-id="${CSS.escape(id)}"]`)) renderView({ preserveScroll: true });
    return;
  }
  const row = $(`.track-row[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  row.remove();
  const rows = qsa('.track-row[data-id]');
  rows.forEach((entry, index) => {
    entry.dataset.index = String(index);
    const num = entry.querySelector('.track-num');
    if (num) {
      const label = String(index + 1).padStart(2, '0');
      num.dataset.num = label;
      if (!entry.classList.contains('active')) {
        const text = num.querySelector('.track-num-text');
        if (text) text.innerHTML = `<span class="track-num-index">${label}</span>`;
        else num.textContent = label;
      }
    }
  });
  if (!rows.length) renderView({ preserveScroll: true });
}

function patchActiveTrack() {
  const current = state.player.current;
  const currentId = current?.id || '';
  const playing = state.player.playing;
  qsa('.track-row[data-id]').forEach((row) => {
    const active = row.dataset.id === currentId;
    row.classList.toggle('active', active);
    const num = row.querySelector('.track-num');
    if (!num) return;
    // The number cell also holds the reorder handle. Patch only the text span so
    // a playing row keeps its handle (and other rows keep theirs when the
    // active track changes).
    const text = num.querySelector('.track-num-text');
    if (!text) return;
    if (active && playing) {
      if (!text.querySelector('.eq-bars')) text.innerHTML = views.EQ_BARS;
      return;
    }
    const label = num.dataset.num || String(Number(row.dataset.index || 0) + 1).padStart(2, '0');
    const indexEl = text.querySelector('.track-num-index');
    if (indexEl) {
      if (indexEl.textContent !== label) indexEl.textContent = label;
    } else {
      text.innerHTML = `<span class="track-num-index">${label}</span>`;
    }
  });
  qsa('.queue-row[data-action="queue-jump"]').forEach((row) => {
    const active = Number(row.dataset.index) === state.player.index;
    row.classList.toggle('active', active);
    const num = row.querySelector('.queue-num');
    if (!num) return;
    if (active && playing) {
      if (!num.querySelector('.eq-bars')) num.innerHTML = views.EQ_BARS;
      return;
    }
    const label = String(Number(row.dataset.index) + 1);
    const indexEl = num.querySelector('.queue-num-index');
    if (indexEl) {
      if (indexEl.textContent !== label) indexEl.textContent = label;
    } else {
      num.innerHTML = `<span class="queue-num-index">${label}</span>`;
    }
  });
}

function patchSavedButtons() {
  const page = state.page;
  if (page) {
    if (state.route.name === 'album') {
      const button = $('[data-action="save-album"]');
      if (button) {
        const saved = state.savedAlbumIds.has(page.id);
        button.classList.toggle('active', saved);
        button.innerHTML = `${icon(saved ? 'check' : 'plus', 17)} ${saved ? 'Saved' : 'Save'}`;
      }
    }
    if (state.route.name === 'artist') {
      const button = $('[data-action="save-artist"]');
      if (button) {
        const saved = state.savedArtistIds.has(page.id);
        button.classList.toggle('active', saved);
        button.innerHTML = `${icon(saved ? 'check' : 'plus', 17)} ${saved ? 'Following' : 'Follow'}`;
      }
    }
    if (state.route.name === 'playlist') {
      const button = $('[data-action="save-remote-playlist"]');
      if (button && page.remotePlaylistId) {
        const saved = state.library.playlists.some((entry) => entry.remotePlaylistId === page.remotePlaylistId);
        button.classList.toggle('active', saved);
        button.innerHTML = `${icon(saved ? 'check' : 'plus', 17)} ${saved ? 'Saved' : 'Save to library'}`;
        button.dataset.saved = saved ? '1' : '0';
      }
    }
  }
  if (state.route.name === 'search') {
    qsa('[data-action="save-artist"]').forEach((button) => {
      const id = button.dataset.id;
      if (!id) return;
      const saved = state.savedArtistIds.has(id);
      button.classList.toggle('active', saved);
      button.innerHTML = `${icon(saved ? 'check' : 'plus', 15)} ${saved ? 'Following' : 'Follow'}`;
      const label = `${saved ? 'Unfollow' : 'Follow'} ${button.dataset.title || ''}`.trim();
      button.title = label;
    });
  }
}

function patchTrackMeta(track) {
  if (!track?.id) return;
  const artist = track.artist || 'Unknown artist';
  const artistHtml = views.artistLinks(track) || esc('Unknown artist');
  if (state.player.current?.id === track.id) {
    const barArtist = $('#pbArtist');
    if (barArtist) barArtist.innerHTML = artistHtml;
    const panelArtist = $('#panelArtist');
    if (panelArtist) panelArtist.innerHTML = artistHtml;
    const fullByline = $('#fullPlayer .full-byline');
    if (fullByline) fullByline.innerHTML = fullBylineHtml(track);
    setArtwork($('#pbArt'), track, 'player');
    setArtwork($('#panelArt'), track, 'player');
    setArtwork($('#fullPlayer .full-art img'), track, 'player');
    const backdrop = $('#fullPlayer .full-backdrop');
    const backdropArt = artPrimary(track, 'player');
    if (backdrop) backdrop.style.setProperty('--full-art', backdropArt ? `url('${imageSrc(backdropArt)}')` : 'none');
  }
  qsa(`.track-row[data-id="${CSS.escape(track.id)}"]`).forEach((row) => {
    const sub = row.querySelector('.track-sub');
    if (sub) sub.innerHTML = artistHtml;
    row.dataset.artist = artist;
    row.dataset.artistid = track.artists?.[0]?.id || '';
  });
}

function queueHtml({ safeRemove = false } = {}) {
  const p = state.player;
  if (!p.queue.length) {
    return `<div class="lyrics-empty">${icon('queue', 30)}<h3>The queue is empty</h3><p>Play an album, playlist, or song to fill it up.</p></div>`;
  }
  // The sidebar replaces the current row's playback on removal. The Full Player
  // uses the detached-safe removal so taking a row out never stops the song.
  const removeAction = safeRemove ? 'queue-remove-safe' : 'queue-remove';
  return `<div class="queue-list">${p.queue
    .map(
      (track, index) => `<div class="queue-row ${index === p.index ? 'active' : ''}" data-action="queue-jump" data-id="${esc(
        track.id
      )}" data-context="queue" data-index="${index}">
        <span class="queue-num">${
          index === p.index && p.playing ? views.EQ_BARS : `<span class="queue-num-index">${index + 1}</span>`
        }</span>
        <span class="queue-art">${artImg(track, 'list')}<span class="art-fallback">${icon('music', 15)}</span></span>
        <span class="queue-info"><strong>${views.titleContent(track)}</strong><small>${views.artistLinks(
          track
        )}</small></span>
        <span class="queue-time">${track.duration ? fmtTime(track.duration) : ''}</span>
        <button class="icon-btn" data-action="${removeAction}" data-id="${esc(track.id)}" data-index="${index}" title="Remove from queue">${icon(
          'close',
          14
        )}</button>
      </div>`
    )
    .join('')}</div>`;
}

function relatedHtml() {
  const p = state.player;
  if (!p.current) {
    return `<div class="lyrics-empty">${icon('sparkles', 30)}<h3>Nothing playing</h3><p>Start a song to see what comes next.</p></div>`;
  }
  if (!p.related.length) {
    return `<div class="lyrics-empty">${icon('sparkles', 30)}<h3>Finding related tracks…</h3><p>YouTube Music is picking the next songs.</p></div>`;
  }
  return `<div class="queue-list related-list">${p.related
    .slice(0, 20)
    .map(
      (track, index) => `<div class="queue-row" data-action="play-related" data-id="${esc(
        track.id
      )}" data-context="related" data-index="${index}">
        <span class="queue-num"><span class="queue-num-index">${index + 1}</span></span>
        <span class="queue-art">${artImg(track, 'list')}<span class="art-fallback">${icon('music', 15)}</span></span>
        <span class="queue-info"><strong>${views.titleContent(track)}</strong><small>${views.artistLinks(
          track
        )}</small></span>
        <span class="queue-time">${track.duration ? fmtTime(track.duration) : ''}</span>
        <button class="icon-btn" data-action="related-play" data-index="${index}" title="Play">${icon('play', 14)}</button>
      </div>`
    )
    .join('')}</div>`;
}

function renderPanel() {
  const p = state.player;
  const panel = $('#nowPanel');
  if (!panel) return;
  panel.classList.toggle('hidden', !p.panelOpen);
  document.body.classList.toggle('panel-closed', !p.panelOpen);
  if (!p.panelOpen) {
    hidePanelScrollbar();
    return;
  }

  const track = p.current;
  setArtwork($('#panelArt'), track, 'player');
  $('#panelTitle').innerHTML = track ? views.titleContent(track) : 'Nothing playing';
  $('#panelArtist').innerHTML = track
    ? views.artistLinks(track) || esc('Unknown artist')
    : esc('Your library is ready');
  const album = $('#panelAlbum');
  if (album) {
    const albumName = track?.album?.name || '';
    album.textContent = albumName;
    album.dataset.action = albumName ? 'open-album' : '';
    album.dataset.id = track?.album?.id || '';
    album.dataset.name = albumName;
    album.dataset.artist = track?.album?.artist || track?.artist || '';
    album.dataset.trackId = track?.id || '';
    album.classList.toggle('hidden', !albumName);
  }
  qsa('#panelTabs [data-ptab]').forEach((button) => {
    const active = button.dataset.ptab === p.panelTab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });

  const body = $('#panelBody');
  const previousPanel = body.dataset.panel || '';
  if (!track) {
    body.innerHTML = `<div class="lyrics-empty">${icon('headphones', 34)}<h3>Nothing playing yet</h3><p>Pick a song and the lyrics, queue, and related tracks will show up here.</p></div>`;
    body.dataset.panel = '';
    hidePanelScrollbar();
    return;
  }
  if (p.panelTab === 'lyrics') {
    // Plain lyrics and the no-lyrics state keep the footer hidden; only a
    // real synced source renders the bottom credit line in the sidebar.
    body.innerHTML = views.renderLyricsHtml(p.lyrics, p.lyricsLoading, p.time, false, true);
    body.dataset.panel = 'lyrics';
    resetLyricFollow();
  } else if (p.panelTab === 'queue') {
    body.innerHTML = queueHtml();
    body.dataset.panel = 'queue';
    hidePanelScrollbar();
  } else {
    body.innerHTML = relatedHtml();
    body.dataset.panel = 'related';
    hidePanelScrollbar();
  }
  hydrateArtwork(body);
  if (body.dataset.panel && body.dataset.panel !== previousPanel) {
    body.classList.remove('panel-swap');
    void body.offsetWidth;
    body.classList.add('panel-swap');
  }
  lastActiveLyric = -2;
  updateLyricHighlight();
  updatePanelScrollbar();
  const switched = body.dataset.panel && body.dataset.panel !== previousPanel;
  if (switched && body.dataset.panel !== 'lyrics') {
    // Queue and Related open at their first row; only lyric follow scrolls.
    body.scrollTo({ top: 0, behavior: 'instant' });
  } else if (body.dataset.panel === 'lyrics' && !body.querySelector('.lyric-line')) {
    // Plain or empty lyrics have no line to center; a tab switch starts at top.
    body.scrollTo({ top: 0, behavior: 'instant' });
  }
}

// The sidebar renders lyrics inside the scrolling .panel-body, while the full
// player scrolls the .lyrics-scroll list itself. Resolve whichever element
// actually scrolls instead of assuming the list.
function lyricScrollerFor(list) {
  if (!list) return null;
  if (list.scrollHeight > list.clientHeight + 1) return list;
  let node = list.parentElement;
  while (node && node !== document.body) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return node;
    }
    node = node.parentElement;
  }
  return null;
}

function lyricScrollers() {
  const scrollers = [];
  qsa('.lyrics-scroll[data-lyrics-scroll]').forEach((list) => {
    const scroller = lyricScrollerFor(list);
    if (scroller && !scrollers.includes(scroller)) scrollers.push(scroller);
  });
  return scrollers;
}

function lyricScrollerFromEvent(event) {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  if (!target.closest('.lyrics-scroll, .panel-body, .full-right')) return null;
  return lyricScrollers().find((scroller) => scroller === target || scroller.contains(target)) || null;
}

function activeLyricLine(scroller) {
  return scroller.querySelector('.lyric-line.active');
}

function lyricLineVisible(line, scroller) {
  const lineRect = line.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (lineRect.height <= 0 || box.height <= 0) return false;
  const visible = Math.min(lineRect.bottom, box.bottom) - Math.max(lineRect.top, box.top);
  if (visible <= 0) return false;
  // A line clipped by the edge still counts: 10% of its height or a few
  // pixels is enough to resume following, so a half-visible line is not
  // mistaken for an off-screen one.
  return visible >= LYRIC_VISIBLE_MIN_PX || visible / lineRect.height >= LYRIC_VISIBLE_RATIO;
}

function centerLyricLine(line, scroller, { instant = false } = {}) {
  // Measure the line's real layout box. offsetHeight is the wrapped height,
  // so a 2-3 line lyric is centered by its full height instead of its first
  // line, and offsetTop is taken in the scroller's own content coordinates.
  const height = line.offsetHeight;
  const box = scroller.getBoundingClientRect();
  const lineTop = line.getBoundingClientRect().top - box.top + scroller.scrollTop;
  const target = lineTop - (scroller.clientHeight - height) / 2;
  scrollLyricTo(scroller, target, { instant });
}

// A lyric centering scroll is a short, cancelable ease-out over
// LYRIC_SCROLL_DURATION_MS. One animation per scroller: a new active line
// retargets from wherever the list currently sits instead of queueing behind
// the previous one, and a manual gesture cancels it in place.
function stopLyricScrollAnim(scroller) {
  const anim = lyricScrollAnimations.get(scroller);
  if (!anim) return false;
  if (anim.frame) cancelAnimationFrame(anim.frame);
  lyricScrollAnimations.delete(scroller);
  return true;
}

function scrollLyricTo(scroller, top, { instant = !motionAllowed() } = {}) {
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const target = Math.max(0, Math.min(max, top));
  const from = scroller.scrollTop;
  const animating = lyricScrollAnimations.has(scroller);
  stopLyricScrollAnim(scroller);
  if (instant || !motionAllowed() || Math.abs(target - from) < 1) {
    if (animating || Math.abs(target - from) >= 1) {
      scroller.scrollTo({ top: target, behavior: 'instant' });
    }
    return;
  }
  const startedAt = performance.now();
  const duration = motionMs(LYRIC_SCROLL_DURATION_MS);
  const anim = { frame: 0, from, target, startedAt, duration };
  const step = (now) => {
    if (lyricScrollAnimations.get(scroller) !== anim) return;
    const t = duration > 0 ? Math.min(1, (now - startedAt) / duration) : 1;
    // Cubic ease-out: quick takeoff, gentle landing, no overshoot.
    const eased = 1 - Math.pow(1 - t, 3);
    if (t >= 1 || !motionAllowed()) {
      lyricScrollAnimations.delete(scroller);
      scroller.scrollTo({ top: target, behavior: 'instant' });
      return;
    }
    scroller.scrollTo({ top: from + (target - from) * eased, behavior: 'instant' });
    anim.frame = requestAnimationFrame(step);
  };
  lyricScrollAnimations.set(scroller, anim);
  anim.frame = requestAnimationFrame(step);
}

function centerActiveLyrics() {
  hideFullScrollbarIfLyrics();
  hidePanelScrollbarIfLyrics();
  if (!lyricAutoFollowEnabled()) return;
  const instant = !motionAllowed();
  lyricScrollers().forEach((scroller) => {
    const line = activeLyricLine(scroller);
    if (line) centerLyricLine(line, scroller, { instant });
  });
}

function clearLyricResumeTimer() {
  if (lyricResumeTimer) {
    clearTimeout(lyricResumeTimer);
    lyricResumeTimer = null;
  }
}

// A centering scroll can still be animating when a wheel/touch gesture starts.
// Stop the frame at the displayed offset so it cannot keep dragging the list
// under the pointer, and pin any native scroll animation too.
function cancelLyricScrollMotion(scroller) {
  if (!scroller) return;
  const animating = stopLyricScrollAnim(scroller);
  if (animating) scroller.scrollTo({ top: scroller.scrollTop, behavior: 'instant' });
}

function scheduleLyricFollowResume(scroller) {
  clearLyricResumeTimer();
  if (!lyricAutoFollowEnabled()) return;
  lyricResumeTimer = setTimeout(() => {
    lyricResumeTimer = null;
    // A newer gesture must always get a full quiet window.
    if (Date.now() - lyricInputAt < LYRIC_FOLLOW_RESUME_MS) return;
    // Holding a scrollbar thumb is still manual input; wait it out.
    if (fullScrollbarDrag || panelScrollbarDrag) {
      scheduleLyricFollowResume(scroller);
      return;
    }
    if (scroller && document.contains(scroller)) {
      const line = activeLyricLine(scroller);
      // An off-screen active line keeps following paused with no timer; a new
      // active line or a manual scroll will schedule the next check.
      if (line && !lyricLineVisible(line, scroller)) return;
    }
    lyricFollow = true;
    lyricFollowPausedBy = null;
    centerActiveLyrics();
  }, LYRIC_FOLLOW_RESUME_MS);
}

function scheduleResumeIfVisible(scroller) {
  if (!lyricAutoFollowEnabled()) return;
  if (!scroller || !document.contains(scroller)) return;
  const line = activeLyricLine(scroller);
  if (line && lyricLineVisible(line, scroller)) scheduleLyricFollowResume(scroller);
}

function pauseLyricFollow(scroller) {
  if (!lyricAutoFollowEnabled()) return;
  lyricFollow = false;
  if (scroller) lyricFollowPausedBy = scroller;
  clearLyricResumeTimer();
  scheduleResumeIfVisible(scroller || lyricFollowPausedBy);
}

// A genuine input must win immediately, even before the browser dispatches the
// scroll it causes: stop following, cancel an in-flight smooth centering scroll
// and start the quiet window from this gesture.
function markLyricInput(scroller) {
  if (!scroller) return;
  lyricInputAt = Date.now();
  if (!lyricAutoFollowEnabled()) {
    clearLyricResumeTimer();
    lyricFollow = false;
    return;
  }
  lyricFollow = false;
  lyricFollowPausedBy = scroller;
  clearLyricResumeTimer();
  lyricScrollers().forEach(cancelLyricScrollMotion);
  scheduleResumeIfVisible(scroller);
}

function resetLyricFollow() {
  const enabled = lyricAutoFollowEnabled();
  lyricFollow = enabled;
  lyricFollowPausedBy = null;
  clearLyricResumeTimer();
  hideFullScrollbarIfLyrics();
  hidePanelScrollbarIfLyrics();
}

// Follow resumes only after a genuine input gesture. Programmatic centering
// fires scroll events too, so the scroll handler trusts recent wheel, touch,
// drag and key input instead of the scroll event alone.
function bindLyricFollow() {
  document.addEventListener(
    'wheel',
    (event) => {
      const scroller = lyricScrollerFromEvent(event);
      if (scroller) markLyricInput(scroller);
    },
    { passive: true }
  );
  document.addEventListener(
    'touchmove',
    (event) => {
      const scroller = lyricScrollerFromEvent(event);
      if (scroller) markLyricInput(scroller);
    },
    { passive: true }
  );
  document.addEventListener('pointerdown', (event) => {
    const scroller = lyricScrollerFromEvent(event);
    if (!scroller) {
      lyricPointerAnchor = null;
      return;
    }
    lyricPointerAnchor = { x: event.clientX, y: event.clientY, scroller };
    const box = scroller.getBoundingClientRect();
    if (event.clientX >= box.left + scroller.clientWidth) markLyricInput(scroller);
  });
  document.addEventListener('pointermove', (event) => {
    if (!lyricPointerAnchor) return;
    if (
      Math.abs(event.clientX - lyricPointerAnchor.x) < 4 &&
      Math.abs(event.clientY - lyricPointerAnchor.y) < 4
    ) {
      return;
    }
    markLyricInput(lyricPointerAnchor.scroller);
  });
  const endPointer = () => {
    lyricPointerAnchor = null;
  };
  document.addEventListener('pointerup', endPointer);
  document.addEventListener('pointercancel', endPointer);
  window.addEventListener('blur', endPointer);
  document.addEventListener('keydown', (event) => {
    if (!LYRIC_SCROLL_KEYS.has(event.key)) return;
    const scroller = lyricScrollerFromEvent(event);
    if (scroller) markLyricInput(scroller);
  });
  document.addEventListener(
    'scroll',
    (event) => {
      const scroller = lyricScrollerFromEvent(event);
      if (!scroller) return;
      if (lyricFollow) {
        // A scroll without a caught input still counts as manual when it lands
        // inside the input window (for example a scrollbar track click).
        if (Date.now() - lyricInputAt <= LYRIC_INPUT_WINDOW_MS) pauseLyricFollow(scroller);
        return;
      }
      if (lyricFollowPausedBy && scroller !== lyricFollowPausedBy) return;
      // Every manual scroll tick restarts the quiet window and re-checks whether
      // the active line is on screen yet.
      scheduleResumeIfVisible(scroller);
    },
    true
  );
}

function updateLyricHighlight() {
  const lyrics = state.player.lyrics;
  if (!lyrics?.synced?.length) return;
  const time = state.player.time;
  let active = -1;
  for (let index = 0; index < lyrics.synced.length; index += 1) {
    if (time >= lyrics.synced[index].time) active = index;
    else break;
  }
  if (active === lastActiveLyric) return;
  lastActiveLyric = active;
  qsa('.lyric-line').forEach((line) => {
    line.classList.toggle('active', Number(line.dataset.index) === active);
  });
  if (active < 0) return;
  // Auto-follow off keeps the active-line highlight updating but never centers
  // the list or schedules the 3 s resume.
  if (!lyricAutoFollowEnabled()) return;
  if (lyricFollow) {
    centerActiveLyrics();
    return;
  }
  if (lyricResumeTimer) return;
  const scroller =
    lyricFollowPausedBy && document.contains(lyricFollowPausedBy)
      ? lyricFollowPausedBy
      : lyricScrollers()[0];
  if (!scroller) return;
  const line = activeLyricLine(scroller);
  if (line && lyricLineVisible(line, scroller)) scheduleLyricFollowResume(scroller);
}

let fullPlayerKey = '';
// The overlay animates in with `fullIn` and out with `fullOut`. `closing` keeps
// the painted node for one beat so the fade is visible; `hidden` removes it.
const FULL_EXIT_MS = 340;
let fullCloseTimer = 0;

const FULL_PLAYER_TABS = ['lyrics', 'queue', 'related'];

function fullPlayerTab() {
  const tab = state.player.fullTab;
  return FULL_PLAYER_TABS.includes(tab) ? tab : 'lyrics';
}

// One muted line under the title: artist links, then the album when known and
// any other release the song appears on.
function fullBylineHtml(track) {
  track = withArtistCatalogReleases(track);
  const artist = views.artistLinks(track) || esc('Unknown artist');
  let album = '';
  if (track.album?.name) {
    album = `<span class="full-byline-dot" aria-hidden="true">•</span><button class="full-album" data-action="open-album" data-id="${esc(
      track.album?.id || ''
    )}" data-name="${esc(track.album.name)}" data-artist="${esc(
      track.album?.artist || track.artist || ''
    )}" data-track-id="${esc(track.id || '')}" title="${esc(track.album.name)}">${esc(
      track.album.name
    )}</button>`;
    const releases = releaseListForTrack(track);
    if (releases.length > 1) {
      let primaryIndex = track.album?.id
        ? releases.findIndex((release) => release.id === track.album.id)
        : -1;
      if (primaryIndex < 0) {
        primaryIndex = releases.findIndex((release) => release.title === track.album.name);
      }
      if (primaryIndex < 0) primaryIndex = 0;
      releases.forEach((release, index) => {
        if (index === primaryIndex) return;
        album += `<span class="full-byline-dot" aria-hidden="true">•</span><button class="full-album" data-action="open-album" data-id="${esc(
          release.id || ''
        )}" data-name="${esc(release.title || '')}" data-artist="${esc(
          track.album?.artist || track.artist || ''
        )}" data-track-id="${esc(track.id || '')}" title="${esc(
          release.title || ''
        )}">${esc(release.title || '')}</button>`;
      });
    }
  }
  return `<span class="full-artist">${artist}</span>${album}`;
}

// The pill is a direct grid child above the right column, so the panel content
// starts level with the cover instead of below the tabs.
function fullPlayerTabsHtml() {
  const tab = fullPlayerTab();
  const tabs = FULL_PLAYER_TABS.map((name) => {
    const label = name === 'lyrics' ? 'Lyrics' : name === 'queue' ? 'Queue' : 'Related';
    const active = name === tab;
    return `<button class="full-tab ${active ? 'active' : ''}" role="tab" aria-selected="${active}" data-action="full-tab" data-ftab="${name}">${label}</button>`;
  }).join('');
  return `<div class="full-tab-bar">
      <div class="full-tabs" role="tablist" aria-label="Now playing details">${tabs}</div>
    </div>`;
}

function fullPlayerPanelHtml() {
  const p = state.player;
  const tab = fullPlayerTab();
  const body =
    tab === 'queue'
      ? queueHtml({ safeRemove: true })
      : tab === 'related'
      ? relatedHtml()
      : views.renderLyricsHtml(p.lyrics, p.lyricsLoading, p.time, true, true);
  return `<div class="full-panel">
    <div class="full-tab-body" data-full-body data-panel="${tab}">${body}</div>
  </div>`;
}

function fullPanelScroller(overlay) {
  return overlay.querySelector('.full-tab-body > .lyrics-scroll, .full-tab-body > .queue-list');
}

// The Full Player scrolls inside lyrics, queue and related. A thin overlay
// thumb sits on the panel's right edge, tracks the active list and fades after
// a couple of idle seconds; the native scrollbar would reserve a gutter and
// could not fade on its own.
const FULL_SCROLLBAR_HIDE_MS = 2000;
const FULL_SCROLLBAR_INPUT_WINDOW_MS = 1000;
const FULL_SCROLLBAR_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);
let fullScrollbarHideTimer = 0;
let fullScrollbarInputAt = 0;
let fullScrollbarHovering = false;
let fullScrollbarDrag = null;
let fullScrollbarAbort = null;
let fullScrollbarObserver = null;

function fullScrollbarBar() {
  return $('#fullPlayer [data-full-scrollbar]');
}

function fullScrollbarCanScroll(scroller) {
  return Boolean(scroller) && scroller.scrollHeight > scroller.clientHeight + 1;
}

function markFullScrollbarInput() {
  fullScrollbarInputAt = Date.now();
}

// Lyric centering scrolls the list programmatically and fires scroll events.
// Only a recent wheel/touch/key gesture (or a thumb drag) counts as intent.
function fullScrollbarInputRecent() {
  return Date.now() - fullScrollbarInputAt <= FULL_SCROLLBAR_INPUT_WINDOW_MS;
}

function hideFullScrollbar() {
  clearTimeout(fullScrollbarHideTimer);
  fullScrollbarHideTimer = 0;
  fullScrollbarInputAt = 0;
  fullScrollbarHovering = false;
  fullScrollbarDrag = null;
  const bar = fullScrollbarBar();
  if (bar) bar.classList.remove('visible', 'dragging');
}

function updateFullScrollbar(scroller = null) {
  const overlay = $('#fullPlayer');
  const bar = fullScrollbarBar();
  if (!overlay || !bar) return;
  const target = scroller || fullPanelScroller(overlay);
  if (!fullScrollbarCanScroll(target) || overlay.classList.contains('cover-centered')) {
    bar.classList.remove('visible');
    return;
  }
  const track = bar.clientHeight;
  const thumb = bar.firstElementChild;
  if (!track || !thumb) return;
  const thumbHeight = Math.max(32, Math.round(track * (target.clientHeight / target.scrollHeight)));
  const maxScroll = Math.max(1, target.scrollHeight - target.clientHeight);
  const maxTop = Math.max(0, track - thumbHeight);
  const top = Math.round((Math.min(maxScroll, Math.max(0, target.scrollTop)) / maxScroll) * maxTop);
  thumb.style.height = `${thumbHeight}px`;
  thumb.style.transform = `translateY(${top}px)`;
}

function scheduleFullScrollbarHide() {
  clearTimeout(fullScrollbarHideTimer);
  fullScrollbarHideTimer = setTimeout(() => {
    fullScrollbarHideTimer = 0;
    if (fullScrollbarHovering || fullScrollbarDrag) return;
    fullScrollbarBar()?.classList.remove('visible');
  }, FULL_SCROLLBAR_HIDE_MS);
}

function showFullScrollbar() {
  const overlay = $('#fullPlayer');
  const bar = fullScrollbarBar();
  const scroller = fullPanelScroller(overlay);
  if (!bar || !fullScrollbarCanScroll(scroller)) return;
  if (overlay.classList.contains('cover-centered')) return;
  updateFullScrollbar(scroller);
  bar.classList.add('visible');
  clearTimeout(fullScrollbarHideTimer);
  fullScrollbarHideTimer = 0;
  if (!fullScrollbarHovering && !fullScrollbarDrag) scheduleFullScrollbarHide();
}

function onFullScrollbarScroll(scroller) {
  updateFullScrollbar(scroller);
  if (fullScrollbarDrag || fullScrollbarInputRecent()) showFullScrollbar();
}

// Centering the active lyric is programmatic. When follow resumes, any bar left
// over from the manual scroll that paused it must go away.
function hideFullScrollbarIfLyrics() {
  // Never tear down the bar (or its drag state) under a held thumb.
  if (fullScrollbarDrag) return;
  if (state.player.fullOpen && fullPlayerTab() === 'lyrics') hideFullScrollbar();
}

function startFullScrollbarDrag(event) {
  if (event.button !== 0) return;
  const bar = fullScrollbarBar();
  const scroller = fullPanelScroller($('#fullPlayer'));
  const thumb = bar?.firstElementChild;
  if (!bar || !thumb || !fullScrollbarCanScroll(scroller)) return;
  event.preventDefault();
  // Dragging the lyric scrollbar is manual input: pause follow and cancel an
  // in-flight centering scroll so the thumb and the text cannot fight.
  if (fullPlayerTab() === 'lyrics') markLyricInput(scroller);
  fullScrollbarDrag = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startScroll: scroller.scrollTop,
    bar,
    thumb,
    scroller,
  };
  clearTimeout(fullScrollbarHideTimer);
  fullScrollbarHideTimer = 0;
  markFullScrollbarInput();
  bar.classList.add('visible', 'dragging');
  try {
    thumb.setPointerCapture(event.pointerId);
  } catch {}
}

function moveFullScrollbarDrag(event) {
  const drag = fullScrollbarDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  const maxTop = Math.max(1, drag.bar.clientHeight - drag.thumb.offsetHeight);
  const maxScroll = Math.max(1, drag.scroller.scrollHeight - drag.scroller.clientHeight);
  // A thumb drag must track the pointer, not glide behind it.
  drag.scroller.scrollTo({
    top: drag.startScroll + ((event.clientY - drag.startY) / maxTop) * maxScroll,
    behavior: 'instant',
  });
  updateFullScrollbar(drag.scroller);
}

function endFullScrollbarDrag(event) {
  const drag = fullScrollbarDrag;
  if (!drag || (event && event.pointerId !== drag.pointerId)) return;
  fullScrollbarDrag = null;
  drag.bar.classList.remove('dragging');
  try {
    drag.thumb.releasePointerCapture(drag.pointerId);
  } catch {}
  scheduleFullScrollbarHide();
}

function mountFullScrollbar() {
  const overlay = $('#fullPlayer');
  if (!overlay) return;
  fullScrollbarAbort?.abort();
  fullScrollbarAbort = null;
  fullScrollbarHovering = false;
  fullScrollbarDrag = null;
  const body = overlay.querySelector('[data-full-body]');
  const scroller = fullPanelScroller(overlay);
  if (!body || !scroller) return;
  // Keyboard scrolling needs a focusable list; arrows/page/home/end/space then
  // scroll it natively and our key handler reveals the bar.
  scroller.tabIndex = 0;
  let bar = body.querySelector('[data-full-scrollbar]');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'full-scrollbar';
    bar.dataset.fullScrollbar = '';
    bar.setAttribute('aria-hidden', 'true');
    const thumb = document.createElement('span');
    thumb.className = 'full-scrollbar-thumb';
    bar.appendChild(thumb);
    body.appendChild(bar);
  }
  const controller = new AbortController();
  fullScrollbarAbort = controller;
  const { signal } = controller;
  const markManual = () => {
    markFullScrollbarInput();
    showFullScrollbar();
  };
  scroller.addEventListener('scroll', () => onFullScrollbarScroll(scroller), { signal, passive: true });
  scroller.addEventListener('wheel', markManual, { signal, passive: true });
  scroller.addEventListener('touchstart', markManual, { signal, passive: true });
  scroller.addEventListener('touchmove', markManual, { signal, passive: true });
  scroller.addEventListener(
    'pointerenter',
    () => {
      // Hover alone must not reveal the bar; once it is up, hover holds it.
      if (bar.classList.contains('visible')) fullScrollbarHovering = true;
    },
    { signal }
  );
  scroller.addEventListener(
    'pointerleave',
    () => {
      fullScrollbarHovering = false;
      if (!fullScrollbarDrag) scheduleFullScrollbarHide();
    },
    { signal }
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (!FULL_SCROLLBAR_KEYS.has(event.key) && event.code !== 'Space') return;
      if (!(event.target instanceof Element)) return;
      if (event.target !== scroller && !scroller.contains(event.target)) return;
      markManual();
    },
    { signal }
  );
  const thumb = bar.firstElementChild;
  thumb.addEventListener('pointerdown', startFullScrollbarDrag, { signal });
  thumb.addEventListener('pointermove', moveFullScrollbarDrag, { signal });
  thumb.addEventListener('pointerup', endFullScrollbarDrag, { signal });
  thumb.addEventListener('pointercancel', endFullScrollbarDrag, { signal });
  bar.addEventListener(
    'pointerenter',
    () => {
      if (bar.classList.contains('visible')) fullScrollbarHovering = true;
    },
    { signal }
  );
  bar.addEventListener(
    'pointerleave',
    () => {
      fullScrollbarHovering = false;
      if (!fullScrollbarDrag) scheduleFullScrollbarHide();
    },
    { signal }
  );
  if (!fullScrollbarObserver) {
    fullScrollbarObserver = new ResizeObserver(() => updateFullScrollbar());
  }
  fullScrollbarObserver.disconnect();
  fullScrollbarObserver.observe(scroller);
  fullScrollbarObserver.observe(body);
  updateFullScrollbar(scroller);
}

// The sidebar uses its own overlay thumb over the persistent #panelBody
// scroller. It shares the Full Player feel (4px thumb, 2s idle fade, input-only
// reveal) but keeps independent timers so the two surfaces never clash.
const PANEL_SCROLLBAR_HIDE_MS = 2000;
const PANEL_SCROLLBAR_INPUT_WINDOW_MS = 1000;
let panelScrollbarHideTimer = 0;
let panelScrollbarInputAt = 0;
let panelScrollbarHovering = false;
let panelScrollbarDrag = null;
let panelScrollbarObserver = null;

function panelScrollbarBar() {
  return $('#nowPanel [data-panel-scrollbar]');
}

function panelScrollbarScroller() {
  return $('#panelBody');
}

function panelScrollbarCanScroll(scroller) {
  return Boolean(scroller) && scroller.scrollHeight > scroller.clientHeight + 1;
}

function markPanelScrollbarInput() {
  panelScrollbarInputAt = Date.now();
}

function panelScrollbarInputRecent() {
  return Date.now() - panelScrollbarInputAt <= PANEL_SCROLLBAR_INPUT_WINDOW_MS;
}

function hidePanelScrollbar() {
  clearTimeout(panelScrollbarHideTimer);
  panelScrollbarHideTimer = 0;
  panelScrollbarInputAt = 0;
  panelScrollbarHovering = false;
  panelScrollbarDrag = null;
  const bar = panelScrollbarBar();
  if (bar) bar.classList.remove('visible', 'dragging');
}

function updatePanelScrollbar(scroller = null) {
  const panel = $('#nowPanel');
  const bar = panelScrollbarBar();
  if (!panel || !bar) return;
  const target = scroller || panelScrollbarScroller();
  if (!state.player.panelOpen || !panelScrollbarCanScroll(target)) {
    bar.classList.remove('visible');
    return;
  }
  const track = bar.clientHeight;
  const thumb = bar.firstElementChild;
  if (!track || !thumb) return;
  const thumbHeight = Math.max(32, Math.round(track * (target.clientHeight / target.scrollHeight)));
  const maxScroll = Math.max(1, target.scrollHeight - target.clientHeight);
  const maxTop = Math.max(0, track - thumbHeight);
  const top = Math.round((Math.min(maxScroll, Math.max(0, target.scrollTop)) / maxScroll) * maxTop);
  thumb.style.height = `${thumbHeight}px`;
  thumb.style.transform = `translateY(${top}px)`;
}

function schedulePanelScrollbarHide() {
  clearTimeout(panelScrollbarHideTimer);
  panelScrollbarHideTimer = setTimeout(() => {
    panelScrollbarHideTimer = 0;
    if (panelScrollbarHovering || panelScrollbarDrag) return;
    panelScrollbarBar()?.classList.remove('visible');
  }, PANEL_SCROLLBAR_HIDE_MS);
}

function showPanelScrollbar() {
  const bar = panelScrollbarBar();
  const scroller = panelScrollbarScroller();
  if (!bar || !state.player.panelOpen || !panelScrollbarCanScroll(scroller)) return;
  updatePanelScrollbar(scroller);
  bar.classList.add('visible');
  clearTimeout(panelScrollbarHideTimer);
  panelScrollbarHideTimer = 0;
  if (!panelScrollbarHovering && !panelScrollbarDrag) schedulePanelScrollbarHide();
}

function onPanelScrollbarScroll(scroller) {
  updatePanelScrollbar(scroller);
  if (panelScrollbarDrag || panelScrollbarInputRecent()) showPanelScrollbar();
}

// Auto-follow centering is programmatic. Hide the thumb so a manual scroll
// that paused follow does not leave the bar over an automatic re-center.
function hidePanelScrollbarIfLyrics() {
  // Never tear down the bar (or its drag state) under a held thumb.
  if (panelScrollbarDrag) return;
  if (state.player.panelOpen && state.player.panelTab === 'lyrics') hidePanelScrollbar();
}

function startPanelScrollbarDrag(event) {
  if (event.button !== 0) return;
  const bar = panelScrollbarBar();
  const scroller = panelScrollbarScroller();
  const thumb = bar?.firstElementChild;
  if (!bar || !thumb || !panelScrollbarCanScroll(scroller)) return;
  event.preventDefault();
  // Dragging the lyric scrollbar is manual input: pause follow just like a
  // wheel or touch gesture so auto-centering cannot fight the drag.
  if (state.player.panelTab === 'lyrics') markLyricInput(scroller);
  panelScrollbarDrag = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startScroll: scroller.scrollTop,
    bar,
    thumb,
    scroller,
  };
  clearTimeout(panelScrollbarHideTimer);
  panelScrollbarHideTimer = 0;
  markPanelScrollbarInput();
  bar.classList.add('visible', 'dragging');
  try {
    thumb.setPointerCapture(event.pointerId);
  } catch {}
}

function movePanelScrollbarDrag(event) {
  const drag = panelScrollbarDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  const maxTop = Math.max(1, drag.bar.clientHeight - drag.thumb.offsetHeight);
  const maxScroll = Math.max(1, drag.scroller.scrollHeight - drag.scroller.clientHeight);
  // .panel-body uses smooth scrolling for lyric centering; a thumb drag must
  // track the pointer immediately instead of easing behind it.
  drag.scroller.scrollTo({
    top: drag.startScroll + ((event.clientY - drag.startY) / maxTop) * maxScroll,
    behavior: 'instant',
  });
  updatePanelScrollbar(drag.scroller);
}

function endPanelScrollbarDrag(event) {
  const drag = panelScrollbarDrag;
  if (!drag || (event && event.pointerId !== drag.pointerId)) return;
  panelScrollbarDrag = null;
  drag.bar.classList.remove('dragging');
  try {
    drag.thumb.releasePointerCapture(drag.pointerId);
  } catch {}
  schedulePanelScrollbarHide();
}

function bindPanelScrollbar() {
  const bar = panelScrollbarBar();
  const scroller = panelScrollbarScroller();
  if (!bar || !scroller) return;
  const markManual = () => {
    markPanelScrollbarInput();
    showPanelScrollbar();
  };
  scroller.addEventListener('scroll', () => onPanelScrollbarScroll(scroller), { passive: true });
  scroller.addEventListener('wheel', markManual, { passive: true });
  scroller.addEventListener('touchstart', markManual, { passive: true });
  scroller.addEventListener('touchmove', markManual, { passive: true });
  scroller.addEventListener('pointerenter', () => {
    // Hover alone must not reveal the bar; once it is up, hover holds it.
    if (bar.classList.contains('visible')) panelScrollbarHovering = true;
  });
  scroller.addEventListener('pointerleave', () => {
    panelScrollbarHovering = false;
    if (!panelScrollbarDrag) schedulePanelScrollbarHide();
  });
  document.addEventListener('keydown', (event) => {
    if (!FULL_SCROLLBAR_KEYS.has(event.key) && event.code !== 'Space') return;
    if (!(event.target instanceof Element)) return;
    if (event.target !== scroller && !scroller.contains(event.target)) return;
    markManual();
  });
  const thumb = bar.firstElementChild;
  thumb.addEventListener('pointerdown', startPanelScrollbarDrag);
  thumb.addEventListener('pointermove', movePanelScrollbarDrag);
  thumb.addEventListener('pointerup', endPanelScrollbarDrag);
  thumb.addEventListener('pointercancel', endPanelScrollbarDrag);
  bar.addEventListener('pointerenter', () => {
    if (bar.classList.contains('visible')) panelScrollbarHovering = true;
  });
  bar.addEventListener('pointerleave', () => {
    panelScrollbarHovering = false;
    if (!panelScrollbarDrag) schedulePanelScrollbarHide();
  });
  if (!panelScrollbarObserver) {
    panelScrollbarObserver = new ResizeObserver(() => updatePanelScrollbar());
  }
  panelScrollbarObserver.observe(scroller);
  panelScrollbarObserver.observe(bar);
  updatePanelScrollbar(scroller);
}

function patchFullPlayerTabs() {
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen) return;
  const tab = fullPlayerTab();
  overlay.querySelectorAll('[data-ftab]').forEach((button) => {
    const active = button.dataset.ftab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
}

function renderFullPlayerPanel({ center = false, preserveScroll = false } = {}) {
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen) return;
  const right = overlay.querySelector('.full-right');
  if (!right) return;
  const scrollTop = preserveScroll ? fullPanelScroller(right)?.scrollTop || 0 : 0;
  right.innerHTML = fullPlayerPanelHtml();
  const body = right.querySelector('.full-tab-body');
  if (body && !preserveScroll) body.classList.add('panel-swap');
  const scroller = fullPanelScroller(right);
  if (preserveScroll && scroller) scroller.scrollTo({ top: scrollTop, behavior: 'instant' });
  hydrateArtwork(right);
  mountFullScrollbar();
  if (fullPlayerTab() === 'lyrics') {
    if (center) resetLyricFollow();
    lastActiveLyric = -2;
    updateLyricHighlight();
  }
}

function settleFullPlayerLyrics() {
  if (!state.player.fullOpen || fullPlayerTab() !== 'lyrics') return;
  resetLyricFollow();
  lastActiveLyric = -2;
  updateLyricHighlight();
}

function lyricsHaveContent(lyrics) {
  if (!lyrics) return false;
  return Boolean(lyrics.found || lyrics.synced?.length || lyrics.plain);
}

function fullNoLyrics() {
  const p = state.player;
  return (
    fullPlayerTab() === 'lyrics' && !p.lyricsLoading && Boolean(p.lyrics) && !lyricsHaveContent(p.lyrics)
  );
}

function clearNoLyricsCenterTimer() {
  if (noLyricsCenterTimer) {
    clearTimeout(noLyricsCenterTimer);
    noLyricsCenterTimer = null;
  }
}

function syncCoverCenteredUi() {
  const overlay = $('#fullPlayer');
  if (!overlay) return;
  overlay.classList.toggle('cover-centered', fullCoverCentered);
  // Cover-only mode fades the tab pill out with the panel; the artwork is the
  // way back, so the hidden bar leaves the tab order and accessibility tree.
  const tabBar = overlay.querySelector('.full-tab-bar');
  if (tabBar) {
    tabBar.toggleAttribute('inert', fullCoverCentered);
    tabBar.setAttribute('aria-hidden', String(fullCoverCentered));
    tabBar.querySelectorAll('.full-tab').forEach((button) => {
      button.tabIndex = fullCoverCentered ? -1 : 0;
    });
  }
  const art = overlay.querySelector('.full-art');
  if (!art) return;
  const label = fullCoverCentered ? 'Show lyrics panel' : 'Show cover only';
  art.setAttribute('aria-pressed', String(fullCoverCentered));
  art.setAttribute('aria-label', label);
  art.title = label;
  if (fullCoverCentered) hideFullScrollbar();
  fitFullPlayerArt();
}

// The split stage is height-constrained: a wrapped title adds a line or two to
// the metadata block and would otherwise push the transport and action rows
// past the grid bottom (the overlay clips overflow). Shrink the cover to keep
// the whole left column visible, leaving normal short titles at their CSS cap.
function fitFullPlayerArt() {
  const overlay = $('#fullPlayer');
  if (!overlay) return;
  const left = overlay.querySelector('.full-left');
  const art = overlay.querySelector('.full-art');
  if (!left || !art) return;
  if (fullCoverCentered || overlay.classList.contains('cover-centered')) {
    art.style.removeProperty('--full-art-fit');
    return;
  }
  const meta = overlay.querySelector('.full-meta');
  const seek = overlay.querySelector('.full-seek');
  const controls = overlay.querySelector('.full-controls');
  const actions = overlay.querySelector('.full-actions');
  if (!meta || !seek || !controls || !actions) return;
  const mt = (el) => parseFloat(getComputedStyle(el).marginTop) || 0;
  const other =
    meta.offsetHeight + mt(meta) +
    seek.offsetHeight + mt(seek) +
    controls.offsetHeight + mt(controls) +
    actions.offsetHeight + mt(actions);
  const budget = Math.floor(left.clientHeight - other - 2);
  const size = Math.max(160, Math.min(460, budget));
  art.style.setProperty('--full-art-fit', `${size}px`);
}

function setCoverCentered(centered, { user = false } = {}) {
  const next = Boolean(centered);
  const changed = fullCoverCentered !== next;
  fullCoverCentered = next;
  coverCenteredByUser = next ? Boolean(user) : false;
  syncCoverCenteredUi();
  if (!next && changed && fullPlayerTab() === 'lyrics') {
    requestAnimationFrame(() => settleFullPlayerLyrics());
  }
}

function resetFullCoverState() {
  clearNoLyricsCenterTimer();
  fullCoverCentered = false;
  coverCenteredByUser = false;
  syncCoverCenteredUi();
}

// Keep the "No lyrics found" panel readable for a few seconds, then fade the
// right column out and center the artwork. The delay restarts whenever the
// Lyrics tab is opened for a resolved track without lyrics.
function scheduleNoLyricsCenter() {
  clearNoLyricsCenterTimer();
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen || fullCoverCentered) return;
  if (!fullNoLyrics()) return;
  noLyricsCenterTimer = setTimeout(() => {
    noLyricsCenterTimer = null;
    if (!state.player.fullOpen || fullCoverCentered) return;
    if (!fullNoLyrics()) return;
    setCoverCentered(true);
  }, NO_LYRICS_CENTER_DELAY_MS);
}

function syncNoLyricsCentered({ restart = false } = {}) {
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen) {
    clearNoLyricsCenterTimer();
    return;
  }
  if (fullCoverCentered) {
    if (coverCenteredByUser) {
      clearNoLyricsCenterTimer();
      return;
    }
    // Lyrics can resolve after the auto-center started; restore the split.
    if (!fullNoLyrics()) setCoverCentered(false);
    else clearNoLyricsCenterTimer();
    return;
  }
  if (!fullNoLyrics()) {
    clearNoLyricsCenterTimer();
    return;
  }
  if (restart) clearNoLyricsCenterTimer();
  if (noLyricsCenterTimer) return;
  scheduleNoLyricsCenter();
}

function toggleFullCoverCentered() {
  if (!state.player.fullOpen) return;
  if (fullCoverCentered) {
    clearNoLyricsCenterTimer();
    setCoverCentered(false);
    syncNoLyricsCentered({ restart: true });
    return;
  }
  clearNoLyricsCenterTimer();
  setCoverCentered(true, { user: true });
}

function setFullPlayerTab(tab) {
  const next = FULL_PLAYER_TABS.includes(tab) ? tab : 'lyrics';
  const wasCentered = fullCoverCentered;
  if (next === fullPlayerTab() && !wasCentered) return;
  state.player.fullTab = next;
  clearNoLyricsCenterTimer();
  fullCoverCentered = false;
  coverCenteredByUser = false;
  syncCoverCenteredUi();
  renderFullPlayerPanel({ center: next === 'lyrics' });
  patchFullPlayerTabs();
  syncNoLyricsCentered({ restart: true });
}

function patchFullVolumeUi() {
  const overlay = $('#fullPlayer');
  if (!overlay) return;
  const wrap = overlay.querySelector('[data-full-volume]');
  if (!wrap) return;
  const p = state.player;
  const open = fullVolumeOpen && p.fullOpen;
  wrap.classList.toggle('open', open);
  const button = wrap.querySelector('[data-action="full-volume-toggle"]');
  if (button) {
    const key = p.muted || p.volume === 0 ? 'muted' : 'on';
    if (button.dataset.volIcon !== key) {
      button.dataset.volIcon = key;
      button.innerHTML = icon(key === 'muted' ? 'volumeX' : 'volume', 20);
    }
    button.title = 'Volume';
    button.setAttribute('aria-expanded', String(open));
  }
  const slider = $('#fullVolume');
  if (slider) {
    if (!fullVolumeDragging) slider.value = p.muted ? 0 : p.volume;
    slider.style.setProperty('--vol', cssPercent((p.muted ? 0 : p.volume) * 100));
    // A collapsed slider must not take a keyboard tab stop.
    slider.tabIndex = open ? 0 : -1;
  }
}

function setFullVolumeOpen(open) {
  const next = Boolean(open) && state.player.fullOpen;
  if (fullVolumeOpen === next) return;
  fullVolumeOpen = next;
  if (!next) {
    fullVolumeDragging = false;
    const wrap = $('#fullPlayer [data-full-volume]');
    if (wrap && wrap.contains(document.activeElement)) document.activeElement.blur();
  }
  patchFullVolumeUi();
  if (next) $('#fullVolume')?.focus({ preventScroll: true });
}

function patchFullPlayerState() {
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen) return;
  const p = state.player;
  const track = p.current;
  if (!track) return;
  const play = overlay.querySelector('.play-main[data-action="toggle-play"]');
  if (play) {
    play.innerHTML = iconFill(p.playing ? 'pause' : 'play', 28);
    play.title = p.playing ? 'Pause' : 'Play';
  }
  const shuffle = overlay.querySelector('[data-action="toggle-shuffle"]');
  if (shuffle) {
    shuffle.classList.toggle('active', p.shuffle);
    setButtonIcon(shuffle, 'shuffle', 18, p.shuffle);
  }
  const repeat = overlay.querySelector('[data-action="cycle-repeat"]');
  if (repeat) {
    const activeRepeat = p.repeat !== 'off';
    repeat.classList.toggle('active', activeRepeat);
    setButtonIcon(repeat, p.repeat === 'one' ? 'repeatOne' : 'repeat', 18, activeRepeat);
    repeat.title = p.repeat === 'off' ? 'Repeat off' : p.repeat === 'all' ? 'Repeat all' : 'Repeat one';
  }
  const like = overlay.querySelector('[data-action="like-current"]');
  if (like) {
    const liked = isLiked(track.id);
    setHeartIcon(like, liked, 20);
    like.title = liked ? 'Unlike' : 'Like';
  }
  patchFullVolumeUi();
  patchSleepUi();
  updateProgress(p.time, p.duration, p.buffered);
}

function patchFullPlayerLyrics() {
  const overlay = $('#fullPlayer');
  if (!overlay || !state.player.fullOpen) return;
  syncNoLyricsCentered();
  if (fullPlayerTab() !== 'lyrics') {
    patchFullPlayerTabs();
    return;
  }
  const body = overlay.querySelector('[data-full-body]');
  if (!body) {
    renderFullPlayerPanel({ center: true });
    return;
  }
  body.innerHTML = views.renderLyricsHtml(
    state.player.lyrics,
    state.player.lyricsLoading,
    state.player.time,
    true,
    true
  );
  hydrateArtwork(body);
  mountFullScrollbar();
  lastActiveLyric = -2;
  updateLyricHighlight();
  patchFullPlayerTabs();
}

function patchFullPlayerTrack(track) {
  const overlay = $('#fullPlayer');
  if (!overlay || !track) return;
  resetFullCoverState();
  const backdrop = overlay.querySelector('.full-backdrop');
  const backdropArt = artPrimary(track, 'player');
  if (backdrop) backdrop.style.setProperty('--full-art', backdropArt ? `url('${imageSrc(backdropArt)}')` : 'none');
  const artBox = overlay.querySelector('.full-art');
  if (artBox) artBox.style.background = placeholderGradient(track.id);
  setArtwork(overlay.querySelector('.full-art img'), track, 'player');
  const title = overlay.querySelector('.full-meta h1');
  if (title) title.innerHTML = views.titleContent(track);
  const byline = overlay.querySelector('.full-byline');
  if (byline) byline.innerHTML = fullBylineHtml(track);
  fullBg.setTrack(track);
  patchFullPlayerState();
  fitFullPlayerArt();
  if (fullPlayerTab() === 'lyrics') patchFullPlayerLyrics();
  else renderFullPlayerPanel({ preserveScroll: true });
}

function renderFullPlayer() {
  const overlay = $('#fullPlayer');
  if (!overlay) return;
  const open = state.player.fullOpen;
  const closing = overlay.classList.contains('closing');
  const wasOpen = !overlay.classList.contains('hidden') && !closing;
  document.body.classList.toggle('full-open', open);
  if (!open) {
    fullPlayerKey = '';
    fullVolumeOpen = false;
    fullVolumeDragging = false;
    resetFullCoverState();
    hideFullScrollbar();
    fullBg.setActive(false);
    if (wasOpen && motionAllowed()) {
      overlay.classList.add('closing');
      clearTimeout(fullCloseTimer);
      fullCloseTimer = window.setTimeout(() => {
        fullCloseTimer = 0;
        overlay.classList.remove('closing');
        overlay.classList.add('hidden');
      }, motionMs(FULL_EXIT_MS));
    } else if (!closing) {
      clearTimeout(fullCloseTimer);
      fullCloseTimer = 0;
      overlay.classList.add('hidden');
    }
    return;
  }
  clearTimeout(fullCloseTimer);
  fullCloseTimer = 0;
  overlay.classList.remove('closing');
  overlay.classList.remove('hidden');
  const p = state.player;
  const track = p.current;
  if (!track) {
    overlay.innerHTML = '';
    overlay.classList.add('hidden');
    document.body.classList.remove('full-open');
    state.player.fullOpen = false;
    fullPlayerKey = '';
    resetFullCoverState();
    hideFullScrollbar();
    fullBg.dispose();
    return;
  }
  const hasShell = Boolean(overlay.querySelector('.full-inner'));
  if (hasShell) {
    if (track.id !== fullPlayerKey) {
      fullPlayerKey = track.id;
      patchFullPlayerTrack(track);
    } else {
      patchFullPlayerState();
    }
    if (!wasOpen) {
      settleFullPlayerLyrics();
      syncNoLyricsCentered({ restart: true });
      fitFullPlayerArt();
    }
    fullBg.setActive(true);
    return;
  }
  const fullSeekPct = p.duration ? Math.min(100, (p.time / p.duration) * 100) : 0;
  const fullBufferedEnd = Math.max(Number(p.time) || 0, Number(p.buffered) || 0);
  const fullBufferedPct = p.duration ? Math.max(fullSeekPct, Math.min(100, (fullBufferedEnd / p.duration) * 100)) : 0;
  fullPlayerKey = track.id;
  const backdropArt = artPrimary(track, 'player');
  overlay.innerHTML = `<div class="full-backdrop" style="--full-art:${
    backdropArt ? `url('${esc(imageSrc(backdropArt))}')` : 'none'
  }"></div>
    <canvas class="full-kawarp" data-kawarp-canvas aria-hidden="true"></canvas>
    <div class="full-scrim" aria-hidden="true"></div>
    <div class="full-inner">
      <header class="full-head">
        <span class="full-kicker">${icon('wave', 16)} Now playing</span>
        <button class="icon-btn" data-action="close-full" title="Close">${icon('chevronDown', 22)}</button>
      </header>
      <div class="full-grid">
        ${fullPlayerTabsHtml()}
        <section class="full-left">
          <div class="full-stack">
            <button type="button" class="full-art" data-action="toggle-cover-centered" aria-pressed="false" aria-label="Show cover only" title="Show cover only" style="background:${placeholderGradient(
              track.id
            )}">
              ${artImg(track, 'player', { loading: 'eager', immediate: true })}
              <span class="art-fallback">${icon('music', 80)}</span>
            </button>
            <div class="full-meta">
              <h1>${views.titleContent(track)}</h1>
              <div class="full-byline">${fullBylineHtml(track)}</div>
            </div>
            <div class="full-seek">
              <input id="fullSeek" class="range" type="range" min="0" max="1000" value="${
                p.duration ? Math.min(1000, (p.time / p.duration) * 1000) : 0
              }" data-action="full-seek" aria-label="Seek" style="--seek:${cssPercent(fullSeekPct)};--buffered:${cssPercent(fullBufferedPct)}">
              <div class="full-seek-times">
                <span id="fullCurrent">${fmtTime(p.time)}</span>
                <span id="fullDuration">${fmtTime(p.duration)}</span>
              </div>
            </div>
            <div class="full-controls">
              <button class="icon-btn ${p.shuffle ? 'active' : ''}" data-action="toggle-shuffle" title="Shuffle">${
                p.shuffle ? iconFill('shuffle', 18) : icon('shuffle', 18)
              }</button>
              <button class="icon-btn big" data-action="previous" title="Previous">${icon('prev', 24)}</button>
              <button class="play-main big" data-action="toggle-play" title="${p.playing ? 'Pause' : 'Play'}">${iconFill(
                p.playing ? 'pause' : 'play',
                28
              )}</button>
              <button class="icon-btn big" data-action="next" title="Next">${icon('next', 24)}</button>
              <button class="icon-btn ${p.repeat !== 'off' ? 'active' : ''}" data-action="cycle-repeat" title="Repeat">${
                p.repeat !== 'off'
                  ? iconFill(p.repeat === 'one' ? 'repeatOne' : 'repeat', 18)
                  : icon(p.repeat === 'one' ? 'repeatOne' : 'repeat', 18)
              }</button>
            </div>
            <div class="full-actions">
              <button class="icon-btn ${isLiked(track.id) ? 'liked' : ''}" data-action="like-current" title="${
                isLiked(track.id) ? 'Unlike' : 'Like'
              }">${isLiked(track.id) ? iconFill('heart', 20) : icon('heart', 20)}</button>
              <button class="icon-btn" data-action="download-current" title="Download">${icon('download', 20)}</button>
              <button class="icon-btn" data-action="add-to-playlist-current" title="Add to playlist" aria-label="Add to playlist">${icon(
                'playlist_add',
                20
              )}</button>
              <button class="icon-btn sleep-btn" id="fullSleep" data-action="full-sleep" title="Sleep timer">${icon(
                'moon',
                20
              )}</button>
              <div class="full-volume" data-full-volume>
                <button class="icon-btn" data-action="full-volume-toggle" title="Volume" aria-label="Volume" aria-expanded="false">${
                  p.muted || p.volume === 0 ? icon('volumeX', 20) : icon('volume', 20)
                }</button>
                <div class="full-volume-slider">
                  <input id="fullVolume" class="range volume" type="range" min="0" max="1" step="0.01" value="${
                    p.muted ? 0 : p.volume
                  }" style="--vol:${cssPercent((p.muted ? 0 : p.volume) * 100)}" aria-label="Volume" tabindex="-1">
                </div>
              </div>
            </div>
          </div>
        </section>
        <section class="full-right">${fullPlayerPanelHtml()}</section>
      </div>
    </div>`;
  syncCoverCenteredUi();
  hydrateArtwork(overlay);
  mountFullScrollbar();
  setArtwork(overlay.querySelector('.full-art img'), track, 'player');
  fullBg.attach(overlay.querySelector('[data-kawarp-canvas]'));
  fullBg.setTrack(track);
  fullBg.setActive(true);
  patchFullPlayerState();
  if (!wasOpen) {
    settleFullPlayerLyrics();
    syncNoLyricsCentered({ restart: true });
  }
}

function renderAll({ preserveScroll = false } = {}) {
  renderSidebar();
  renderView({ preserveScroll });
  renderPlayerBar();
  renderPanel();
  renderFullPlayer();
}

async function refreshAccountPlaylists({ force = false, supersede = false } = {}) {
  if (!state.account.signedIn) return;
  const before = JSON.stringify(state.accountPlaylists || []);
  const loaded = await loadAccountPlaylists({ force, supersede });
  if (!loaded) return;
  renderSidebar();
  // The same playlists coming back must not repaint Home/Explore again (the
  // home feed or boot refresh already painted them) and cause a visible flash.
  if (before === JSON.stringify(state.accountPlaylists || [])) return;
  if (state.route.name === 'home' || state.route.name === 'explore') {
    renderView({ preserveScroll: true });
  }
}

async function refreshAccountHistory({ force = false } = {}) {
  if (!state.account.signedIn) return;
  const changed = await loadAccountHistory({ force });
  if (changed && state.route.name === 'library' && state.libraryTab === 'remote-history') {
    renderView({ preserveScroll: true });
  }
}

function isAccountLibraryView() {
  return state.route.name === 'library' && state.librarySource === 'account';
}

async function refreshAccountLiked({ force = false } = {}) {
  if (!state.account.signedIn) return;
  const changed = await loadAccountLiked({ force });
  if (changed && isAccountLibraryView() && state.accountLibraryTab === 'liked') {
    renderView({ preserveScroll: true });
  }
}

async function refreshAccountLibrary(type, { force = false } = {}) {
  if (!state.account.signedIn) return;
  const changed = await loadAccountLibrary(type, { force });
  if (changed && isAccountLibraryView() && state.accountLibraryTab === type) {
    renderView({ preserveScroll: true });
  }
}

function ensureAccountLibraryTab({ force = false } = {}) {
  if (!state.account.signedIn) return Promise.resolve(false);
  if (state.accountLibraryTab === 'liked') return refreshAccountLiked({ force });
  return refreshAccountLibrary(state.accountLibraryTab, { force });
}

function patchPlaylistSyncStatus() {
  if (state.route.name !== 'local-playlist') return;
  const playlist = state.page;
  if (!playlist) return;
  const host = document.querySelector(`[data-playlist-sync="${playlist.id}"]`);
  if (!host) return;
  host.innerHTML = views.playlistSyncStatus(playlist);
}

function isPlaylistQueueContext(context, id) {
  if (!context) return false;
  if (context.type === 'playlist' && context.id === id) return true;
  return context.type === `local:${id}`;
}

// A live playlist page has no local playlist id. Use its page id so a later
// removal can match the queue and drop the track; album and artist pages keep
// the generic page context.
function playerQueueContext(context) {
  if (context === 'page' && state.page?.kind === 'playlist') {
    return { type: 'playlist', id: state.page.id };
  }
  return context ? { type: context } : null;
}

function setPlaylistSyncState(id, info) {
  if (info) state.playlistSync[id] = info;
  else delete state.playlistSync[id];
  patchPlaylistSyncStatus();
}

async function maybeSyncPlaylist(playlist = state.page) {
  if (!playlist || playlist.syncMode === 'off' || !playlist.remotePlaylistId) return;
  const id = playlist.id;
  if (!state.account.signedIn || state.settings.useLoginForBrowse === false) {
    setPlaylistSyncState(id, { state: 'signed-out' });
    return;
  }
  if (playlistAccountMismatch(playlist)) {
    setPlaylistSyncState(id, { state: 'account-mismatch', account: playlist.remoteAccountId });
    return;
  }
  if (playlistSyncs.has(id)) return;
  // A pull must not replace tracks while an add/remove/rename/reorder or a
  // pointer drag is in flight. Wait for the playlist to settle, then re-check
  // the route and the playlist. A new edit can start during the wait, so loop
  // instead of dropping the pull.
  while (isPlaylistEditing(id)) {
    await whenPlaylistIdle(id);
    if (state.route.name !== 'local-playlist' || state.route.params.id !== id) return;
    if (!state.library.playlists.some((entry) => entry.id === id)) return;
  }
  playlistSyncs.add(id);
  setPlaylistSyncState(id, { state: 'syncing' });
  try {
    const result = await syncPlaylist(id);
    if (!result || result.stale) {
      setPlaylistSyncState(id, null);
      // A pull that overlapped a drag or a queued reorder is discarded and
      // retried once the playlist is idle, so the remote order wins only after
      // the local moves have been pushed.
      if (result?.stale) {
        whenPlaylistIdle(id).then(() => {
          if (state.route.name !== 'local-playlist' || state.route.params.id !== id) return;
          const current = state.library.playlists.find((entry) => entry.id === id);
          if (current) maybeSyncPlaylist(current);
        });
      }
      return;
    }
    setPlaylistSyncState(id, null);
    if (result.removedIds?.length && isPlaylistQueueContext(state.player.context, id)) {
      for (const trackId of result.removedIds) player.removeTrackFromQueue(trackId);
    }
  } catch (error) {
    const code = error?.code || '';
    if (code === 'account-mismatch') {
      setPlaylistSyncState(id, {
        state: 'account-mismatch',
        account: error.account || playlist.remoteAccountId,
      });
    } else if (code === 'not-found' || code === 'local-only' || code === 'not-linked') {
      setPlaylistSyncState(id, { state: 'error', retry: false, message: error.message });
    } else if (error?.status === 401) {
      setPlaylistSyncState(id, { state: 'signed-out' });
    } else {
      setPlaylistSyncState(id, {
        state: 'error',
        retry: true,
        message: "Couldn't sync changes. Click to retry",
      });
    }
  } finally {
    playlistSyncs.delete(id);
  }
}

// Focus sync is a refresh, not a poll. Keep it off the network for a few
// seconds after the last one so alt-tabbing does not re-fetch the same page.
let lastFocusPlaylistSync = 0;

function syncOpenPlaylistOnFocus() {
  if (document.hidden || state.route.name !== 'local-playlist') return;
  // Do not replace tracks behind an open edit/delete dialog.
  if (document.querySelector('#modalRoot')?.classList.contains('open')) return;
  const playlist = state.page;
  if (!playlist || playlist.syncMode === 'off') return;
  const now = Date.now();
  if (now - lastFocusPlaylistSync < 15000) return;
  lastFocusPlaylistSync = now;
  maybeSyncPlaylist(playlist);
}

// Quick picks rotate when the local calendar day changes (or when Home is
// explicitly invalidated by clearing history or an account switch). Refetch a
// stale day only when the user actually returns to the window/Home; no timer or
// background polling.
function syncHomePicksOnFocus() {
  if (document.hidden || state.route.name !== 'home') return;
  if (homePicksNeedRefresh()) loadHome();
}

let accountChangePromise = null;

export function afterAccountChange() {
  // The main-process account push and the explicit call after sign-in/out can
  // arrive together. Share one refresh so two /api/library reads cannot race
  // and overwrite a playlist the user just created.
  if (accountChangePromise) return accountChangePromise;
  accountChangePromise = (async () => {
    state.home = null;
    state.playlistSync = {};
    // Sign-out (and account switch) must not leave renderer-only account state
    // behind, including a track captured by an abandoned add-to-playlist dialog.
    pendingTrackForPlaylist = null;
    pendingPlaylistTracks = null;
    closeMenu();
    if ($('#modalRoot')?.classList.contains('open')) closeModal(null);
    // Re-read the persisted library so optimistic playlist/edit state from the
    // previous session cannot survive the identity change.
    try {
      await loadLibrary();
    } catch (error) {
      console.warn('[account] Could not refresh the library', error);
    }
    // Account playlists are live-only: a sign-out or switch must drop their
    // sidebar rows even when the current route does not render a view.
    renderSidebar();
    if (state.route.name === 'settings') renderView({ preserveScroll: true });
    if (state.route.name === 'library') {
      if (state.librarySource === 'account') {
        if (state.account.signedIn) ensureAccountLibraryTab({ force: true }).catch(() => {});
      } else if (state.libraryTab === 'remote-history' && state.account.signedIn) {
        refreshAccountHistory({ force: true }).catch(() => {});
      }
      renderView({ preserveScroll: true });
    }
    if (state.route.name === 'local-playlist') {
      state.page = state.library.playlists.find((entry) => entry.id === state.route.params.id) || null;
      renderView({ preserveScroll: true });
      if (state.page) maybeSyncPlaylist(state.page);
    }
    if (state.route.name === 'home' || state.route.name === 'explore') {
      await loadHome(true);
    }
    if (state.route.name === 'search' && state.route.params.q) {
      state.search.results = null;
      runSearch(state.route.params.q, { push: false }).catch(() => {});
    }
    // Populate the sidebar after a sign-in even when the current route is not
    // Home or Explore. A refresh already started by loadHome() is reused.
    if (state.account.signedIn) refreshAccountPlaylists().catch(() => {});
  })().finally(() => {
    accountChangePromise = null;
  });
  return accountChangePromise;
}

async function loadHome(force = false) {
  if (!force && state.home && homePicksNeedRefresh()) force = true;
  if (state.homeLoading) {
    // A forced refresh can arrive while the boot or previous load is still in
    // flight (for example right after signing in). Dropping it would leave the
    // old feed on screen, so run it as soon as the current load settles.
    if (force) pendingHomeRefresh = true;
    return false;
  }
  if (state.home && !force) return false;
  const token = ++homeLoadToken;
  const hadHome = Boolean(state.home);
  const showingHome = Boolean($('#view .home-page'));
  state.homeLoading = true;
  state.homeError = '';
  // Day rotations keep an already-painted Home on screen and swap once when
  // the fresh feed arrives; first loads/retries show the skeleton as before.
  if (state.route.name === 'home' && !(hadHome && showingHome)) renderView();
  try {
    const data = await api.get('/api/home');
    if (token !== homeLoadToken) return false;
    state.home = data;
  } catch (error) {
    if (token !== homeLoadToken) return false;
    state.homeError = error.message || 'Could not load the home feed';
  }
  state.homeLoading = false;
  let rendered = false;
  if (state.route.name === 'home') {
    // A refresh with cached Home already visible swaps silently instead of
    // replaying the page-enter/page-swap fade (no flicker on the day change).
    renderView({ animate: !hadHome });
    rendered = true;
  }
  refreshAccountPlaylists({ force }).catch(() => {});
  if (pendingHomeRefresh) {
    pendingHomeRefresh = false;
    if (await loadHome(true)) rendered = true;
  }
  return rendered;
}

// Explore is independent of Home: charts and moods are their own browse pages.
// Both loads are memo-cached server-side, so a revisit is cheap.
let exploreChartsToken = 0;

async function loadExploreMoods({ force = false } = {}) {
  const explore = state.explore;
  if (explore.moods && !force) return;
  const token = ++moodLoadToken;
  explore.moodsLoading = true;
  explore.moodsError = '';
  if (state.route.name === 'explore') renderView({ preserveScroll: true });
  try {
    const data = await api.get('/api/moods');
    if (token !== moodLoadToken) return;
    explore.moods = data;
  } catch (error) {
    if (token !== moodLoadToken) return;
    explore.moodsError = error.message || 'Could not load moods';
  }
  explore.moodsLoading = false;
  if (state.route.name === 'explore') renderView({ preserveScroll: true });
}

async function loadExploreCharts({ country = state.explore.country, force = false } = {}) {
  const explore = state.explore;
  const value = String(country || '').trim().toUpperCase();
  if (explore.charts && !force && value === explore.country) return;
  const token = ++exploreChartsToken;
  // A different country invalidates the old shelves immediately; a plain
  // refresh keeps them visible while the new response is on its way.
  if (value !== explore.country) explore.charts = null;
  explore.chartsLoading = true;
  explore.chartsError = '';
  explore.country = value;
  if (state.route.name === 'explore') renderView({ preserveScroll: true });
  try {
    const data = await api.get(`/api/charts${value ? `?country=${encodeURIComponent(value)}` : ''}`);
    if (token !== exploreChartsToken) return;
    explore.charts = data;
  } catch (error) {
    if (token !== exploreChartsToken) return;
    explore.chartsError = error.message || 'Could not load charts';
  }
  explore.chartsLoading = false;
  if (state.route.name === 'explore') renderView({ preserveScroll: true });
}

async function loadExplore({ force = false } = {}) {
  await Promise.allSettled([loadExploreMoods({ force }), loadExploreCharts({ force })]);
  if (state.route.name === 'explore') renderView();
}

async function loadMood(params, { title = '', force = false } = {}) {
  const explore = state.explore;
  const value = String(params || '').trim();
  if (!value) {
    explore.mood = null;
    explore.moodLoading = false;
    explore.moodError = 'Missing mood category';
    renderView();
    return;
  }
  if (!force && explore.mood && explore.moodParams === value) {
    if (title) explore.moodTitle = title;
    renderView();
    return;
  }
  explore.moodParams = value;
  explore.moodTitle = title;
  explore.mood = null;
  explore.moodError = '';
  explore.moodLoading = true;
  renderView();
  try {
    const data = await api.get(`/api/mood?params=${encodeURIComponent(value)}`);
    if (explore.moodParams !== value) return;
    explore.mood = data;
    if (data?.title) explore.moodTitle = data.title;
  } catch (error) {
    if (explore.moodParams !== value) return;
    explore.moodError = error.message || 'Could not load this mood';
  }
  explore.moodLoading = false;
  if (state.route.name === 'mood' && state.route.params.params === value) renderView();
}

async function runSearch(query, { push = true, render = true } = {}) {
  const value = String(query || '').trim();
  if (!value) return;
  const token = ++searchLoadToken;
  addSearchHistory(value);
  state.search.query = value;
  state.search.loading = true;
  state.search.results = null;
  state.search.error = '';
  state.search.filter = 'all';
  if (push) {
    setRoute({ name: 'search', params: { q: value } }, { push: true });
    updateNav();
  }
  if (render) {
    renderView();
    $('#view')?.scrollTo({ top: 0, behavior: 'instant' });
  }
  try {
    const results = await api.get(`/api/search?q=${encodeURIComponent(value)}`);
    if (token !== searchLoadToken) return;
    state.search.results = results;
  } catch (error) {
    if (token !== searchLoadToken) return;
    state.search.error = error.message || 'Search failed';
  }
  state.search.loading = false;
  if (render && state.route.name === 'search') renderView();
  hideSuggestions();
}

function cacheUsageText(cache) {
  if (!cache) return 'Checking…';
  if (cache.limit === 0) return 'Off';
  return `${fmtBytes(cache.size)} of ${cache.limit < 0 ? 'unlimited' : fmtBytes(cache.limit)}`;
}

function updateCacheMeter(kind, cache) {
  const bar = document.querySelector(`[data-cache-meter="${kind}"] i`);
  if (!bar) return;
  const percent = cache && cache.limit > 0 ? Math.max(0, Math.min(100, (Number(cache.size) || 0) / cache.limit * 100)) : 0;
  bar.style.width = `${Math.round(percent * 10) / 10}%`;
}

async function refreshCacheStats() {
  try {
    const data = await api.get('/api/cache');
    state.cache = {
      image: data.image || null,
      audio: data.audio || null,
      covers: data.covers || null,
    };
    const imageUsage = $('#imageCacheUsage');
    if (imageUsage) imageUsage.textContent = cacheUsageText(state.cache.image);
    const audioUsage = $('#audioCacheUsage');
    if (audioUsage) audioUsage.textContent = cacheUsageText(state.cache.audio);
    updateCacheMeter('image', state.cache.image);
    updateCacheMeter('audio', state.cache.audio);
  } catch {
    const imageUsage = $('#imageCacheUsage');
    if (imageUsage) imageUsage.textContent = 'Unavailable';
    const audioUsage = $('#audioCacheUsage');
    if (audioUsage) audioUsage.textContent = 'Unavailable';
  }
}

function playArtistPage(mode = 'play') {
  const tracks = (state.page?.tracks || []).map((track) => withArtistCatalogReleases(track));
  if (!tracks.length) return;
  if (mode === 'radio') {
    player.startRadio(tracks[0]);
    return;
  }
  const queue = mode === 'shuffle' ? [...tracks].sort(() => Math.random() - 0.5) : tracks;
  player.playQueue(queue, 0, { type: 'artist', id: state.page.id });
}

function resetArtistCatalogState() {
  artistCatalogLoader.abort();
  artistCatalogToken += 1;
  artistCatalog = null;
  artistCatalogLoading = false;
  artistCatalogError = '';
  artistFlowId = '';
}

function loadArtistPageData(id) {
  if (artistPagePending && artistPagePending.id === id) return artistPagePending.promise;
  const pending = { id, promise: null };
  pending.promise = api.get(`/api/artist/${encodeURIComponent(id)}`).then(
    (data) => {
      if (artistPagePending === pending) artistPagePending = null;
      return { data: data || null, error: '' };
    },
    (error) => {
      if (artistPagePending === pending) artistPagePending = null;
      return { data: null, error: error?.message || 'Could not load this page' };
    }
  );
  artistPagePending = pending;
  return pending.promise;
}

function restoreArtistReturnView(id) {
  const saved = artistReturnState;
  if (!saved || saved.artistId !== id) return false;
  artistReturnState = null;
  const view = $('#view');
  if (!view) return false;
  view.scrollTo({ top: saved.scrollTop || 0, behavior: 'instant' });
  const target = view.querySelector(saved.focusSelector || '[data-action="artist-songs-open"]');
  target?.focus({ preventScroll: true });
  return true;
}

async function loadRoute(route) {
  const token = ++routeLoadToken;
  const isArtistRoute = isArtistRouteName(route.name);
  const artistRouteId = isArtistRoute ? String(route.params?.id || '').trim() : '';
  // Same-artist artist <-> artist-songs keeps the shared page object, catalog
  // state and any in-flight load. Any other route or artist starts clean.
  if (!artistRouteId) {
    if (artistFlowId || artistCatalog || artistCatalogLoading || artistCatalogError) {
      resetArtistCatalogState();
    }
    artistReturnState = null;
  } else if (artistRouteId !== artistFlowId) {
    resetArtistCatalogState();
    artistReturnState = null;
    artistFlowId = artistRouteId;
  }
  if (pendingArtistAction && (route.name !== 'artist' || route.params.id !== pendingArtistAction.id)) {
    pendingArtistAction = null;
  }
  if (route.name === 'home') {
    const rendered = await loadHome();
    if (token !== routeLoadToken) return;
    if (!rendered) renderView();
    return;
  }
  if (route.name === 'explore') {
    await loadExplore();
    return;
  }
  if (route.name === 'mood') {
    await loadMood(route.params.params, { title: route.params.title });
    return;
  }
  if (route.name === 'search') {
    const query = String(route.params.q || '').trim();
    if (!query) {
      // Cancel any search still in flight so its response cannot repopulate
      // results after the user cleared the box.
      searchLoadToken += 1;
      state.search.query = '';
      state.search.results = null;
      state.search.loading = false;
      state.search.error = '';
      renderView();
      return;
    }
    if (state.search.query !== query || (!state.search.results && !state.search.loading)) {
      await runSearch(query, { push: false, render: false });
    }
    if (token !== routeLoadToken) return;
    renderView();
    return;
  }
  if (route.name === 'local-playlist') {
    state.page = state.library.playlists.find((playlist) => playlist.id === route.params.id) || null;
    renderView();
    if (state.page) maybeSyncPlaylist(state.page);
    return;
  }
  if (route.name === 'library') {
    if (state.librarySource === 'account') {
      if (state.account.signedIn) ensureAccountLibraryTab().catch(() => {});
    } else if (state.libraryTab === 'remote-history' && state.account.signedIn) {
      refreshAccountHistory().catch(() => {});
    }
    renderView();
    return;
  }
  if (['album', 'artist', 'artist-songs', 'playlist'].includes(route.name)) {
    const id = String(route.params.id || '');
    const reuseArtistPage =
      isArtistRoute && state.page && state.page.kind === 'artist' && state.page.id === id && !state.pageError;
    if (reuseArtistPage) {
      state.pageLoading = false;
      if (isArtistRoute) maybeAutoLoadArtistCatalog();
      renderView();
      if (route.name === 'artist') {
        restoreArtistReturnView(id);
        if (pendingArtistAction?.id === id) {
          const mode = pendingArtistAction.mode;
          pendingArtistAction = null;
          playArtistPage(mode);
        }
      }
      return;
    }
    state.pageLoading = true;
    state.pageError = '';
    state.page = null;
    renderView();
    let data = null;
    let loadError = '';
    if (isArtistRoute) {
      const result = await loadArtistPageData(id);
      data = result.data;
      loadError = result.error;
    } else {
      try {
        data = await api.get(`/api/${route.name}/${encodeURIComponent(id)}`);
      } catch (error) {
        loadError = error?.message || 'Could not load this page';
      }
    }
    if (token !== routeLoadToken) return;
    if (loadError) {
      state.pageError = loadError;
      state.pageLoading = false;
      renderView();
      return;
    }
    state.page = data;
    state.pageLoading = false;
    if (isArtistRoute) maybeAutoLoadArtistCatalog();
    renderView();
    if (route.name === 'artist') {
      restoreArtistReturnView(id);
      if (pendingArtistAction?.id === id) {
        const mode = pendingArtistAction.mode;
        pendingArtistAction = null;
        playArtistPage(mode);
      }
    }
    return;
  }
  if (route.name === 'settings') {
    renderView();
    refreshCacheStats();
    return;
  }
  renderView();
}

function navigate(name, params = {}, { push = true, replace = false } = {}) {
  const route = { name, params };
  setRoute(route, { push, replace });
  updateNav();
  const view = $('#view');
  // A route change starts at the top of the new page and must not glide there.
  if (view) view.scrollTo({ top: 0, behavior: 'instant' });
  loadRoute(route);
}

function trackPools() {
  return [
    state.player.queue,
    state.player.related,
    state.page?.tracks,
    state.home?.quickPicks,
    ...(state.home?.shelves || []).map((shelf) => shelf.items),
    ...(state.explore.charts?.shelves || []).map((shelf) => shelf.items),
    ...(state.explore.mood?.shelves || []).map((shelf) => shelf.items),
    state.library.liked,
    state.library.history,
    state.accountHistory,
    state.accountLiked,
    state.accountLibrary.songs,
    ...state.library.playlists.map((playlist) => playlist.tracks),
    state.search.results?.songs,
  ];
}

function findInPools(id) {
  for (const pool of trackPools()) {
    const found = (pool || []).find((entry) => entry?.id === id && isPlayable(entry));
    if (found) return found;
  }
  return null;
}

/* ---------- listening stats: playback context + lazy legacy hydration ---------- */

const STATS_META_LIMIT = 300;
const STATS_META_TIMEOUT_MS = 6000;
const statsMetaCache = new Map();
const statsMetaAttempted = new Set();
const statsMetaQueue = [];
let statsMetaBusy = false;
let statsHydrationTimer = 0;
let statsViewModel = null;
let statsAccentToken = 0;
const statsTrackAccentState = new WeakMap();
const statsArtistAccentState = new WeakMap();

function currentStatsModel() {
  const library = state.library || {};
  return listeningStatsModel({
    history: Array.isArray(library.history) ? library.history : [],
    stats: state.stats || {},
    range: listeningStatsRange,
    source: listeningStatsSource,
    now: Date.now(),
    nowPlaying: state.player?.current || null,
  });
}

function statsOfflineCover(id) {
  const key = String(id || '').trim();
  if (!key) return '';
  const entry = (state.downloads || []).find(
    (item) => item && item.id === key && item.status === 'completed' && item.exists !== false
  );
  return String(entry?.cover || '').trim();
}

// Downloaded tracks keep their offline cover ahead of any remote thumbnail.
function withStatsOfflineCover(track) {
  const cover = statsOfflineCover(track?.id);
  return cover ? { ...track, displayThumb: cover } : track;
}

function statsOnPage() {
  return state.route.name === 'settings' && settingsPageId(state.route) === 'stats';
}

function statsViewRoot() {
  return statsOnPage() ? $('#view .stats-page') : null;
}

function statsArtistFallbackMap(model) {
  const map = new Map();
  for (const artist of [...model.topArtists, ...model.discoveries.items]) {
    const id = String(artist?.artistId || '').trim();
    if (id && artist.fallbackThumb && !map.has(id)) map.set(id, String(artist.fallbackThumb));
  }
  return map;
}

function applyStatsAvatarArt(avatar, thumb) {
  if (!avatar?.isConnected || avatar.querySelector('img.art')) return;
  const value = String(thumb || '').trim();
  if (!value) return;
  avatar.insertAdjacentHTML('afterbegin', artImg({ thumb: value }, 'list'));
  avatar.classList.add('has-art');
  hydrateArtwork(avatar);
}

function statsArtistModelMap(model) {
  const map = new Map();
  for (const artist of [...model.topArtists, ...model.discoveries.items]) {
    const id = String(artist?.artistId || '').trim();
    const name = String(artist?.name || '').trim();
    if (id && !map.has(id)) map.set(id, artist);
    if (name && !map.has(`name:${name}`)) map.set(`name:${name}`, artist);
  }
  return map;
}

function statsTrackAccentUrl(row) {
  return String(row?.dataset?.thumb || '').trim();
}

function statsArtistAccentUrl(row, artistModels) {
  const id = String(row?.dataset?.id || '').trim();
  const name = String(row?.dataset?.name || '').trim();
  // The avatar's own raw candidate is the artwork currently displayed.
  const shown = String(row?.querySelector('.stats-avatar img.art')?.dataset?.artOriginal || '').trim();
  if (shown) return shown;
  const artist = (id && artistModels?.get(id)) || (name && artistModels?.get(`name:${name}`)) || null;
  const persisted = String(artist?.thumb || '').trim();
  if (persisted) return persisted;
  if (id) {
    const cached = String(artistThumb(id) || '').trim();
    if (cached) return cached;
    // A known artist id without artwork yet waits for ensureArtistThumb to
    // resolve and patch the avatar through applyStatsArtistArt.
    return '';
  }
  return String(artist?.fallbackThumb || '').trim();
}

function statsAccentStillCurrent(row, token, stateMap, state, rowId) {
  if (token !== statsAccentToken) return false;
  if (String(row.dataset.id || '') !== rowId) return false;
  if (!row.isConnected) return false;
  const root = statsViewRoot();
  if (!root || !root.contains(row)) return false;
  return stateMap.get(row) === state;
}

function sampleStatsTrackAccent(row, url, token) {
  const target = String(url || '').trim();
  if (!row || !target) return;
  const previous = statsTrackAccentState.get(row);
  if (previous && previous.url === target && previous.token === token) return;
  const state = { url: target, token, applied: Boolean(previous?.applied) };
  statsTrackAccentState.set(row, state);
  const rowId = String(row.dataset.id || '');
  accentFromImage(target)
    .then((accent) => {
      if (!statsAccentStillCurrent(row, token, statsTrackAccentState, state, rowId)) return;
      if (!accent) {
        if (!state.applied) return;
        row.style.removeProperty('--row-accent');
        row.style.removeProperty('--row-accent-rgb');
        state.applied = false;
        return;
      }
      const result = safeTrackAccent(accent);
      row.style.setProperty('--row-accent', result.hex);
      row.style.setProperty('--row-accent-rgb', result.rgb);
      state.applied = true;
    })
    .catch(() => {});
}

function sampleStatsArtistAccent(row, url, token) {
  const target = String(url || '').trim();
  if (!row || !target) return;
  const previous = statsArtistAccentState.get(row);
  if (previous && previous.url === target && previous.token === token) return;
  const state = { url: target, token, applied: Boolean(previous?.applied) };
  statsArtistAccentState.set(row, state);
  const rowId = String(row.dataset.id || '');
  const name = String(row.dataset.name || '');
  accentFromImage(target)
    .then((accent) => {
      if (!statsAccentStillCurrent(row, token, statsArtistAccentState, state, rowId)) return;
      if (!accent) {
        if (!state.applied) return;
        row.style.removeProperty('--row-hue');
        row.style.removeProperty('--row-accent');
        row.style.removeProperty('--row-accent-rgb');
        state.applied = false;
        return;
      }
      const result = safeArtistAccent(accent, name);
      row.style.setProperty('--row-hue', String(result.hue));
      row.style.setProperty('--row-accent', result.hex);
      row.style.setProperty('--row-accent-rgb', result.rgb);
      state.applied = true;
    })
    .catch(() => {});
}

function applyStatsArtistArt(artistId, thumb) {
  const root = statsViewRoot();
  if (!root || !thumb) return;
  root.querySelectorAll('.stats-avatar[data-artist-id]').forEach((avatar) => {
    if (avatar.dataset.artistId === artistId) applyStatsAvatarArt(avatar, thumb);
  });
  const token = statsAccentToken;
  root.querySelectorAll('.stats-artist-item').forEach((row) => {
    if (row.dataset.id === artistId) sampleStatsArtistAccent(row, thumb, token);
  });
}

function statsMetaFromResponse(data) {
  if (!data || typeof data !== 'object') return null;
  const meta = sanitizeHistoryTrack(data);
  if (!meta.thumb && !meta.artist && !meta.title) return null;
  return {
    title: meta.title,
    artist: meta.artist,
    artists: meta.artists,
    album: meta.album,
    thumb: meta.thumb,
    duration: meta.duration,
    explicit: meta.explicit,
  };
}

function statsMergeAlbumMeta(current, incoming) {
  if (!incoming || typeof incoming !== 'object') return current;
  const base =
    current && typeof current === 'object'
      ? { ...current }
      : current
        ? { id: '', name: String(current) }
        : null;
  if (!base) return { ...incoming };
  if (!base.id && incoming.id) base.id = incoming.id;
  if (!base.name && incoming.name) base.name = incoming.name;
  if (!base.thumb && incoming.thumb) base.thumb = incoming.thumb;
  if (!base.artist && incoming.artist) base.artist = incoming.artist;
  return base;
}

function statsMergeArtistMeta(current, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return current;
  const list = Array.isArray(current) ? current.map((entry) => ({ ...entry })) : [];
  for (const meta of incoming) {
    if (!meta || (!meta.name && !meta.id)) continue;
    const nameKey = String(meta.name || '').toLowerCase();
    const existing =
      (nameKey && list.find((entry) => String(entry?.name || '').toLowerCase() === nameKey)) ||
      (meta.id ? list.find((entry) => entry?.id === meta.id) : null);
    if (!existing) {
      if (list.length < 8) list.push({ name: meta.name || '', id: meta.id || '', thumb: meta.thumb || '' });
      continue;
    }
    if (!existing.name && meta.name) existing.name = meta.name;
    if (!existing.id && meta.id) existing.id = meta.id;
    if (!existing.thumb && meta.thumb) existing.thumb = meta.thumb;
  }
  return list;
}

function statsMetaPatchEntry(entry, meta) {
  if (!entry || typeof entry !== 'object' || !meta) return;
  const patch = {};
  if (!entry.thumb && meta.thumb) patch.thumb = meta.thumb;
  if (!entry.title && meta.title) patch.title = meta.title;
  if (!entry.artist && meta.artist) patch.artist = meta.artist;
  if (Array.isArray(meta.artists) && meta.artists.length) {
    const merged = statsMergeArtistMeta(entry.artists, meta.artists);
    if (JSON.stringify(merged) !== JSON.stringify(entry.artists || [])) patch.artists = merged;
  }
  if (meta.album) {
    const merged = statsMergeAlbumMeta(entry.album, meta.album);
    if (JSON.stringify(merged) !== JSON.stringify(entry.album ?? null)) patch.album = merged;
  }
  if (!entry.duration && meta.duration) patch.duration = meta.duration;
  if (entry.explicit !== true && meta.explicit === true) patch.explicit = true;
  if (!Object.keys(patch).length) return;
  // Update only in-memory history; lazy hydration never writes the library file.
  Object.assign(entry, sanitizeHistoryTrack({ ...entry, ...patch }));
}

function applyStatsTrackMeta(id, meta) {
  if (!meta) return;
  const history = Array.isArray(state.library?.history) ? state.library.history : [];
  for (const entry of history) {
    if (entry && entry.id === id) statsMetaPatchEntry(entry, meta);
  }
  const root = statsViewRoot();
  if (!root) return;
  const albumId = String(meta.album?.id || '').trim();
  if (albumId) {
    root.querySelectorAll('.album-link').forEach((link) => {
      if (link.dataset.trackId === id && !link.dataset.id) link.dataset.id = albumId;
    });
    root.querySelectorAll('.stats-album-card').forEach((card) => {
      if (card.dataset.trackId === id && !card.dataset.id) card.dataset.id = albumId;
    });
  }
  const thumb = String(meta.thumb || '').trim();
  const cover = statsOfflineCover(id);
  if (!thumb && !cover) return;
  const artItem = { id, thumb, displayThumb: cover };
  const patchArt = (container, tier) => {
    if (!container || container.querySelector('img.art')) return;
    const html = artImg(artItem, tier);
    if (!html) return;
    container.insertAdjacentHTML('afterbegin', html);
    hydrateArtwork(container);
  };
  root.querySelectorAll('.stats-track-item, .stats-repeat-item').forEach((row) => {
    if (row.dataset.id !== id) return;
    if (!row.dataset.thumb && thumb) row.dataset.thumb = thumb;
    patchArt(row.querySelector('.stats-art, .stats-repeat-art'), 'list');
    if (row.classList.contains('stats-track-item') && row.dataset.thumb) {
      sampleStatsTrackAccent(row, row.dataset.thumb, statsAccentToken);
    }
  });
  root.querySelectorAll('.stats-album-card').forEach((card) => {
    if (card.dataset.trackId !== id) return;
    patchArt(card.querySelector('.stats-album-art'), 'card');
  });
}

function rememberStatsMeta(id, meta) {
  statsMetaCache.delete(id);
  statsMetaCache.set(id, meta);
  while (statsMetaCache.size > STATS_META_LIMIT) {
    const oldest = statsMetaCache.keys().next().value;
    if (oldest === undefined) break;
    statsMetaCache.delete(oldest);
  }
}

function pumpStatsMetaQueue() {
  if (statsMetaBusy || !statsMetaQueue.length) return;
  const id = statsMetaQueue.shift();
  statsMetaBusy = true;
  const request = api.get(`/api/track/${encodeURIComponent(id)}`);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), STATS_META_TIMEOUT_MS));
  Promise.race([request, timeout])
    .then((data) => {
      const meta = statsMetaFromResponse(data);
      if (!meta) return;
      rememberStatsMeta(id, meta);
      applyStatsTrackMeta(id, meta);
    })
    .catch(() => {})
    .finally(() => {
      setTimeout(() => {
        statsMetaBusy = false;
        pumpStatsMetaQueue();
      }, 100);
    });
}

function queueStatsTrackMeta(id) {
  if (!isTrackId(id)) return;
  if (statsMetaCache.has(id)) {
    applyStatsTrackMeta(id, statsMetaCache.get(id));
    return;
  }
  if (statsMetaAttempted.has(id)) return;
  statsMetaAttempted.add(id);
  while (statsMetaAttempted.size > STATS_META_LIMIT) {
    const oldest = statsMetaAttempted.values().next().value;
    if (oldest === undefined) break;
    statsMetaAttempted.delete(oldest);
  }
  statsMetaQueue.push(id);
  pumpStatsMetaQueue();
}

function hydrateStatsPage() {
  statsAccentToken += 1;
  const token = statsAccentToken;
  const root = statsViewRoot();
  if (!root) return;
  const model = currentStatsModel();
  const fallbacks = statsArtistFallbackMap(model);
  const seenArtists = new Set();
  root.querySelectorAll('.stats-avatar[data-artist-id]').forEach((avatar) => {
    const id = String(avatar.dataset.artistId || '').trim();
    if (!id || seenArtists.has(id) || avatar.querySelector('img.art')) return;
    seenArtists.add(id);
    ensureArtistThumb(id)
      .then((thumb) => {
        if (thumb) {
          applyStatsArtistArt(id, thumb);
          return;
        }
        const fallback = fallbacks.get(id);
        if (fallback) applyStatsArtistArt(id, fallback);
      })
      .catch(() => {});
  });
  const trackIds = [];
  const addTrack = (track) => {
    const id = String(track?.id || '');
    if (!isTrackId(id) || String(track?.thumb || '').trim()) return;
    if (!trackIds.includes(id)) trackIds.push(id);
  };
  for (const row of model.topTracks) addTrack(row.track);
  for (const row of model.month.onRepeat) addTrack(row.track);
  for (const album of model.month.topAlbums) {
    if (!String(album.thumb || '').trim() && !String(album.track?.thumb || '').trim()) {
      addTrack(album.track);
    }
  }
  for (const id of trackIds) queueStatsTrackMeta(id);
  root.querySelectorAll('.stats-track-item').forEach((row) => {
    const url = statsTrackAccentUrl(row);
    if (url) sampleStatsTrackAccent(row, url, token);
  });
  const artistModels = statsArtistModelMap(model);
  root.querySelectorAll('.stats-artist-item').forEach((row) => {
    const url = statsArtistAccentUrl(row, artistModels);
    if (url) sampleStatsArtistAccent(row, url, token);
  });
}

function scheduleStatsHydration() {
  clearTimeout(statsHydrationTimer);
  statsHydrationTimer = setTimeout(() => {
    statsHydrationTimer = 0;
    hydrateStatsPage();
  }, 220);
}

function resolveQueue(key) {
  if (!key) return [];
  if (key === 'stats-top-tracks') {
    return (statsViewModel || currentStatsModel())
      .topTracks.map((entry) => entry.track)
      .filter(isPlayable)
      .map(withStatsOfflineCover);
  }
  if (key === 'stats-repeat') {
    return (statsViewModel || currentStatsModel())
      .month.onRepeat.map((entry) => entry.track)
      .filter(isPlayable)
      .map(withStatsOfflineCover);
  }
  if (key === 'home-quick') return (state.home?.quickPicks || []).filter(isPlayable);
  if (key === 'jump-back') return (state.home?.jumpBack || []).filter(isPlayable);
  if (key.startsWith('home-shelf-')) {
    const index = Number(key.split('-').pop());
    return (state.home?.shelves?.[index]?.items || []).filter(isPlayable);
  }
  if (key.startsWith('explore-shelf-')) {
    const index = Number(key.slice('explore-shelf-'.length));
    return (state.explore.charts?.shelves?.[index]?.items || []).filter(isPlayable);
  }
  if (key.startsWith('mood-shelf-')) {
    const index = Number(key.slice('mood-shelf-'.length));
    return (state.explore.mood?.shelves?.[index]?.items || []).filter(isPlayable);
  }
  if (key === 'page') {
    return (state.page?.tracks || []).filter(isPlayable).map((track) => withArtistCatalogReleases(track));
  }
  if (key === 'artist-songs') {
    return views.sortArtistCatalogSongs(artistCatalog?.songs || []);
  }
  if (key.startsWith('local:')) {
    const playlist = state.library.playlists.find((entry) => entry.id === key.slice(6));
    return (playlist?.tracks || []).filter(isPlayable);
  }
  if (key === 'liked') return state.library.liked;
  if (key === 'history') return state.library.history;
  if (key === 'account-history') return state.accountHistory;
  if (key === 'account-liked') return state.accountLiked;
  if (key === 'account-songs') return state.accountLibrary.songs;
  if (key === 'search') return (state.search.results?.songs || []).filter(isPlayable);
  if (key === 'search-top') {
    const top = state.search.results?.top;
    const songs = (state.search.results?.songs || []).filter(isPlayable);
    if (!top || !isPlayable(top)) return songs;
    return [top, ...songs.filter((track) => track.id !== top.id)];
  }
  if (key === 'related') return state.player.related;
  if (key === 'queue') return state.player.queue;
  if (key.startsWith('downloads')) {
    return state.downloads.filter((entry) => entry.status === 'completed').map(offlineTrack);
  }
  return [];
}

// Releases a track appears on, in model order, keeping one entry per release.
function releaseListForTrack(track) {
  const releases = [];
  const seen = new Set();
  const add = (release) => {
    if (!release || typeof release !== 'object') return;
    const id = typeof release.id === 'string' ? release.id.trim() : '';
    const title = typeof release.title === 'string' ? release.title : '';
    if (!id && !title.trim()) return;
    const key = id ? `id:${id}` : `title:${title.trim()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const rawYear = release.year;
    releases.push({
      id,
      title,
      typeLabel: typeof release.typeLabel === 'string' ? release.typeLabel : '',
      year: typeof rawYear === 'string' ? rawYear : rawYear == null ? '' : String(rawYear),
    });
  };
  const source = Array.isArray(track?.releases) ? track.releases : [];
  for (const release of source) add(release);
  if (!releases.length && Array.isArray(track?.releaseIds)) {
    for (const value of track.releaseIds) {
      if (typeof value !== 'string' || !value.trim()) continue;
      add({ id: value.trim() });
    }
  }
  return releases;
}

// Artist catalog songs carry every release a merged song appears on. Rows and
// queues only hold the page track, so copy the release relationships onto a
// fresh track object without mutating either side.
function withArtistCatalogReleases(track) {
  if (!track?.id || releaseListForTrack(track).length) return track;
  const songs = Array.isArray(artistCatalog?.songs) ? artistCatalog.songs : [];
  const song = songs.find((entry) => entry?.id === track.id);
  if (!song) return track;
  const releases = releaseListForTrack(song);
  if (!releases.length) return track;
  const releaseIds = releases.map((release) => release.id).filter(Boolean);
  return {
    ...track,
    album: track.album || song.album || null,
    releases,
    releaseIds,
  };
}

function trackFromCard(el) {
  return {
    id: el.dataset.id,
    title: el.dataset.title || el.textContent.trim(),
    artist: el.dataset.artist || el.dataset.subtitle || '',
    artists: el.dataset.artistid ? [{ name: el.dataset.artist || '', id: el.dataset.artistid }] : [],
    album: el.dataset.album ? { id: el.dataset.albumid || '', name: el.dataset.album } : null,
    duration: Number(el.dataset.duration) || 0,
    thumb: el.dataset.thumb || '',
    type: 'song',
    explicit: el.dataset.explicit === '1',
  };
}

function trackFromRow(el) {
  const row = el.closest?.('.track-row') || el;
  const title =
    row.dataset.title ||
    row.querySelector('.track-title .title-text')?.textContent?.trim() ||
    'Unknown';
  const artist = row.dataset.artist || row.querySelector('.track-sub')?.textContent?.trim() || '';
  const albumText = row.dataset.album || row.querySelector('.track-album')?.textContent?.trim() || '';
  const durationText = row.querySelector('.track-duration')?.textContent?.trim() || '';
  const parts = durationText.split(':').map(Number);
  const duration = Number(row.dataset.duration) || (parts.length === 2 ? parts[0] * 60 + parts[1] : 0);
  return withArtistCatalogReleases({
    id: row.dataset.id,
    title,
    artist,
    artists: row.dataset.artistid ? [{ name: artist, id: row.dataset.artistid }] : artist ? [{ name: artist, id: '' }] : [],
    album: albumText ? { id: row.dataset.albumid || '', name: albumText } : null,
    duration,
    thumb: row.dataset.thumb || row.querySelector('img')?.src || '',
    type: 'song',
    explicit: row.dataset.explicit === '1',
  });
}

function trackForAction(el) {
  // Row buttons like the heart carry only the track id; borrow the row's
  // context and index so catalog rows resolve the full merged song.
  const row = el.closest?.('.track-row') || el;
  const id = el.dataset.id || row.dataset.id;
  const context = el.dataset.context || row.dataset.context;
  const index = Number(el.dataset.index ?? row.dataset.index);
  const queue = resolveQueue(context);
  if (queue.length && Number.isFinite(index) && queue[index]?.id === id) {
    return withArtistCatalogReleases(queue[index]);
  }
  return withArtistCatalogReleases(findInPools(id) || trackFromCard(el) || trackFromRow(row));
}

// Album pages show the artist's profile art on their artist card. The artist
// page response is already cached by state.ensureArtistThumb (shared with the
// Listening stats avatars and Discord presence), so opening an album only asks
// once per artist and leaves the centered user icon as the fallback on a miss.
function hydrateAlbumArtistArt() {
  if (state.route.name !== 'album') return;
  const avatar = $('#view .artist-chip-art[data-artist-id]');
  if (!avatar) return;
  const id = String(avatar.dataset.artistId || '').trim();
  if (!id || avatar.querySelector('img.art')) return;
  ensureArtistThumb(id)
    .then((thumb) => {
      if (!thumb || state.route.name !== 'album') return;
      const target = $('#view .artist-chip-art[data-artist-id]');
      if (!target || target.dataset.artistId !== id || target.querySelector('img.art')) return;
      target.insertAdjacentHTML('afterbegin', artImg({ thumb }, 'list'));
      hydrateArtwork(target);
    })
    .catch(() => {});
}

function artistLookupKey(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Relations with no channel id still click through to the right page: resolve
// the artist name through search once, then remember it for the session.
async function openArtist(name, id = '') {
  // The full player covers the page; dismiss it so the artist page is visible.
  if (state.player.fullOpen) player.toggleFullPlayer(false);
  const artistId = String(id || '').trim();
  if (artistId) {
    navigate('artist', { id: artistId });
    return;
  }
  const label = String(name || state.player.current?.artist || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label) return;
  const key = artistLookupKey(label);
  const cached = artistIdsByName.get(key);
  if (cached) {
    navigate('artist', { id: cached });
    return;
  }
  const followed = (state.library.savedArtists || []).find(
    (artist) => artist?.id && artistLookupKey(artist.title || artist.name) === key
  );
  if (followed?.id) {
    artistIdsByName.set(key, followed.id);
    navigate('artist', { id: followed.id });
    return;
  }
  try {
    const results = await api.get(`/api/search?q=${encodeURIComponent(label)}`);
    const artists = (Array.isArray(results?.artists) ? results.artists : []).filter(
      (artist) => artist?.id
    );
    const exact = artists.find((artist) => artistLookupKey(artist.title || artist.name) === key);
    const similar = artists.find((artist) => {
      const candidate = artistLookupKey(artist.title || artist.name);
      return candidate && (candidate.includes(key) || key.includes(candidate));
    });
    const topArtist = results?.top?.type === 'artist' ? results.top : null;
    const match = exact || similar || topArtist;
    if (match?.id) {
      artistIdsByName.set(key, match.id);
      navigate('artist', { id: match.id });
      return;
    }
  } catch {
    // Fall through to a normal search when the lookup cannot run.
  }
  navigate('search', { q: label });
}

// Track metadata in local pools can carry an album id that an older history
// entry lacked. Only trust a pool entry for the same track id, and keep the
// album name aligned when both sides provide one.
function albumIdForTrack(trackId, albumName = '') {
  const id = String(trackId || '').trim();
  if (!id) return '';
  const wanted = artistLookupKey(albumName);
  for (const pool of trackPools()) {
    for (const entry of pool || []) {
      if (!entry || entry.id !== id) continue;
      const album = entry.album && typeof entry.album === 'object' ? entry.album : null;
      if (!album?.id) continue;
      if (wanted && album.name && artistLookupKey(album.name) !== wanted) continue;
      return album.id;
    }
  }
  return '';
}

// Albums without a browse id (older history entries) try a richer local copy
// of the same track first, then fall back to a combined search.
function openAlbum(name, id = '', artist = '', trackId = '') {
  if (state.player.fullOpen) player.toggleFullPlayer(false);
  const albumId = String(id || '').trim() || albumIdForTrack(trackId, name);
  if (albumId) {
    navigate('album', { id: albumId });
    return;
  }
  const label = String(name || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label) return;
  const artistLabel = String(artist || '')
    .replace(/\s+/g, ' ')
    .trim();
  navigate('search', { q: `${artistLabel} ${label}`.trim() });
}

function playFromCard(el) {
  const id = el.dataset.id;
  const type = el.dataset.type;
  if (isCardLink({ type })) {
    if (type === 'local') navigate('local-playlist', { id });
    else if (type === 'album') navigate('album', { id });
    else if (type === 'artist') navigate('artist', { id });
    else if (type === 'podcast_show') toast('Podcasts are not supported yet');
    else navigate('playlist', { id });
    return;
  }
  const queue = resolveQueue(el.dataset.queue);
  const index = queue.findIndex((track) => track.id === id);
  if (index >= 0) {
    player.playQueue(queue, index, { type: 'card', id: el.dataset.queue });
    return;
  }
  const track = findInPools(id) || trackFromCard(el);
  player.playTrack(track);
}

function openTrackMenu(track, el, context, index) {
  if (!track?.id) return;
  track = withArtistCatalogReleases(track);
  const releases = releaseListForTrack(track);
  const liked = isLiked(track.id);
  const playlistId = String(context || '').startsWith('local:') ? String(context).slice(6) : '';
  const playlist = playlistId ? state.library.playlists.find((entry) => entry.id === playlistId) : null;
  // A saved mirror is read-only unless the account owns the playlist. An owned
  // mirror pushes removals exactly like an ON playlist. A remote owned page has
  // no local playlist context, so it is recognised from the page itself.
  const remoteOwnedPage =
    String(context || '') === 'page' && isOwnedPlaylistPage(state.page);
  const pageMirror =
    remoteOwnedPage && state.page?.remotePlaylistId
      ? state.library.playlists.find(
          (entry) =>
            sidebarPlaylistId(entry.remotePlaylistId) ===
            sidebarPlaylistId(state.page.remotePlaylistId)
        ) || null
      : null;
  const pageLocked = Boolean(pageMirror && playlistAccountMismatch(pageMirror));
  const playlistLocked = Boolean(playlist && playlistAccountMismatch(playlist));
  const reorderTarget = playlist || (remoteOwnedPage ? state.page : null);
  // A drag renumbers rows in place but the row's menu button keeps its rendered
  // data-index. Resolve the current position from the live source so Move
  // up/down acts on the row the user opened, not the one that used to be there.
  if (reorderTarget) {
    const found = reorderTarget.tracks.findIndex(
      (entry) => entry.id === track.id && (!track.setVideoId || entry.setVideoId === track.setVideoId)
    );
    if (found >= 0) index = found;
  }
  const canRemove = Boolean(
    !playlistLocked &&
      !pageLocked &&
      ((playlist && (playlist.syncMode !== 'remote' || playlist.remoteOwned)) || remoteOwnedPage)
  );
  const canReorder = Boolean(
    !playlistLocked &&
      !pageLocked &&
      reorderTarget &&
      Number.isFinite(index) &&
      (playlist ? playlistReorderState(playlist) : livePageReorderState(reorderTarget)).enabled
  );
  const appearsOnHtml =
    releases.length > 1
      ? `<div class="menu-sep"></div>
    <div class="menu-label" role="presentation">Appears on</div>
    ${releases
      .map(
        (release) =>
          `<button type="button" data-menu="release" data-id="${esc(release.id || '')}" data-name="${esc(
            release.title || ''
          )}" data-artist="${esc(track.album?.artist || track.artist || '')}">${esc(
            release.title || release.id
          )}</button>`
      )
      .join('')}`
      : '';
  const downloaded = (state.downloads || []).some(
    (entry) =>
      entry.id === track.id && entry.status === 'completed' && entry.exists !== false
  );
  const html = `
    <button data-menu="play">${icon('play', 16)} Play now</button>
    <button data-menu="next">${icon('next', 16)} Play next</button>
    <button data-menu="queue">${icon('queue', 16)} Add to queue</button>
    <div class="menu-sep"></div>
    <button data-menu="like">${liked ? iconFill('heart', 16) : icon('heart', 16)} ${
      liked ? 'Remove from liked songs' : 'Like this song'
    }</button>
    <button data-menu="playlist">${icon('playlist_add', 16)} Add to playlist…</button>
    <button data-menu="download">${
      downloaded
        ? `${icon('trash', 16)} Remove from download`
        : `${icon('download', 16)} Download`
    }</button>
    ${canRemove ? `<button data-menu="remove-from-playlist">${icon('trash', 16)} Remove from this playlist</button>` : ''}
    ${
      canReorder
        ? `<button data-menu="move-up" ${index <= 0 ? 'disabled' : ''}>${icon(
            'chevronDown',
            16,
            'flip-vertical'
          )} Move up</button>
           <button data-menu="move-down" ${
             index >= reorderTarget.tracks.length - 1 ? 'disabled' : ''
           }>${icon('chevronDown', 16)} Move down</button>`
        : ''
    }
    <div class="menu-sep"></div>
    <button data-menu="artist">${icon('user', 16)} Go to artist</button>
    <button data-menu="album">${icon('disc', 16)} Go to album</button>
    ${appearsOnHtml}
    <button data-menu="copy">${icon('link', 16)} Copy link</button>`;
  openMenu(html, { kind: 'track', track, context, index }, el);
}

function currentReorderTarget() {
  if (state.route.name === 'local-playlist') {
    const playlist = state.library.playlists.find((entry) => entry.id === state.route.params.id);
    return playlist
      ? { playlist, reorder: playlistReorderState(playlist), pageMode: false }
      : null;
  }
  if (state.route.name === 'playlist' && isOwnedPlaylistPage(state.page)) {
    return { playlist: state.page, reorder: livePageReorderState(state.page), pageMode: true };
  }
  return null;
}

function patchPlaylistReorderLock(unlocked) {
  const list = $('#view .track-list');
  list?.classList.toggle('reorder-unlocked', unlocked);
  const button = $('#view [data-action="toggle-playlist-reorder-lock"]');
  if (!button) return;
  const title = unlocked ? 'Lock song reordering' : 'Unlock song reordering';
  button.classList.toggle('active', unlocked);
  button.setAttribute('aria-pressed', String(unlocked));
  button.title = title;
  button.setAttribute('aria-label', title);
  button.innerHTML = icon(unlocked ? 'lock_open' : 'lock', 18);
}

function togglePlaylistReorderLock() {
  const context = currentReorderTarget();
  if (!context?.reorder?.enabled) return;
  const unlocked = !context.reorder.unlocked;
  if (!unlocked && trackDrag) cleanupTrackDrag();
  setPlaylistReorderUnlocked(context.playlist, unlocked, context.pageMode);
  patchPlaylistReorderLock(unlocked);
}

function playlistTrackForRow(playlist, row) {
  if (!playlist || !row) return null;
  const id = row.dataset.id;
  const setVideoId = row.dataset.setVideoId || '';
  const index = playlist.tracks.findIndex(
    (entry) => entry.id === id && (!setVideoId || entry.setVideoId === setVideoId)
  );
  return index >= 0 ? playlist.tracks[index] : null;
}

function createTrackDragGhost(row) {
  const rect = row.getBoundingClientRect();
  const ghost = row.cloneNode(true);
  ghost.classList.add('track-drag-ghost');
  ghost.classList.remove('dragging', 'active');
  ghost.removeAttribute('data-action');
  ghost.removeAttribute('role');
  ghost.removeAttribute('tabindex');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.querySelectorAll('[data-action], button, [tabindex]').forEach((node) => {
    node.removeAttribute('data-action');
    node.removeAttribute('tabindex');
    if (node.tagName === 'BUTTON') node.tabIndex = -1;
  });
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  document.body.appendChild(ghost);
  return ghost;
}

function positionTrackGhost() {
  const drag = trackDrag;
  if (!drag?.ghost) return;
  const width = drag.ghost.offsetWidth || 0;
  const height = drag.ghost.offsetHeight || 0;
  const left = Math.min(Math.max(8, drag.lastX + 14), Math.max(8, window.innerWidth - width - 8));
  const top = Math.min(Math.max(8, drag.lastY - 28), Math.max(8, window.innerHeight - height - 8));
  drag.ghost.style.left = `${left}px`;
  drag.ghost.style.top = `${top}px`;
}

function updateTrackDropTarget(clientY) {
  const drag = trackDrag;
  if (!drag?.started || !drag.line) return;
  let dropIndex = drag.rows.length;
  for (let index = 0; index < drag.rows.length; index += 1) {
    const rect = drag.rows[index].getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) {
      dropIndex = index;
      break;
    }
  }
  const fromIndex = drag.fromIndex;
  const insertIndex = dropIndex > fromIndex ? dropIndex - 1 : dropIndex;
  const remaining = drag.rows.filter((row) => row !== drag.row);
  if (insertIndex === fromIndex || insertIndex < 0 || insertIndex > remaining.length) {
    drag.drop = null;
    drag.line.style.display = 'none';
    return;
  }
  const predecessorRow = insertIndex > 0 ? remaining[insertIndex - 1] : null;
  const top = predecessorRow
    ? predecessorRow.offsetTop + predecessorRow.offsetHeight
    : remaining[0]?.offsetTop || 0;
  drag.line.style.top = `${Math.max(0, top - 1)}px`;
  drag.line.style.display = 'block';
  const predecessor = playlistTrackForRow(drag.playlist, predecessorRow);
  drag.drop = {
    insertIndex,
    predecessorRow,
    predecessorId: predecessor?.id || null,
    predecessorSetVideoId: predecessor?.setVideoId || '',
  };
}

function autoScrollTrackDrag() {
  const drag = trackDrag;
  if (!drag?.started) return;
  const view = $('#view');
  if (view) {
    const rect = view.getBoundingClientRect();
    const edge = 64;
    let delta = 0;
    if (drag.lastY < rect.top + edge) delta = -Math.ceil((rect.top + edge - drag.lastY) / 4);
    else if (drag.lastY > rect.bottom - edge) delta = Math.ceil((drag.lastY - (rect.bottom - edge)) / 4);
    delta = Math.max(-18, Math.min(18, delta));
    if (delta) {
      view.scrollTop += delta;
      updateTrackDropTarget(drag.lastY);
    }
  }
  drag.raf = requestAnimationFrame(autoScrollTrackDrag);
}

function beginTrackDrag() {
  const drag = trackDrag;
  if (!drag || drag.started) return;
  drag.started = true;
  setPlaylistDragging(true, drag.playlist.id);
  drag.row.classList.add('dragging');
  drag.ghost = createTrackDragGhost(drag.row);
  drag.line = document.createElement('div');
  drag.line.className = 'track-drop-line';
  drag.line.style.display = 'none';
  drag.list.appendChild(drag.line);
  document.body.classList.add('track-dragging');
  positionTrackGhost();
  drag.raf = requestAnimationFrame(autoScrollTrackDrag);
}

function cleanupTrackDrag({ release = true } = {}) {
  const drag = trackDrag;
  if (!drag) return;
  document.removeEventListener('pointermove', onTrackDragPointerMove);
  document.removeEventListener('pointerup', onTrackDragPointerUp);
  document.removeEventListener('pointercancel', onTrackDragPointerCancel);
  document.removeEventListener('keydown', onTrackDragKeyDown, true);
  if (drag.raf) cancelAnimationFrame(drag.raf);
  drag.ghost?.remove();
  drag.line?.remove();
  drag.row.classList.remove('dragging');
  document.body.classList.remove('track-dragging');
  if (drag.started) {
    if (release) setPlaylistDragging(false, drag.playlist.id);
    suppressTrackClickUntil = Date.now() + 350;
  }
  trackDrag = null;
}

function onTrackDragPointerDown(event) {
  if (event.button !== 0) return;
  const handle = event.target.closest?.('.track-drag-handle');
  if (!handle) return;
  const row = handle.closest('.track-row');
  const list = row?.closest('.track-list');
  if (!row || !list) return;
  const context = currentReorderTarget();
  if (!context?.reorder?.enabled || !context.reorder.unlocked) return;
  const playlist = context.playlist;
  const track = playlistTrackForRow(playlist, row);
  if (!track) return;
  const rows = [...list.querySelectorAll('.track-row')];
  const fromIndex = rows.indexOf(row);
  if (fromIndex < 0) return;
  event.preventDefault();
  trackDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    started: false,
    row,
    handle,
    playlist,
    track,
    list,
    rows,
    fromIndex,
    ghost: null,
    line: null,
    drop: null,
    raf: 0,
  };
  document.addEventListener('pointermove', onTrackDragPointerMove);
  document.addEventListener('pointerup', onTrackDragPointerUp);
  document.addEventListener('pointercancel', onTrackDragPointerCancel);
  document.addEventListener('keydown', onTrackDragKeyDown, true);
}

function onTrackDragPointerMove(event) {
  const drag = trackDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  drag.lastX = event.clientX;
  drag.lastY = event.clientY;
  if (!drag.started) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    beginTrackDrag();
  }
  event.preventDefault();
  positionTrackGhost();
  updateTrackDropTarget(event.clientY);
}

function onTrackDragPointerUp(event) {
  const drag = trackDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  const drop = drag.drop;
  const started = drag.started;
  const { playlist, track, row, list } = drag;
  cleanupTrackDrag();
  if (!started || !drop) return;
  if (drop.predecessorId === track.id && drop.predecessorSetVideoId === (track.setVideoId || '')) {
    return;
  }
  commitPlaylistReorder(
    playlist,
    track,
    drop.predecessorId
      ? { id: drop.predecessorId, setVideoId: drop.predecessorSetVideoId }
      : null,
    { row, list, predecessorRow: drop.predecessorRow }
  );
}

function onTrackDragPointerCancel(event) {
  if (!trackDrag || event.pointerId !== trackDrag.pointerId) return;
  cleanupTrackDrag();
}

function onTrackDragKeyDown(event) {
  if (event.key !== 'Escape' || !trackDrag) return;
  event.preventDefault();
  event.stopPropagation();
  cleanupTrackDrag();
}

function renumberTrackRows(list) {
  [...list.querySelectorAll('.track-row')].forEach((row, index) => {
    row.dataset.index = String(index);
    const menu = row.querySelector('[data-action="track-menu"]');
    if (menu) menu.dataset.index = String(index);
    const num = row.querySelector('.track-num-text');
    const label = String(index + 1).padStart(2, '0');
    if (num && !num.querySelector('.eq-bars')) {
      const indexEl = num.querySelector('.track-num-index');
      if (indexEl) indexEl.textContent = label;
      else num.innerHTML = `<span class="track-num-index">${label}</span>`;
    }
    const cell = row.querySelector('.track-num');
    if (cell) cell.dataset.num = label;
  });
}

function moveTrackRow(row, predecessorRow, list) {
  if (!row || !list) return;
  if (predecessorRow) {
    if (predecessorRow.nextSibling !== row) list.insertBefore(row, predecessorRow.nextSibling);
  } else {
    const first = list.querySelector('.track-row');
    if (first !== row) list.insertBefore(row, first);
  }
}

function renderPlaylistIfOpen(playlistId) {
  if (state.route.name === 'local-playlist' && state.route.params.id === playlistId) {
    renderView({ preserveScroll: true });
    return;
  }
  if (
    state.route.name === 'playlist' &&
    state.page &&
    sidebarPlaylistId(state.route.params.id) === sidebarPlaylistId(playlistId)
  ) {
    renderView({ preserveScroll: true });
  }
}

function commitPlaylistReorder(
  playlist,
  track,
  predecessor,
  { row = null, list = null, predecessorRow = null } = {}
) {
  if (!playlist || !track) return Promise.resolve();
  const pageMode = state.route.name === 'playlist' && playlist === state.page;
  // A live page is addressed by its YouTube id. The server resolves (and, for
  // an owned playlist, creates) the local mirror before pushing.
  const requestId = pageMode
    ? sidebarPlaylistId(playlist.remotePlaylistId) || playlist.id
    : playlist.id;
  const body = {
    trackId: track.id,
    predecessorId: predecessor?.id ?? null,
    trackSetVideoId: track.setVideoId || '',
    predecessorSetVideoId: predecessor?.setVideoId || '',
  };
  const optimistic = pageMode
    ? movePageTrackLocally(playlist, body)
    : movePlaylistTrackLocally(playlist.id, body);
  if (!optimistic) return Promise.resolve();
  if (row && list) {
    moveTrackRow(row, predecessorRow, list);
    renumberTrackRows(list);
  } else {
    renderPlaylistIfOpen(requestId);
  }
  return enqueuePlaylistReorder(requestId, body)
    .then((result) => {
      const saved = result?.playlist;
      if (!saved) return;
      if (pageMode) {
        // The live page has no local playlist yet (or is still showing while a
        // mirror exists). Adopt the server copy and switch to it so the sidebar
        // and the rows show the canonical order without a reload.
        const mirror = adoptPlaylistMirror(saved);
        if (!mirror) return;
        const liveRouteOpen =
          state.route.name === 'playlist' &&
          sidebarPlaylistId(state.route.params.id) === requestId;
        if (liveRouteOpen) {
          navigate('local-playlist', { id: mirror.id }, { push: false, replace: true });
          // The drag started from an unlocked live page. Keep reordering
          // unlocked on the local copy so the next row can be dragged at once.
          setPlaylistReorderUnlocked(mirror, true);
          patchPlaylistReorderLock(true);
        }
        emit('library:changed');
        return;
      }
      if (optimistic.playlist) {
        optimistic.playlist.updatedAt = saved.updatedAt;
        // A first remote reorder can hydrate setVideoIds on the server. Copy
        // them back for unique tracks so the next drag targets the same entry;
        // a later optimistic move may already have changed the local order, so
        // never replace the whole track list here.
        const serverTracks = saved.tracks || [];
        for (const localTrack of optimistic.playlist.tracks) {
          if (localTrack.setVideoId) continue;
          const matches = serverTracks.filter((serverTrack) => serverTrack.id === localTrack.id);
          if (matches.length === 1 && matches[0].setVideoId) {
            localTrack.setVideoId = matches[0].setVideoId;
          }
        }
      }
    })
    .catch((error) => {
      const restored = restorePlaylistOrder(requestId, optimistic);
      if (restored) {
        renderPlaylistIfOpen(requestId);
      } else {
        whenPlaylistIdle(requestId)
          .then(() => loadLibrary())
          .catch((reloadError) => console.warn('[reorder] Could not reload the playlist', reloadError));
      }
      const message =
        error?.code === 'auth' || error?.status === 401
          ? 'Session expired. Please sign in again.'
          : "Couldn't reorder. Please try again.";
      toast(message, 'error');
    });
}

function moveTrackByMenu(context, index, direction) {
  const playlistId = String(context || '').startsWith('local:') ? String(context).slice(6) : '';
  let playlist = state.library.playlists.find((entry) => entry.id === playlistId);
  const pageMode = !playlist && String(context || '') === 'page' && isOwnedPlaylistPage(state.page);
  if (pageMode) playlist = state.page;
  const reorderState = playlist
    ? pageMode
      ? livePageReorderState(playlist)
      : playlistReorderState(playlist)
    : null;
  if (!playlist || !Number.isFinite(index) || !reorderState?.enabled) return;
  if (direction < 0 && index <= 0) return;
  if (direction > 0 && index >= playlist.tracks.length - 1) return;
  const track = playlist.tracks[index];
  if (!track) return;
  const predecessorIndex = direction < 0 ? index - 2 : index + 1;
  const predecessor = predecessorIndex >= 0 ? playlist.tracks[predecessorIndex] : null;
  commitPlaylistReorder(playlist, track, predecessor);
}

function openCardMenu(card, el) {
  const type = card.type;
  const saved =
    type === 'album' ? state.savedAlbumIds.has(card.id) : type === 'artist' ? state.savedArtistIds.has(card.id) : false;
  let html = '';
  if (type === 'album') {
    html = `<button data-menu="open">${icon('arrowRight', 16)} Open album</button>
      <button data-menu="play">${icon('play', 16)} Play album</button>
      <button data-menu="save">${icon(saved ? 'check' : 'plus', 16)} ${saved ? 'Remove from library' : 'Save album'}</button>
      <button data-menu="copy">${icon('link', 16)} Copy link</button>`;
  } else if (type === 'artist') {
    html = `<button data-menu="open">${icon('arrowRight', 16)} Open artist</button>
      <button data-menu="play">${icon('play', 16)} Play top songs</button>
      <button data-menu="save">${icon(saved ? 'check' : 'plus', 16)} ${saved ? 'Unfollow artist' : 'Follow artist'}</button>
      <button data-menu="copy">${icon('link', 16)} Copy link</button>`;
  } else if (type === 'local') {
    const savedMirror = card.syncMode === 'remote' && !card.remoteOwned;
    const ownedMirror = card.syncMode === 'remote' && card.remoteOwned;
    if (playlistAccountMismatch(card)) {
      // Another account's playlist is locked: no rename, no track edits and no
      // remote delete. Removing the local copy stays available.
      html = `<button data-menu="open">${icon('arrowRight', 16)} Open playlist</button>
        <button data-menu="play">${icon('play', 16)} Play playlist</button>
        ${card.remotePlaylistId ? `<button data-menu="copy">${icon('link', 16)} Copy link</button>` : ''}
        <button data-menu="delete-playlist">${icon('trash', 16)} Remove from this PC</button>`;
    } else {
      html = `<button data-menu="open">${icon('arrowRight', 16)} Open playlist</button>
        <button data-menu="play">${icon('play', 16)} Play playlist</button>
        ${
          savedMirror
            ? `<button data-menu="delete-playlist">${icon('trash', 16)} Remove from library</button>`
            : `<button data-menu="edit-playlist">${icon('settings', 16)} Edit playlist</button>
               <button data-menu="delete-playlist">${icon('trash', 16)} Delete playlist</button>`
        }${ownedMirror ? `<button data-menu="copy">${icon('link', 16)} Copy link</button>` : ''}`;
    }
  } else {
    html = `<button data-menu="open">${icon('arrowRight', 16)} Open playlist</button>
      <button data-menu="play">${icon('play', 16)} Play playlist</button>
      <button data-menu="copy">${icon('link', 16)} Copy link</button>`;
  }
  openMenu(html, { kind: 'card', card, type }, el);
}

function openRemotePlaylistMenu(page, anchor) {
  if (!isOwnedPlaylistPage(page)) return;
  const mirror = state.library.playlists.find(
    (entry) =>
      sidebarPlaylistId(entry.remotePlaylistId) === sidebarPlaylistId(page.remotePlaylistId)
  );
  if (mirror && playlistAccountMismatch(mirror)) return;
  openMenu(
    `<button data-menu="delete-remote-playlist">${icon('trash', 16)} Delete playlist from YouTube Music</button>
     <div class="menu-sep"></div>
     <button data-menu="copy">${icon('link', 16)} Copy link</button>`,
    { kind: 'page', page },
    anchor
  );
}

// Exit animations keep the painted node for one short beat after the logical
// state changes: `open` is removed at once (menuState, hit-testing and every
// probe see a closed menu), while `.closing` keeps it on screen for the fade.
// The watermarks match the CSS exit animations (260 ms menu, 280 ms modal) plus
// a frame of slack.
const MENU_EXIT_MS = 280;
const MODAL_EXIT_MS = 300;
let menuCloseTimer = 0;
let modalCloseTimer = 0;
let modalGeneration = 0;

// With animations off there is nothing to paint, so keep the node for zero
// frames. `body.no-animations` (settings.animations === false) is the only
// switch; the OS reduced-motion preference never overrides it.
function motionAllowed() {
  return !document.body.classList.contains('no-animations');
}

function openMenu(html, context, anchor) {
  const root = $('#menuRoot');
  if (!root) return;
  clearTimeout(menuCloseTimer);
  menuCloseTimer = 0;
  root.classList.remove('closing');
  document
    .querySelectorAll('[data-action="stats-menu-toggle"][aria-expanded="true"]')
    .forEach((button) => button.setAttribute('aria-expanded', 'false'));
  menuState = context;
  root.innerHTML = `<div class="context-menu">${html}</div>`;
  const menu = root.querySelector('.context-menu');
  const rect = anchor?.getBoundingClientRect?.() || { left: window.innerWidth / 2, bottom: window.innerHeight / 2 };
  root.classList.add('open');
  const width = menu.offsetWidth || 230;
  const height = menu.offsetHeight || 280;
  let left = Math.min(rect.left, window.innerWidth - width - 12);
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 100) top = Math.max(12, rect.top - height - 6);
  menu.style.left = `${Math.max(12, left)}px`;
  menu.style.top = `${top}px`;
}

function closeMenu() {
  const root = $('#menuRoot');
  if (!root) return;
  document
    .querySelectorAll('[data-action="stats-menu-toggle"][aria-expanded="true"]')
    .forEach((button) => button.setAttribute('aria-expanded', 'false'));
  menuState = null;
  clearTimeout(menuCloseTimer);
  menuCloseTimer = 0;
  if (!root.classList.contains('open')) {
    root.classList.remove('closing');
    root.innerHTML = '';
    return;
  }
  root.classList.remove('open');
  if (!motionAllowed()) {
    root.classList.remove('closing');
    root.innerHTML = '';
    return;
  }
  root.classList.add('closing');
  menuCloseTimer = setTimeout(() => {
    menuCloseTimer = 0;
    root.classList.remove('closing');
    root.innerHTML = '';
  }, motionMs(MENU_EXIT_MS));
}

// Scroll events do not bubble, so the document listener uses capture to see
// scrolls from any descendant scroller (#view, panels, context menus). A scroll
// inside the menu itself must keep the menu open.
function closeMenuOnPageScroll(event) {
  const root = $('#menuRoot');
  if (!root || !root.classList.contains('open')) return;
  if (event.target instanceof Node && root.contains(event.target)) return;
  closeMenu();
}

function openModal(html, { wide = false, className = '' } = {}) {
  const root = $('#modalRoot');
  clearTimeout(modalCloseTimer);
  modalCloseTimer = 0;
  modalGeneration += 1;
  root.classList.remove('closing');
  const extra = className ? ` ${esc(className)}` : '';
  root.innerHTML = `<div class="modal-backdrop"><div class="modal ${wide ? 'wide' : ''}${extra}" role="dialog" aria-modal="true">${html}</div></div>`;
  root.classList.add('open');
  setTimeout(() => root.querySelector('input,textarea,button')?.focus(), 50);
}

function closeModal(result = null) {
  const root = $('#modalRoot');
  if (!root) return;
  const generation = ++modalGeneration;
  const wasOpen = root.classList.contains('open') && Boolean(root.querySelector('.modal'));
  clearTimeout(modalCloseTimer);
  modalCloseTimer = 0;
  if (wasOpen) {
    root.classList.remove('open');
    if (!motionAllowed()) {
      root.classList.remove('closing');
      root.innerHTML = '';
    } else {
      root.classList.add('closing');
      modalCloseTimer = setTimeout(() => {
        modalCloseTimer = 0;
        // A new modal opened while the old one faded keeps its own content.
        if (generation !== modalGeneration) return;
        root.classList.remove('closing');
        root.innerHTML = '';
      }, motionMs(MODAL_EXIT_MS));
    }
  } else {
    root.classList.remove('open', 'closing');
    root.innerHTML = '';
  }
  // A cancelled "Add to playlist" flow must not seed the next playlist. The
  // "New playlist" handoff captures the track before closing and passes it
  // back into newPlaylistModal().
  pendingTrackForPlaylist = null;
  pendingPlaylistTracks = null;
  // Resolve after the exit is arranged, so a caller that opens the next modal
  // in its continuation supersedes the fade instead of inheriting it.
  if (modalResolve) {
    const resolve = modalResolve;
    modalResolve = null;
    resolve(result);
  }
}

const SLEEP_HOLD_MS = 1400;
const SLEEP_PRESETS = [5, 10, 15, 30, 45, 60];

function sleepModeTab(value, label, checked) {
  return `<label class="sleep-tab"><input type="radio" name="sleepMode" value="${value}" ${
    checked ? 'checked' : ''
  }><span>${esc(label)}</span></label>`;
}

function sleepPresetButton(minutes, active) {
  return `<button type="button" class="sleep-preset${
    active ? ' active' : ''
  }" data-sleep-preset="${minutes}">${minutes === 60 ? '1h' : `${minutes}m`}</button>`;
}

function sleepActionTab(value, label, iconName, checked) {
  return `<label class="sleep-action"><input type="radio" name="sleepAction" value="${value}" ${
    checked ? 'checked' : ''
  }><span>${icon(iconName, 14)}<b>${esc(label)}</b></span></label>`;
}

function sleepStopsAt(minutes) {
  const at = new Date(Date.now() + Math.max(1, Number(minutes) || 1) * 60000);
  let hours = at.getHours();
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `STOPS AT ${hours}:${String(at.getMinutes()).padStart(2, '0')} ${suffix}`;
}

function sleepModalDefaults() {
  const settings = state.settings || {};
  const fade = Number(settings.sleepDefaultFadeSeconds);
  return {
    action: ['pause', 'sleep', 'shutdown'].includes(settings.sleepDefaultAction)
      ? settings.sleepDefaultAction
      : 'pause',
    waitForTrackEnd: settings.sleepDefaultWaitTrackEnd !== false,
    fadeOutSeconds: Number.isFinite(fade) ? Math.min(20, Math.max(5, Math.round(fade))) : 10,
    countSkipped: settings.sleepDefaultCountSkipped !== false,
  };
}

function openSleepTimerModal() {
  const active = sleepTimer.getSleepSnapshot();
  const remembered = sleepTimer.getSleepConfig();
  // A fresh modal takes its starting values from Settings → Playback; a running
  // timer keeps showing its own session configuration. Nothing here writes back
  // to settings.
  const config = active.active ? remembered : { ...remembered, ...sleepModalDefaults() };
  const minutes = Number(config.minutes);
  openModal(
    `<form id="sleepTimerForm" class="sleep-form" novalidate>
    <div class="sleep-head">
      <h2>Sleep timer</h2>
      <span class="sleep-head-icon">${icon('moon', 20)}</span>
    </div>
    ${
      active.active
        ? `<div class="sleep-active">${icon('moon', 15)}<span>${esc(
            sleepTimer.sleepStatusLabel()
          )}</span><button type="button" class="btn ghost small" data-modal="sleep-stop">Stop</button></div>`
        : ''
    }
    <div class="sleep-tabs" role="radiogroup" aria-label="Sleep timer mode">
      ${sleepModeTab('time', 'Time', config.mode === 'time')}
      ${sleepModeTab('tracks', 'Tracks', config.mode === 'tracks')}
      ${sleepModeTab('queue-end', 'End of queue', config.mode === 'queue-end')}
    </div>
    <div class="sleep-panels">
      <div class="sleep-panel" data-sleep-panel="time">
        <div class="sleep-presets" role="group" aria-label="Timer length">
          ${SLEEP_PRESETS.map((preset) => sleepPresetButton(preset, preset === minutes)).join('')}
        </div>
        <div class="sleep-clock">
          <div class="sleep-clock-ring">
            <input id="sleepMinutes" name="minutes" class="sleep-clock-input" type="number" min="1" max="480" step="1" value="${esc(
              String(config.minutes)
            )}" inputmode="numeric" aria-label="Minutes">
            <span class="sleep-clock-unit">min</span>
          </div>
          <div class="sleep-stops" id="sleepStopsAt">${esc(sleepStopsAt(config.minutes))}</div>
        </div>
      </div>
      <div class="sleep-panel hidden" data-sleep-panel="tracks">
        <div class="sleep-clock">
          <div class="sleep-clock-ring">
            <input id="sleepTracks" name="tracks" class="sleep-clock-input" type="number" min="1" max="100" step="1" value="${esc(
              String(config.tracks)
            )}" inputmode="numeric" aria-label="Tracks">
            <span class="sleep-clock-unit">tracks</span>
          </div>
          <div class="sleep-stops" id="sleepTracksHint">STOPS AFTER ${config.tracks} TRACK${
            config.tracks === 1 ? '' : 'S'
          }</div>
        </div>
        <div class="sleep-stepper">
          <button type="button" class="sleep-step" data-sleep-track-step="-1" aria-label="One track less">−</button>
          <button type="button" class="sleep-step" data-sleep-track-step="1" aria-label="One track more">+</button>
        </div>
        <div class="sleep-count-row" id="sleepCountRow">
          <span class="sleep-option-text"><strong>Count skipped tracks</strong><em>Off: only songs played to 90% count.</em></span>
          <label class="switch"><input id="sleepCount" name="countSkipped" type="checkbox" ${
            config.countSkipped ? 'checked' : ''
          }><span class="switch-track"></span></label>
        </div>
      </div>
      <div class="sleep-panel hidden" data-sleep-panel="queue-end">
        <div class="sleep-queue-note">
          <span class="sleep-queue-icon">${icon('queue', 20)}</span>
          <div><strong>When the queue runs out</strong><em>Songs added before then extend the timer.</em></div>
        </div>
        <div class="sleep-stops">STOPS AT THE END OF THE QUEUE</div>
      </div>
    </div>
    <div class="sleep-toggles">
      <div class="sleep-toggle-card" id="sleepWaitCard">
        <span class="sleep-toggle-icon">${icon('music', 17)}</span>
        <div class="sleep-toggle-text"><strong>Finish current song</strong><em>Don't cut off mid-track</em></div>
        <label class="switch"><input id="sleepWait" name="waitForTrackEnd" type="checkbox" ${
          config.waitForTrackEnd ? 'checked' : ''
        }><span class="switch-track"></span></label>
      </div>
      <div class="sleep-toggle-card" id="sleepFadeCard">
        <span class="sleep-toggle-icon">${icon('volume', 17)}</span>
        <div class="sleep-toggle-text"><strong>Fade out</strong><em>Last <input id="sleepFadeSeconds" name="fadeOutSeconds" class="sleep-inline-number" type="number" min="5" max="20" step="1" value="${esc(
          String(config.fadeOutSeconds)
        )}" inputmode="numeric" ${
          config.fadeOut ? '' : 'disabled'
        }> sec</em></div>
        <label class="switch"><input id="sleepFade" name="fadeOut" type="checkbox" ${
          config.fadeOut ? 'checked' : ''
        }><span class="switch-track"></span></label>
      </div>
    </div>
    <div class="sleep-action-row">
      <span class="sleep-row-label">Then</span>
      <div class="sleep-action-tabs" role="radiogroup" aria-label="Sleep timer action">
        ${sleepActionTab('pause', 'Pause', 'pause', config.action === 'pause')}
        ${sleepActionTab('sleep', 'Sleep', 'moon', config.action === 'sleep')}
        ${sleepActionTab('shutdown', 'Shut down', 'power', config.action === 'shutdown')}
      </div>
    </div>
    <div class="sleep-warning hidden" id="sleepPowerWarning">${icon('error', 18)}<div><strong>Ensure your work is saved!</strong><span>Sleep and shutdown act on this PC after a 10-second countdown.</span></div></div>
    <div class="sleep-actions">
      <button class="btn ghost sleep-cancel" type="button" data-modal="cancel">Cancel</button>
      <button class="btn primary sleep-start" id="sleepStartBtn" type="button"><span class="sleep-start-label">${
        config.action === 'pause' ? 'Start' : 'Hold to start'
      }</span><span class="sleep-hold-fill" aria-hidden="true"></span></button>
    </div>
  </form>`,
    { className: 'sleep-modal' }
  );
  bindSleepTimerModal();
}

function bindSleepTimerModal() {
  const form = $('#sleepTimerForm');
  const startButton = $('#sleepStartBtn');
  if (!form || !startButton) return;
  const warning = $('#sleepPowerWarning');
  const waitCard = $('#sleepWaitCard');
  const fadeToggle = $('#sleepFade');
  const fadeSeconds = $('#sleepFadeSeconds');
  const minutesInput = $('#sleepMinutes');
  const tracksInput = $('#sleepTracks');
  const trackHint = $('#sleepTracksHint');
  const stopsAt = $('#sleepStopsAt');
  const startLabel = startButton.querySelector('.sleep-start-label');
  const modeValue = () => form.querySelector('[name="sleepMode"]:checked')?.value || 'time';
  const actionValue = () =>
    form.querySelector('[name="sleepAction"]:checked')?.value || 'pause';
  const clampValue = (value, min, max, fallback) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  };

  let holdTimer = null;

  const resetHold = () => {
    clearTimeout(holdTimer);
    holdTimer = null;
    startButton.classList.remove('holding');
    startButton.style.removeProperty('--sleep-hold-ms');
    if (startLabel) {
      startLabel.textContent = actionValue() === 'pause' ? 'Start' : 'Hold to start';
    }
  };

  const updatePreview = () => {
    const mode = modeValue();
    const minutes = clampValue(minutesInput?.value, 1, 480, 30);
    const tracks = clampValue(tracksInput?.value, 1, 100, 5);
    form.querySelectorAll('[data-sleep-panel]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.sleepPanel !== mode);
    });
    form.querySelectorAll('[data-sleep-preset]').forEach((button) => {
      button.classList.toggle('active', Number(button.dataset.sleepPreset) === minutes);
    });
    if (stopsAt) stopsAt.textContent = sleepStopsAt(minutes);
    if (trackHint) {
      trackHint.textContent = `STOPS AFTER ${tracks} TRACK${tracks === 1 ? '' : 'S'}`;
    }
    if (waitCard) waitCard.classList.toggle('hidden', mode !== 'time');
    if (fadeSeconds) fadeSeconds.disabled = fadeToggle ? !fadeToggle.checked : false;
    if (warning) warning.classList.toggle('hidden', actionValue() === 'pause');
    if (startLabel && !holdTimer) {
      startLabel.textContent = actionValue() === 'pause' ? 'Start' : 'Hold to start';
    }
  };

  const startFromForm = () => {
    const data = new FormData(form);
    const minutes = clampValue(minutesInput?.value, 1, 480, 30);
    const tracks = clampValue(tracksInput?.value, 1, 100, 5);
    const fadeOutSeconds = clampValue(fadeSeconds?.value, 5, 20, 10);
    // Write the clamped values back so a typed 0 or an empty field shows the
    // real minimum that will be used (1 minute / 1 track / 5 seconds).
    if (minutesInput) minutesInput.value = String(minutes);
    if (tracksInput) tracksInput.value = String(tracks);
    if (fadeSeconds) fadeSeconds.value = String(fadeOutSeconds);
    const result = sleepTimer.startSleepTimer({
      mode: String(data.get('sleepMode') || 'time'),
      minutes,
      tracks,
      action: String(data.get('sleepAction') || 'pause'),
      waitForTrackEnd: form.querySelector('#sleepWait')?.checked === true,
      fadeOut: form.querySelector('#sleepFade')?.checked === true,
      fadeOutSeconds,
      countSkipped: form.querySelector('#sleepCount')?.checked === true,
    });
    if (!result.ok) {
      resetHold();
      toast(result.error, 'error');
      return false;
    }
    closeModal(true);
    toast(`Sleep timer set: ${sleepTimer.describeSleepTimer()}`, 'success');
    return true;
  };

  form.addEventListener('input', updatePreview);
  form.addEventListener('submit', (event) => event.preventDefault());
  form.addEventListener('change', (event) => {
    updatePreview();
    if (event.target.closest('[name="sleepMode"], [name="sleepAction"]')) resetHold();
  });
  form.addEventListener('click', (event) => {
    const preset = event.target.closest('[data-sleep-preset]');
    if (preset && minutesInput) {
      minutesInput.value = preset.dataset.sleepPreset;
      updatePreview();
      return;
    }
    const step = event.target.closest('[data-sleep-track-step]');
    if (step && tracksInput) {
      tracksInput.value = String(
        clampValue(Number(tracksInput.value) + Number(step.dataset.sleepTrackStep), 1, 100, 5)
      );
      updatePreview();
    }
  });
  minutesInput?.addEventListener('change', () => {
    minutesInput.value = String(clampValue(minutesInput.value, 1, 480, 30));
    updatePreview();
  });
  tracksInput?.addEventListener('change', () => {
    tracksInput.value = String(clampValue(tracksInput.value, 1, 100, 5));
    updatePreview();
  });
  fadeSeconds?.addEventListener('change', () => {
    fadeSeconds.value = String(clampValue(fadeSeconds.value, 5, 20, 10));
    updatePreview();
  });

  const beginHold = (event) => {
    if (actionValue() === 'pause') return;
    if (event?.type === 'pointerdown' && event.button !== 0) return;
    if (holdTimer) return;
    event?.preventDefault?.();
    startButton.classList.add('holding');
    startButton.style.setProperty('--sleep-hold-ms', `${SLEEP_HOLD_MS}ms`);
    if (startLabel) startLabel.textContent = 'Keep holding...';
    holdTimer = setTimeout(() => {
      holdTimer = null;
      startButton.classList.remove('holding');
      if (!startFromForm()) resetHold();
    }, SLEEP_HOLD_MS);
  };

  startButton.addEventListener('pointerdown', beginHold);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((type) => {
    startButton.addEventListener(type, resetHold);
  });
  startButton.addEventListener('keydown', (event) => {
    if (actionValue() === 'pause') return;
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (event.repeat) return;
    beginHold(event);
  });
  startButton.addEventListener('keyup', resetHold);
  startButton.addEventListener('click', (event) => {
    event.preventDefault();
    if (actionValue() === 'pause') startFromForm();
    else if (!holdTimer) resetHold();
  });

  updatePreview();
}

let powerHideTimer = null;

const powerKeyHandler = (event) => {
  if (event.key !== 'Escape') return;
  if (sleepTimer.cancelSleepTimer()) toast('Sleep timer cancelled', 'info');
};

function showPowerCountdown({ seconds, action }) {
  clearTimeout(powerHideTimer);
  powerHideTimer = null;
  let root = $('#powerCountdown');
  if (!root) {
    root = document.createElement('div');
    root.id = 'powerCountdown';
    root.className = 'power-countdown';
    root.setAttribute('role', 'alertdialog');
    root.setAttribute('aria-live', 'assertive');
    root.innerHTML = `<div class="power-countdown-card">
      <div class="power-countdown-icon" data-power-icon>${icon('moon', 38)}</div>
      <h2 data-power-title>Going to sleep in</h2>
      <div class="power-countdown-number" data-power-number>10</div>
      <p>Press Cancel to stop this and stay awake.</p>
      <button class="btn ghost" type="button" data-power-cancel>Cancel</button>
    </div>`;
    root.addEventListener('click', (event) => {
      if (!event.target.closest('[data-power-cancel]')) return;
      if (sleepTimer.cancelSleepTimer()) toast('Sleep timer cancelled', 'info');
    });
    document.body.appendChild(root);
    document.addEventListener('keydown', powerKeyHandler);
  }
  const iconHost = root.querySelector('[data-power-icon]');
  if (iconHost && root.dataset.action !== action) {
    iconHost.innerHTML = icon(action === 'shutdown' ? 'power' : 'moon', 38);
  }
  root.dataset.action = action;
  const title = root.querySelector('[data-power-title]');
  if (title) title.textContent = `${action === 'shutdown' ? 'Shutting down' : 'Going to sleep'} in`;
  const number = root.querySelector('[data-power-number]');
  if (number) number.textContent = String(seconds);
  requestAnimationFrame(() => {
    if (root.isConnected) root.classList.add('show');
  });
}

function hidePowerCountdown() {
  document.removeEventListener('keydown', powerKeyHandler);
  const root = $('#powerCountdown');
  if (!root) return;
  root.classList.remove('show');
  clearTimeout(powerHideTimer);
  powerHideTimer = setTimeout(() => root.remove(), motionMs(220));
}

function confirmDialog(title, message, confirmLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    modalResolve = resolve;
    openModal(`<h2>${esc(title)}</h2><p class="modal-text">${esc(message)}</p>
      <div class="modal-actions"><button class="btn ghost" data-modal="cancel">Cancel</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" data-modal="confirm">${esc(confirmLabel)}</button></div>`);
  });
}

const UPDATE_RELEASE_URL = 'https://github.com/Nas1-Goreng/JustBeat/releases/tag/';

function setUpdater(patch) {
  state.updater = { ...state.updater, ...patch };
  renderUpdateButton();
  patchUpdateModal();
}

function renderUpdateButton() {
  const button = $('#top-update-btn');
  if (!button) return;
  const status = state.updater.status;
  const visible = ['available', 'downloading', 'downloaded'].includes(status);
  button.classList.toggle('hidden', !visible);
  if (!visible) return;
  const label = $('#topUpdateLabel');
  if (status === 'downloading') {
    label.textContent = `Downloading... ${Math.round(state.updater.percent || 0)}%`;
  } else if (status === 'downloaded') {
    label.textContent = 'Restart to Update';
  } else {
    label.textContent = `v${state.updater.currentVersion || state.version} → v${state.updater.version}`;
  }
  button.dataset.action = status === 'downloaded' ? 'install-update' : 'show-update';
  button.classList.toggle('downloading', status === 'downloading');
  button.title =
    status === 'downloaded'
      ? 'Restart Just Beat to install the update'
      : `Update available: v${state.updater.version}`;
  const iconHost = button.querySelector('[data-icon]');
  const iconName = status === 'downloaded' ? 'refresh' : 'download';
  if (iconHost && iconHost.dataset.icon !== iconName) {
    iconHost.dataset.icon = iconName;
    iconHost.innerHTML = icon(iconName, 16);
  }
}

function applyUpdateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const allowed = ['idle', 'none', 'available', 'downloading', 'downloaded', 'error'];
  const next = allowed.includes(snapshot.status) ? snapshot.status : 'idle';
  const live = ['available', 'downloading', 'downloaded'];
  if (live.includes(state.updater.status) && !live.includes(next)) return;
  setUpdater({
    status: next,
    currentVersion: String(snapshot.currentVersion || state.version),
    version: String(snapshot.version || ''),
    releaseName: String(snapshot.releaseName || ''),
    releaseNotes: String(snapshot.releaseNotes || ''),
    percent: Math.max(0, Math.min(100, Number(snapshot.percent) || 0)),
    error: String(snapshot.error || ''),
  });
}

function applyUpdateEvent(event) {
  if (!event?.type) return;
  const status = state.updater.status;
  if (event.type === 'available') {
    if (status === 'downloading' || status === 'downloaded') return;
    const info = event.info || {};
    setUpdater({
      status: 'available',
      currentVersion: String(event.currentVersion || state.version),
      version: String(info.version || ''),
      releaseName: String(info.releaseName || ''),
      releaseNotes: String(info.releaseNotes || ''),
      percent: 0,
      error: '',
    });
    return;
  }
  if (event.type === 'none') {
    if (status === 'downloading' || status === 'downloaded') return;
    setUpdater({
      status: 'none',
      version: '',
      releaseName: '',
      releaseNotes: '',
      percent: 0,
      error: '',
    });
    return;
  }
  if (event.type === 'progress') {
    if (status === 'downloaded') return;
    setUpdater({
      status: 'downloading',
      currentVersion: String(event.currentVersion || state.updater.currentVersion || state.version),
      percent: Math.max(0, Math.min(100, Math.round(Number(event.percent) || 0))),
      error: '',
    });
    return;
  }
  if (event.type === 'downloaded') {
    const info = event.info || {};
    setUpdater({
      status: 'downloaded',
      currentVersion: String(event.currentVersion || state.updater.currentVersion || state.version),
      version: String(info.version || state.updater.version || ''),
      percent: 100,
      error: '',
    });
    return;
  }
  if (event.type === 'error') {
    const message = String(event.message || 'Update failed.');
    const wasDownloading = event.downloading || status === 'downloading';
    setUpdater({
      status: state.updater.version ? 'available' : 'idle',
      error: message,
    });
    if (wasDownloading) toast(`Update failed: ${message}`, 'error', { clickable: false });
  }
}

function patchUpdateModal() {
  const dialog = $('#modalRoot .update-dialog');
  if (!dialog) return;
  const status = state.updater.status;
  const primary = dialog.querySelector('[data-update-primary]');
  const progress = dialog.querySelector('[data-update-progress]');
  const percent = dialog.querySelector('[data-update-percent]');
  const error = dialog.querySelector('[data-update-error]');
  const text = dialog.querySelector('[data-update-text]');
  if (text) {
    text.textContent =
      status === 'downloaded'
        ? 'A new version of Just Beat is ready. Restart to finish installing it.'
        : status === 'downloading'
          ? 'Downloading the update in the background. You can keep listening.'
          : 'A new version of Just Beat is ready. Review the notes, then download it in the background.';
  }
  progress?.classList.toggle('hidden', status !== 'downloading');
  if (percent) percent.textContent = `${Math.round(state.updater.percent || 0)}%`;
  if (error) {
    error.textContent = state.updater.error || '';
    error.classList.toggle('hidden', !state.updater.error);
  }
  if (!primary) return;
  primary.disabled = status === 'downloading';
  if (status === 'downloading') {
    primary.textContent = 'Downloading...';
    primary.dataset.modal = 'update-download';
  } else if (status === 'downloaded') {
    primary.textContent = 'Restart Now';
    primary.dataset.modal = 'update-install';
  } else {
    primary.textContent = state.updater.error ? 'Try Again' : 'Update Now';
    primary.dataset.modal = 'update-download';
  }
}

function openUpdateModal() {
  const updater = state.updater;
  if (!updater.version) return;
  const current = updater.currentVersion || state.version;
  const downloading = updater.status === 'downloading';
  const downloaded = updater.status === 'downloaded';
  const notes = String(updater.releaseNotes || '').trim();
  const primaryLabel = downloading
    ? 'Downloading...'
    : downloaded
      ? 'Restart Now'
      : updater.error
        ? 'Try Again'
        : 'Update Now';
  openModal(
    `<div class="update-dialog">
      <h2>Update Available: v${esc(updater.version)}</h2>
      <p class="modal-text" data-update-text>A new version of Just Beat is ready${
        downloaded ? '. Restart to finish installing it.' : '. Review the notes, then download it in the background.'
      }</p>
      <div class="update-version"><span>v${esc(current)}</span>${icon('chevronRight', 14)}<span>v${esc(
        updater.version
      )}</span></div>
      <div class="update-notes release-notes-content">${views.releaseNotesHtml(notes)}</div>
      <p class="update-progress ${downloading ? '' : 'hidden'}" data-update-progress>Downloading update… <strong data-update-percent>${Math.round(
        updater.percent || 0
      )}%</strong></p>
      <p class="update-error ${updater.error ? '' : 'hidden'}" data-update-error>${esc(updater.error || '')}</p>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-modal="update-github">${icon(
          'link',
          15
        )} View on GitHub</button>
        <button type="button" class="btn ghost" data-modal="cancel">Later</button>
        <button type="button" class="btn primary" data-modal="${
          downloaded ? 'update-install' : 'update-download'
        }" data-update-primary ${downloading ? 'disabled' : ''}>${primaryLabel}</button>
      </div>
    </div>`,
    { wide: true }
  );
}

async function startUpdateDownload() {
  if (!window.desktop?.startUpdateDownload) return;
  if (state.updater.status === 'downloading' || state.updater.status === 'downloaded') return;
  setUpdater({ status: 'downloading', percent: 0, error: '' });
  try {
    const result = await window.desktop.startUpdateDownload();
    if (!result || result.ok === false) {
      const message = result?.dev
        ? 'Updates can only be downloaded in the installed app.'
        : result?.error || 'Could not start the update.';
      setUpdater({ status: state.updater.version ? 'available' : 'idle', error: message });
      toast(message, 'error', { clickable: false });
    }
  } catch (error) {
    setUpdater({ status: state.updater.version ? 'available' : 'idle', error: error.message });
    toast(error.message || 'Could not start the update.', 'error', { clickable: false });
  }
}

function installUpdate() {
  if (!window.desktop?.installUpdate) return;
  closeModal(null);
  toast('Restarting to install the update…', 'info');
  window.desktop
    .installUpdate()
    .then((ok) => {
      if (!ok) toast('The update is not ready to install yet.', 'info');
    })
    .catch((error) => toast(error.message || 'Could not restart the app.', 'error', { clickable: false }));
}

async function loadUpdater() {
  if (!window.desktop?.updateState) return;
  try {
    applyUpdateSnapshot(await window.desktop.updateState());
  } catch {
    // Updates stay unavailable.
  }
}

async function checkForUpdatesFlow(button) {
  if (!window.desktop?.checkForUpdates) {
    toast('Update checks are unavailable.', 'info');
    return;
  }
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const result = await window.desktop.checkForUpdates();
    if (!result || result.ok === false) {
      if (result?.dev) toast('Update checks are available in the installed app.', 'info');
      else toast(result?.error || 'Could not check for updates.', 'error', { clickable: false });
      return;
    }
    if (result.available) {
      if (!state.updater.version && result.latestVersion) {
        applyUpdateSnapshot({
          status: 'available',
          currentVersion: result.version || state.version,
          version: result.latestVersion,
        });
      }
      if (state.updater.version) openUpdateModal();
      else toast(`Update available: v${result.latestVersion || ''}`, 'info');
      return;
    }
    toast(`You are on the latest version (v${result.version || state.version}).`, 'success');
  } catch (error) {
    toast(error.message || 'Could not check for updates.', 'error', { clickable: false });
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

const SYNC_OFF_HINT = 'Stays on this PC. This playlist never connects to YouTube.';
const SYNC_ON_HINT = 'Two-way sync with YouTube Music. Adds, removes, and renames push immediately.';

function newPlaylistModal(track = null, tracks = null) {
  // Only seed from a track when the caller explicitly hands one over. A plain
  // "New playlist" action must always start empty, even if an earlier
  // add-to-playlist dialog was cancelled.
  pendingTrackForPlaylist = isTrackId(track?.id) ? track : null;
  pendingPlaylistTracks = Array.isArray(tracks)
    ? tracks.filter((entry) => isTrackId(entry?.id))
    : null;
  if (pendingPlaylistTracks && !pendingPlaylistTracks.length) pendingPlaylistTracks = null;
  const canSync = canSyncPlaylists();
  const hint = canSync ? SYNC_OFF_HINT : 'Sign in to YouTube Music to create a synced playlist.';
  openModal(`<form id="newPlaylistForm">
    <h2>New playlist</h2>
    <p class="modal-text">Give it a name. You can add songs right after.</p>
    <label class="field"><span>Name</span><input name="name" maxlength="80" placeholder="Late night archive" required></label>
    <label class="field"><span>Description <em>optional</em></span><textarea name="description" maxlength="240" rows="3" placeholder="What is this playlist for?"></textarea></label>
    <div class="sync-toggle ${canSync ? '' : 'disabled'}">
      <div class="sync-toggle-main">
        <div class="sync-toggle-copy">
          <strong id="newPlaylistSyncLabel">Sync to YouTube Music</strong>
          <small id="newPlaylistSyncHint" aria-live="polite">${esc(hint)}</small>
        </div>
        <label class="switch">
          <input type="checkbox" name="syncMode" value="on" role="switch" aria-labelledby="newPlaylistSyncLabel" aria-describedby="newPlaylistSyncHint newPlaylistSyncWarning" data-action="playlist-sync-toggle" ${canSync ? '' : 'disabled'}>
          <span class="switch-track" aria-hidden="true"></span>
        </label>
      </div>
      <p class="sync-warning" id="newPlaylistSyncWarning"><span aria-hidden="true">⚠️</span> This cannot be changed after creation. To undo, you must delete the playlist.</p>
    </div>
    <div class="modal-actions"><button type="button" class="btn ghost" data-modal="cancel">Cancel</button><button type="submit" class="btn primary">Create playlist</button></div>
  </form>`);
}

function playlistPickerEntries() {
  const entries = [];
  const seenRemote = new Set();
  for (const playlist of state.library.playlists || []) {
    if (playlist.remotePlaylistId) {
      const remoteId = sidebarPlaylistId(playlist.remotePlaylistId);
      if (remoteId) seenRemote.add(remoteId);
    }
    // A saved mirror of someone else's playlist is read-only, so it cannot
    // accept this track. A playlist linked to another account is locked too.
    if (playlistAccountMismatch(playlist)) continue;
    if (playlist.remotePlaylistId && !playlist.remoteOwned) continue;
    entries.push({
      key: playlist.id,
      id: playlist.id,
      name: playlist.name,
      count: playlist.tracks.length,
      remoteId: '',
      iconName: playlistModeIcon(playlist),
    });
  }
  // Account-only playlists have no local mirror yet. Ownership is verified by
  // the server when the track is added, so list every non-system entry.
  for (const playlist of state.accountPlaylists || []) {
    if (!playlist?.id) continue;
    const remoteId = sidebarPlaylistId(playlist.id);
    if (!remoteId || SIDEBAR_SYSTEM_PLAYLISTS.has(remoteId) || seenRemote.has(remoteId)) continue;
    seenRemote.add(remoteId);
    entries.push({
      key: `account:${remoteId}`,
      id: '',
      name: playlist.title || 'Playlist',
      count: Math.max(0, Number(playlist.trackCount) || 0),
      remoteId,
      iconName: 'cloud',
    });
  }
  return entries;
}

function addToPlaylistModal(track, options = {}) {
  pendingTrackForPlaylist = track;
  pendingPlaylistTracks = Array.isArray(options.tracks)
    ? options.tracks.filter((entry) => isTrackId(entry?.id))
    : null;
  if (pendingPlaylistTracks && !pendingPlaylistTracks.length) pendingPlaylistTracks = null;
  const subtitle =
    typeof options.subtitle === 'string' && options.subtitle.trim()
      ? options.subtitle
      : track.title;
  const playlists = playlistPickerEntries();
  openModal(`<h2>Add to playlist</h2>
    <p class="modal-text">${esc(subtitle)}</p>
    <div class="playlist-picker">
      ${
        playlists.length
          ? playlists
              .map(
                (playlist) => `<button class="picker-row" data-modal="add-to-playlist" data-id="${esc(
                  playlist.id
                )}" data-remote-id="${esc(playlist.remoteId)}" data-name="${esc(playlist.name)}">
                  <span class="picker-icon" data-icon="${esc(
                    playlist.iconName
                  )}">${icon(playlist.iconName, 18)}</span>
                  <span><strong>${esc(playlist.name)}</strong><small>${playlist.count} song${
                    playlist.count === 1 ? '' : 's'
                  }</small></span>
                  ${icon('chevronRight', 16)}
                </button>`
              )
              .join('')
          : `<div class="picker-empty">No playlists yet.</div>`
      }
    </div>
    <div class="modal-actions"><button class="btn ghost" data-modal="cancel">Cancel</button><button class="btn primary" data-modal="new-playlist">${icon(
      'plus',
      16
    )} New playlist</button></div>`);
}

function editPlaylistModal(playlist) {
  if (playlistAccountMismatch(playlist)) {
    toast(playlistAccountLockReason(playlist), 'error');
    return;
  }
  const modeLabel =
    playlist.syncMode === 'on'
      ? 'ON · YouTube Music'
      : playlist.syncMode === 'remote'
        ? playlist.remoteOwned
          ? 'From YouTube · yours'
          : 'From YouTube'
        : 'OFF · This PC only';
  openModal(`<form id="editPlaylistForm" data-id="${esc(playlist.id)}">
    <h2>Edit playlist</h2>
    <p class="modal-note">Sync: ${esc(modeLabel)}. Sync mode is locked after creation.</p>
    <label class="field"><span>Name</span><input name="name" maxlength="80" value="${esc(playlist.name)}" required></label>
    <label class="field"><span>Description</span><textarea name="description" maxlength="240" rows="3">${esc(
      playlist.description || ''
    )}</textarea></label>
    <div class="modal-actions"><button type="button" class="btn danger ghost" data-modal="delete-playlist" data-id="${esc(
      playlist.id
    )}">${icon('trash', 16)} Delete</button><button type="button" class="btn ghost" data-modal="cancel">Cancel</button><button type="submit" class="btn primary">Save</button></div>
  </form>`);
}

function playlistDeleteDialog(playlist) {
  return new Promise((resolve) => {
    // An ON playlist is remote even before YouTube returns its id: the server
    // waits for the create, and a local-only delete would orphan the new copy.
    const remote = playlist.syncMode !== 'off' || Boolean(playlist.remotePlaylistId);
    const owned = playlist.syncMode === 'on' ? true : Boolean(playlist.remoteOwned);
    const canRemote = canSyncPlaylists() && !playlistAccountMismatch(playlist);
    const remoteLabel = owned ? 'Delete from YouTube Music too' : 'Remove from your YouTube Music library too';
    modalResolve = resolve;
    openModal(`<h2>${remote && !owned ? 'Remove playlist?' : 'Delete playlist?'}</h2>
      <p class="modal-text">“${esc(playlist.name)}” will be removed from this PC.</p>
      ${
        remote
          ? `<label class="check-row ${canRemote ? '' : 'disabled'}"><input type="checkbox" id="playlistDeleteRemote" ${
              canRemote ? 'checked' : 'disabled'
            }>
              <span>${esc(remoteLabel)}</span></label>`
          : ''
      }
      ${
        remote && !canRemote
          ? `<p class="modal-note">${
              playlistAccountMismatch(playlist)
                ? `This playlist is locked to ${esc(
                    maskEmail(playlist.remoteAccountId)
                  )}. Sign in to that account to change it on YouTube Music. It can still be removed from this PC.`
                : 'Sign in to YouTube Music to change this playlist there.'
            }</p>`
          : ''
      }
      <div class="modal-actions"><button type="button" class="btn ghost" data-modal="cancel">Cancel</button>
      <button type="button" class="btn danger" data-modal="confirm-playlist-delete">Delete</button></div>`);
  });
}

async function deletePlaylistFlow(playlist, { fromEdit = false } = {}) {
  if (fromEdit) closeModal(null);
  const choice = await playlistDeleteDialog(playlist);
  if (!choice) return;
  const onPage = state.route.name === 'local-playlist' && state.route.params.id === playlist.id;
  if (onPage) navigate('library');
  deletePlaylist(playlist.id, { remote: Boolean(choice.remote) })
    .then((result) => {
      if (result?.remoteDeleted) toast('Playlist deleted from YouTube Music', 'success');
      else if (result?.accountMismatch) {
        toast('Playlist removed locally. Sign in to the account that owns it to change YouTube Music.', 'info');
      } else toast('Playlist removed', 'success');
      // The sidebar merges the live account list with local playlists. Removing
      // the local mirror does not remove the YouTube playlist from that cached
      // list, so a remote delete would leave a ghost account row behind. A
      // local-only delete still refreshes too: the playlist remains on YouTube
      // and must come back as a cloud row.
      if (playlist.remotePlaylistId || playlist.syncMode !== 'off') {
        refreshAccountPlaylists({ force: true, supersede: true }).catch(() => {});
        refreshAccountLibrary('playlists', { force: true }).catch(() => {});
      }
    })
    .catch((error) => toast(error.message, 'error'));
}

function playlistDownloadEntries(playlistId) {
  if (!playlistId) return [];
  return (state.downloads || []).filter(
    (entry) => entry.playlistId === playlistId || entry.batchId === playlistId
  );
}

function downloadedEntriesForPlaylist(playlist) {
  const byTrack = views.downloadEntriesForTracks(playlist?.tracks);
  const seen = new Set(byTrack.map((entry) => entry.id));
  return byTrack.concat(
    playlistDownloadEntries(playlist?.id).filter((entry) => !seen.has(entry.id))
  );
}

function downloadedEntriesForAlbum(page) {
  const byTrack = views.downloadEntriesForTracks(page?.tracks);
  const batchId = page?.id ? `album:${page.id}` : '';
  const seen = new Set(byTrack.map((entry) => entry.id));
  return byTrack.concat(
    (state.downloads || []).filter(
      (entry) => batchId && entry.batchId === batchId && !seen.has(entry.id)
    )
  );
}

async function deleteDownloadedEntriesFlow(entries, scopeName = '') {
  const removable = (Array.isArray(entries) ? entries : []).filter((entry) => entry?.id);
  if (!removable.length) {
    toast('No downloaded songs here', 'info');
    return;
  }
  const files = removable.filter(
    (entry) => entry.status === 'completed' && entry.exists !== false
  ).length;
  const active = removable.filter(
    (entry) => entry.status === 'queued' || entry.status === 'downloading'
  ).length;
  const parts = [];
  if (files) parts.push(`${files} file${files === 1 ? '' : 's'} will be deleted from disk`);
  if (active) parts.push(`${active} active download${active === 1 ? '' : 's'} will be cancelled`);
  if (!parts.length) parts.push('The download entries will be removed');
  const ok = await confirmDialog(
    `Delete all downloaded songs${scopeName ? ` from ${scopeName}` : ''}?`,
    `${parts.join(' and ')}. This cannot be undone.`,
    'Delete',
    true
  );
  if (!ok) return;
  try {
    const result = await deleteDownloads(removable.map((entry) => entry.id));
    renderView({ preserveScroll: true });
    const count = Number(result?.deleted) || removable.length;
    toast(`Deleted ${count} downloaded song${count === 1 ? '' : 's'}`, 'success');
  } catch (error) {
    toast(error.message || 'Could not delete the downloads', 'error');
  }
}

function remotePlaylistDeleteDialog(hasDownloads) {
  return new Promise((resolve) => {
    modalResolve = resolve;
    const message = hasDownloads
      ? 'This playlist will be deleted from YouTube Music, and its downloaded songs will be removed from this PC. This cannot be undone.'
      : 'This playlist will be deleted from YouTube Music. This cannot be undone.';
    openModal(`<h2>Delete playlist?</h2>
      <p class="modal-text">${esc(message)}</p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-modal="cancel">Cancel</button>
      <button type="button" class="btn danger" data-modal="confirm-playlist-delete">Delete</button></div>`);
  });
}

async function deleteRemotePlaylistFlow(page) {
  if (!isOwnedPlaylistPage(page)) return;
  const mirror = state.library.playlists.find(
    (entry) => sidebarPlaylistId(entry.remotePlaylistId) === sidebarPlaylistId(page.remotePlaylistId)
  );
  const linkedDownloads = playlistDownloadEntries(mirror?.id);
  const choice = await remotePlaylistDeleteDialog(linkedDownloads.length > 0);
  if (!choice) return;
  const onPage = state.route.name === 'playlist' && state.route.params.id === page.id;
  if (mirror) {
    // The mirror is removed optimistically; the server deletes the YouTube
    // copy and the downloaded files it queued.
    if (onPage) navigate('library');
    try {
      const result = await deletePlaylist(mirror.id, { remote: true });
      toast(
        result?.remoteDeleted ? 'Playlist deleted from YouTube Music' : 'Playlist removed',
        'success'
      );
    } catch (error) {
      toast(error.message, 'error');
    }
  } else {
    try {
      await deleteAccountPlaylist(page.remotePlaylistId);
      if (onPage) navigate('library');
      toast('Playlist deleted from YouTube Music', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
  }
  refreshAccountPlaylists({ force: true, supersede: true }).catch(() => {});
  refreshAccountLibrary('playlists', { force: true }).catch(() => {});
}

function hideSuggestions() {
  clearTimeout(searchDebounce);
  suggestionToken += 1;
  const box = $('#suggestions');
  if (!box) return;
  box.classList.remove('open');
  box.innerHTML = '';
}

async function fetchSuggestions(query) {
  const token = ++suggestionToken;
  if (!query.trim()) {
    hideSuggestions();
    return;
  }
  try {
    const items = await api.get(`/api/suggestions?q=${encodeURIComponent(query)}`);
    if (token !== suggestionToken) return;
    if (!items?.length) {
      hideSuggestions();
      return;
    }
    const box = $('#suggestions');
    box.innerHTML = items
      .map(
        (item) => `<button data-action="suggestion" data-query="${esc(item)}">${icon('search', 15)}<span>${esc(
          item
        )}</span>${icon('arrowRight', 14)}</button>`
      )
      .join('');
    box.classList.add('open');
  } catch {
    if (token === suggestionToken) hideSuggestions();
  }
}

async function downloadTrack(track) {
  if (!track?.id) return;
  try {
    const entry = await api.post('/api/downloads', { track });
    await refreshDownloads();
    if (entry?.status === 'completed') toast(`Already downloaded “${track.title}”`, 'info');
    else if (entry?.status === 'queued') toast(`Queued “${track.title}”`, 'success');
    else toast(`Downloading “${track.title}”`, 'success');
  } catch (error) {
    toast(error.message || 'Download failed', 'error');
  }
}

function downloadQueueToast(result) {
  if (!result) return;
  if (result.queued) {
    toast(
      `Queued ${result.queued} track${result.queued === 1 ? '' : 's'}${
        result.skipped ? ` · ${result.skipped} already downloaded` : ''
      }`,
      'success'
    );
  } else {
    toast(
      result.skipped ? 'Already downloaded or in the download queue' : 'Nothing to download',
      'info'
    );
  }
}

async function downloadAlbum() {
  const page = state.page;
  if (!page?.tracks?.length) return;
  try {
    const result = await queuePlaylistDownloads(page.tracks, {
      batchId: `album:${page.id}`,
      batchTitle: page.title || 'Album',
    });
    downloadQueueToast(result);
  } catch (error) {
    toast(error.message || 'Could not queue the album', 'error');
  }
}

function playlistDownloadLock(playlist) {
  return playlist && playlistAccountMismatch(playlist) ? playlist : null;
}

function pagePlaylistLock(page) {
  if (!page?.remotePlaylistId) return null;
  const remoteId = sidebarPlaylistId(page.remotePlaylistId);
  const mirror = state.library.playlists.find(
    (entry) => sidebarPlaylistId(entry.remotePlaylistId) === remoteId
  );
  return playlistDownloadLock(mirror);
}

async function downloadLocalPlaylist(id) {
  const playlist = state.library.playlists.find((entry) => entry.id === id);
  if (!playlist?.tracks?.length) return;
  if (playlistDownloadLock(playlist)) {
    toast(playlistAccountLockReason(playlist), 'error');
    return;
  }
  try {
    const result = await queuePlaylistDownloads(playlist.tracks, {
      playlistId: playlist.id,
      playlistTitle: playlist.name,
      batchId: playlist.id,
      batchTitle: playlist.name,
    });
    downloadQueueToast(result);
    patchPlaylistDownload();
  } catch (error) {
    toast(error.message || 'Could not queue the playlist', 'error');
  }
}

async function saveAndDownloadRemotePlaylist() {
  const page = state.page;
  if (!page?.tracks?.length) return;
  const locked = pagePlaylistLock(page);
  if (locked) {
    toast(playlistAccountLockReason(locked), 'error');
    return;
  }
  try {
    const saved = await saveRemotePlaylist(page, true);
    const playlist = saved?.playlist || null;
    toast('Saved to your library', 'success');
    if (!playlist?.id) return;
    const result = await queuePlaylistDownloads(page.tracks, {
      page,
      remotePlaylistId: page.remotePlaylistId,
      playlistId: playlist.id,
      playlistTitle: playlist.name || page.title,
      batchId: playlist.id,
      batchTitle: playlist.name || page.title,
    });
    downloadQueueToast(result);
    renderView({ preserveScroll: true });
  } catch (error) {
    toast(error.message || 'Could not save and download the playlist', 'error');
  }
}

async function downloadRemotePage() {
  const page = state.page;
  if (!page?.tracks?.length) return;
  const locked = pagePlaylistLock(page);
  if (locked) {
    toast(playlistAccountLockReason(locked), 'error');
    return;
  }
  try {
    const result = await queuePlaylistDownloads(page.tracks, {
      page,
      remotePlaylistId: page.remotePlaylistId,
      batchId: `remote:${page.id}`,
      batchTitle: page.title || 'Playlist',
    });
    downloadQueueToast(result);
  } catch (error) {
    toast(error.message || 'Could not queue the playlist', 'error');
  }
}

function offlineTrack(entry) {
  const track = {
    id: entry.id,
    title: entry.title,
    artist: entry.artist,
    artists: Array.isArray(entry.artists) && entry.artists.length
      ? entry.artists
      : entry.artist
        ? [{ name: entry.artist, id: '' }]
        : [],
    thumb: entry.thumb || '',
    duration: entry.duration,
    album: entry.album ? { name: entry.album } : null,
    type: 'song',
    explicit: entry.explicit === true,
    offline: true,
  };
  if (entry.cover) {
    Object.defineProperty(track, 'displayThumb', {
      value: entry.cover,
      enumerable: false,
      configurable: true,
    });
  }
  return track;
}

async function playDownloaded(entry) {
  player.playTrack(offlineTrack(entry));
}

function removeTrackFromPlaylistNow({ playlist, page, track }) {
  if (playlist) {
    const pending = removeFromPlaylist(playlist.id, track.id);
    if (isPlaylistQueueContext(state.player.context, playlist.id)) {
      player.removeTrackFromQueue(track.id);
    }
    return pending;
  }
  if (page) {
    const at = page.tracks.findIndex((entry) => entry.id === track.id);
    const removed = at >= 0 ? page.tracks.splice(at, 1)[0] : null;
    renderView({ preserveScroll: true });
    if (isPlaylistQueueContext(state.player.context, page.id)) {
      player.removeTrackFromQueue(track.id);
    }
    return removeFromAccountPlaylist(page.remotePlaylistId, track.id, { fromPage: true }).catch(
      (error) => {
        if (removed && !page.tracks.some((entry) => entry.id === track.id)) {
          page.tracks.splice(Math.min(Math.max(0, at), page.tracks.length), 0, removed);
          renderView({ preserveScroll: true });
        }
        throw error;
      }
    );
  }
  return Promise.resolve();
}

// Removing a track is one action with one message. The file is deleted only
// when no other playlist or download context still uses it, and that decision
// is silent; the user only sees "Removed from <name>". The file is removed
// after the playlist write succeeds, so a failed push never deletes it.
async function removeTrackFromPlaylistFlow(track, context) {
  const playlistId = String(context || '').startsWith('local:') ? String(context).slice(6) : '';
  const playlist = playlistId
    ? state.library.playlists.find((entry) => entry.id === playlistId)
    : null;
  const page =
    String(context || '') === 'page' && isOwnedPlaylistPage(state.page) ? state.page : null;
  if (!playlist && !page) return;

  const name = playlist?.name || page?.title || 'playlist';
  const mirror =
    playlist ||
    (page
      ? state.library.playlists.find(
          (entry) =>
            sidebarPlaylistId(entry.remotePlaylistId) === sidebarPlaylistId(page.remotePlaylistId)
        )
      : null);
  const downloaded = (state.downloads || []).some(
    (entry) =>
      entry.id === track.id && entry.status === 'completed' && entry.exists !== false
  );

  const removeNow = () =>
    removeTrackFromPlaylistNow({ playlist, page, track }).catch((error) =>
      toast(error.message, 'error')
    );

  if (!downloaded) {
    removeNow();
    toast(`Removed from ${name}`, 'success');
    return;
  }

  let info = null;
  try {
    info = await trackRemovalInfo({
      playlistId: playlist?.id || mirror?.id || '',
      remotePlaylistId: page?.remotePlaylistId || playlist?.remotePlaylistId || '',
      trackId: track.id,
    });
  } catch {
    // Without the check there is no proof the file is safe to delete.
    removeNow();
    toast(`Removed from ${name}`, 'success');
    return;
  }

  if (!info?.downloaded || info.isShared) {
    removeNow();
    toast(`Removed from ${name}`, 'success');
    return;
  }

  try {
    await removeTrackFromPlaylistNow({ playlist, page, track });
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  try {
    await deleteDownload(track.id);
  } catch {
    // The track is already gone; a lingering file is reported by Downloads.
  }
  toast(`Removed from ${name}`, 'success');
}

async function clearHistoryFlow() {
  const ok = await confirmDialog('Clear listening history?', 'Your recent plays will be removed.', 'Clear', true);
  if (!ok) {
    // Prefer the menu trigger; a plain selector list would match the h1 first
    // because it comes earlier in the header.
    const view = $('#view');
    const target =
      view?.querySelector('[data-action="stats-menu-toggle"]') ||
      view?.querySelector('[data-action="clear-history"], #settingsDetailTitle');
    target?.focus({ preventScroll: true });
    return false;
  }
  try {
    await clearHistory();
  } catch {
    toast('Could not clear listening history', 'error');
    return false;
  }
  const remaining = Array.isArray(state.library?.history) ? state.library.history : [];
  if (!remaining.length) listeningStatsSource = 'all';
  // Cleared plays should not linger in the cached "From your plays" picks;
  // the next Home load rebuilds the feed from the now-empty history.
  state.home = null;
  renderView({ preserveScroll: true });
  $('#view').querySelector('#settingsDetailTitle')?.focus({ preventScroll: true });
  toast('History cleared', 'success');
  return true;
}

function handleMenuAction(action, item) {
  if (!menuState) return;
  const { kind, track, context, index, card, type, page } = menuState;
  if (kind === 'stats') {
    const runClear = action === 'stats-clear-history';
    closeMenu();
    if (runClear) clearHistoryFlow();
    return;
  }
  if (kind === 'track') {
    if (action === 'play') {
      const queue = resolveQueue(context);
      const at = queue.findIndex((entry) => entry.id === track.id);
      if (queue.length) player.playQueue(queue, at >= 0 ? at : 0, playerQueueContext(context));
      else player.playTrack(track);
    }
    if (action === 'next') player.playNext(track);
    if (action === 'queue') player.addToQueue(track);
    if (action === 'like') {
      toggleLike(track)
        .then((liked) => toast(liked ? 'Added to liked songs' : 'Removed from liked songs', 'success'))
        .catch((error) => toast(error.message, 'error'));
    }
    if (action === 'playlist') addToPlaylistModal(track);
    if (action === 'download') {
      const downloaded = (state.downloads || []).some(
        (entry) =>
          entry.id === track.id && entry.status === 'completed' && entry.exists !== false
      );
      if (downloaded) {
        deleteDownload(track.id)
          .then(() => toast('Removed from download', 'success'))
          .catch((error) => toast(error.message || 'Could not remove download', 'error'));
      } else {
        downloadTrack(track);
      }
    }
    if (action === 'remove-from-playlist') {
      // The flow checks the download entry and may ask about the offline file
      // before patching the playlist; closeMenu() at the end of this handler
      // still runs immediately, so the row updates without menu latency.
      removeTrackFromPlaylistFlow(track, context);
    }
    if (action === 'move-up') moveTrackByMenu(context, index, -1);
    if (action === 'move-down') moveTrackByMenu(context, index, 1);
    if (action === 'artist') {
      openArtist(track.artist, track.artists?.find((artist) => artist.id)?.id);
    }
    if (action === 'album') {
      if (track.album?.id || track.album?.name) {
        openAlbum(track.album?.name, track.album?.id, track.album?.artist || track.artist, track.id);
      }
    }
    if (action === 'release') {
      const releaseId = item?.dataset?.id;
      if (releaseId) {
        openAlbum(
          item?.dataset?.name || '',
          releaseId,
          item?.dataset?.artist || '',
          menuState?.track?.id || ''
        );
      }
    }
    if (action === 'copy') {
      copyText(`https://music.youtube.com/watch?v=${track.id}`).then(() =>
        toast('Link copied to clipboard', 'success')
      );
    }
  } else if (kind === 'page') {
    if (action === 'delete-remote-playlist') deleteRemotePlaylistFlow(page);
    if (action === 'copy') {
      const id = String(page?.remotePlaylistId || page?.id || '').replace(/^VL/, '');
      copyText(`https://music.youtube.com/playlist?list=${id}`).then(() =>
        toast('Link copied to clipboard', 'success')
      );
    }
  } else {
    if (action === 'open') {
      if (type === 'local') navigate('local-playlist', { id: card.id });
      else if (type === 'album') navigate('album', { id: card.id });
      else if (type === 'artist') navigate('artist', { id: card.id });
      else navigate('playlist', { id: card.id });
    }
    if (action === 'play') {
      if (type === 'local') {
        const playlist = state.library.playlists.find((entry) => entry.id === card.id);
        if (playlist?.tracks.length) player.playQueue(playlist.tracks, 0, { type: 'playlist', id: card.id });
      } else if (type === 'album') {
        navigate('album', { id: card.id });
        setTimeout(() => {
          if (state.page?.tracks?.length) player.playQueue(state.page.tracks, 0, { type: 'album', id: card.id });
        }, 650);
      } else if (type === 'artist') {
        navigate('artist', { id: card.id });
        setTimeout(() => {
          if (state.page?.tracks?.length) player.playQueue(state.page.tracks, 0, { type: 'artist', id: card.id });
        }, 650);
      } else {
        navigate('playlist', { id: card.id });
      }
    }
    if (action === 'save') {
      if (type === 'album') {
        toggleSavedAlbum(card)
          .then((saved) => toast(saved ? 'Album saved to library' : 'Album removed', 'success'))
          .catch((error) => toast(error.message, 'error'));
      }
      if (type === 'artist') {
        toggleSavedArtist(card)
          .then((saved) => toast(saved ? 'Artist followed' : 'Artist unfollowed', 'success'))
          .catch((error) => toast(error.message, 'error'));
      }
    }
    if (action === 'edit-playlist' && type === 'local') editPlaylistModal(card);
    if (action === 'delete-playlist' && type === 'local') {
      deletePlaylistFlow(card);
    }
    if (action === 'copy') {
      // A local playlist card carries the local id; mirrors must link to their
      // YouTube playlist instead.
      const playlistId = card.remotePlaylistId || card.id;
      const url =
        type === 'album'
          ? `https://music.youtube.com/browse/${card.id}`
          : type === 'artist'
          ? `https://music.youtube.com/channel/${card.id}`
          : `https://music.youtube.com/playlist?list=${String(playlistId).replace(/^VL/, '')}`;
      copyText(url).then(() => toast('Link copied to clipboard', 'success'));
    }
  }
  closeMenu();
}

function openQueuePanel() {
  state.player.panelTab = 'queue';
  if (!state.player.panelOpen) player.setPanelOpen(true);
  else {
    state.player.panelOpen = true;
    renderPanel();
    renderPlayerBar();
  }
}

function togglePanelTab(tab) {
  if (state.player.panelOpen && state.player.panelTab === tab) {
    player.setPanelOpen(false);
  } else {
    state.player.panelTab = tab;
    state.player.panelOpen = true;
    renderPanel();
    renderPlayerBar();
  }
}

function currentPlaylistForDownload() {
  if (state.route.name === 'local-playlist') {
    return state.library.playlists.find((entry) => entry.id === state.route.params.id) || null;
  }
  if (state.route.name === 'playlist') {
    const remoteId = sidebarPlaylistId(state.route.params.id);
    return (
      state.library.playlists.find(
        (entry) => sidebarPlaylistId(entry.remotePlaylistId) === remoteId
      ) || null
    );
  }
  return null;
}

function patchPlaylistDownload() {
  const playlist = currentPlaylistForDownload();
  if (!playlist) return;
  const badge = $('#playlistDownloadBadge');
  if (badge) badge.innerHTML = views.playlistDownloadBadge(playlist);
  const banner = $('#playlistDownloadBanner');
  if (banner) banner.innerHTML = views.playlistDownloadBanner(playlist);
}

function trackDownloadTitle(download) {
  if (download.state === 'downloading') return `Downloading ${download.progress}%`;
  if (download.state === 'queued') return 'Queued';
  if (download.state === 'downloaded') return 'Downloaded';
  if (download.state === 'error') return 'Download failed';
  return '';
}

// Downloads poll every 2.5 s. Patch the indicator slots in place so a playing
// row, its EQ bars and the scroll position survive a progress tick.
function patchTrackDownloadIndicators() {
  qsa('.track-download[data-download-id]').forEach((slot) => {
    const id = slot.dataset.downloadId;
    if (!id) return;
    const download = views.trackDownloadState(id);
    if (
      slot.dataset.state === download.state &&
      Number(slot.dataset.progress) === download.progress
    ) {
      return;
    }
    // Keep the same SVG while the percentage moves so the CSS transition can
    // animate stroke-dashoffset instead of repainting a fresh circle.
    if (slot.dataset.state === 'downloading' && download.state === 'downloading') {
      const ring = slot.querySelector('.download-ring-progress');
      if (ring) {
        ring.setAttribute('stroke-dashoffset', views.downloadRingOffset(download.progress).toFixed(2));
        slot.dataset.progress = String(download.progress);
        slot.title = trackDownloadTitle(download);
        return;
      }
    }
    slot.dataset.state = download.state;
    slot.dataset.progress = String(download.progress);
    slot.title = trackDownloadTitle(download);
    slot.innerHTML = views.trackDownloadIndicator(id);
  });
}

function patchDownloadsHeader() {
  const head = $('.downloads-head p');
  if (!head) return;
  const completed = state.downloads.filter((entry) => entry.status === 'completed');
  const totalSize = completed.reduce((sum, entry) => sum + (entry.size || 0), 0);
  head.textContent = `${completed.length} track${completed.length === 1 ? '' : 's'} · ${fmtBytes(
    totalSize
  )} on disk`;
}

function patchDownloadRow(row, entry) {
  if (row.dataset.status !== entry.status) {
    row.className = `download-row ${entry.status}`;
    row.dataset.status = entry.status;
    const actions = row.querySelector('.download-actions');
    if (actions) {
      actions.innerHTML =
        entry.status === 'completed'
          ? `<button class="icon-btn" data-action="play-download" data-id="${esc(
              entry.id
            )}" title="Play offline">${icon('play', 17)}</button>
             <button class="icon-btn" data-action="delete-download" data-id="${esc(
               entry.id
             )}" title="Remove">${icon('trash', 17)}</button>`
          : entry.status === 'downloading' || entry.status === 'queued'
          ? `<button class="icon-btn" data-action="cancel-download" data-id="${esc(
              entry.id
            )}" title="Cancel">${icon('close', 17)}</button>`
          : `<button class="icon-btn" data-action="delete-download" data-id="${esc(
              entry.id
            )}" title="Remove">${icon('trash', 17)}</button>`;
    }
  }
  const artBox = row.querySelector('.download-art img.art');
  const primary = entry.cover || entry.thumb;
  if (artBox && primary && artBox.dataset.artOriginal !== primary) {
    setArtwork(
      artBox,
      { id: entry.id, thumb: entry.thumb, displayThumb: entry.cover },
      'list'
    );
  }
  const main = row.querySelector('.download-main');
  if (!main) return;
  const sub = main.querySelector('.track-sub');
  if (sub) {
    sub.innerHTML = `${views.artistLinks(entry)} · ${esc(views.downloadStatusText(entry))}${
      entry.size ? ` · ${esc(fmtBytes(entry.size))}` : ''
    }`;
  }
  let bar = main.querySelector('.progress-track');
  if (entry.status === 'downloading') {
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'progress-track';
      bar.innerHTML = '<span></span>';
      main.appendChild(bar);
    }
    const fill = bar.querySelector('span');
    if (fill) fill.style.width = `${Math.max(2, entry.progress || 0)}%`;
  } else if (bar) {
    bar.remove();
  }
  const error = main.querySelector('.download-error');
  if (entry.error) {
    if (error) error.textContent = entry.error;
    else {
      const node = document.createElement('div');
      node.className = 'download-error';
      node.textContent = entry.error;
      main.appendChild(node);
    }
  } else if (error) {
    error.remove();
  }
}

function updateDownloadRows(list) {
  const root = $('.download-list');
  if (!root) return false;
  const rows = qsa('.download-row', root);
  if (rows.length !== list.length) return false;
  for (let index = 0; index < list.length; index += 1) {
    if (rows[index]?.dataset.id !== list[index].id) return false;
  }
  for (let index = 0; index < list.length; index += 1) {
    patchDownloadRow(rows[index], list[index]);
  }
  patchDownloadsHeader();
  return true;
}

async function pollDownloads() {
  if (pollingDownloads) return;
  pollingDownloads = true;
  try {
    const previous = new Map(state.downloads.map((entry) => [entry.id, entry.status]));
    await refreshDownloads();
    const batches = new Map();
    for (const entry of state.downloads) {
      const isActive = entry.status === 'downloading' || entry.status === 'queued';
      if (isActive) {
        // A re-download must be able to announce its own completion.
        lastAnnouncedDownloadStatus.delete(entry.id);
        continue;
      }
      const before = previous.get(entry.id) ?? lastAnnouncedDownloadStatus.get(entry.id);
      const wasActive = before === 'downloading' || before === 'queued';
      if (!wasActive || lastAnnouncedDownloadStatus.get(entry.id) === entry.status) continue;
      if (entry.batchId) {
        const batch = batches.get(entry.batchId) || {
          title: entry.batchTitle || entry.playlistTitle || 'Playlist',
        };
        batches.set(entry.batchId, batch);
      } else if (entry.status === 'completed') {
        toast(`Downloaded “${entry.title}”`, 'success');
      } else if (entry.status === 'error') {
        toast(`Download failed: ${entry.title}`, 'error');
      }
      lastAnnouncedDownloadStatus.set(entry.id, entry.status);
    }
    for (const [batchId, batch] of batches) {
      const stillActive = state.downloads.some(
        (entry) =>
          entry.batchId === batchId &&
          (entry.status === 'queued' || entry.status === 'downloading')
      );
      if (stillActive) continue;
      const entries = state.downloads.filter((entry) => entry.batchId === batchId);
      const completed = entries.filter((entry) => entry.status === 'completed').length;
      const failed = entries.filter((entry) => entry.status === 'error').length;
      toast(
        failed
          ? `${batch.title}: ${completed} downloaded, ${failed} failed`
          : `${batch.title} download finished`,
        failed ? 'info' : 'success'
      );
    }
    // A download that finished before this window ever saw it active must not
    // be announced by a later tick.
    for (const entry of state.downloads) {
      if (lastAnnouncedDownloadStatus.has(entry.id)) continue;
      if (entry.status === 'completed' || entry.status === 'error') {
        lastAnnouncedDownloadStatus.set(entry.id, entry.status);
      }
    }
  } catch {
    // Keep the last known list.
  } finally {
    pollingDownloads = false;
  }
}

function bindWindowControls() {
  qsa('[data-win]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.win;
      if (action === 'minimize') window.desktop?.minimize();
      if (action === 'maximize') window.desktop?.maximize();
      if (action === 'close') window.desktop?.close();
    });
  });
  const titlebar = $('#titlebar');
  titlebar?.addEventListener('dblclick', (event) => {
    if (event.target.closest('button')) return;
    window.desktop?.maximize();
  });
  const updateMaxIcon = (maximized) => {
    const button = $('[data-win="maximize"]');
    if (button) button.innerHTML = icon(maximized ? 'restore' : 'maximize', 13);
  };
  const updateFullscreen = (fullscreen) => {
    document.body.classList.toggle('is-fullscreen', Boolean(fullscreen));
  };
  window.desktop?.onWindowState?.((payload = {}) => {
    if (typeof payload.maximized === 'boolean') updateMaxIcon(payload.maximized);
    if (typeof payload.fullscreen === 'boolean') updateFullscreen(payload.fullscreen);
  });
  window.desktop?.isMaximized?.().then(updateMaxIcon);
  window.desktop?.isFullScreen?.().then(updateFullscreen);
}

function bindTopbar() {
  $('#backBtn')?.addEventListener('click', () => {
    if (goBack()) {
      updateNav();
      $('#view')?.scrollTo({ top: 0, behavior: 'instant' });
      loadRoute(state.route);
    }
  });
  $('#forwardBtn')?.addEventListener('click', () => {
    if (goForward()) {
      updateNav();
      $('#view')?.scrollTo({ top: 0, behavior: 'instant' });
      loadRoute(state.route);
    }
  });
  const input = $('#globalSearch');
  input?.addEventListener('input', () => {
    $('#searchClear')?.classList.toggle('hidden', !input.value);
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => fetchSuggestions(input.value), 180);
  });
  input?.addEventListener('focus', () => {
    if (input.value.trim()) fetchSuggestions(input.value);
  });
  input?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const query = input.value.trim();
      if (query) {
        hideSuggestions();
        input.blur();
        runSearch(query);
      }
    }
    if (event.key === 'Escape') {
      hideSuggestions();
      input.blur();
    }
  });
  $('#searchClear')?.addEventListener('click', () => {
    if (input) input.value = '';
    hideSuggestions();
    if (state.route.name === 'search') navigate('search', { q: '' });
    input?.focus();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.search-wrap')) hideSuggestions();
    if (
      !event.target.closest('.context-menu') &&
      !event.target.closest('[data-action="track-menu"]') &&
      !event.target.closest('[data-action="player-menu"]') &&
      !event.target.closest('[data-action="remote-playlist-menu"]') &&
      !event.target.closest('[data-action="stats-menu-toggle"]')
    ) {
      closeMenu();
    }
  });
}

function bindPlayerBar() {
  $('#pbPlay')?.addEventListener('click', () => player.toggle());
  $('#pbPrev')?.addEventListener('click', () => player.previous());
  $('#pbNext')?.addEventListener('click', () => player.next());
  $('#pbShuffle')?.addEventListener('click', () => player.toggleShuffle());
  $('#pbRepeat')?.addEventListener('click', () => player.cycleRepeat());
  $('#pbMute')?.addEventListener('click', () => player.toggleMute());
  $('#pbSleep')?.addEventListener('click', () => openSleepTimerModal());
  $('#pbLyrics')?.addEventListener('click', () => togglePanelTab('lyrics'));
  $('#pbQueue')?.addEventListener('click', () => openQueuePanel());
  $('#pbExpand')?.addEventListener('click', () => player.toggleFullPlayer(true));
  $('#pbLike')?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.player.current) {
      toggleLike(state.player.current)
        .then((liked) => toast(liked ? 'Added to liked songs' : 'Removed from liked songs', 'success'))
        .catch((error) => toast(error.message, 'error'));
    }
  });
  $('#pbTrackInfo')?.addEventListener('click', (event) => {
    if (event.target.closest?.('.artist-link, button')) return;
    if (state.player.current) player.toggleFullPlayer(true);
  });

  const seek = $('#pbSeek');
  seek?.addEventListener('input', () => {
    seekDragging = true;
    const duration = state.player.duration || 0;
    seek.style.setProperty('--seek', cssPercent((Number(seek.value) / 1000) * 100));
    $('#pbCurrent').textContent = fmtTime((Number(seek.value) / 1000) * duration);
  });
  seek?.addEventListener('change', () => {
    const duration = state.player.duration || 0;
    player.seek((Number(seek.value) / 1000) * duration);
    seekDragging = false;
  });

  const volume = $('#pbVolume');
  volume?.addEventListener('input', () => {
    barVolumeDragging = true;
    player.setVolume(Number(volume.value), false);
    volume.style.setProperty('--vol', cssPercent(Number(volume.value) * 100));
  });
  volume?.addEventListener('change', () => {
    barVolumeDragging = false;
    player.setVolume(Number(volume.value), true);
  });

  $('#panelClose')?.addEventListener('click', () => player.setPanelOpen(false));
  $('#panelQueue')?.addEventListener('click', () => {
    openQueuePanel();
    renderPanel();
    renderPlayerBar();
  });
  qsa('#panelTabs [data-ptab]').forEach((button) => {
    button.addEventListener('click', () => {
      state.player.panelTab = button.dataset.ptab;
      renderPanel();
      renderPlayerBar();
    });
  });
  $('#panelArt')?.addEventListener('click', () => {
    if (state.player.current) player.toggleFullPlayer(true);
  });
}

function bindKeyboard() {
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const typing = target?.matches?.('input, textarea, select, [contenteditable="true"]');
    if (event.code === 'Space' && target?.closest?.('button')) return;
    if (event.key === 'Escape') {
      if ($('#menuRoot')?.classList.contains('open')) {
        closeMenu();
      } else if ($('#modalRoot')?.classList.contains('open')) closeModal(false);
      else if (fullVolumeOpen) setFullVolumeOpen(false);
      else if (state.player.fullOpen) player.toggleFullPlayer(false);
      else hideSuggestions();
      return;
    }
    if (typing) return;
    if (event.code === 'Space') {
      event.preventDefault();
      player.toggle();
    } else if (event.key === '/') {
      event.preventDefault();
      $('#globalSearch')?.focus();
    } else if (event.key.toLowerCase() === 'm') {
      player.toggleMute();
    } else if (event.key.toLowerCase() === 'l') {
      if (state.player.current) toggleLike(state.player.current).catch(() => {});
    } else if (event.key.toLowerCase() === 'q') {
      openQueuePanel();
    } else if (event.key.toLowerCase() === 'f') {
      if (state.player.current) player.toggleFullPlayer(true);
    } else if (event.ctrlKey && event.key === 'ArrowRight') {
      event.preventDefault();
      player.next();
    } else if (event.ctrlKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      player.previous();
    } else if (event.ctrlKey && event.key === 'ArrowUp') {
      event.preventDefault();
      player.setVolume(Math.min(1, state.player.volume + 0.05));
    } else if (event.ctrlKey && event.key === 'ArrowDown') {
      event.preventDefault();
      player.setVolume(Math.max(0, state.player.volume - 0.05));
    }
  });
  document.addEventListener('scroll', closeMenuOnPageScroll, { capture: true, passive: true });
}

async function fetchReleaseTracks(releaseId) {
  const id = String(releaseId || '').trim();
  if (!id) throw new Error('No playable songs in this release');
  const data = await api.get(`/api/release/${encodeURIComponent(id)}/tracks`);
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks)) {
    throw new Error('Could not load this release');
  }
  const tracks = data.tracks.filter((track) => isTrackId(track?.id));
  if (!tracks.length) throw new Error('No playable songs in this release');
  return { ...data, tracks };
}

// A resolved catalog with no loaded release page and failed pages carries no
// usable catalog data at all: treat it as a total load failure so the artist
// page falls back to page tracks and Artist Songs shows the calm error state
// with Retry instead of an empty list.
function isArtistCatalogUnavailable(result) {
  if (!result || !Array.isArray(result.releases) || result.releases.length > 0) return false;
  const failedPages = Array.isArray(result.failedPages) ? result.failedPages : [];
  if (!failedPages.length) return false;
  const loadedPages = Number(result.pages?.loaded);
  return !Number.isFinite(loadedPages) || loadedPages <= 0;
}

function artistCatalogViewOptions() {
  return {
    catalog: artistCatalog,
    catalogLoading: artistCatalogLoading,
    catalogError: artistCatalogError,
  };
}

function patchArtistTopSongs() {
  if (state.route?.name !== 'artist' || !state.page) return;
  const host = $('#view #artistTopSongs');
  if (!host) return;
  const nextHtml = views.artistTopSongs(state.page, artistCatalogViewOptions());
  if (host.innerHTML === nextHtml) return;
  host.innerHTML = nextHtml;
  hydrateArtwork(host);
}

function patchArtistLatestRelease() {
  if (state.route?.name !== 'artist' || !state.page) return;
  const host = $('#view .artist-latest-release-host');
  if (!host) return;
  const latest = artistCatalog ? artistCatalog.latestRelease ?? null : state.page.latestRelease ?? null;
  const nextHtml = latest ? views.latestReleaseCard(latest) : '';
  if (host.innerHTML === nextHtml) return;
  host.innerHTML = nextHtml;
  hydrateArtwork(host);
}

function patchArtistSongsBody() {
  if (state.route?.name !== 'artist-songs' || !state.page) return;
  const host = $('#view #artistSongsBody');
  if (!host) return;
  host.innerHTML = views.artistSongsBody(state.page, artistCatalogViewOptions());
  hydrateArtwork(host);
}

function patchArtistCatalogView() {
  if (state.route?.name === 'artist') {
    patchArtistTopSongs();
    patchArtistLatestRelease();
  } else if (state.route?.name === 'artist-songs') {
    patchArtistSongsBody();
  }
}

function maybeAutoLoadArtistCatalog() {
  const route = state.route;
  if (!isArtistRouteName(route?.name)) return;
  const artistId = String(state.page?.id || '').trim();
  if (!artistId || state.pageLoading || state.pageError) return;
  if (artistFlowId && artistFlowId !== artistId) return;
  // After a total failure, wait for an explicit Retry; route switches between
  // artist and artist-songs must not re-issue requests on their own.
  if (artistCatalog || artistCatalogLoading || artistCatalogError) return;
  startArtistCatalogLoad({ useCache: true });
}

function startArtistCatalogLoad({ retryFailed = false, useCache = false } = {}) {
  const route = state.route;
  const artistId = String(state.page?.id || '').trim();
  if (!isArtistRouteName(route?.name) || !artistId || artistCatalogLoading) return;
  if (artistFlowId && artistFlowId !== artistId) return;
  const token = ++artistCatalogToken;
  artistCatalogLoading = true;
  artistCatalogError = '';
  // A usable cached catalog paints synchronously so revisits and artist <->
  // artist-songs transitions never flash a skeleton or refetch.
  let paintedFromCache = false;
  if (useCache) {
    const cached = artistCatalogLoader.getCached(artistId);
    if (cached && !isArtistCatalogUnavailable(cached)) {
      artistCatalog = buildArtistCatalog({ artist: state.page, catalog: cached });
      paintedFromCache = true;
    }
  }
  // Patch only the mounted catalog hosts (Top Songs/Latest Release or the
  // Artist Songs body); unrelated sections stay put.
  patchArtistCatalogView();
  const isCurrent = () =>
    token === artistCatalogToken && isArtistRouteName(state.route?.name) && state.page?.id === artistId;
  const settleFinished = () => {
    artistCatalogLoading = false;
    patchArtistCatalogView();
  };
  const finish = (result) => {
    if (paintedFromCache && result && result.fromCache) {
      artistCatalogLoading = false;
      return;
    }
    if (isArtistCatalogUnavailable(result)) {
      if (artistCatalog) {
        // A cached catalog is still usable: keep it on screen and keep the
        // failed refresh details internal.
        artistCatalogError = '';
        settleFinished();
        return;
      }
      artistCatalog = null;
      artistCatalogError = ARTIST_CATALOG_LOAD_ERROR;
      settleFinished();
      return;
    }
    artistCatalog = buildArtistCatalog({ artist: state.page, catalog: result });
    artistCatalogError = '';
    settleFinished();
  };
  const options = {
    onStale: (cached) => {
      // A cached total-failure result has nothing usable to paint; usable
      // cached data stays on screen while a refresh runs.
      if (!isCurrent() || !cached || isArtistCatalogUnavailable(cached)) return;
      artistCatalog = buildArtistCatalog({ artist: state.page, catalog: cached });
      artistCatalogError = '';
      patchArtistCatalogView();
    },
  };
  if (retryFailed) options.retryFailed = true;
  else if (useCache) options.refresh = false;
  artistCatalogLoader
    .loadCatalog(artistId, options)
    .then((result) => {
      if (!isCurrent()) return;
      finish(result);
    })
    .catch((error) => {
      if (!isCurrent()) return;
      if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) return;
      if (artistCatalog) {
        artistCatalogError = '';
        settleFinished();
        return;
      }
      artistCatalog = null;
      artistCatalogError = ARTIST_CATALOG_LOAD_ERROR;
      settleFinished();
    });
}

async function handleAction(action, el, event) {
  switch (action) {
    case 'card':
      playFromCard(el);
      break;
    case 'play-track': {
      if (navigator.onLine === false && !views.isTrackDownloaded(el.dataset.id)) {
        toast('Not downloaded. Connect to the internet or download this track first.', 'info');
        break;
      }
      const queue = resolveQueue(el.dataset.context);
      const index = Number(el.dataset.index);
      const clickedId = el.dataset.id;
      let playIndex = -1;
      if (queue.length) {
        if (Number.isFinite(index) && queue[index]?.id === clickedId) playIndex = index;
        else playIndex = queue.findIndex((track) => track?.id === clickedId);
      }
      if (playIndex >= 0) {
        player.playQueue(queue, playIndex, playerQueueContext(el.dataset.context));
      } else {
        const track = findInPools(clickedId) || trackFromRow(el);
        if (track?.id) player.playTrack(track);
      }
      break;
    }
    case 'like': {
      const track = trackForAction(el);
      if (!track?.id) return;
      toggleLike(track)
        .then((liked) => toast(liked ? 'Added to liked songs' : 'Removed from liked songs', 'success'))
        .catch((error) => toast(error.message, 'error'));
      break;
    }
    case 'player-menu': {
      if (state.player.current) {
        openTrackMenu(state.player.current, el, 'queue', state.player.index);
      }
      break;
    }
    case 'track-menu': {
      const track = trackForAction(el);
      openTrackMenu(track, el, el.dataset.context, Number(el.dataset.index));
      break;
    }
    case 'toggle-playlist-reorder-lock':
      event.preventDefault();
      togglePlaylistReorderLock();
      break;
    case 'open-local-playlist':
      navigate('local-playlist', { id: el.dataset.id });
      break;
    case 'open-remote-playlist':
      navigate('playlist', { id: el.dataset.id });
      break;
    case 'new-playlist':
      newPlaylistModal();
      break;
    case 'library-tab':
      state.libraryTab = el.dataset.tab;
      renderView({ preserveScroll: true });
      if (state.libraryTab === 'remote-history' && state.account.signedIn) {
        refreshAccountHistory().catch(() => {});
      }
      break;
    case 'library-source': {
      const source = el.dataset.source === 'account' ? 'account' : 'local';
      if (source === state.librarySource) break;
      state.librarySource = source;
      if (source === 'account' && state.account.signedIn) {
        ensureAccountLibraryTab().catch((error) => toast(error.message, 'error'));
      }
      renderView({ preserveScroll: true });
      break;
    }
    case 'account-library-tab':
      state.accountLibraryTab = el.dataset.tab || 'liked';
      if (state.account.signedIn) {
        ensureAccountLibraryTab().catch((error) => toast(error.message, 'error'));
      }
      renderView({ preserveScroll: true });
      break;
    case 'reload-account-tab': {
      const pending = ensureAccountLibraryTab({ force: true });
      // The tab and the sidebar are backed by different routes. A playlist
      // created on YouTube Music must show up in both after one Refresh click.
      refreshAccountPlaylists({ force: true }).catch(() => {});
      renderView({ preserveScroll: true });
      pending.catch((error) => toast(error.message, 'error'));
      break;
    }
    case 'reload-account-history':
      refreshAccountHistory({ force: true }).catch((error) => toast(error.message, 'error'));
      break;
    case 'account-sign-in': {
      if (state.account.busy) break;
      try {
        const result = await signInAccount();
        if (result?.cancelled) break;
        toast(`Signed in as ${state.account.name || state.account.email}`, 'success');
        await afterAccountChange();
      } catch (error) {
        toast(error.message || 'YouTube sign-in failed', 'error');
      }
      break;
    }
    case 'account-sign-out': {
      if (state.account.busy) break;
      const ok = await confirmDialog(
        'Sign out of YouTube Music?',
        'The encrypted session will be deleted and Just Beat will browse anonymously. Your local library stays untouched.',
        'Sign out',
        true
      );
      if (!ok) break;
      try {
        await signOutAccount();
        toast('Signed out of YouTube Music', 'success');
        await afterAccountChange();
      } catch (error) {
        toast(error.message || 'Could not sign out', 'error');
      }
      break;
    }
    case 'account-switch': {
      if (state.account.busy) break;
      const ok = await confirmDialog(
        'Switch YouTube account?',
        'The current account is signed out first, then a fresh Google sign-in window opens.',
        'Switch account',
        true
      );
      if (!ok) break;
      try {
        const result = await switchAccount();
        if (result?.ok) toast(`Signed in as ${state.account.name || state.account.email}`, 'success');
        await afterAccountChange();
      } catch (error) {
        toast(error.message || 'Could not switch accounts', 'error');
      }
      break;
    }
    case 'discord-login': {
      if (state.discord.busy) break;
      toast('Opening Discord in your browser\u2026', 'info');
      try {
        const result = await signInDiscord();
        if (result?.ok) {
          toast('Discord connected', 'success');
          renderView({ preserveScroll: true });
          syncDiscordPresence({ force: true });
        }
      } catch (error) {
        toast(error.message || 'Could not connect Discord', 'error');
        renderView({ preserveScroll: true });
      }
      break;
    }
    case 'discord-logout': {
      if (state.discord.busy) break;
      try {
        await signOutDiscord();
        toast('Discord disconnected', 'success');
      } catch (error) {
        toast(error.message || 'Could not disconnect Discord', 'error');
      }
      renderView({ preserveScroll: true });
      break;
    }
    case 'search-filter':
      state.search.filter = el.dataset.filter;
      renderView({ preserveScroll: true });
      break;
    case 'search-query':
      if (event.target.closest('[data-action="remove-search-history"]')) return;
      runSearch(el.dataset.query);
      break;
    case 'search-genre':
      runSearch(el.dataset.query);
      break;
    case 'remove-search-history':
      event.stopPropagation();
      removeSearchHistory(el.dataset.query);
      renderView({ preserveScroll: true });
      break;
    case 'clear-search-history':
      state.search.history = [];
      localStorage.removeItem('jb.searchHistory');
      renderView({ preserveScroll: true });
      break;
    case 'suggestion': {
      const query = el.dataset.query;
      const input = $('#globalSearch');
      if (input) input.value = query;
      hideSuggestions();
      runSearch(query);
      break;
    }
    case 'retry-search':
      if (state.search.query) runSearch(state.search.query);
      break;
    case 'reload-home':
      loadHome(true);
      break;
    case 'reload-explore':
      loadExplore({ force: true });
      break;
    case 'reload-charts':
      loadExploreCharts({ force: true });
      break;
    case 'reload-moods':
      loadExploreMoods({ force: true });
      break;
    case 'open-mood':
      if (el.dataset.params) {
        navigate('mood', { params: el.dataset.params, title: el.dataset.title || '' });
      }
      break;
    case 'retry-mood':
      if (state.route.name === 'mood') {
        loadMood(state.route.params.params, { title: state.route.params.title, force: true });
      }
      break;
    case 'play-liked':
      if (state.library.liked.length) player.playQueue(state.library.liked, 0, { type: 'liked' });
      break;
    case 'play-account-liked':
      if (state.accountLiked.length)
        player.playQueue(state.accountLiked, 0, { type: 'account-liked' });
      break;
    case 'play-account-songs':
      if (state.accountLibrary.songs.length)
        player.playQueue(state.accountLibrary.songs, 0, { type: 'account-songs' });
      break;
    case 'shuffle-liked':
      if (state.library.liked.length)
        player.playQueue([...state.library.liked].sort(() => Math.random() - 0.5), 0, { type: 'liked' });
      break;
    case 'play-local-playlist': {
      const playlist = state.library.playlists.find((entry) => entry.id === el.dataset.id);
      if (playlist?.tracks.length) player.playQueue(playlist.tracks, 0, { type: 'playlist', id: playlist.id });
      break;
    }
    case 'shuffle-local-playlist': {
      const playlist = state.library.playlists.find((entry) => entry.id === el.dataset.id);
      if (playlist?.tracks.length)
        player.playQueue([...playlist.tracks].sort(() => Math.random() - 0.5), 0, {
          type: 'playlist',
          id: playlist.id,
        });
      break;
    }
    case 'local-playlist-menu': {
      const playlist = state.library.playlists.find((entry) => entry.id === el.dataset.id);
      if (playlist) openCardMenu({ ...playlist, type: 'local' }, el);
      break;
    }
    case 'retry-playlist-sync': {
      const playlist =
        state.library.playlists.find((entry) => entry.id === el.dataset.id) ||
        (state.page?.id === el.dataset.id ? state.page : null);
      if (playlist) maybeSyncPlaylist(playlist);
      break;
    }
    case 'artist-play':
    case 'artist-shuffle': {
      const id = el.dataset.id;
      if (!id) break;
      const mode = action === 'artist-shuffle' ? 'shuffle' : 'play';
      if (state.route.name === 'artist' && state.page?.id === id) {
        playArtistPage(mode);
        break;
      }
      pendingArtistAction = { id, mode };
      navigate('artist', { id });
      break;
    }
    case 'artist-radio': {
      const id = el.dataset.id;
      if (!id) break;
      if (state.route.name === 'artist' && state.page?.id === id) {
        playArtistPage('radio');
        break;
      }
      pendingArtistAction = { id, mode: 'radio' };
      navigate('artist', { id });
      break;
    }
    case 'artist-songs-open': {
      const id = state.page?.id || el.dataset.id || '';
      if (state.route.name !== 'artist' || !id) break;
      artistReturnState = {
        artistId: id,
        scrollTop: $('#view')?.scrollTop || 0,
        focusSelector: '[data-action="artist-songs-open"]',
      };
      navigate('artist-songs', { id, name: state.page?.title || '' });
      break;
    }
    case 'artist-songs-back': {
      const id = el.dataset.id || state.page?.id || '';
      if (!id) break;
      const previous = state.navStack[state.navIndex - 1];
      if (previous?.name === 'artist' && previous.params?.id === id && goBack()) {
        updateNav();
        loadRoute(state.route);
      } else {
        navigate('artist', { id });
      }
      break;
    }
    case 'artist-catalog-retry': {
      if (artistCatalogLoading || !isArtistRouteName(state.route.name) || !state.page?.id) break;
      startArtistCatalogLoad({ retryFailed: true });
      break;
    }
    case 'play-page':
      if (state.page?.tracks?.length) player.playQueue(state.page.tracks, 0, { type: state.page.kind, id: state.page.id });
      break;
    case 'shuffle-page':
      if (state.page?.tracks?.length)
        player.playQueue([...state.page.tracks].sort(() => Math.random() - 0.5), 0, {
          type: state.page.kind,
          id: state.page.id,
        });
      break;
    case 'save-album': {
      if (!state.page) break;
      toggleSavedAlbum({
        id: state.page.id,
        playlistId: state.page.playlistId || '',
        title: state.page.title,
        subtitle: state.page.subtitle,
        thumb: state.page.thumb,
        type: 'album',
      })
        .then((saved) => {
          toast(saved ? 'Album saved to library' : 'Album removed from library', 'success');
        })
        .catch((error) => toast(error.message, 'error'));
      break;
    }
    case 'save-artist': {
      const id = el.dataset.id || state.page?.id;
      if (!id) break;
      const page = state.page?.id === id ? state.page : null;
      toggleSavedArtist({
        id,
        channelId: el.dataset.channelid || page?.channelId || '',
        title: el.dataset.title || page?.title || 'Unknown',
        subtitle: el.dataset.subtitle || page?.subtitle || '',
        thumb: el.dataset.thumb || page?.thumb || '',
        type: 'artist',
      })
        .then((saved) => {
          toast(saved ? 'Artist followed' : 'Artist unfollowed', 'success');
        })
        .catch((error) => toast(error.message, 'error'));
      break;
    }
    case 'download-album':
      downloadAlbum();
      break;
    case 'download-local-playlist':
      downloadLocalPlaylist(el.dataset.id);
      break;
    case 'save-download-remote-playlist':
      saveAndDownloadRemotePlaylist();
      break;
    case 'download-remote-page':
      downloadRemotePage();
      break;
    case 'remote-playlist-menu':
      if (state.page) openRemotePlaylistMenu(state.page, el);
      break;
    case 'delete-remote-playlist':
      deleteRemotePlaylistFlow(state.page);
      break;
    case 'cancel-playlist-download': {
      try {
        const result = await cancelAllDownloads();
        toast(
          result?.cancelled
            ? `Cancelled ${result.cancelled} download${result.cancelled === 1 ? '' : 's'}`
            : 'Nothing to cancel',
          'info'
        );
        patchPlaylistDownload();
      } catch (error) {
        toast(error.message || 'Could not cancel downloads', 'error');
      }
      break;
    }
    case 'save-remote-playlist': {
      if (!state.page) break;
      const saved = state.library.playlists.some(
        (entry) => entry.remotePlaylistId === state.page.remotePlaylistId
      );
      if (
        !saved &&
        (views.isSystemPlaylistId(state.page.remotePlaylistId) || state.page.savable === false)
      ) {
        toast("This playlist can't be saved to your library.", 'info');
        break;
      }
      saveRemotePlaylist(state.page, !saved)
        .then((result) => {
          toast(result.saved ? 'Saved to your library' : 'Removed from your library', 'success');
        })
        .catch((error) => toast(error.message, 'error'));
      break;
    }
    case 'open-artist': {
      // Nested artist links inside playable stats rows stop here instead of
      // bubbling into row playback.
      event.preventDefault();
      event.stopPropagation();
      await openArtist(el.dataset.name, el.dataset.id);
      break;
    }
    case 'open-album': {
      event.preventDefault();
      event.stopPropagation();
      await openAlbum(el.dataset.name, el.dataset.id, el.dataset.artist, el.dataset.trackId);
      break;
    }
    case 'release-card': {
      event.preventDefault();
      event.stopPropagation();
      openAlbum(el.dataset.name, el.dataset.id);
      break;
    }
    case 'release-play': {
      event.preventDefault();
      event.stopPropagation();
      if (el.dataset.busy || el.disabled) break;
      const originalNodes = Array.from(el.childNodes);
      const releaseId = el.dataset.id;
      el.dataset.busy = '1';
      el.disabled = true;
      const spinner = document.createElement('span');
      spinner.className = 'btn-spinner';
      el.replaceChildren(spinner, document.createTextNode(' Loading…'));
      try {
        const data = await fetchReleaseTracks(releaseId);
        player.playQueue(data.tracks, 0, { type: 'album', id: releaseId });
      } catch {
        toast('Could not load this release', 'error');
      } finally {
        el.disabled = false;
        el.replaceChildren(...originalNodes);
        delete el.dataset.busy;
      }
      break;
    }
    case 'release-add': {
      event.preventDefault();
      event.stopPropagation();
      if (el.dataset.busy || el.disabled) break;
      const originalNodes = Array.from(el.childNodes);
      const releaseId = el.dataset.id;
      el.dataset.busy = '1';
      el.disabled = true;
      const spinner = document.createElement('span');
      spinner.className = 'btn-spinner';
      el.replaceChildren(spinner, document.createTextNode(' Loading…'));
      try {
        const data = await fetchReleaseTracks(releaseId);
        const count = data.tracks.length;
        const title =
          String(data.title || '').trim() ||
          String(el.closest('.latest-release')?.dataset.name || '').trim() ||
          'this release';
        const subtitle = `${count} ${count === 1 ? 'song' : 'songs'} · ${title}`;
        addToPlaylistModal(data.tracks[0], { tracks: data.tracks, subtitle });
      } catch {
        toast('Could not load this release', 'error');
      } finally {
        el.disabled = false;
        el.replaceChildren(...originalNodes);
        delete el.dataset.busy;
      }
      break;
    }
    case 'refresh-downloads': {
      if (el.dataset.busy) break;
      const original = el.innerHTML;
      el.dataset.busy = '1';
      el.disabled = true;
      el.innerHTML = '<span class="btn-spinner"></span> Checking files…';
      try {
        await refreshDownloads();
        toast('Downloads updated', 'success');
      } catch {
        toast('Could not check downloads', 'error');
      } finally {
        el.disabled = false;
        el.innerHTML = original;
        delete el.dataset.busy;
      }
      break;
    }
    case 'open-download-folder':
      if (state.settings.downloadDir) window.desktop?.openPath(state.settings.downloadDir);
      break;
    case 'play-download': {
      const entry = state.downloads.find((item) => item.id === el.dataset.id);
      if (entry) playDownloaded(entry);
      break;
    }
    case 'cancel-download':
      await api.post(`/api/downloads/${encodeURIComponent(el.dataset.id)}/cancel`).catch(() => {});
      await refreshDownloads();
      renderView({ preserveScroll: true });
      break;
    case 'delete-download':
      await api.del(`/api/downloads/${encodeURIComponent(el.dataset.id)}`).catch(() => {});
      await refreshDownloads();
      renderView({ preserveScroll: true });
      break;
    case 'delete-playlist-downloads': {
      const playlist = state.library.playlists.find((entry) => entry.id === el.dataset.id);
      if (!playlist) break;
      await deleteDownloadedEntriesFlow(downloadedEntriesForPlaylist(playlist), playlist.name);
      break;
    }
    case 'delete-album-downloads': {
      if (state.route.name !== 'album' || !state.page) break;
      await deleteDownloadedEntriesFlow(downloadedEntriesForAlbum(state.page), state.page.title);
      break;
    }
    case 'settings-open': {
      const page = String(el.dataset.page || '');
      if (!SETTINGS_DETAIL_IDS.has(page)) break;
      settingsReturnFocusPage = page;
      navigate('settings', { page });
      break;
    }
    case 'settings-back': {
      const currentPage = settingsPageId();
      settingsReturnFocusPage = currentPage;
      const previous = state.navStack[state.navIndex - 1];
      const previousIsRoot = previous?.name === 'settings' && !previous?.params?.page;
      if (previousIsRoot && goBack()) {
        updateNav();
        $('#view')?.scrollTo({ top: 0, behavior: 'instant' });
        loadRoute(state.route);
      } else {
        navigate('settings');
      }
      break;
    }
    case 'stats-range': {
      const range = String(el.dataset.range || '');
      if (!['30d', '6m', 'all'].includes(range)) break;
      listeningStatsRange = range;
      renderView({ preserveScroll: true });
      $('#view')
        .querySelector(`[data-action="stats-range"][data-range="${range}"]`)
        ?.focus({ preventScroll: true });
      break;
    }
    case 'stats-menu-toggle': {
      const empty = !(Array.isArray(state.library?.history) && state.library.history.length);
      openMenu(
        `<button type="button" data-menu="stats-clear-history"${
          empty ? ' disabled' : ''
        }>${icon('trash', 16)} Clear listening history</button>`,
        { kind: 'stats' },
        el
      );
      el.setAttribute('aria-expanded', 'true');
      $('#menuRoot .context-menu button:not([disabled])')?.focus({ preventScroll: true });
      break;
    }
    case 'stats-share': {
      try {
        const text = views.listeningStatsSummary(listeningStatsRange, listeningStatsSource);
        let copied = false;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            copied = true;
          }
        } catch {}
        if (!copied && window.desktop?.copyText) {
          try {
            await window.desktop.copyText(text);
            copied = true;
          } catch {}
        }
        if (!copied) throw new Error('Clipboard unavailable');
        toast('Listening summary copied', 'success');
      } catch {
        toast('Could not copy listening summary', 'error');
      }
      break;
    }
    case 'eq-preset': {
      const preset = String(el.dataset.value || '');
      if (!Object.prototype.hasOwnProperty.call(views.EQ_PRESETS, preset)) break;
      await applyEqPreset(preset);
      renderView({ preserveScroll: true });
      break;
    }
    case 'reset-equalizer': {
      clearTimeout(eqPatchTimer);
      eqPatchTimer = null;
      invalidateSettingsPatches(['eq']);
      await patchSettings({
        eq: { enabled: false, preset: 'Flat', preamp: 0, gains: Array(10).fill(0) },
      });
      renderView({ preserveScroll: true });
      break;
    }
    case 'kawarp-speed-preset': {
      const speed = Number(el.dataset.value);
      if (!Number.isFinite(speed)) break;
      cancelRangePatches(['kawarpAnimationSpeed']);
      await patchSettings({ kawarpAnimationSpeed: speed });
      break;
    }
    case 'lyrics-font-preset': {
      const value = String(el.dataset.value || '');
      if (!['small', 'medium', 'large'].includes(value)) break;
      cancelRangePatches(['lyricsFontSizeCustom']);
      await patchSettings({ lyricsFontSize: value, lyricsFontSizeCustom: null });
      break;
    }
    case 'lyrics-spacing-preset': {
      const value = String(el.dataset.value || '');
      if (!['compact', 'normal', 'relaxed'].includes(value)) break;
      cancelRangePatches(['lyricsLineSpacingCustom']);
      await patchSettings({ lyricsLineSpacing: value, lyricsLineSpacingCustom: null });
      break;
    }
    case 'reset-kawarp-settings':
      cancelRangePatches(KAWARP_SETTING_KEYS);
      await patchSettings(settingsGroupDefaults(KAWARP_SETTING_KEYS));
      break;
    case 'reset-lyrics-settings':
      cancelRangePatches(LYRIC_SETTING_KEYS);
      await patchSettings(settingsGroupDefaults(LYRIC_SETTING_KEYS));
      break;
    case 'reset-sleep-defaults':
      cancelRangePatches(SLEEP_DEFAULT_KEYS);
      await patchSettings(settingsGroupDefaults(SLEEP_DEFAULT_KEYS));
      break;
    case 'motion-speed-preset': {
      const value = Number(el.dataset.value);
      if (!Number.isFinite(value)) break;
      cancelRangePatches(MOTION_SETTING_KEYS);
      await patchSettings({ motionSpeed: value });
      break;
    }
    case 'reset-motion-settings':
      cancelRangePatches(MOTION_SETTING_KEYS);
      await patchSettings(settingsGroupDefaults(MOTION_SETTING_KEYS));
      break;
    case 'sidebar-width-preset': {
      const value = String(el.dataset.value || '');
      if (!['slim', 'normal', 'wide'].includes(value)) break;
      cancelRangePatches(['sidebarWidth']);
      await patchSettings({ sidebarWidth: value });
      break;
    }
    case 'reset-interface-settings':
      cancelRangePatches(INTERFACE_SETTING_KEYS);
      await patchSettings(settingsGroupDefaults(INTERFACE_SETTING_KEYS));
      break;
    case 'reset-download-concurrency':
      cancelRangePatches(DOWNLOAD_CONCURRENCY_KEYS);
      await patchSettings(settingsGroupDefaults(DOWNLOAD_CONCURRENCY_KEYS));
      break;
    case 'toggle-setting': {
      const key = el.dataset.key;
      let saved;
      if (key === 'eq.enabled') {
        // A pending band drag must not fire after the enable toggle and flip
        // the preset/gains back to the pre-toggle snapshot.
        clearTimeout(eqPatchTimer);
        eqPatchTimer = null;
        invalidateSettingsPatches(['eq']);
        saved = await patchSettings({ eq: { ...state.settings.eq, enabled: !state.settings.eq.enabled } });
      } else {
        saved = await patchSettings({ [key]: !state.settings[key] });
      }
      if (key === 'useLoginForBrowse' && saved === true) {
        state.home = null;
        state.search.results = null;
        toast(
          state.settings.useLoginForBrowse
            ? 'Browse will use your account when signed in'
            : 'Browse will stay anonymous',
          'success'
        );
      }
      if (key === 'allowAgeRestricted' && saved === true) {
        toast(
          state.settings.allowAgeRestricted
            ? state.account.signedIn
              ? 'Age-restricted playback on — new tracks will use your YouTube session'
              : 'Age-restricted playback on — sign in to YouTube Music to use it'
            : 'Age-restricted playback off — new tracks will stream anonymously',
          'success'
        );
      }
      if (key === 'songsOnly' && saved === true) {
        state.home = null;
        state.search.results = null;
        state.explore.charts = null;
        state.explore.chartsLoading = true;
        state.explore.moods = null;
        state.explore.moodsLoading = true;
        state.explore.mood = null;
        state.explore.moodParams = '';
        toast(
          state.settings.songsOnly ? 'Music videos hidden from Home, Explore and Search' : 'Music videos shown in Home, Explore and Search',
          'success'
        );
      }
      if (key.startsWith('discord')) {
        if (saved === true) syncDiscordPresence({ force: true });
        patchDiscordPreview();
        patchDiscordSettingsCard();
        break;
      }
      // The expanded Appearance/Playback controls patch in place, so a toggle
      // never rebuilds Settings or restarts the live preview mid-interaction.
      if (IN_PLACE_TOGGLE_KEYS.has(key)) {
        patchExpandedSettingsUi();
        break;
      }
      renderView({ preserveScroll: true });
      break;
    }
    case 'accent-mode':
      clearTimeout(accentPatchTimer);
      accentPatchTimer = null;
      invalidateSettingsPatches(['accent', 'customAccent']);
      await patchSettings({ accent: 'dynamic' });
      renderView({ preserveScroll: true });
      break;
    case 'accent-color':
      clearTimeout(accentPatchTimer);
      accentPatchTimer = null;
      invalidateSettingsPatches(['accent', 'customAccent']);
      await patchSettings({ accent: 'custom', customAccent: el.dataset.color });
      renderView({ preserveScroll: true });
      break;
    case 'choose-folder': {
      const folder = await window.desktop?.chooseFolder?.();
      if (folder) {
        await patchSettings({ downloadDir: folder });
        renderView({ preserveScroll: true });
      }
      break;
    }
    case 'clear-image-cache': {
      const ok = await confirmDialog(
        'Clear artwork cache?',
        'Cached covers and thumbnails will be downloaded again when needed. Offline covers are kept.',
        'Clear cache',
        false
      );
      if (!ok) break;
      try {
        const data = await api.del('/api/cache');
        state.cache = {
          image: data.image || null,
          audio: data.audio || state.cache.audio || null,
          covers: data.covers || null,
        };
        renderView({ preserveScroll: true });
        toast('Artwork cache cleared', 'success');
      } catch (error) {
        toast(error.message || 'Could not clear the cache', 'error');
      }
      break;
    }
    case 'clear-audio-cache': {
      const ok = await confirmDialog(
        'Clear song cache?',
        'Cached songs will be downloaded again the next time they play. Downloads and offline covers are kept.',
        'Clear cache',
        false
      );
      if (!ok) break;
      try {
        const data = await api.del('/api/cache/audio');
        state.cache = { ...state.cache, audio: data.audio || null };
        renderView({ preserveScroll: true });
        toast('Song cache cleared', 'success');
      } catch (error) {
        toast(error.message || 'Could not clear the cache', 'error');
      }
      break;
    }
    case 'clear-downloads': {
      await deleteDownloadedEntriesFlow(state.downloads, '');
      break;
    }
    case 'export-data': {
      const exportData = window.desktop?.exportData;
      if (!exportData) {
        toast('Backup export is only available in the desktop app', 'error');
        break;
      }
      try {
        const result = await exportData();
        if (result?.canceled) break;
        if (!result?.success) {
          toast('Could not save the backup', 'error');
          break;
        }
        toast('Backup saved successfully', 'success');
      } catch (error) {
        toast(error.message || 'Could not save the backup', 'error');
      }
      break;
    }
    case 'import-data': {
      const importData = window.desktop?.importData;
      if (!importData) {
        toast('Backup import is only available in the desktop app', 'error');
        break;
      }
      const ok = await confirmDialog(
        'Import backup?',
        'Importing a backup will overwrite your current library and playlists. Are you sure?',
        'Import',
        true
      );
      if (!ok) break;
      // Drop debounced slider edits and let any in-flight settings PATCH land
      // before the import replaces library.json, so a pre-import write cannot
      // queue up behind the dialog and overwrite the restored values.
      cancelRangePatches([...rangeSettingTimers.keys()]);
      clearTimeout(accentPatchTimer);
      accentPatchTimer = null;
      clearTimeout(eqPatchTimer);
      eqPatchTimer = null;
      invalidateSettingsPatches(['accent', 'customAccent', 'eq']);
      await flushSettingsWrites();
      let result = null;
      try {
        result = await importData();
      } catch {
        toast('Failed to import. Invalid file format.', 'error');
        break;
      }
      if (result?.canceled) break;
      if (!result?.success) {
        toast(
          result?.error === 'invalid'
            ? 'Failed to import. Invalid file format.'
            : 'Could not import the backup',
          'error'
        );
        break;
      }
      // The server just replaced the store: forget any discarded queue and
      // ignore late responses from before the import.
      resetSettingsWrites();
      toast('Backup restored. Reloading...', 'success');
      try {
        await loadLibrary();
        // loadLibrary adopts the restored settings and theme, but every live
        // consumer (motion speed, sidebar width, body classes, lyrics,
        // Kawarp, Full Player background) must be re-applied in place.
        emit('settings:changed', { ...state.settings });
        renderAll();
      } catch (error) {
        toast(error.message || 'Backup restored, but the library could not reload', 'error');
      }
      break;
    }
    case 'clear-history': {
      await clearHistoryFlow();
      break;
    }
    case 'open-link':
      if (el.dataset.url) window.desktop?.openExternal(el.dataset.url);
      break;
    case 'show-update':
      openUpdateModal();
      break;
    case 'install-update':
      installUpdate();
      break;
    case 'check-for-updates':
      await checkForUpdatesFlow(el);
      break;
    case 'queue-jump':
      player.jumpToQueueIndex(Number(el.dataset.index));
      renderPanel();
      break;
    case 'queue-remove':
      event.stopPropagation();
      player.removeFromQueue(Number(el.dataset.index));
      renderPanel();
      break;
    case 'queue-remove-safe':
      event.stopPropagation();
      if (el.dataset.id) player.removeTrackFromQueue(el.dataset.id);
      break;
    case 'full-tab':
      setFullPlayerTab(el.dataset.ftab);
      break;
    case 'play-related':
      player.playRelated(state.player.related[Number(el.dataset.index)]);
      break;
    case 'related-play':
      event.stopPropagation();
      player.playRelated(state.player.related[Number(el.dataset.index)]);
      break;
    case 'seek-lyric':
      player.seek(Number(el.dataset.time));
      break;
    case 'toggle-play':
      player.toggle();
      break;
    case 'previous':
      player.previous();
      break;
    case 'next':
      player.next();
      break;
    case 'toggle-shuffle':
      player.toggleShuffle();
      break;
    case 'cycle-repeat':
      player.cycleRepeat();
      break;
    case 'like-current':
      if (state.player.current) toggleLike(state.player.current).catch((error) => toast(error.message, 'error'));
      break;
    case 'download-current':
      if (state.player.current) downloadTrack(state.player.current);
      break;
    case 'add-to-playlist-current':
      if (state.player.current) addToPlaylistModal(state.player.current);
      break;
    case 'full-sleep':
      openSleepTimerModal();
      break;
    case 'full-volume-toggle':
      setFullVolumeOpen(!fullVolumeOpen);
      break;
    case 'toggle-cover-centered':
      toggleFullCoverCentered();
      break;
    case 'close-full':
      player.toggleFullPlayer(false);
      break;
    case 'nav-home':
      navigate('home');
      break;
    case 'nav-explore':
      navigate('explore');
      break;
    case 'nav-downloads':
      navigate('downloads');
      break;
    case 'nav-settings':
      if (state.route.name === 'settings') {
        if (settingsPageId()) {
          settingsReturnFocusPage = '';
          navigate('settings', {}, { push: false, replace: true });
        }
      } else {
        navigate('settings');
      }
      break;
    case 'nav-liked':
      navigate('liked');
      break;
    case 'nav-search':
      navigate('search', { q: '' });
      $('#globalSearch')?.focus();
      break;
    case 'nav-library':
      navigate('library');
      break;
    default:
      break;
  }
}

function bindViewEvents() {
  document.addEventListener('pointerdown', onTrackDragPointerDown);
  document.addEventListener('dragstart', (event) => {
    if (event.target.closest?.('.track-row')) event.preventDefault();
  });
  document.addEventListener(
    'click',
    (event) => {
      if (Date.now() >= suppressTrackClickUntil) return;
      if (!event.target.closest?.('.track-list')) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );
  document.addEventListener('click', (event) => {
    if (fullVolumeOpen && !event.target.closest?.('[data-full-volume]')) setFullVolumeOpen(false);
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (!action) return;
    if (action === 'remove-search-history' || action === 'queue-remove' || action === 'related-play') {
      // These handlers stop propagation themselves.
    }
    handleAction(action, actionEl, event).catch((error) => {
      console.error(error);
      toast(error.message || 'Something went wrong', 'error');
    });
  });

  document.addEventListener('focusout', (event) => {
    const next = event.relatedTarget;
    if (fullVolumeOpen) {
      const wrap = $('#fullPlayer [data-full-volume]');
      if (wrap && wrap.contains(event.target) && !(next && wrap.contains(next))) setFullVolumeOpen(false);
    }
  });

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const link = event.target.closest?.('.artist-link, .album-link');
      if (link && event.target === link) {
        event.preventDefault();
        event.stopPropagation();
        link.click();
        return;
      }
      // The Latest Release card is a role=button div; its inner Play/Add pills
      // keep native keyboard activation and never trigger card navigation.
      const releaseCard = event.target.closest?.('.latest-release[role="button"][data-action]');
      if (releaseCard && event.target === releaseCard) {
        event.preventDefault();
        event.stopPropagation();
        releaseCard.click();
        return;
      }
      // Track rows are role=button divs, so Enter/Space must activate the row
      // in the capture phase before the global Space play/pause shortcut.
      const row = event.target.closest?.('.track-row[data-action="play-track"]');
      if (row && event.target === row) {
        event.preventDefault();
        event.stopPropagation();
        row.click();
        return;
      }
      // Stats rows/cards are role=button divs; inner buttons keep their own
      // native keyboard activation. Capture + stop keeps the global Space
      // play/pause shortcut from firing as well.
      const card = event.target.closest?.('.stats-page [role="button"][data-action]');
      if (!card || event.target !== card) return;
      event.preventDefault();
      event.stopPropagation();
      card.click();
    },
    true
  );

  document.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('[data-action="card"]');
    const row = event.target.closest('[data-action="play-track"]');
    // Queue rows and Related rows share the same markup and track menu. Related
    // keeps its own play action, so match both actions explicitly.
    const listRow = event.target.closest(
      '.queue-list .queue-row[data-action="queue-jump"], .queue-list .queue-row[data-action="play-related"]'
    );
    const local = event.target.closest('[data-action="open-local-playlist"]');
    if (local) {
      const playlist = state.library.playlists.find((entry) => entry.id === local.dataset.id);
      if (playlist) {
        event.preventDefault();
        openCardMenu({ ...playlist, type: 'local' }, local);
      }
      return;
    }
    if (card) {
      event.preventDefault();
      const data = {
        id: card.dataset.id,
        type: card.dataset.type,
        title: card.dataset.title,
        subtitle: card.dataset.subtitle,
        thumb: card.dataset.thumb,
      };
      if (isPlayable(data)) openTrackMenu(trackFromCard(card), card, card.dataset.queue, 0);
      else openCardMenu(data, card);
      return;
    }
    if (row) {
      event.preventDefault();
      openTrackMenu(trackForAction(row), row, row.dataset.context, Number(row.dataset.index));
      return;
    }
    if (listRow) {
      event.preventDefault();
      openTrackMenu(
        trackForAction(listRow),
        listRow,
        listRow.dataset.context || 'queue',
        Number(listRow.dataset.index)
      );
    }
  });

  $('#menuRoot')?.addEventListener('click', (event) => {
    const item = event.target.closest('[data-menu]');
    if (!item) return;
    handleMenuAction(item.dataset.menu, item);
  });

  $('#modalRoot')?.addEventListener('click', async (event) => {
    if (event.target.classList.contains('modal-backdrop')) {
      closeModal(false);
      return;
    }
    const button = event.target.closest('[data-modal]');
    if (!button) return;
    const action = button.dataset.modal;
    if (action === 'cancel') closeModal(false);
    if (action === 'confirm') closeModal(true);
    if (action === 'copy-error') {
      copyText(errorDetailsCopy)
        .then(() => toast('Error details copied', 'success'))
        .catch(() => toast('Could not copy the error details', 'error'));
    }
    if (action === 'new-playlist') {
      const pending = pendingTrackForPlaylist;
      const pendingTracks = pendingPlaylistTracks;
      closeModal(null);
      setTimeout(() => newPlaylistModal(pending, pendingTracks), 80);
    }
    if (action === 'add-to-playlist') {
      const track = pendingTrackForPlaylist;
      const pendingTracks = pendingPlaylistTracks;
      const remoteId = button.dataset.remoteId || '';
      const name = button.dataset.name || 'playlist';
      if (pendingTracks && pendingTracks.length) {
        closeModal(true);
        if (remoteId) {
          const count = pendingTracks.length;
          toast(`Added ${count} song${count === 1 ? '' : 's'} to ${name}`, 'success');
          addTracksToAccountPlaylist(remoteId, pendingTracks, { name }).catch((error) =>
            toast(error.message, 'error')
          );
        } else {
          const playlist = state.library.playlists.find(
            (entry) => entry.id === button.dataset.id
          );
          if (playlist) {
            const missing = pendingTracks.filter(
              (entry) => !playlist.tracks.some((existing) => existing.id === entry.id)
            );
            if (!missing.length) {
              toast(`Already in ${playlist.name}`, 'success');
            } else {
              const count = missing.length;
              toast(
                `Added ${count} song${count === 1 ? '' : 's'} to ${playlist.name}`,
                'success'
              );
              addTracksToPlaylist(playlist.id, pendingTracks).catch((error) =>
                toast(error.message, 'error')
              );
            }
          }
        }
        return;
      }
      const playlist =
        !remoteId && track
          ? state.library.playlists.find((entry) => entry.id === button.dataset.id)
          : null;
      if (track && remoteId) {
        // The server creates a local mirror silently when needed, then pushes
        // the add. Close the picker first so the remote write never delays it.
        closeModal(true);
        toast(`Added to ${name}`, 'success');
        addToAccountPlaylist(remoteId, track, { name }).catch((error) =>
          toast(error.message, 'error')
        );
      } else if (track && playlist) {
        const alreadyAdded = playlist.tracks.some((entry) => entry.id === track.id);
        // Close the picker immediately. addToPlaylist() patches state before its
        // request, so the playlist page and sidebar are already up to date; the
        // remote push only matters if it fails and rolls the patch back.
        closeModal(true);
        if (alreadyAdded) {
          toast(`Already in ${playlist.name}`, 'success');
        } else {
          toast(`Added to ${playlist.name}`, 'success');
          addToPlaylist(playlist.id, track).catch((error) => toast(error.message, 'error'));
        }
      }
    }
    if (action === 'update-github') {
      if (state.updater.version) {
        window.desktop?.openExternal(`${UPDATE_RELEASE_URL}v${encodeURIComponent(state.updater.version)}`);
      }
    }
    if (action === 'update-download') startUpdateDownload();
    if (action === 'update-install') installUpdate();
    if (action === 'sleep-stop') {
      if (sleepTimer.cancelSleepTimer()) toast('Sleep timer cancelled', 'info');
      closeModal(true);
    }
    if (action === 'confirm-playlist-delete') {
      const checkbox = $('#playlistDeleteRemote');
      closeModal({ remote: checkbox ? checkbox.checked : false });
    }
    if (action === 'delete-playlist') {
      const playlist = state.library.playlists.find((entry) => entry.id === button.dataset.id);
      if (!playlist) {
        closeModal(false);
        return;
      }
      deletePlaylistFlow(playlist, { fromEdit: true });
    }
  });

  $('#modalRoot')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    if (form.id === 'sleepTimerForm') {
      $('#sleepStartBtn')?.click();
      return;
    }
    if (form.id === 'newPlaylistForm') {
      const data = new FormData(form);
      const name = String(data.get('name') || '').trim();
      const description = String(data.get('description') || '').trim();
      if (!name) return;
      const requestedMode = String(data.get('syncMode') || 'off');
      const syncMode = requestedMode === 'on' && canSyncPlaylists() ? 'on' : 'off';
      const pending = pendingTrackForPlaylist;
      const pendingTracks = pendingPlaylistTracks;
      pendingTrackForPlaylist = null;
      pendingPlaylistTracks = null;
      const { playlist, done } = createPlaylist(name, description, {
        track: pending,
        tracks: pendingTracks,
        syncMode,
      });
      closeModal(true);
      toast('Playlist created', 'success');
      navigate('local-playlist', { id: playlist.id });
      done
        .then((saved) => {
          if (syncMode === 'on' && saved?.syncMode === 'on') toast('Synced to YouTube Music', 'success');
        })
        .catch((error) => toast(error.message, 'error'));
    }
    if (form.id === 'editPlaylistForm') {
      const id = form.dataset.id;
      const data = new FormData(form);
      try {
        await updatePlaylist(id, {
          name: String(data.get('name') || '').trim(),
          description: String(data.get('description') || '').trim(),
        });
        if (state.page?.id === id) {
          state.page = state.library.playlists.find((entry) => entry.id === id);
        }
        closeModal(true);
        toast('Playlist updated', 'success');
        renderView({ preserveScroll: true });
      } catch (error) {
        toast(error.message, 'error');
      }
    }
  });

  document.addEventListener('change', async (event) => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    if (el.dataset.action === 'playlist-sync-toggle') {
      const field = el.closest('.sync-toggle');
      const hint = $('#newPlaylistSyncHint');
      if (hint) hint.textContent = el.checked ? SYNC_ON_HINT : SYNC_OFF_HINT;
      field?.classList.toggle('is-on', el.checked);
      return;
    }
    if (el.dataset.action === 'charts-country') {
      loadExploreCharts({ country: el.value, force: true });
      return;
    }
    if (el.dataset.action === 'select-setting') {
      const key = el.dataset.key;
      let value = el.value;
      if (el.dataset.number === 'true') value = Number(value);
      const saved = await patchSettings({ [key]: value });
      // Cache limits only move after the server accepted the new limit; a
      // failed save has already rolled state.settings back.
      if (saved === true) {
        if (key === 'imageCacheLimit' && state.cache.image) {
          state.cache.image.limit = value * 1024 * 1024;
        }
        if (key === 'songCacheLimit' && state.cache.audio) {
          state.cache.audio.limit = value * 1024 * 1024;
        }
      }
      if (key.startsWith('discord')) {
        if (saved === true) syncDiscordPresence({ force: true });
        patchDiscordPreview();
        patchDiscordSettingsCard();
      } else if (IN_PLACE_SELECT_KEYS.has(key)) {
        patchExpandedSettingsUi();
      } else {
        renderView({ preserveScroll: true });
      }
      if ((key === 'imageCacheLimit' || key === 'songCacheLimit') && saved === true) refreshCacheStats();
    }
  });

  document.addEventListener('input', (event) => {
    if (event.target.id === 'customAccent') {
      const color = event.target.value;
      // A newer pick supersedes any in-flight save for the old color so a slow
      // failure cannot roll the accent back under the drag.
      invalidateSettingsPatches(['accent', 'customAccent']);
      clearTimeout(accentPatchTimer);
      accentPatchTimer = setTimeout(() => {
        accentPatchTimer = null;
        patchSettings({ accent: 'custom', customAccent: color }).then((saved) => {
          if (saved === false) restoreSettingControl('customAccent');
        });
      }, 180);
      return;
    }
    if (event.target.id === 'fullVolume') {
      fullVolumeDragging = true;
      player.setVolume(Number(event.target.value), false);
      event.target.style.setProperty('--vol', cssPercent(Number(event.target.value) * 100));
      return;
    }
    const el = event.target.closest('[data-action]');
    if (!el) return;
    if (el.dataset.action === 'settings-range') {
      const key = el.dataset.key;
      if (!key) return;
      let value = Number(el.value);
      if (!Number.isFinite(value)) return;
      if (RANGE_INTEGER_KEYS.has(key)) value = Math.round(value);
      state.settings[key] = value;
      // The optimistic value is already newer than anything in flight; bump the
      // key's revision so an older failing PATCH cannot roll it back mid-drag.
      invalidateSettingsPatches([key]);
      updateRangeFill(el, value);
      // patchExpandedSettingsUi() skips a focused slider so it never fights a
      // drag or keyboard adjustment; keep its value label live from here.
      const rangeLabel = $(`#view [data-range-value="${key}"]`);
      if (rangeLabel) rangeLabel.textContent = views.formatSettingValue(key, value);
      syncLiveSettingPreview();
      clearTimeout(rangeSettingTimers.get(key));
      rangeSettingTimers.set(
        key,
        setTimeout(() => {
          rangeSettingTimers.delete(key);
          patchSettings({ [key]: value }).then((saved) => {
            if (saved === false) restoreSettingControl(key);
          });
        }, 180)
      );
      return;
    }
    if (el.dataset.action === 'eq-band') {
      const index = Number(el.dataset.index);
      const gains = [...(state.settings.eq.gains || [])];
      gains[index] = Number(el.value);
      state.settings.eq.gains = gains;
      state.settings.eq.preset = 'Custom';
      const label = $(`#eqValue${index}`);
      if (label) label.textContent = `${Number(el.value) > 0 ? '+' : ''}${el.value} dB`;
      const eqRoot = $('#view');
      if (eqRoot) syncEqPresetUi(eqRoot, state.settings.eq);
      invalidateSettingsPatches(['eq']);
      clearTimeout(eqPatchTimer);
      eqPatchTimer = setTimeout(() => {
        eqPatchTimer = null;
        patchSettings({ eq: { ...state.settings.eq, gains } }).then((saved) => {
          if (saved === false) restoreSettingControl('eq');
        });
      }, 220);
    }
    if (el.dataset.action === 'eq-preamp') {
      const value = Number(el.value);
      state.settings.eq.preamp = value;
      updateRangeFill(el, value);
      const label = $('#eqPreampValue');
      if (label) label.textContent = `${value > 0 ? '+' : ''}${value} dB`;
      invalidateSettingsPatches(['eq']);
      clearTimeout(eqPatchTimer);
      eqPatchTimer = setTimeout(() => {
        eqPatchTimer = null;
        patchSettings({ eq: { ...state.settings.eq, preamp: value } }).then((saved) => {
          if (saved === false) restoreSettingControl('eq');
        });
      }, 220);
    }
    if (el.id === 'fullSeek') {
      seekDragging = true;
      const duration = state.player.duration || 0;
      el.style.setProperty('--seek', cssPercent((Number(el.value) / 1000) * 100));
      if ($('#fullCurrent')) $('#fullCurrent').textContent = fmtTime((Number(el.value) / 1000) * duration);
    }
  });

  document.addEventListener('change', (event) => {
    if (event.target.matches?.('[data-stats-source]')) {
      const source = String(event.target.value || 'all');
      if (!['all', 'on_this_pc', 'offline_downloads', 'cached_streams', 'unknown'].includes(source)) {
        return;
      }
      listeningStatsSource = source;
      renderView({ preserveScroll: true });
      $('#view').querySelector('[data-stats-source]')?.focus({ preventScroll: true });
      return;
    }
    if (event.target.id === 'fullSeek') {
      const duration = state.player.duration || 0;
      player.seek((Number(event.target.value) / 1000) * duration);
      seekDragging = false;
    }
    if (event.target.id === 'fullVolume') {
      fullVolumeDragging = false;
      player.setVolume(Number(event.target.value), true);
    }
  });
}

function bindMediaKeys() {
  if (!window.desktop?.onMediaKey) return;
  window.desktop.onMediaKey((key) => {
    if (key === 'playpause') player.toggle();
    if (key === 'next') player.next();
    if (key === 'previous') player.previous();
    if (key === 'stop') player.pause();
  });
}

function bindEvents() {
  if (window.desktop?.onAccountChanged) {
    window.desktop.onAccountChanged((info) => {
      applyAccountStatus(info);
      afterAccountChange().catch((error) => console.warn('[account]', error));
    });
  }
  if (window.desktop?.onDiscordChanged) {
    window.desktop.onDiscordChanged((info) => {
      applyDiscordStatus(info);
      if (!state.discord.busy) patchDiscordSettingsCard();
    });
  }
  if (window.desktop?.onUpdateEvent) {
    window.desktop.onUpdateEvent((event) => applyUpdateEvent(event));
  }
  on('like:changed', ({ id, liked }) => patchLike(id, liked));
  on('discord:preview', () => patchDiscordPreview());
  on('sleep:changed', () => patchSleepUi());
  on('sleep:countdown', (info) => showPowerCountdown(info));
  on('sleep:countdown-end', () => hidePowerCountdown());
  on('sleep:cancelled', () => hidePowerCountdown());
  on('sleep:done', ({ message, kind }) => {
    hidePowerCountdown();
    if (message) toast(message, kind || 'success');
  });
  on('account:expired', () => {
    renderSidebar();
    afterAccountChange().catch((error) => console.warn('[account]', error));
  });
  on('library:changed', () => {
    renderSidebar();
    patchSavedButtons();
    if (state.route.name === 'local-playlist') {
      state.page = state.library.playlists.find((entry) => entry.id === state.route.params.id) || null;
      renderView({ preserveScroll: true });
    } else if (state.route.name === 'playlist') {
      renderView({ preserveScroll: true });
    } else if (state.route.name === 'library' || state.route.name === 'liked') {
      renderView({ preserveScroll: true });
    }
  });
  on('settings:changed', (patch = {}) => {
    fullBg.syncSettings();
    kawarpPreview.syncPreview();
    applyLyricSettings();
    applyMotionSettings();
    applyInterfaceSettings();
    patchExpandedSettingsUi();
    if (patch && 'lyricsAutoFollow' in patch && lyricAutoFollowEnabled()) {
      // Turning auto-follow back on restores centering right away; the active
      // highlight classes stay untouched when it is off.
      resetLyricFollow();
      lastActiveLyric = -2;
      updateLyricHighlight();
    }
  });
  on('player:update', () => {
    renderPlayerBar();
    patchActiveTrack();
    patchDiscordPreview();
    if (state.player.fullOpen) patchFullPlayerState();
  });
  on('player:track', () => {
    lastActiveLyric = -2;
    resetFullCoverState();
    resetLyricFollow();
    renderPlayerBar();
    renderPanel();
    renderFullPlayer();
    patchActiveTrack();
    patchDiscordPreview();
    patchSettingsTrackLabels();
    kawarpPreview.setTrack(state.player.current);
    player.prefetchUpcoming();
  });
  on('player:time', ({ time, duration, buffered }) => {
    updateProgress(time, duration, buffered);
    updateLyricHighlight();
    patchDiscordPreviewProgress(time, duration);
  });
  on('player:volume', () => {
    renderPlayerBar();
    patchFullVolumeUi();
  });
  on('queue:update', () => {
    if (state.player.panelTab === 'queue') renderPanel();
    if (state.player.fullOpen && fullPlayerTab() === 'queue') {
      renderFullPlayerPanel({ preserveScroll: true });
    }
    if (state.player.fullOpen) patchFullPlayerTabs();
    player.prefetchUpcoming();
  });
  on('lyrics:update', () => {
    resetLyricFollow();
    if (state.player.panelTab === 'lyrics') renderPanel();
    patchFullPlayerLyrics();
    syncNoLyricsCentered();
  });
  on('related:update', () => {
    if (state.player.panelTab === 'related') renderPanel();
    if (state.player.fullOpen && fullPlayerTab() === 'related') {
      renderFullPlayerPanel({ preserveScroll: true });
    }
    if (state.player.fullOpen) patchFullPlayerTabs();
  });
  on('panel:update', () => {
    renderPanel();
    renderPlayerBar();
  });
  on('fullplayer:update', () => renderFullPlayer());
  on('track:meta', (track) => {
    renderPlayerBar();
    patchTrackMeta(track);
  });
  on('downloads:changed', (list) => {
    patchSidebarDownloads();
    patchTrackDownloadIndicators();
    patchPlaylistDownload();
    if (state.route.name !== 'downloads') return;
    if (!updateDownloadRows(list || state.downloads)) renderView({ preserveScroll: true });
  });
  on('toast', (payload) => toast(payload.message, payload.kind, payload));
  window.addEventListener('focus', () => {
    syncOpenPlaylistOnFocus();
    syncHomePicksOnFocus();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    syncOpenPlaylistOnFocus();
    syncHomePicksOnFocus();
  });
  window.addEventListener('resize', () => {
    if (state.player.fullOpen) {
      fitFullPlayerArt();
      updateFullScrollbar();
    }
  });
  window.addEventListener('online', () => {
    if (initialized) renderView({ preserveScroll: true });
  });
  window.addEventListener('offline', () => {
    if (initialized) renderView({ preserveScroll: true });
  });
}

async function init() {
  initArtwork();
  hydrateIcons();
  bindWindowControls();
  bindTopbar();
  bindPlayerBar();
  bindKeyboard();
  bindViewEvents();
  bindLyricFollow();
  bindPanelScrollbar();
  bindMediaKeys();
  bindEvents();

  const splashReady = views.initSplashTexts();

  const getVersion = window.desktop?.getVersion || window.desktop?.version;
  if (getVersion) {
    try {
      state.version = await getVersion();
    } catch {
      // Keep the bundled version.
    }
  }

  const brandVersion = $('#brandVersion');
  if (brandVersion) brandVersion.textContent = `Version ${state.version}`;

  // Updater and Discord snapshots are independent of account/library data, so
  // start those requests alongside the account load. Account status still
  // applies before the library to keep sign-in/out resets in their original
  // order.
  const updaterReady = loadUpdater();
  const discordReady = loadDiscord().catch((error) => {
    console.warn('[discord] Could not load Discord status:', error.message);
  });

  try {
    await loadAccount();
  } catch (error) {
    console.warn('[account] Could not load account status:', error.message);
  }

  try {
    await loadLibrary();
  } catch (error) {
    toast(error.message || 'Could not load your library', 'error');
  }

  await Promise.all([updaterReady, discordReady]);

  // Paint the sidebar from the last account playlist snapshot before the live
  // request starts. The live fetch below refreshes it in the background and
  // fails silently so an offline boot keeps the cached rows.
  if (state.account.signedIn) {
    await loadAccountPlaylistsFromCache();
  }

  state.player.panelOpen = state.settings.lyricsPanel !== false;
  player.initPlayer();
  applyLyricSettings();
  applyMotionSettings();
  applyInterfaceSettings();
  await splashReady;
  renderAll();
  if (state.account.signedIn) {
    refreshAccountPlaylists({ force: true }).catch(() => {});
  }
  await loadRoute(state.route);
  renderSidebar();

  pollDownloads();
  setInterval(pollDownloads, 2500);
  setInterval(updateLyricHighlight, 220);

  initialized = true;
}

window.addEventListener('DOMContentLoaded', () => {
  if (initialized) return;
  init().catch((error) => {
    console.error(error);
    toast(error.message || 'Just Beat failed to initialize', 'error');
  });
});

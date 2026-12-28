'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

// The RPC client is only needed when connecting to the local Discord pipe.
// Loading it on demand keeps its sizable dependency tree out of app startup.
let RpcClient = null;
function rpcClientClass() {
  if (!RpcClient) ({ Client: RpcClient } = require('@xhayper/discord-rpc'));
  return RpcClient;
}

const {
  CLOSE_AUTH_FAILED,
  DiscordAssetResolver,
  DiscordGateway,
} = require('./discord-gateway');

const CLIENT_ID = '1577676529893113897';
const REDIRECT_HOST = '127.0.0.1';
const REDIRECT_PORT = 3000;
const REDIRECT_PATH = '/callback';
const REDIRECT_URI = `http://${REDIRECT_HOST}:${REDIRECT_PORT}${REDIRECT_PATH}`;
// sdk.social_layer_presence already implies activities.write, which is the
// scope the user-settings status endpoint accepts. Requesting presences.write
// or activities.write directly would fail with invalid_scope because Discord
// only grants those private scopes to approved applications.
const SCOPES = ['openid', 'identify', 'sdk.social_layer_presence', 'rpc'];
const AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const REVOKE_URL = 'https://discord.com/api/oauth2/token/revoke';
const PROFILE_URL = 'https://discord.com/api/users/@me';
// The overall account status is a user setting, not just a Gateway session
// status. Patching it here is what makes Do Not Disturb show on the Discord
// desktop client too; the Gateway frame alone only sets this session's status
// and loses to an Online desktop session.
const SETTINGS_URL = 'https://discord.com/api/v9/users/@me/settings';
// The Gateway activity references uploaded Art Assets by their snowflake id,
// not by their key name. `play`/`pause` are the RPC keys; the Gateway needs
// these ids or the client renders an empty `?` slot. The app logo is not
// uploaded, so it is sent as the public HTTPS icon and registered as an
// external asset like album and artist artwork.
const PLAY_ASSET_ID = '1577723978590588938';
const PAUSE_ASSET_ID = '1577723978582335649';
const APP_ICON_URL =
  'https://raw.githubusercontent.com/Nas1-Goreng/JustBeat/main/renderer/assets/icon.png';
const SESSION_FILE = 'discord.bin';
const LOGIN_TIMEOUT_MS = 3 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;
const PRESENCE_MIN_INTERVAL_MS = 5000;
const RPC_RETRY_AFTER_MS = 30 * 1000;
const GATEWAY_RETRY_AFTER_MS = 10 * 1000;
const GATEWAY_MAX_RETRY_AFTER_MS = 2 * 60 * 1000;
const GATEWAY_AUTH_RETRY_LIMIT = 1;
const USER_AGENT = 'JustBeatDesktop/1.0 (+https://github.com/Nas1-Goreng/JustBeat)';
const ACTIVITY_TYPES = new Set([0, 2, 3, 5]);
const PRESENCE_STATUSES = new Set(['online', 'idle', 'dnd', 'streaming']);
const DETAILS_SOURCES = new Set(['song', 'artist', 'album']);
const STATE_SOURCES = new Set(['artist', 'song', 'album']);
const LARGE_TEXT_SOURCES = new Set(['album', 'song', 'artist']);
const LARGE_IMAGE_SOURCES = new Set(['album', 'app']);
const SMALL_IMAGE_SOURCES = new Set(['playpause', 'artist']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

// Discord's media proxy fetches `large_image`/`small_image` itself when the
// value is an https URL. Keep those values short and permanent: YouTube's video
// thumbnails carry a signed query string that expires, and Google's album-art
// hosts encode the size in the path (`=w120-h120-l90-rj`), not the query.
const IMAGE_URL_LIMIT = 512;
const ARTWORK_CACHE_LIMIT = 500;
const YOUTUBE_THUMB_HOST = /^(i\.ytimg\.com|img\.youtube\.com)$/i;
const GOOGLE_IMAGE_HOST = /(^|\.)(googleusercontent\.com|ggpht\.com)$/i;

let manager = null;

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(value, limit = 128) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function safeHttpsUrl(value) {
  const url = String(value || '').trim();
  if (!/^https:\/\//i.test(url) || url.length > 512) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function artworkUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol === 'http:') {
    if (!YOUTUBE_THUMB_HOST.test(parsed.hostname) && !GOOGLE_IMAGE_HOST.test(parsed.hostname)) {
      return '';
    }
    parsed.protocol = 'https:';
  }
  if (parsed.protocol !== 'https:') return '';
  parsed.hash = '';
  // The bare YouTube thumbnail path never expires; the signed query does.
  if (YOUTUBE_THUMB_HOST.test(parsed.hostname)) parsed.search = '';
  const url = parsed.toString();
  return url.length <= IMAGE_URL_LIMIT ? url : '';
}

function normalizeActivityType(value) {
  const type = Number(value);
  return ACTIVITY_TYPES.has(type) ? type : 2; // Listening
}

function normalizeChoice(value, allowed, fallback) {
  const choice = String(value || '').trim().toLowerCase();
  return allowed.has(choice) ? choice : fallback;
}

function normalizePresenceStatus(value) {
  return normalizeChoice(value, PRESENCE_STATUSES, 'online');
}

function scopeSet(scope) {
  return new Set(
    String(scope || '')
      .split(/\s+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
}

// The Social SDK grants presence through sdk.social_layer_presence. The
// communication superset sdk.social_layer includes it as well. Older sessions
// saved before this feature have neither and must reconnect.
function hasPresenceScope(scope) {
  const scopes = scopeSet(scope);
  return scopes.has('sdk.social_layer_presence') || scopes.has('sdk.social_layer');
}

// Android parity: Streaming is a UI label that keeps the account Online. The
// activity type dropdown decides how the card is labelled.
function gatewayStatus(value) {
  const status = normalizePresenceStatus(value);
  if (status === 'idle') return 'idle';
  if (status === 'dnd') return 'dnd';
  return 'online';
}

function trackAlbum(track) {
  const album = track?.album;
  return cleanText(typeof album === 'object' ? album?.name : album, 128);
}

function activitySourceValue(source, { title, artist, album }) {
  if (source === 'artist') return artist;
  if (source === 'album') return album;
  return title;
}

// Discord requires at least two characters for an activity line. Keep a
// sensible fallback so a very short or missing source never blanks the card.
function activityLine(value, fallback) {
  const text = cleanText(value, 128);
  if (text.length >= 2) return text;
  const alt = cleanText(fallback, 128);
  return alt.length >= 2 ? alt : 'Just Beat';
}

function oauthError(data, status) {
  const description = cleanText(
    data?.error_description || data?.message || data?.error || '',
    240
  );
  if (/invalid_grant/i.test(description)) {
    return 'Discord rejected the sign-in. Please try again.';
  }
  return description
    ? `Discord sign-in failed: ${description}`
    : `Discord rejected the sign-in (HTTP ${status}).`;
}

function profileFromUser(user) {
  const id = String(user?.id || '').trim();
  const username = cleanText(user?.username || '', 80);
  if (!id || !username) throw new Error('Discord did not return an account profile');
  const avatar = String(user?.avatar || '').trim();
  let avatarUrl = '';
  if (avatar) {
    avatarUrl = `https://cdn.discordapp.com/avatars/${id}/${avatar}.png?size=128`;
  } else {
    let index = 0;
    try {
      index = Number(BigInt(id) >> 22n) % 6;
    } catch {
      index = 0;
    }
    avatarUrl = `https://cdn.discordapp.com/embed/avatars/${index}.png`;
  }
  const globalName = cleanText(user?.global_name || '', 80);
  return {
    id,
    username,
    globalName,
    displayName: globalName || username,
    avatarUrl,
  };
}

function normalizeSession(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Discord session is missing');
  const profile = payload.profile || {};
  const session = {
    accessToken: String(payload.accessToken || '').trim(),
    refreshToken: String(payload.refreshToken || '').trim(),
    tokenType: cleanText(payload.tokenType || 'Bearer', 32),
    scope: cleanText(payload.scope || SCOPES.join(' '), 200),
    expiresAt: Number(payload.expiresAt) || 0,
    savedAt: Number(payload.savedAt) || 0,
    profile: {
      id: String(profile.id || '').trim(),
      username: cleanText(profile.username || '', 80),
      globalName: cleanText(profile.globalName || '', 80),
      avatarUrl: safeHttpsUrl(profile.avatarUrl),
    },
  };
  if (!session.accessToken) throw new Error('Discord access token is missing');
  if (!session.refreshToken) throw new Error('Discord refresh token is missing');
  if (!session.profile.id || !session.profile.username) {
    throw new Error('Discord account profile is missing');
  }
  if (!session.savedAt) session.savedAt = Date.now();
  return session;
}

// The local RPC card and the Gateway presence run side by side. RPC keeps the
// activity pipe working when the Gateway is unavailable, while the Gateway is
// what applies the real Online/Idle/Do Not Disturb status to the account.
//
// External artwork is sent in the `large_image`/`small_image` slots themselves:
// Discord's media proxy fetches an https URL found there and returns an `mp:`
// value. `large_url`/`small_url` are click-through links, not the image, so an
// image URL placed there renders nothing and the card falls back to the app
// icon. The app logo uses the public HTTPS icon because no `app_logo` asset is
// uploaded; the Gateway registers it as an external image. Play/pause stay as
// the RPC asset keys here and are mapped to their uploaded asset ids only for
// the Gateway payload, which does not resolve bare keys. Buttons are limited
// to one labelled link.
function buildActivity(payload, settings = {}) {
  const track = payload?.track;
  const title = cleanText(track?.title, 128);
  if (!title) return null;
  const playing = payload.playing === true;
  const artist = cleanText(track.artist, 128) || 'Unknown artist';
  const album = trackAlbum(track);
  const duration = Math.max(0, Number(track.duration) || 0);
  const position = Math.max(
    0,
    Math.min(Number(payload.position) || 0, duration > 0 ? duration : Number.MAX_SAFE_INTEGER)
  );

  const detailsSource = normalizeChoice(
    settings.discordDetailsSource,
    DETAILS_SOURCES,
    'song'
  );
  const stateSource = normalizeChoice(settings.discordStateSource, STATE_SOURCES, 'artist');
  const largeTextSource = normalizeChoice(
    settings.discordLargeTextSource,
    LARGE_TEXT_SOURCES,
    'album'
  );
  const values = { title, artist, album };
  const details = activityLine(activitySourceValue(detailsSource, values), title);
  const stateText = activityLine(activitySourceValue(stateSource, values), artist);
  const largeText = activityLine(activitySourceValue(largeTextSource, values), album || title);

  const activity = {
    name: 'Just Beat',
    type: normalizeActivityType(settings.discordActivityType),
    details,
    instance: false,
  };
  // Keep the card from repeating the same text when two sources resolve to the
  // same value. The Settings preview applies the same rule.
  if (stateText !== details) activity.state = stateText;

  const largeImage = normalizeChoice(
    settings.discordLargeImage,
    LARGE_IMAGE_SOURCES,
    'album'
  );
  const thumb = artworkUrl(track.thumb);
  if (largeImage === 'app') {
    activity.largeImageKey = APP_ICON_URL;
  } else if (thumb) {
    activity.largeImageKey = thumb;
  } else {
    // A track without album art still gets a useful card rather than a blank
    // large image slot.
    activity.largeImageKey = APP_ICON_URL;
  }
  if (largeText && largeText !== details && largeText !== activity.state) {
    activity.largeImageText = largeText;
  }

  const smallImage = normalizeChoice(
    settings.discordSmallImage,
    SMALL_IMAGE_SOURCES,
    'playpause'
  );
  const artistThumb = artworkUrl(track.artistThumb);
  // Paused playback keeps the pause badge, matching the Android client, even
  // when artist artwork is the chosen small image.
  if (smallImage === 'artist' && playing && artistThumb) {
    activity.smallImageKey = artistThumb;
    activity.smallImageText = artist;
  } else {
    activity.smallImageKey = playing ? 'play' : 'pause';
    activity.smallImageText = playing ? 'Playing' : 'Paused';
  }

  if (playing && duration > 0) {
    const start = Date.now() - position * 1000;
    activity.startTimestamp = Math.round(start);
    activity.endTimestamp = Math.round(start + duration * 1000);
  }
  if (VIDEO_ID.test(String(track.id || ''))) {
    activity.buttons = [
      {
        label: 'Listen on YouTube Music',
        url: `https://music.youtube.com/watch?v=${track.id}`,
      },
    ];
  }
  return activity;
}

// The Gateway activity shape differs from RPC: application_id is explicit,
// timestamps are milliseconds, assets use snake_case slots and buttons are a
// label array plus metadata.button_urls. URL artwork has already been turned
// into an `mp:` external asset by the time this runs, while play/pause use the
// uploaded Art Asset ids.
function buildGatewayActivity(activity, { largeImage, smallImage } = {}) {
  if (!activity) return null;
  const presence = {
    name: 'Just Beat',
    type: activity.type,
    application_id: CLIENT_ID,
  };
  if (activity.details) presence.details = activity.details;
  if (activity.state) presence.state = activity.state;
  if (activity.startTimestamp || activity.endTimestamp) {
    presence.timestamps = {};
    if (activity.startTimestamp) presence.timestamps.start = Math.round(activity.startTimestamp);
    if (activity.endTimestamp) presence.timestamps.end = Math.round(activity.endTimestamp);
  }
  const assets = {};
  if (largeImage) assets.large_image = largeImage;
  if (activity.largeImageText) assets.large_text = activity.largeImageText;
  if (smallImage) assets.small_image = smallImage;
  if (activity.smallImageText) assets.small_text = activity.smallImageText;
  if (Object.keys(assets).length) presence.assets = assets;
  if (Array.isArray(activity.buttons) && activity.buttons.length) {
    presence.buttons = activity.buttons.map((button) => button.label);
    presence.metadata = { button_urls: activity.buttons.map((button) => button.url) };
  }
  return presence;
}

function buildGatewayPresence(activity, status) {
  return {
    activities: activity ? [activity] : [],
    afk: false,
    since: null,
    status: gatewayStatus(status),
  };
}

class DiscordManager {
  constructor({
    dir,
    safeStorage = null,
    platform = process.platform,
    openExternal = async () => {},
    getSettings = () => ({}),
    onChange = () => {},
    logger = console,
  } = {}) {
    if (!dir) throw new Error('DiscordManager requires a directory');
    this.dir = dir;
    this.file = path.join(dir, SESSION_FILE);
    this.safeStorage = safeStorage;
    this.platform = platform;
    this.openExternal = openExternal;
    this.getSettings = getSettings;
    this.onChange = onChange;
    this.logger = logger;

    this.session = null;
    this.loginState = null;
    this.loginPromise = null;
    this.refreshPromise = null;

    // Bumped whenever the Discord connection is torn down (logout, disabled
    // presence, shutdown). A handshake that resolves afterwards must close its
    // socket instead of publishing a client for a session that is already gone.
    this.connectionEpoch = 0;

    this.rpc = null;
    this.rpcConnectPromise = null;
    this.rpcUnavailableUntil = 0;

    this.gateway = null;
    this.gatewayConnectPromise = null;
    this.gatewayToken = '';
    this.gatewayUnavailableUntil = 0;
    this.gatewayRetryCount = 0;
    this.gatewayAuthRetries = 0;
    this.gatewayRetryTimer = null;
    this.gatewayError = '';
    this.gatewayNeedsReconnect = false;
    this.assets = new DiscordAssetResolver({ applicationId: CLIENT_ID, logger });

    // The account status is stored in Discord's user settings so it syncs to
    // every client. Remember the last applied value so progress ticks do not
    // PATCH the settings endpoint every five seconds.
    this.lastAccountStatus = '';
    this.accountStatusError = '';
    this.accountStatusUnsupported = false;
    this.accountStatusRetryAt = 0;

    this.pendingPresence = null;
    this.pendingForce = false;
    this.pendingTimer = null;
    this.flushing = false;
    this.lastPresenceKey = '';
    this.lastRequestedPresence = null;
    this.lastSentAt = 0;
    this.presenceGeneration = 0;

    // Video id -> last valid album-art URL. Repeat playback can hand over a
    // track object without a thumbnail (a card-built queue entry, an older
    // history row), and a track that already showed its cover should not fall
    // back to the app logo.
    this.artworkCache = new Map();
    this.lastArtworkLog = '';

    this.loadSession();
    if (this.session) {
      this.refreshIfNeeded().catch((error) => {
        this.logger.warn?.('[discord] Could not refresh the saved session:', error.message);
      });
    }
  }

  encryptionStatus() {
    if (!this.safeStorage || typeof this.safeStorage.isEncryptionAvailable !== 'function') {
      return {
        available: false,
        reason: 'Encrypted session storage is unavailable on this system.',
      };
    }
    if (
      this.platform === 'linux' &&
      typeof this.safeStorage.getSelectedStorageBackend === 'function' &&
      this.safeStorage.getSelectedStorageBackend() === 'basic_text'
    ) {
      return {
        available: false,
        reason:
          'The Linux keyring is using the plain-text backend, so the Discord session cannot be stored safely.',
      };
    }
    if (!this.safeStorage.isEncryptionAvailable()) {
      return { available: false, reason: 'Encrypted session storage is unavailable on this system.' };
    }
    return { available: true, reason: '' };
  }

  // The renderer only ever sees this projection. Tokens and raw OAuth data stay
  // in this process and in the encrypted discord.bin file.
  getStatus() {
    const settings = this.getSettings() || {};
    const supported = Boolean(this.session && hasPresenceScope(this.session.scope));
    return {
      loggedIn: Boolean(this.session),
      profile: this.session ? { ...this.session.profile } : null,
      enabled: Boolean(this.session && settings.discordRpcEnabled === true),
      encryption: this.encryptionStatus(),
      gateway: {
        supported,
        ready: Boolean(this.gateway?.isReady()),
        status: gatewayStatus(settings.discordPresenceStatus),
        error: this.gatewayError,
        statusError: this.accountStatusError,
        statusUnsupported: this.accountStatusUnsupported,
        needsReconnect: Boolean(
          this.session && (!supported || this.gatewayNeedsReconnect)
        ),
      },
    };
  }

  hasPresenceScope(scope = this.session?.scope) {
    return hasPresenceScope(scope);
  }

  notifyChange() {
    try {
      this.onChange(this.getStatus());
    } catch {
      // A closed window must not make a session change fail.
    }
  }

  loadSession() {
    let raw;
    try {
      raw = fs.readFileSync(this.file);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn?.('[discord] Could not read discord.bin:', error.message);
      }
      return null;
    }
    const status = this.encryptionStatus();
    if (!status.available) {
      this.logger.warn?.(`[discord] ${status.reason}`);
      return null;
    }
    try {
      const json = this.safeStorage.decryptString(raw);
      this.session = normalizeSession(JSON.parse(json));
      return this.session;
    } catch (error) {
      this.logger.warn?.('[discord] Discarding unreadable Discord session:', error.message);
      this.deleteSessionFile();
      this.session = null;
      return null;
    }
  }

  saveSession(session) {
    const status = this.encryptionStatus();
    if (!status.available) throw new Error(status.reason);
    const encrypted = this.safeStorage.encryptString(JSON.stringify(session));
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, encrypted, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // The temp file was already removed.
      }
      throw new Error(`Could not save the Discord session: ${error.message}`);
    }
    this.session = session;
  }

  deleteSessionFile() {
    for (const file of [this.file, `${this.file}.tmp`]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // A locked file is retried on the next logout or start.
      }
    }
  }

  async fetchJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...options,
        headers: {
          'user-agent': USER_AGENT,
          ...(options.headers || {}),
        },
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(oauthError(data, response.status));
        error.status = response.status;
        error.code = data?.error || '';
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeout = new Error('Discord did not respond in time. Please try again.');
        timeout.status = 0;
        throw timeout;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // The Gateway presence only sets the status of this session. Discord's own
  // clients aggregate presence, so an Online desktop client keeps showing
  // Online even when the Gateway frame says `dnd`. The user settings endpoint
  // stores the overall account status, which is what syncs Do Not Disturb and
  // Idle to every client. The umbrella Social SDK scope already implies
  // activities.write, so no extra OAuth scope is requested.
  async patchAccountStatus(token, status, timeoutMs = REQUEST_TIMEOUT_MS) {
    return this.fetchJson(
      SETTINGS_URL,
      {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status }),
      },
      timeoutMs
    );
  }

  async syncAccountStatus(status, { force = false } = {}) {
    if (!this.session || !this.hasPresenceScope()) return false;
    if (this.accountStatusUnsupported) return false;
    const desired = gatewayStatus(status);
    if (!force && desired === this.lastAccountStatus) return true;
    if (!force && Date.now() < this.accountStatusRetryAt) return false;
    await this.refreshIfNeeded();
    const session = this.session;
    if (!session?.accessToken) return false;
    try {
      await this.patchAccountStatus(session.accessToken, desired);
      // Logout can land while the request is in flight; never claim a status
      // for a session the user already disconnected.
      if (this.session !== session) return false;
      this.lastAccountStatus = desired;
      this.accountStatusError = '';
      this.accountStatusRetryAt = 0;
      this.notifyChange();
      return true;
    } catch (error) {
      if (this.session !== session) return false;
      const detail = cleanText(error.message || 'Discord rejected the account status', 240);
      if (error.status === 401 || error.status === 403) {
        // The token lacks the status permission. Keep the Gateway card working
        // and stop retrying until the next connect.
        this.accountStatusUnsupported = true;
        this.accountStatusError = detail;
      } else {
        // A network hiccup should not retry on every five-second progress tick.
        this.accountStatusRetryAt = Date.now() + 60 * 1000;
        this.accountStatusError = detail;
      }
      this.logger.warn?.('[discord] Could not update the account status:', detail);
      this.notifyChange();
      return false;
    }
  }

  // Leaving Rich Presence on should not strand the account in Do Not Disturb.
  // The caller may fire this without awaiting so logout and the settings toggle
  // stay instant.
  async resetAccountStatus() {
    const token = this.session?.accessToken || '';
    if (!token || this.accountStatusUnsupported) return false;
    if (!this.lastAccountStatus || this.lastAccountStatus === 'online') return false;
    this.lastAccountStatus = '';
    try {
      await this.patchAccountStatus(token, 'online');
      this.accountStatusError = '';
      this.accountStatusRetryAt = 0;
      this.notifyChange();
      return true;
    } catch (error) {
      this.accountStatusError = cleanText(
        error.message || 'Discord rejected the account status',
        240
      );
      this.logger.warn?.('[discord] Could not reset the account status:', error.message);
      this.notifyChange();
      return false;
    }
  }

  async exchangeCode(code, verifier) {
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
    const data = await this.fetchJson(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!data?.access_token || !data?.refresh_token) {
      throw new Error('Discord did not return a usable session. Please try again.');
    }
    return data;
  }

  async fetchProfile(accessToken) {
    const data = await this.fetchJson(PROFILE_URL, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return profileFromUser(data);
  }

  async completeLogin(code, verifier) {
    const token = await this.exchangeCode(code, verifier);
    const profile = await this.fetchProfile(token.access_token);
    const savedAt = Date.now();
    const session = normalizeSession({
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      tokenType: token.token_type || 'Bearer',
      scope: token.scope || SCOPES.join(' '),
      expiresAt: savedAt + (Number(token.expires_in) || 0) * 1000,
      savedAt,
      profile,
    });
    this.saveSession(session);
    this.lastAccountStatus = '';
    this.accountStatusError = '';
    this.accountStatusUnsupported = false;
    this.accountStatusRetryAt = 0;
    if (this.getSettings()?.discordRpcEnabled === true) {
      this.connectRpc().catch((error) => {
        this.logger.warn?.('[discord] Could not connect to Discord RPC:', error.message);
      });
    }
    return { ok: true, status: this.getStatus() };
  }

  async refreshIfNeeded(force = false) {
    if (!this.session) return null;
    if (
      !force &&
      this.session.expiresAt &&
      this.session.expiresAt > Date.now() + 60 * 1000
    ) {
      return this.session;
    }
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshSession().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  async refreshSession() {
    const session = this.session;
    if (!session) return null;
    if (!session.refreshToken) {
      this.session = null;
      this.lastAccountStatus = '';
      this.accountStatusError = '';
      this.deleteSessionFile();
      this.notifyChange();
      return null;
    }
    try {
      const body = new URLSearchParams({
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
      });
      const data = await this.fetchJson(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      // Logout can land while the refresh request is in flight. Never save a
      // token for a session the user already disconnected.
      if (this.session !== session) return null;
      if (!data?.access_token) throw new Error('Discord did not return a refreshed token');
      session.accessToken = data.access_token;
      session.refreshToken = data.refresh_token || session.refreshToken;
      session.tokenType = data.token_type || session.tokenType;
      session.scope = data.scope || session.scope;
      session.expiresAt = Date.now() + (Number(data.expires_in) || 0) * 1000;
      session.savedAt = Date.now();
      this.saveSession(session);
      this.notifyChange();
      return session;
    } catch (error) {
      if (this.session !== session) return null;
      const authFailure =
        error.status === 400 ||
        error.status === 401 ||
        /invalid_grant|expired/i.test(String(error.code || error.message));
      if (authFailure) {
        this.logger.warn?.('[discord] Saved session expired:', error.message);
        this.session = null;
        this.lastAccountStatus = '';
        this.accountStatusError = '';
        this.deleteSessionFile();
        this.destroyGateway().catch(() => {});
        this.notifyChange();
        return null;
      }
      // A network problem is temporary. Keep the session so presence can still
      // run and the next launch or status call retries the refresh.
      this.logger.warn?.('[discord] Could not refresh the session:', error.message);
      return session;
    }
  }

  loginPage(title, message, tone = 'ok') {
    const accent = tone === 'error' ? '#ff8f9c' : '#f2c46d';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0a0d; color:#f7f1f4;
    font-family:"Segoe UI Variable","Segoe UI",system-ui,sans-serif; }
  main { width:min(420px,calc(100vw - 48px)); padding:34px 30px; border:1px solid rgba(255,255,255,.1);
    border-radius:26px; background:#141116; box-shadow:0 24px 80px rgba(0,0,0,.45); }
  .mark { width:52px; height:52px; border-radius:16px; display:grid; place-items:center;
    background:linear-gradient(135deg,rgba(242,196,109,.3),rgba(242,196,109,.08)); color:${accent};
    font-size:25px; font-weight:800; margin-bottom:20px; }
  h1 { margin:0 0 10px; font-size:21px; letter-spacing:-.02em; }
  p { margin:0; color:#a89fa5; font-size:13.5px; line-height:1.65; }
  small { display:block; margin-top:22px; color:#746b72; font-size:11.5px; }
</style></head>
<body><main><div class="mark">JB</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(
      message
    )}</p><small>You can close this tab and return to Just Beat.</small></main></body></html>`;
  }

  respond(res, status, title, message, tone = 'ok') {
    try {
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(this.loginPage(title, message, tone));
    } catch {
      // The browser may have closed the tab before the response was written.
    }
  }

  finishLogin(state, result) {
    if (!state || state.settled || state !== this.loginState) return;
    state.settled = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    try {
      state.server?.close();
      state.server?.closeAllConnections?.();
    } catch {
      // The callback server may already be gone.
    }
    this.loginState = null;
    this.loginPromise = null;
    state.resolve(result);
    this.notifyChange();
  }

  cancelLogin() {
    if (this.loginState) {
      this.finishLogin(this.loginState, { ok: false, cancelled: true });
    }
  }

  async handleCallback(req, res, state) {
    if (req.method !== 'GET') {
      this.respond(res, 405, 'Method not allowed', 'Discord sign-in only accepts a GET callback.', 'error');
      return;
    }
    let url;
    try {
      url = new URL(req.url, REDIRECT_URI);
    } catch {
      this.respond(res, 400, 'Invalid callback', 'Discord returned an unreadable sign-in response.', 'error');
      return;
    }
    if (url.pathname !== REDIRECT_PATH) {
      this.respond(res, 404, 'Not found', 'This local callback only handles Discord sign-in.', 'error');
      return;
    }
    if (state.settled) {
      this.respond(res, 410, 'Sign-in already finished', 'This sign-in request is no longer active.', 'error');
      return;
    }
    const error = url.searchParams.get('error');
    if (error) {
      this.respond(
        res,
        400,
        'Discord sign-in cancelled',
        error === 'access_denied'
          ? 'Just Beat was not allowed to connect to your Discord account.'
          : 'Discord did not complete the sign-in. Please try again from Settings.',
        'error'
      );
      this.finishLogin(state, {
        ok: false,
        cancelled: error === 'access_denied',
        error: 'Discord sign-in was cancelled.',
      });
      return;
    }
    if (url.searchParams.get('state') !== state.expectedState) {
      this.respond(
        res,
        400,
        'Sign-in could not be verified',
        'The Discord response did not match this request. Please try again.',
        'error'
      );
      this.finishLogin(state, {
        ok: false,
        error: 'The Discord sign-in response did not match. Please try again.',
      });
      return;
    }
    const code = String(url.searchParams.get('code') || '').trim();
    if (!code) {
      this.respond(
        res,
        400,
        'Missing sign-in code',
        'Discord did not return a sign-in code. Please try again.',
        'error'
      );
      this.finishLogin(state, { ok: false, error: 'Discord did not return a sign-in code.' });
      return;
    }
    if (state.exchanging) {
      this.respond(res, 409, 'Sign-in already in progress', 'Please wait for the first request to finish.', 'error');
      return;
    }
    state.exchanging = true;
    try {
      const result = await this.completeLogin(code, state.codeVerifier);
      this.respond(
        res,
        200,
        'Discord connected',
        'Just Beat is now linked to your Discord account. Rich Presence can be enabled in Settings.',
        'ok'
      );
      this.finishLogin(state, result);
    } catch (error) {
      this.respond(
        res,
        400,
        'Discord sign-in failed',
        error.message || 'Discord rejected the sign-in. Please try again.',
        'error'
      );
      this.finishLogin(state, {
        ok: false,
        error: error.message || 'Discord sign-in failed. Please try again.',
      });
    }
  }

  async startLogin() {
    if (this.loginPromise) return this.loginPromise;
    const encryption = this.encryptionStatus();
    if (!encryption.available) {
      return { ok: false, error: encryption.reason };
    }

    const codeVerifier = base64url(crypto.randomBytes(64));
    const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
    const expectedState = base64url(crypto.randomBytes(24));
    const authorizeUrl =
      `${AUTHORIZE_URL}?client_id=${encodeURIComponent(CLIENT_ID)}` +
      `&response_type=code&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&scope=${encodeURIComponent(SCOPES.join(' '))}` +
      `&state=${encodeURIComponent(expectedState)}` +
      `&code_challenge=${encodeURIComponent(codeChallenge)}` +
      '&code_challenge_method=S256';

    const state = {
      server: null,
      timer: null,
      resolve: null,
      codeVerifier,
      expectedState,
      settled: false,
      exchanging: false,
    };
    const loginPromise = new Promise((resolve) => {
      state.resolve = resolve;
    });
    this.loginPromise = loginPromise;
    this.loginState = state;

    const server = http.createServer((req, res) => {
      this.handleCallback(req, res, state).catch((error) => {
        this.logger.warn?.('[discord] Callback failed:', error.message);
        this.respond(
          res,
          500,
          'Sign-in failed',
          'Just Beat could not finish the Discord sign-in. Please try again.',
          'error'
        );
        this.finishLogin(state, {
          ok: false,
          error: 'Could not finish the Discord sign-in. Please try again.',
        });
      });
    });
    state.server = server;

    const listenError = await new Promise((resolve) => {
      const onError = (error) => resolve(error);
      server.once('error', onError);
      server.listen(REDIRECT_PORT, REDIRECT_HOST, () => {
        server.removeListener('error', onError);
        resolve(null);
      });
    });
    if (listenError) {
      this.finishLogin(state, {
        ok: false,
        error:
          listenError.code === 'EADDRINUSE'
            ? 'Port 3000 is already in use. Close the app using it and try again.'
            : `Could not start the Discord sign-in listener: ${listenError.message}`,
      });
      return loginPromise;
    }
    server.on('error', (error) => {
      this.logger.warn?.('[discord] Sign-in server error:', error.message);
    });
    state.timer = setTimeout(() => {
      this.finishLogin(state, {
        ok: false,
        error: 'Discord sign-in timed out. Please try again from Settings.',
      });
    }, LOGIN_TIMEOUT_MS);

    try {
      await this.openExternal(authorizeUrl);
    } catch (error) {
      this.finishLogin(state, {
        ok: false,
        error: `Could not open Discord in your browser: ${error.message}`,
      });
    }
    return loginPromise;
  }

  async logout() {
    // Invalidate any Gateway or RPC handshake that is still in flight before
    // the session and its token disappear below.
    this.connectionEpoch += 1;
    this.gatewayConnectPromise = null;
    this.rpcConnectPromise = null;
    this.cancelLogin();
    const token = this.session?.accessToken || '';
    const restoreStatus = Boolean(
      token && this.lastAccountStatus && this.lastAccountStatus !== 'online'
    );
    // Logging out should not leave Discord stuck in Do Not Disturb. Send the
    // reset before revoking the token, but never hold logout for the full
    // request timeout when Discord is unreachable.
    if (restoreStatus) {
      try {
        await this.patchAccountStatus(token, 'online', 4000);
      } catch (error) {
        this.logger.warn?.('[discord] Could not reset the account status:', error.message);
      }
    }
    this.session = null;
    this.deleteSessionFile();
    this.lastAccountStatus = '';
    this.accountStatusError = '';
    this.accountStatusUnsupported = false;
    this.accountStatusRetryAt = 0;
    this.presenceGeneration += 1;
    this.pendingPresence = null;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.lastPresenceKey = '';
    this.lastRequestedPresence = null;
    this.lastSentAt = 0;
    this.gatewayError = '';
    this.gatewayNeedsReconnect = false;
    await this.clearPresence();
    await this.destroyGateway();
    await this.destroyRpc();
    if (token) {
      const body = new URLSearchParams({ client_id: CLIENT_ID, token });
      this.fetchJson(REVOKE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      }).catch(() => {
        // Revocation is best-effort; the encrypted local copy is already gone.
      });
    }
    this.notifyChange();
    return { ok: true, status: this.getStatus() };
  }

  async connectRpc() {
    if (this.rpc?.isConnected && this.rpc.user) return this.rpc;
    if (this.rpcConnectPromise) return this.rpcConnectPromise;
    if (Date.now() < this.rpcUnavailableUntil) {
      throw new Error('Discord is not running');
    }
    const epoch = this.connectionEpoch;
    const promise = (async () => {
      const Client = rpcClientClass();
      const client = new Client({ clientId: CLIENT_ID });
      client.on('disconnected', () => {
        if (this.rpc === client) this.rpc = null;
      });
      const discard = async () => {
        try {
          await client.destroy();
        } catch {
          // The transport may already be closed.
        }
      };
      const superseded = () => {
        const error = new Error('Discord connection was cancelled');
        error.code = 'SUPERSEDED';
        return error;
      };
      try {
        await client.connect();
        if (epoch !== this.connectionEpoch) {
          await discard();
          throw superseded();
        }
        // A local RPC connection is already authenticated for SET_ACTIVITY by
        // the running Discord client. The OAuth token is used best-effort only,
        // so a rejected token must not take the presence pipe down with it.
        const accessToken = this.session?.accessToken;
        if (accessToken && scopeSet(this.session?.scope).has('rpc')) {
          try {
            await client.login({ scopes: ['rpc'], accessToken });
          } catch (error) {
            this.logger.warn?.('[discord] RPC token authentication failed:', error.message);
          }
        }
        if (epoch !== this.connectionEpoch) {
          await discard();
          throw superseded();
        }
        this.rpc = client;
        this.rpcUnavailableUntil = 0;
        return client;
      } catch (error) {
        await discard();
        throw error;
      }
    })().finally(() => {
      if (this.rpcConnectPromise === promise) this.rpcConnectPromise = null;
    });
    this.rpcConnectPromise = promise;
    return promise;
  }

  async destroyRpc() {
    const rpc = this.rpc;
    this.rpc = null;
    if (!rpc) return;
    try {
      await rpc.destroy();
    } catch {
      // The Discord client may have closed the pipe already.
    }
  }

  // clearPresence removes the local RPC card and invalidates any queued update.
  // The Gateway session is stopped separately so a pause can keep the account
  // status while the activity itself is hidden.
  async clearPresence() {
    this.presenceGeneration += 1;
    this.pendingPresence = null;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    const rpc = this.rpc;
    this.lastPresenceKey = '';
    this.lastSentAt = 0;
    if (!rpc?.isConnected || !rpc.user) return;
    try {
      await rpc.user.clearActivity(process.pid);
    } catch {
      // A closed Discord client will be reconnected on the next update.
    }
  }

  async clearRpcActivity() {
    const rpc = this.rpc;
    if (!rpc?.isConnected || !rpc.user) return;
    await rpc.user.clearActivity(process.pid);
  }

  async sendRpcActivity(activity) {
    const rpc = await this.connectRpc();
    if (!rpc?.user) throw new Error('Discord RPC is not authenticated');
    await rpc.user.setActivity(activity, process.pid);
  }

  queuePresence(presence, force = false) {
    const key = presence.key;
    if (!force && key === this.lastPresenceKey && !this.pendingPresence) {
      return { pushed: false, reason: 'unchanged' };
    }
    this.pendingPresence = { ...presence };
    if (force) this.pendingForce = true;
    // Play, pause, seek and track changes are user-visible immediately. Drop a
    // scheduled timeupdate and send now; the renderer still throttles progress.
    if (force && this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.flushing || this.pendingTimer) return { queued: true };
    const wait = force
      ? 0
      : Math.max(0, PRESENCE_MIN_INTERVAL_MS - (Date.now() - this.lastSentAt));
    if (wait === 0) {
      void this.flushPresence();
      return { queued: true };
    }
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      void this.flushPresence();
    }, wait);
    return { queued: true };
  }

  async flushPresence() {
    if (this.flushing) return;
    const pending = this.pendingPresence;
    if (!pending) return;
    this.pendingPresence = null;
    this.pendingForce = false;
    this.flushing = true;
    const generation = this.presenceGeneration;
    let gatewayOk = true;
    try {
      if (pending.rpcActivity) {
        try {
          await this.sendRpcActivity(pending.rpcActivity);
        } catch (error) {
          if (generation === this.presenceGeneration) {
            this.rpcUnavailableUntil = Date.now() + RPC_RETRY_AFTER_MS;
            this.logger.warn?.('[discord] Could not update Rich Presence:', error.message);
            this.destroyRpc().catch(() => {});
          }
        }
      } else {
        try {
          await this.clearRpcActivity();
        } catch {
          // The card is already hidden or the pipe is closed.
        }
      }
      if (generation !== this.presenceGeneration) return;
      if (pending.gateway) {
        // Apply the overall account status first so Do Not Disturb shows on the
        // user's other Discord clients even if the Gateway handshake fails.
        await this.syncAccountStatus(pending.status);
        if (generation !== this.presenceGeneration) return;
        try {
          await this.sendGatewayPresence(pending);
        } catch (error) {
          gatewayOk = false;
          if (generation === this.presenceGeneration) this.noteGatewayFailure(error);
        }
      }
      if (generation === this.presenceGeneration) {
        // The Gateway is the transport that applies the account status. Once it
        // accepted the frame, do not resend it every progress tick just because
        // the local RPC pipe is unavailable; the next play/pause retries RPC.
        if (gatewayOk) this.lastPresenceKey = pending.key;
        this.lastSentAt = Date.now();
      }
    } finally {
      this.flushing = false;
      if (this.pendingPresence && !this.pendingTimer) {
        const wait = this.pendingForce
          ? 0
          : Math.max(0, PRESENCE_MIN_INTERVAL_MS - (Date.now() - this.lastSentAt));
        this.pendingTimer = setTimeout(() => {
          this.pendingTimer = null;
          void this.flushPresence();
        }, wait);
      }
    }
  }

  async resolveGatewayActivity(activity) {
    const token = this.session?.accessToken || '';
    let largeImage = String(activity?.largeImageKey || '');
    // RPC accepts the `app_logo` key, but the asset is not uploaded. Use the
    // public icon and register it as an external image instead.
    if (largeImage === 'app_logo') largeImage = APP_ICON_URL;
    if (/^https:\/\//i.test(largeImage)) {
      largeImage = await this.assets.resolve(token, largeImage);
    }
    let smallImage = String(activity?.smallImageKey || '');
    // Uploaded assets are addressed by snowflake id on the Gateway.
    if (smallImage === 'play') smallImage = PLAY_ASSET_ID;
    else if (smallImage === 'pause') smallImage = PAUSE_ASSET_ID;
    else if (smallImage === 'app_logo') smallImage = APP_ICON_URL;
    if (/^https:\/\//i.test(smallImage)) {
      smallImage = await this.assets.resolve(token, smallImage);
    }
    // A failed external upload drops that image instead of falling back to a
    // bare key, which the Gateway cannot resolve and renders as `?`.
    return buildGatewayActivity(activity, { largeImage, smallImage });
  }

  async sendGatewayPresence(pending) {
    if (!this.session) throw new Error('Discord is not signed in');
    if (!this.hasPresenceScope()) {
      throw new Error('Log out and connect Discord again to grant status access.');
    }
    await this.refreshIfNeeded();
    if (!this.session) throw new Error('Discord is not signed in');
    const gateway = await this.connectGateway();
    const activity = pending.rpcActivity
      ? await this.resolveGatewayActivity(pending.rpcActivity)
      : null;
    const payload = buildGatewayPresence(activity, pending.status);
    if (!gateway.sendPresence(payload)) {
      throw new Error('Discord status connection is not ready');
    }
  }

  async connectGateway() {
    if (!this.session) throw new Error('Discord is not signed in');
    if (!this.hasPresenceScope()) {
      throw new Error('Log out and connect Discord again to grant status access.');
    }
    if (this.getSettings()?.discordRpcEnabled !== true) {
      throw new Error('Discord Rich Presence is disabled');
    }
    await this.refreshIfNeeded();
    const token = this.session?.accessToken || '';
    if (!token) throw new Error('Discord is not signed in');
    if (this.gateway?.isReady() && this.gatewayToken === token) return this.gateway;
    if (this.gatewayConnectPromise) return this.gatewayConnectPromise;
    if (Date.now() < this.gatewayUnavailableUntil) {
      throw new Error(this.gatewayError || 'Discord status connection is unavailable');
    }

    const promise = (async () => {
      await this.destroyGateway({ clearAssets: false });
      const epoch = this.connectionEpoch;
      const client = new DiscordGateway({ applicationId: CLIENT_ID, logger: this.logger });
      client.onReady = () => {
        if (this.gateway !== client) return;
        this.gatewayError = '';
        this.gatewayUnavailableUntil = 0;
        this.gatewayRetryCount = 0;
        this.gatewayAuthRetries = 0;
        this.gatewayNeedsReconnect = false;
        // Re-apply the overall status after a reconnect; another client may
        // have changed it while this connection was down. A previous 403 may
        // also have been caused by a stale token, so allow one more attempt.
        this.lastAccountStatus = '';
        this.accountStatusError = '';
        this.accountStatusUnsupported = false;
        this.accountStatusRetryAt = 0;
        this.notifyChange();
      };
      client.onError = (error) => {
        this.logger.warn?.('[discord] Status connection error:', error.message);
      };
      client.onClose = (info) => this.handleGatewayClose(client, info);
      try {
        await client.connect(token);
        // Logout, disabling presence or a new login can land while the Discord
        // handshake is still open. Never publish a client for a session that
        // was already replaced; close it and let the caller retry.
        if (epoch !== this.connectionEpoch || this.session?.accessToken !== token) {
          throw Object.assign(new Error('Discord status connection was cancelled'), {
            code: 'SUPERSEDED',
          });
        }
        if (!client.isReady()) {
          throw new Error('Discord status connection closed during the handshake');
        }
      } catch (error) {
        // The client is not published until READY, so a handshake close only
        // rejects this promise and never reaches handleGatewayClose. That keeps
        // one 4004 from starting two refreshes or two reconnect timers.
        try {
          client.close(1000, 'connect failed');
        } catch {
          // The transport may already be closed.
        }
        if (error.code === 'SUPERSEDED' || epoch !== this.connectionEpoch) throw error;
        this.lastPresenceKey = '';
        this.gatewayError =
          error.code === CLOSE_AUTH_FAILED
            ? 'Discord rejected the status session. Log out and connect again.'
            : 'Discord status connection is unavailable. Retrying\u2026';
        if (error.code === CLOSE_AUTH_FAILED) {
          this.handleGatewayAuthFailure();
        } else if (!this.gatewayRetryTimer) {
          this.gatewayRetryCount += 1;
          const delay = Math.min(
            GATEWAY_RETRY_AFTER_MS * 2 ** (this.gatewayRetryCount - 1),
            GATEWAY_MAX_RETRY_AFTER_MS
          );
          this.gatewayUnavailableUntil = Date.now() + delay;
          this.scheduleGatewayReconnect(delay);
          this.notifyChange();
        }
        throw error;
      }
      this.gateway = client;
      this.gatewayToken = token;
      this.gatewayError = '';
      this.gatewayUnavailableUntil = 0;
      this.gatewayRetryCount = 0;
      this.gatewayAuthRetries = 0;
      this.gatewayNeedsReconnect = false;
      this.notifyChange();
      return client;
    })().finally(() => {
      if (this.gatewayConnectPromise === promise) this.gatewayConnectPromise = null;
    });
    this.gatewayConnectPromise = promise;
    return promise;
  }

  handleGatewayClose(client, info) {
    if (this.gateway !== client) return;
    this.gateway = null;
    this.gatewayToken = '';
    this.lastPresenceKey = '';
    this.gatewayUnavailableUntil = 0;
    if (info.byClient) {
      this.notifyChange();
      return;
    }
    const suffix = info.reason ? `: ${info.reason}` : '';
    this.logger.warn?.(`[discord] Status connection closed (${info.code}${suffix}).`);
    if (info.code === CLOSE_AUTH_FAILED) {
      this.handleGatewayAuthFailure();
      return;
    }
    if (info.fatal) {
      this.gatewayNeedsReconnect = true;
      this.gatewayError = 'Discord rejected the status connection. Log out and connect again.';
      this.notifyChange();
      return;
    }
    this.gatewayError = 'Discord status connection lost. Reconnecting\u2026';
    this.gatewayRetryCount += 1;
    const delay = Math.min(
      GATEWAY_RETRY_AFTER_MS * 2 ** (this.gatewayRetryCount - 1),
      GATEWAY_MAX_RETRY_AFTER_MS
    );
    this.gatewayUnavailableUntil = Date.now() + delay;
    this.scheduleGatewayReconnect(delay);
    this.notifyChange();
  }

  handleGatewayAuthFailure() {
    if (!this.session) {
      this.notifyChange();
      return;
    }
    if (this.gatewayAuthRetries < GATEWAY_AUTH_RETRY_LIMIT) {
      this.gatewayAuthRetries += 1;
      this.gatewayError = 'Discord rejected the status session. Reconnecting\u2026';
      this.gatewayUnavailableUntil = 0;
      this.refreshIfNeeded(true)
        .then((session) => {
          if (!session || !this.session) {
            this.notifyChange();
            return;
          }
          this.gatewayError = '';
          this.gatewayNeedsReconnect = false;
          this.scheduleGatewayReconnect(1000);
          this.notifyChange();
        })
        .catch((error) => {
          this.gatewayError = 'Discord rejected the status session. Log out and connect again.';
          this.gatewayNeedsReconnect = true;
          this.notifyChange();
          this.logger.warn?.('[discord] Status re-authentication failed:', error.message);
        });
      return;
    }
    this.gatewayNeedsReconnect = true;
    this.gatewayError = 'Discord rejected the status session. Log out and connect again.';
    this.gatewayUnavailableUntil = Date.now() + 5 * 60 * 1000;
    this.notifyChange();
  }

  noteGatewayFailure(error) {
    if (error?.code === 'SUPERSEDED') return;
    if (this.gatewayRetryTimer) return;
    if (this.gatewayNeedsReconnect || this.gatewayAuthRetries > 0) return;
    this.lastPresenceKey = '';
    this.gatewayError = 'Discord status connection is unavailable. Retrying\u2026';
    this.gatewayRetryCount += 1;
    const delay = Math.min(
      GATEWAY_RETRY_AFTER_MS * 2 ** (this.gatewayRetryCount - 1),
      GATEWAY_MAX_RETRY_AFTER_MS
    );
    this.gatewayUnavailableUntil = Date.now() + delay;
    this.scheduleGatewayReconnect(delay);
    this.logger.warn?.('[discord] Could not update the Discord status:', error.message);
    this.notifyChange();
  }

  scheduleGatewayReconnect(delay) {
    if (this.gatewayRetryTimer) {
      clearTimeout(this.gatewayRetryTimer);
      this.gatewayRetryTimer = null;
    }
    if (!this.session || !this.hasPresenceScope()) return;
    if (this.getSettings()?.discordRpcEnabled !== true) return;
    if (!this.lastRequestedPresence) return;
    this.gatewayRetryTimer = setTimeout(() => {
      this.gatewayRetryTimer = null;
      if (!this.session || !this.hasPresenceScope()) return;
      if (this.getSettings()?.discordRpcEnabled !== true) return;
      if (this.lastRequestedPresence) this.queuePresence(this.lastRequestedPresence, true);
    }, Math.max(1000, delay));
    this.gatewayRetryTimer.unref?.();
  }

  async destroyGateway({ clearAssets = true } = {}) {
    this.connectionEpoch += 1;
    if (this.gatewayRetryTimer) {
      clearTimeout(this.gatewayRetryTimer);
      this.gatewayRetryTimer = null;
    }
    const gateway = this.gateway;
    this.gateway = null;
    this.gatewayToken = '';
    this.gatewayUnavailableUntil = 0;
    if (clearAssets) this.assets.clear();
    if (!gateway) return;
    try {
      gateway.close(1000, 'client disconnect');
    } catch {
      // The socket may already be closed.
    }
  }

  rememberArtwork(id, url) {
    if (!VIDEO_ID.test(id) || !url) return;
    this.artworkCache.delete(id);
    this.artworkCache.set(id, url);
    while (this.artworkCache.size > ARTWORK_CACHE_LIMIT) {
      const oldest = this.artworkCache.keys().next().value;
      if (oldest === undefined) break;
      this.artworkCache.delete(oldest);
    }
  }

  resolveArtwork(track) {
    if (!track || typeof track !== 'object') return track;
    const id = String(track.id || '');
    const incoming = artworkUrl(track.thumb);
    if (incoming) this.rememberArtwork(id, incoming);
    const thumb = incoming || (VIDEO_ID.test(id) ? this.artworkCache.get(id) || '' : '');
    if (thumb === track.thumb) return track;
    return { ...track, thumb };
  }

  logArtwork(activity) {
    const value = String(activity?.largeImageKey || '');
    if (!value || value === this.lastArtworkLog) return;
    this.lastArtworkLog = value;
    const label = /^https:\/\//i.test(value) ? 'Large image URL' : 'Large image asset';
    this.logger.info?.(`[discord] ${label}: ${value}`);
  }

  updatePresence(payload = {}) {
    if (!this.session) {
      this.clearPresence().catch(() => {});
      this.destroyGateway().catch(() => {});
      return { pushed: false, reason: 'signed-out' };
    }
    this.refreshIfNeeded().catch(() => {});
    const settings = this.getSettings() || {};
    if (settings.discordRpcEnabled !== true) {
      this.clearPresence().catch(() => {});
      this.destroyRpc().catch(() => {});
      this.resetAccountStatus().catch(() => {});
      this.destroyGateway().catch(() => {});
      return { pushed: false, reason: 'disabled' };
    }

    const presenceStatus = normalizePresenceStatus(settings.discordPresenceStatus);
    const playing = payload.playing === true;
    const hideActivity = !playing && settings.discordShowPaused === false;
    const activity = hideActivity
      ? null
      : buildActivity({ ...payload, track: this.resolveArtwork(payload?.track) }, settings);
    if (activity) this.logArtwork(activity);

    // The account status is independent of the activity card: a paused or
    // empty player still applies Online/Idle/Do Not Disturb. The local RPC card
    // and the Gateway presence run side by side, and the card is simply omitted
    // when "Show when paused" hides it or there is no track yet.
    const presence = {
      status: presenceStatus,
      playing,
      rpcActivity: activity,
      gateway: this.hasPresenceScope(),
    };
    presence.key = JSON.stringify({ status: presenceStatus, playing, activity });
    this.lastRequestedPresence = presence;
    return this.queuePresence(presence, payload.force === true);
  }

  shutdown() {
    this.cancelLogin();
    this.pendingPresence = null;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.gatewayRetryTimer) {
      clearTimeout(this.gatewayRetryTimer);
      this.gatewayRetryTimer = null;
    }
    try {
      this.gateway?.close(1000, 'shutdown');
    } catch {
      // The process is exiting; the socket will close with it.
    }
    this.gateway = null;
    this.gatewayToken = '';
    const rpc = this.rpc;
    this.rpc = null;
    if (!rpc) return;
    try {
      if (rpc.isConnected && rpc.user) {
        rpc.user.clearActivity(process.pid).catch(() => {});
      }
      rpc.destroy().catch(() => {});
    } catch {
      // The process is exiting; the pipe will close with it.
    }
  }
}

function init(options) {
  manager = new DiscordManager(options);
  return manager;
}

function requireManager() {
  if (!manager) throw new Error('Discord is not ready');
  return manager;
}

module.exports = {
  CLIENT_ID,
  REDIRECT_URI,
  DiscordManager,
  buildActivity,
  init,
  getStatus: () => requireManager().getStatus(),
  startLogin: () => requireManager().startLogin(),
  logout: () => requireManager().logout(),
  updatePresence: (payload) => requireManager().updatePresence(payload),
  shutdown: () => manager?.shutdown(),
};

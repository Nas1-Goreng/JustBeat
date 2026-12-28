'use strict';

// Discord's Social SDK presence transport. This is a user-session Gateway
// connection: it only sends PRESENCE_UPDATE frames and never reads messages,
// joins guilds, or opens voice connections. The local RPC pipe stays the
// fallback for the activity card; this connection lets the status choice
// (Online/Idle/Do Not Disturb) reach the real Discord account.

// `ws` is only needed once a Gateway socket is opened, so load it in the
// constructor instead of on module require.
const GATEWAY_URL = 'wss://gateway.discord.gg/?v=9&encoding=json';
const API_BASE = 'https://discord.com/api/v10';
const HELLO_TIMEOUT_MS = 20 * 1000;
const READY_TIMEOUT_MS = 20 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const CLOSE_AUTH_FAILED = 4004;
const CLOSE_ZOMBIE = 4009;
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const ASSET_CACHE_LIMIT = 500;
const USER_AGENT = 'JustBeatDesktop/1.0 (+https://github.com/Nas1-Goreng/JustBeat)';

// These are the flags the Android client sends. USER_PRESENCE is the private
// bit that allows a user-session PRESENCE_UPDATE; the rest match Discord's
// Social SDK client so the connection is accepted as a normal social client.
const INTENTS =
  (1 << 12) | (1 << 18) | (1 << 19) | (1 << 22) | (1 << 23) | (1 << 27) | (1 << 28) | (1 << 29);
const CAPABILITIES = (1 << 4) | (1 << 5) | (1 << 12) | (1 << 16);
const PROPERTIES = {
  os: 'Android',
  browser: 'Just Beat',
  device: 'Android',
  browser_user_agent: 'JustBeat Desktop',
  browser_version: '1.0',
  client_version: '1.0',
  client_build_number: 1,
  native_build_number: 1,
  release_channel: 'unknown',
};

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};

function cleanText(value, limit = 256) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function gatewayError(message, code = 0) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

function isFatalCloseCode(code) {
  return FATAL_CLOSE_CODES.has(code);
}

class DiscordGateway {
  constructor({ applicationId, logger = console, WebSocketImpl = null, url = GATEWAY_URL } = {}) {
    if (!applicationId) throw new Error('DiscordGateway requires an application id');
    this.applicationId = String(applicationId);
    this.logger = logger;
    this.WebSocketImpl = WebSocketImpl || require('ws');
    this.url = url;

    this.ws = null;
    this.token = '';
    this.ready = false;
    this.user = null;
    this.seq = null;
    this.helloReceived = false;
    this.latency = -1;

    this.connectPromise = null;
    this.resolveConnect = null;
    this.rejectConnect = null;
    this.helloTimer = null;
    this.readyTimer = null;

    this.heartbeatTimer = null;
    this.heartbeatFirstTimer = null;
    this.heartbeatInterval = 0;
    this.heartbeatAck = true;
    this.lastHeartbeatAt = 0;

    this.closedByClient = false;
    this.onReady = null;
    this.onClose = null;
    this.onError = null;
  }

  isReady() {
    return Boolean(
      this.ready &&
        this.ws &&
        this.ws.readyState === (this.WebSocketImpl.OPEN ?? 1) &&
        this.token
    );
  }

  connect(accessToken) {
    const token = String(accessToken || '').trim();
    if (!token) return Promise.reject(gatewayError('Discord access token is missing'));
    if (this.isReady() && this.token === token) {
      return Promise.resolve({ user: this.user });
    }
    if (this.connectPromise) return this.connectPromise;

    this.close(1000, 'reconnect');
    this.token = token;
    this.ready = false;
    this.user = null;
    this.seq = null;
    this.helloReceived = false;
    this.closedByClient = false;

    const promise = new Promise((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
    this.connectPromise = promise;

    let socket;
    try {
      socket = new this.WebSocketImpl(this.url, {
        handshakeTimeout: HELLO_TIMEOUT_MS,
        followRedirects: true,
      });
    } catch (error) {
      this.connectPromise = null;
      return Promise.reject(gatewayError(`Could not reach Discord: ${error.message}`));
    }
    this.ws = socket;
    this.helloTimer = setTimeout(() => {
      this.failConnect('Discord did not answer the status connection in time.');
      this.close(CLOSE_ZOMBIE, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    const stale = () => this.ws !== socket;
    socket.on('message', (data) => {
      if (stale()) return;
      this.handleMessage(data);
    });
    socket.on('close', (code, reason) => {
      if (stale()) return;
      this.handleClose(Number(code) || 1000, String(reason || ''));
    });
    socket.on('error', (error) => {
      if (stale()) return;
      this.handleSocketError(error);
    });
    socket.on('unexpected-response', (_request, response) => {
      if (stale()) return;
      this.failConnect(`Discord rejected the status connection (HTTP ${response?.statusCode || 0}).`);
      try {
        response?.resume?.();
      } catch {
        // The response may already be closed.
      }
      this.close(4000, 'unexpected response');
    });

    return promise;
  }

  sendPresence(presence) {
    if (!this.isReady()) return false;
    return this.send({ op: OP.PRESENCE_UPDATE, d: presence });
  }

  close(code = 1000, reason = 'client disconnect') {
    this.closedByClient = true;
    this.ready = false;
    this.user = null;
    this.token = '';
    this.stopHeartbeat();
    this.clearConnectTimers();
    this.failConnect('Discord status connection closed.');
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    try {
      if (socket.readyState === 0) {
        socket.terminate?.();
      } else {
        socket.close(code, String(reason || '').slice(0, 120));
        const timer = setTimeout(() => {
          try {
            socket.terminate?.();
          } catch {
            // The socket already closed.
          }
        }, 2000);
        timer.unref?.();
      }
    } catch {
      // The socket may have closed between the check and the call.
    }
  }

  // Server-requested reconnects (op 7 / op 9) close the socket but still have to
  // reach the owner, so this does not take the silent client-close path.
  serverClose(code, reason) {
    const socket = this.ws;
    const wasReady = this.ready;
    this.ready = false;
    this.user = null;
    this.token = '';
    this.stopHeartbeat();
    this.clearConnectTimers();
    this.failConnect(`Discord status connection closed (${code}).`, code);
    this.ws = null;
    if (socket) {
      try {
        if (socket.readyState === 0) {
          socket.terminate?.();
        } else {
          socket.close(code, String(reason || '').slice(0, 120));
          const timer = setTimeout(() => {
            try {
              socket.terminate?.();
            } catch {
              // The socket already closed.
            }
          }, 2000);
          timer.unref?.();
        }
      } catch {
        // The socket may already be closed.
      }
    }
    try {
      this.onClose?.({
        code,
        reason: cleanText(reason, 120),
        wasReady,
        byClient: false,
        fatal: isFatalCloseCode(code),
      });
    } catch {
      // A callback must not break the transport.
    }
  }

  send(frame) {
    const socket = this.ws;
    if (!socket || socket.readyState !== (this.WebSocketImpl.OPEN ?? 1)) return false;
    try {
      socket.send(JSON.stringify(frame), (error) => {
        if (error) this.handleSocketError(error);
      });
      return true;
    } catch (error) {
      this.handleSocketError(error);
      return false;
    }
  }

  handleMessage(raw) {
    let frame;
    try {
      frame = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (Number.isInteger(frame.s) && frame.s > 0) this.seq = frame.s;

    switch (frame.op) {
      case OP.HELLO: {
        if (this.helloReceived) return;
        this.helloReceived = true;
        this.clearConnectTimers();
        const interval = Math.max(5000, Number(frame.d?.heartbeat_interval) || 41250);
        this.startHeartbeat(interval);
        this.sendIdentify();
        this.readyTimer = setTimeout(() => {
          this.failConnect('Discord did not finish the status handshake in time.');
          this.close(CLOSE_ZOMBIE, 'ready timeout');
        }, READY_TIMEOUT_MS);
        this.readyTimer.unref?.();
        break;
      }
      case OP.HEARTBEAT_ACK:
        this.heartbeatAck = true;
        this.latency = Math.max(0, Date.now() - this.lastHeartbeatAt);
        break;
      case OP.HEARTBEAT:
        this.sendHeartbeat(true);
        break;
      case OP.RECONNECT:
        this.serverClose(4000, 'server reconnect');
        break;
      case OP.INVALID_SESSION:
        this.serverClose(4000, 'invalid session');
        break;
      case OP.DISPATCH:
        if (frame.t === 'READY') this.handleReady(frame.d);
        else if (frame.t === 'RESUMED' && !this.ready) {
          this.ready = true;
          this.resolveReady();
        }
        break;
      default:
        break;
    }
  }

  handleReady(data) {
    this.ready = true;
    this.user = data?.user || null;
    this.resolveReady();
    try {
      this.onReady?.({ user: this.user });
    } catch {
      // A UI callback must not break the transport.
    }
  }

  resolveReady() {
    this.clearConnectTimers();
    const resolve = this.resolveConnect;
    this.resolveConnect = null;
    this.rejectConnect = null;
    this.connectPromise = null;
    resolve?.({ user: this.user });
  }

  failConnect(message, code = 0) {
    const reject = this.rejectConnect;
    this.rejectConnect = null;
    this.resolveConnect = null;
    this.connectPromise = null;
    reject?.(gatewayError(message, code));
  }

  sendIdentify() {
    this.send({
      op: OP.IDENTIFY,
      d: {
        capabilities: CAPABILITIES,
        intents: INTENTS,
        token: `Bearer ${this.token}`,
        properties: PROPERTIES,
      },
    });
  }

  startHeartbeat(interval) {
    this.stopHeartbeat();
    this.heartbeatInterval = interval;
    const firstDelay = Math.floor(Math.random() * interval);
    this.heartbeatFirstTimer = setTimeout(() => {
      this.heartbeatFirstTimer = null;
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), interval);
      this.heartbeatTimer.unref?.();
    }, firstDelay);
    this.heartbeatFirstTimer.unref?.();
  }

  sendHeartbeat(force = false) {
    if (!this.ws) return;
    if (!force && !this.heartbeatAck) {
      this.close(CLOSE_ZOMBIE, 'heartbeat ack missed');
      return;
    }
    this.heartbeatAck = false;
    this.lastHeartbeatAt = Date.now();
    this.send({ op: OP.HEARTBEAT, d: this.seq || null });
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatFirstTimer) {
      clearTimeout(this.heartbeatFirstTimer);
      this.heartbeatFirstTimer = null;
    }
    this.heartbeatAck = true;
  }

  clearConnectTimers() {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  handleSocketError(error) {
    const message = cleanText(error?.message || 'Discord status connection error', 240);
    try {
      this.onError?.(gatewayError(message));
    } catch {
      // A callback must not break the transport.
    }
    this.failConnect(message);
  }

  handleClose(code, reason) {
    const wasReady = this.ready;
    const byClient = this.closedByClient;
    this.ready = false;
    this.user = null;
    this.ws = null;
    this.clearConnectTimers();
    this.stopHeartbeat();
    this.failConnect(`Discord status connection closed (${code}).`, code);
    this.closedByClient = false;
    this.token = '';
    try {
      this.onClose?.({
        code,
        reason: cleanText(reason, 120),
        wasReady,
        byClient,
        fatal: isFatalCloseCode(code),
      });
    } catch {
      // A callback must not break the transport.
    }
  }
}

// Gateway presence only accepts application assets, Discord CDN paths, or
// external assets registered through the Social SDK endpoint. Raw https URLs
// that work on the local RPC card render as nothing here, so they are
// registered first and sent as `mp:<path>`.
class DiscordAssetResolver {
  constructor({
    applicationId,
    logger = console,
    fetchImpl = globalThis.fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    if (!applicationId) throw new Error('DiscordAssetResolver requires an application id');
    this.applicationId = String(applicationId);
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
    this.inflight = new Map();
  }

  async resolve(accessToken, image) {
    const value = String(image || '').trim();
    if (!value) return '';
    if (/^[0-9]{17,19}$/.test(value)) return value;
    if (/^(mp:|youtube:|spotify:|twitch:)/i.test(value)) return value;
    if (/^external\//i.test(value)) return `mp:${value}`;
    const discordCdn =
      /^(?:https?:\/\/)?(?:cdn\.discordapp\.com|media\.discordapp\.net)\//i.exec(value);
    if (discordCdn) return `mp:${value.slice(discordCdn[0].length)}`;
    if (!/^https?:\/\//i.test(value)) return value;

    const cached = this.cache.get(value);
    if (cached) return `mp:${cached}`;
    if (this.inflight.has(value)) return this.inflight.get(value);

    const promise = this.register(accessToken, value)
      .then((assetPath) => {
        if (!assetPath) return '';
        this.cache.delete(value);
        this.cache.set(value, assetPath);
        while (this.cache.size > ASSET_CACHE_LIMIT) {
          const oldest = this.cache.keys().next().value;
          if (oldest === undefined) break;
          this.cache.delete(oldest);
        }
        return `mp:${assetPath}`;
      })
      .catch((error) => {
        this.logger.warn?.('[discord] Could not register external artwork:', error.message);
        return '';
      })
      .finally(() => {
        this.inflight.delete(value);
      });
    this.inflight.set(value, promise);
    return promise;
  }

  async register(accessToken, url) {
    if (typeof this.fetchImpl !== 'function') return '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        `${API_BASE}/applications/${encodeURIComponent(this.applicationId)}/external-assets`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
            'user-agent': USER_AGENT,
          },
          body: JSON.stringify({ urls: [url] }),
          signal: controller.signal,
        }
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = cleanText(data?.message || data?.error || '', 160);
        const error = gatewayError(
          `Discord rejected external artwork (HTTP ${response.status}${detail ? `: ${detail}` : ''})`,
          response.status
        );
        error.status = response.status;
        throw error;
      }
      if (!Array.isArray(data) || !data.length) return '';
      return String(data[0]?.external_asset_path || '').trim();
    } catch (error) {
      if (error.name === 'AbortError') {
        throw gatewayError('Discord did not answer the artwork request in time.');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  clear() {
    this.cache.clear();
    this.inflight.clear();
  }
}

module.exports = {
  CAPABILITIES,
  CLOSE_AUTH_FAILED,
  DiscordAssetResolver,
  DiscordGateway,
  FATAL_CLOSE_CODES,
  GATEWAY_URL,
  INTENTS,
  isFatalCloseCode,
};

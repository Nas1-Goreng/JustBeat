'use strict';

const fs = require('fs');
const path = require('path');

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function isVideoId(value) {
  return VIDEO_ID.test(String(value || ''));
}

function playableTracks(list) {
  return Array.isArray(list) ? list.filter((entry) => isVideoId(entry?.id)) : [];
}

function normalizeRemotePlaylistId(value) {
  const id = String(value || '').trim();
  return id.startsWith('VL') ? id.slice(2) : id;
}

const SYNC_MODES = new Set(['off', 'on', 'remote']);

// Existing libraries predate syncMode. Infer it from the old remote flags so
// Phase 3 owned playlists keep pushing and saved playlists stay read-only.
function normalizeSyncMode(value, { remotePlaylistId = '', remoteOwned = false } = {}) {
  const mode = String(value || '').toLowerCase();
  if (SYNC_MODES.has(mode)) return mode;
  if (remotePlaylistId) return remoteOwned ? 'on' : 'remote';
  return 'off';
}

function syncedTrackIds(list) {
  const ids = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const id = String(entry?.id || entry || '');
    if (isVideoId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const DEFAULT_SETTINGS = {
  accent: 'dynamic',
  customAccent: '#f2c46d',
  quality: 'high',
  downloadDir: '',
  volume: 0.8,
  muted: false,
  normalize: false,
  playbackRate: 1,
  eq: {
    enabled: false,
    preset: 'Flat',
    preamp: 0,
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  animations: true,
  lyricsPanel: true,
  imageCacheLimit: 200,
  songCacheLimit: 1024,
  useLoginForBrowse: true,
  songsOnly: false,
  allowAgeRestricted: true,
  discordRpcEnabled: false,
  discordShowPaused: true,
  discordActivityType: 2,
  discordPresenceStatus: 'online',
  discordDetailsSource: 'song',
  discordStateSource: 'artist',
  discordLargeTextSource: 'album',
  discordLargeImage: 'album',
  discordSmallImage: 'playpause',
};

const DISCORD_PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'streaming'];

// Older libraries could store "invisible", which the Gateway presence no longer
// offers. Map anything unknown back to Online so the Settings select always has
// a matching option.
function normalizeDiscordPresenceStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  return DISCORD_PRESENCE_STATUSES.includes(status)
    ? status
    : DEFAULT_SETTINGS.discordPresenceStatus;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const EQ_PRESET_NAMES = [
  'Flat',
  'Bass boost',
  'Vocal',
  'Rock',
  'Pop',
  'Jazz',
  'Classical',
  'Electronic',
  'Custom',
];
const DISCORD_CHOICES = {
  discordDetailsSource: ['song', 'artist', 'album'],
  discordStateSource: ['artist', 'song', 'album'],
  discordLargeTextSource: ['album', 'song', 'artist'],
  discordLargeImage: ['album', 'app'],
  discordSmallImage: ['playpause', 'artist'],
};

function settingNumber(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return fallback;
  return number;
}

function settingInteger(value, min, max, fallback) {
  const number = settingNumber(value, min, max, fallback);
  return Math.round(number);
}

function settingBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function settingChoice(value, allowed, fallback) {
  if (value === null || value === undefined) return fallback;
  const text = String(value).trim().toLowerCase();
  return allowed.find((choice) => choice.toLowerCase() === text) || fallback;
}

// Backups are user-editable files. Rebuild settings from the known keys so an
// unknown key, wrong type or out-of-range value can never reach the player or
// the caches. Invalid entries fall back to the shipped default.
function sanitizeSettings(input) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const eq = input.eq && typeof input.eq === 'object' && !Array.isArray(input.eq) ? input.eq : {};
  const gains =
    Array.isArray(eq.gains) && eq.gains.length === 10
      ? eq.gains.map((value, index) => settingNumber(value, -12, 12, base.eq.gains[index]))
      : base.eq.gains;
  const activityType = Number(input.discordActivityType);
  return {
    accent: ['dynamic', 'custom'].includes(String(input.accent || '').toLowerCase())
      ? String(input.accent).toLowerCase()
      : base.accent,
    customAccent: HEX_COLOR.test(String(input.customAccent || ''))
      ? String(input.customAccent).toLowerCase()
      : base.customAccent,
    quality: settingChoice(input.quality, ['high', 'normal', 'saver'], base.quality),
    downloadDir:
      typeof input.downloadDir === 'string' ? input.downloadDir.slice(0, 4096) : base.downloadDir,
    volume: settingNumber(input.volume, 0, 1, base.volume),
    muted: settingBoolean(input.muted, base.muted),
    normalize: settingBoolean(input.normalize, base.normalize),
    playbackRate: settingNumber(input.playbackRate, 0.5, 3, base.playbackRate),
    eq: {
      enabled: settingBoolean(eq.enabled, base.eq.enabled),
      preset: settingChoice(eq.preset, EQ_PRESET_NAMES, base.eq.preset),
      preamp: settingNumber(eq.preamp, -12, 12, base.eq.preamp),
      gains,
    },
    animations: settingBoolean(input.animations, base.animations),
    lyricsPanel: settingBoolean(input.lyricsPanel, base.lyricsPanel),
    imageCacheLimit: settingInteger(input.imageCacheLimit, 0, 102400, base.imageCacheLimit),
    songCacheLimit: settingInteger(input.songCacheLimit, -1, 1024000, base.songCacheLimit),
    useLoginForBrowse: settingBoolean(input.useLoginForBrowse, base.useLoginForBrowse),
    songsOnly: settingBoolean(input.songsOnly, base.songsOnly),
    allowAgeRestricted: settingBoolean(input.allowAgeRestricted, base.allowAgeRestricted),
    discordRpcEnabled: settingBoolean(input.discordRpcEnabled, base.discordRpcEnabled),
    discordShowPaused: settingBoolean(input.discordShowPaused, base.discordShowPaused),
    discordActivityType: [0, 2, 3, 5].includes(activityType) ? activityType : base.discordActivityType,
    discordPresenceStatus: normalizeDiscordPresenceStatus(input.discordPresenceStatus),
    discordDetailsSource: settingChoice(
      input.discordDetailsSource,
      DISCORD_CHOICES.discordDetailsSource,
      base.discordDetailsSource
    ),
    discordStateSource: settingChoice(
      input.discordStateSource,
      DISCORD_CHOICES.discordStateSource,
      base.discordStateSource
    ),
    discordLargeTextSource: settingChoice(
      input.discordLargeTextSource,
      DISCORD_CHOICES.discordLargeTextSource,
      base.discordLargeTextSource
    ),
    discordLargeImage: settingChoice(
      input.discordLargeImage,
      DISCORD_CHOICES.discordLargeImage,
      base.discordLargeImage
    ),
    discordSmallImage: settingChoice(
      input.discordSmallImage,
      DISCORD_CHOICES.discordSmallImage,
      base.discordSmallImage
    ),
  };
}

const DEFAULT_ACCOUNT = {
  name: '',
  email: '',
  channelHandle: '',
  savedAt: 0,
};

function defaults() {
  return {
    liked: [],
    playlists: [],
    savedAlbums: [],
    savedArtists: [],
    history: [],
    downloads: [],
    settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    account: { ...DEFAULT_ACCOUNT },
    stats: { plays: 0, seconds: 0 },
    createdAt: Date.now(),
  };
}

function mergeDefaults(data) {
  const base = defaults();
  if (!data || typeof data !== 'object') return base;
  return {
    ...base,
    ...data,
    settings: sanitizeSettings(data.settings),
    stats: { ...base.stats, ...(data.stats || {}) },
    account: { ...base.account, ...(data.account || {}) },
    liked: playableTracks(data.liked),
    playlists: (Array.isArray(data.playlists) ? data.playlists : [])
      .filter((playlist) => playlist && typeof playlist === 'object')
      .map((playlist) => {
        const remotePlaylistId = normalizeRemotePlaylistId(playlist.remotePlaylistId);
        const remoteOwned = Boolean(playlist.remoteOwned);
        const syncMode = normalizeSyncMode(playlist.syncMode, { remotePlaylistId, remoteOwned });
        return {
          ...playlist,
          tracks: playableTracks(playlist.tracks),
          remotePlaylistId: syncMode === 'off' ? '' : remotePlaylistId,
          remoteOwned: syncMode === 'off' ? false : remoteOwned,
          remoteSaved: syncMode === 'off' ? false : Boolean(playlist.remoteSaved),
          syncMode,
          origin: playlist.origin === 'youtube' || syncMode === 'remote' ? 'youtube' : 'user',
          remoteAccountId: typeof playlist.remoteAccountId === 'string' ? playlist.remoteAccountId : '',
          syncedTrackIds: syncedTrackIds(
            Array.isArray(playlist.syncedTrackIds)
              ? playlist.syncedTrackIds
              : syncMode === 'off'
                ? []
                : playlist.tracks
          ),
          lastSyncedAt: Number(playlist.lastSyncedAt) || 0,
        };
      }),
    savedAlbums: Array.isArray(data.savedAlbums) ? data.savedAlbums : [],
    savedArtists: Array.isArray(data.savedArtists) ? data.savedArtists : [],
    history: playableTracks(data.history),
    downloads: Array.isArray(data.downloads) ? data.downloads : [],
  };
}

class Store {
  constructor(file) {
    this.file = file;
    this.timer = null;
    this.data = this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      return mergeDefaults(JSON.parse(raw));
    } catch {
      return defaults();
    }
  }

  // Re-read the file after an external overwrite (backup import). Clearing the
  // pending timer is essential: an older debounced save would otherwise write
  // the pre-import snapshot over the restored file a moment later.
  reload() {
    clearTimeout(this.timer);
    this.timer = null;
    this.data = this.load();
    return this.data;
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[store] save failed:', error.message);
    }
  }

  update(mutator) {
    mutator(this.data);
    this.save();
    return this.data;
  }

  setLiked(track, liked) {
    if (!isVideoId(track?.id)) return false;
    const exists = this.data.liked.some((entry) => entry.id === track.id);
    const next = Boolean(liked);
    if (next && !exists) {
      this.data.liked.unshift({ ...track, likedAt: Date.now() });
    } else if (!next && exists) {
      this.data.liked = this.data.liked.filter((entry) => entry.id !== track.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleLike(track) {
    return this.setLiked(track, !this.isLiked(track?.id));
  }

  isLiked(id) {
    return this.data.liked.some((entry) => entry.id === id);
  }

  addHistory(track) {
    if (!isVideoId(track?.id)) return;
    const filtered = this.data.history.filter((entry) => entry.id !== track.id);
    filtered.unshift({ ...track, playedAt: Date.now() });
    this.data.history = filtered.slice(0, 250);
    this.data.stats.plays = (this.data.stats.plays || 0) + 1;
    this.save();
  }

  addSeconds(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.data.stats.seconds = (this.data.stats.seconds || 0) + Math.min(seconds, 120);
    this.save();
  }

  createPlaylist(name, description = '', options = {}) {
    const requested = String(options.id || '');
    const id =
      /^local_[A-Za-z0-9_]+$/.test(requested) && !this.getPlaylist(requested)
        ? requested
        : `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tracks = playableTracks(options.tracks);
    const requestedMode = String(options.syncMode || '').toLowerCase();
    const syncMode = SYNC_MODES.has(requestedMode)
      ? requestedMode
      : normalizeSyncMode('', {
          remotePlaylistId: options.remotePlaylistId,
          remoteOwned: options.remoteOwned,
        });
    const remotePlaylistId = syncMode === 'off' ? '' : normalizeRemotePlaylistId(options.remotePlaylistId);
    const remoteOwned = syncMode === 'off' ? false : Boolean(options.remoteOwned);
    const remoteSaved = syncMode === 'off' ? false : Boolean(options.remoteSaved);
    const playlist = {
      id,
      name: name || 'New playlist',
      description,
      thumb: options.thumb || '',
      tracks,
      syncMode,
      origin: options.origin === 'youtube' || syncMode === 'remote' ? 'youtube' : 'user',
      remoteAccountId: typeof options.remoteAccountId === 'string' ? options.remoteAccountId : '',
      remotePlaylistId,
      remoteOwned,
      remoteSaved,
      syncedTrackIds: Array.isArray(options.syncedTrackIds)
        ? syncedTrackIds(options.syncedTrackIds)
        : syncMode === 'off'
          ? []
          : syncedTrackIds(tracks),
      lastSyncedAt: Number(options.lastSyncedAt) || 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (!playlist.thumb && playlist.tracks.length) playlist.thumb = playlist.tracks[0].thumb || '';
    this.data.playlists.unshift(playlist);
    this.save();
    return playlist;
  }

  getPlaylist(id) {
    return this.data.playlists.find((entry) => entry.id === id) || null;
  }

  findPlaylistByRemoteId(remotePlaylistId) {
    const id = String(remotePlaylistId || '');
    if (!id) return null;
    return this.data.playlists.find((entry) => entry.remotePlaylistId === id) || null;
  }

  markRemotePlaylist(
    id,
    { remotePlaylistId, remoteOwned, remoteSaved, remoteAccountId, syncedTrackIds: synced, lastSyncedAt } = {}
  ) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof remotePlaylistId === 'string') {
      playlist.remotePlaylistId = normalizeRemotePlaylistId(remotePlaylistId);
    }
    if (typeof remoteOwned === 'boolean') playlist.remoteOwned = remoteOwned;
    if (typeof remoteSaved === 'boolean') playlist.remoteSaved = remoteSaved;
    if (typeof remoteAccountId === 'string') playlist.remoteAccountId = remoteAccountId;
    if (Array.isArray(synced)) playlist.syncedTrackIds = syncedTrackIds(synced);
    if (lastSyncedAt !== undefined) playlist.lastSyncedAt = Number(lastSyncedAt) || 0;
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  markPlaylistSynced(id, { remoteAccountId, remoteTrackIds, lastSyncedAt } = {}) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof remoteAccountId === 'string' && remoteAccountId) {
      playlist.remoteAccountId = remoteAccountId;
    }
    if (Array.isArray(remoteTrackIds)) playlist.syncedTrackIds = syncedTrackIds(remoteTrackIds);
    playlist.lastSyncedAt = Number(lastSyncedAt) || Date.now();
    this.save();
    return playlist;
  }

  addSyncedTrack(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist || !isVideoId(trackId)) return null;
    if (!Array.isArray(playlist.syncedTrackIds)) playlist.syncedTrackIds = [];
    if (!playlist.syncedTrackIds.includes(trackId)) {
      playlist.syncedTrackIds.push(trackId);
      this.save();
    }
    return playlist;
  }

  removeSyncedTrack(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist || !Array.isArray(playlist.syncedTrackIds)) return playlist;
    const next = playlist.syncedTrackIds.filter((value) => value !== trackId);
    if (next.length !== playlist.syncedTrackIds.length) {
      playlist.syncedTrackIds = next;
      this.save();
    }
    return playlist;
  }

  updatePlaylist(id, changes) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (typeof changes.name === 'string') playlist.name = changes.name.trim() || playlist.name;
    if (typeof changes.description === 'string') playlist.description = changes.description;
    if (typeof changes.thumb === 'string') playlist.thumb = changes.thumb;
    if (Array.isArray(changes.tracks)) playlist.tracks = playableTracks(changes.tracks);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  deletePlaylist(id) {
    const before = this.data.playlists.length;
    this.data.playlists = this.data.playlists.filter((entry) => entry.id !== id);
    this.save();
    return this.data.playlists.length !== before;
  }

  addToPlaylist(id, track, position = -1) {
    if (!isVideoId(track?.id)) return null;
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    const exists = playlist.tracks.some((entry) => entry.id === track.id);
    if (!exists) {
      if (position >= 0 && position <= playlist.tracks.length) {
        playlist.tracks.splice(position, 0, track);
      } else {
        playlist.tracks.push(track);
      }
      if (!playlist.thumb) playlist.thumb = track.thumb || '';
      playlist.updatedAt = Date.now();
      this.save();
    }
    return playlist;
  }

  removeFromPlaylist(id, trackId) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    playlist.tracks = playlist.tracks.filter((entry) => entry.id !== trackId);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  // Move one playlist entry after `predecessorId` (null means the top). The
  // optional setVideoId values identify a single entry when the same video
  // appears more than once. A same-position move leaves `updatedAt` untouched
  // so a pull sync can tell that nothing changed.
  movePlaylistTrack(
    id,
    trackId,
    predecessorId,
    { trackSetVideoId = '', predecessorSetVideoId = '' } = {}
  ) {
    if (!isVideoId(trackId)) return null;
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    const findIndex = (videoId, setVideoId) => {
      const exact = setVideoId
        ? playlist.tracks.findIndex(
            (entry) => entry.id === videoId && entry.setVideoId === setVideoId
          )
        : -1;
      return exact >= 0 ? exact : playlist.tracks.findIndex((entry) => entry.id === videoId);
    };
    const from = findIndex(trackId, String(trackSetVideoId || ''));
    if (from < 0) return null;
    const moved = playlist.tracks[from];
    playlist.tracks.splice(from, 1);
    let insertAt = 0;
    if (predecessorId) {
      const at = findIndex(predecessorId, String(predecessorSetVideoId || ''));
      if (at < 0) {
        playlist.tracks.splice(from, 0, moved);
        return null;
      }
      insertAt = at + 1;
    }
    if (insertAt === from) {
      playlist.tracks.splice(from, 0, moved);
      return playlist;
    }
    playlist.tracks.splice(insertAt, 0, moved);
    playlist.updatedAt = Date.now();
    this.save();
    return playlist;
  }

  setSavedAlbum(card, saved) {
    const exists = this.data.savedAlbums.some((entry) => entry.id === card.id);
    const next = Boolean(saved);
    if (next && !exists) {
      this.data.savedAlbums.unshift({ ...card, savedAt: Date.now() });
    } else if (!next && exists) {
      this.data.savedAlbums = this.data.savedAlbums.filter((entry) => entry.id !== card.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleSavedAlbum(card) {
    return this.setSavedAlbum(card, !this.data.savedAlbums.some((entry) => entry.id === card.id));
  }

  setSavedArtist(card, saved) {
    const exists = this.data.savedArtists.some((entry) => entry.id === card.id);
    const next = Boolean(saved);
    if (next && !exists) {
      this.data.savedArtists.unshift({ ...card, savedAt: Date.now() });
    } else if (!next && exists) {
      this.data.savedArtists = this.data.savedArtists.filter((entry) => entry.id !== card.id);
    }
    if (next !== exists) this.save();
    return next;
  }

  toggleSavedArtist(card) {
    return this.setSavedArtist(card, !this.data.savedArtists.some((entry) => entry.id === card.id));
  }

  patchSettings(patch) {
    if (!patch || typeof patch !== 'object') return this.data.settings;
    if (patch.eq) {
      this.data.settings.eq = {
        ...this.data.settings.eq,
        ...patch.eq,
        gains: Array.isArray(patch.eq.gains)
          ? patch.eq.gains.slice(0, 10).map((value) => Number(value) || 0)
          : this.data.settings.eq.gains,
      };
      delete patch.eq;
    }
    Object.assign(this.data.settings, patch);
    this.save();
    return this.data.settings;
  }

  addDownload(entry) {
    const existing = this.data.downloads.find((item) => item.id === entry.id);
    if (existing) Object.assign(existing, entry);
    else this.data.downloads.unshift(entry);
    this.save();
    return existing || entry;
  }

  getDownload(id) {
    return this.data.downloads.find((entry) => entry.id === id) || null;
  }

  removeDownload(id) {
    this.data.downloads = this.data.downloads.filter((entry) => entry.id !== id);
    this.save();
  }

  markInterrupted() {
    let changed = false;
    for (const entry of this.data.downloads) {
      if (entry.status === 'downloading' || entry.status === 'queued') {
        entry.status = 'error';
        entry.progress = 0;
        entry.error = 'Interrupted by restart';
        entry.retryAt = 0;
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

module.exports = {
  Store,
  DEFAULT_SETTINGS,
  DEFAULT_ACCOUNT,
  normalizeSyncMode,
  sanitizeSettings,
};

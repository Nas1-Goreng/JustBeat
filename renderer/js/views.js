import {
  state,
  isLiked,
  isOwnedPlaylistPage,
  playlistAccountLockReason,
  playlistAccountMismatch,
  playlistReorderState,
  livePageReorderState,
  discordArtistThumb,
} from './state.js';
import { icon, iconFill } from './icons.js';
import { artImg, artPrimary, imageSrc } from './artwork.js';
import {
  esc,
  fmtTime,
  fmtBytes,
  thumbFor,
  placeholderGradient,
  skeletonRows,
  skeletonCards,
  maskEmail,
} from './util.js';

export const EQ_BARS = '<span class="eq-bars"><i></i><i></i><i></i></span>';

// electron-updater's GitHub provider reads release notes from GitHub's Atom
// feed, where the release body is already rendered to HTML. A generic feed can
// hand over plain Markdown instead, so handle both shapes. Notes come from our
// own GitHub releases, so the HTML branch is rendered as-is.
export function releaseNotesHtml(notes) {
  const raw = String(notes || '').trim();
  if (!raw) return '<p class="release-notes-empty">No release notes were provided for this version.</p>';
  if (/<\/?(?:h[1-6]|ul|ol|li|p|div|br|strong|em|code|pre|a|blockquote)\b[^>]*>/i.test(raw)) {
    return raw;
  }
  return markdownToHtml(raw);
}

function inlineMarkdown(text) {
  return text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function markdownToHtml(markdown) {
  const lines = esc(String(markdown || '')).split(/\r?\n/);
  const blocks = [];
  let list = [];
  let paragraph = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(`<p>${paragraph.join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list.length) return;
    blocks.push(`<ul>${list.join('')}</ul>`);
    list = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(6, heading[1].length);
      blocks.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    const item = line.match(/^\s*[-*]\s+(.+)$/);
    if (item) {
      flushParagraph();
      list.push(`<li>${inlineMarkdown(item[1])}</li>`);
      continue;
    }
    flushList();
    paragraph.push(inlineMarkdown(trimmed));
  }
  flushParagraph();
  flushList();
  return blocks.join('\n');
}

// Liked Music, Library and Watch Later are account system lists. They have no
// save toggle and must never become editable local mirrors.
const SYSTEM_PLAYLIST_IDS = new Set(['LM', 'SE', 'WL']);

export function isSystemPlaylistId(value) {
  return SYSTEM_PLAYLIST_IDS.has(String(value || '').replace(/^VL/, ''));
}

function artistEntries(item) {
  const list = Array.isArray(item?.artists) ? item.artists : [];
  const entries = list
    .map((artist) => ({
      name: String(artist?.name || '').trim(),
      id: String(artist?.id || '').trim(),
    }))
    .filter((artist) => artist.name);
  if (entries.length) return entries;
  const name = String(item?.artist || '').trim();
  return name ? [{ name, id: '' }] : [];
}

// Artist names stay plain text until hovered. The id may be empty for older
// entries; app.js resolves a name-only link through search before navigating.
export function artistLink(name, id = '') {
  const label = String(name || '').trim();
  if (!label) return '';
  return `<span class="artist-link" role="link" tabindex="0" data-action="open-artist" data-id="${esc(
    id || ''
  )}" data-name="${esc(label)}">${esc(label)}</span>`;
}

export function artistLinks(track) {
  return artistEntries(track)
    .map((artist) => artistLink(artist.name, artist.id))
    .join(', ');
}

// YouTube Music marks explicit tracks with a small grey square. Keep it outside
// the truncating title span so a long song name never hides the badge.
export function explicitBadge(track) {
  if (track?.explicit !== true) return '';
  return '<span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>';
}

export function titleContent(track) {
  return `<span class="title-text">${esc(track?.title || 'Unknown')}</span>${explicitBadge(track)}`;
}

function artistTextHtml(text, item) {
  const value = String(text || '');
  if (!value) return '';
  const entries = artistEntries(item);
  if (!entries.length) return esc(value);
  const lower = value.toLowerCase();
  const ranges = [];
  for (const artist of entries) {
    const needle = artist.name.toLowerCase();
    let from = 0;
    while (needle && from <= lower.length) {
      const index = lower.indexOf(needle, from);
      if (index < 0) break;
      const end = index + needle.length;
      if (!ranges.some((range) => index < range.end && end > range.start)) {
        ranges.push({ start: index, end, id: artist.id });
      }
      from = index + needle.length;
    }
  }
  if (!ranges.length) return esc(value);
  ranges.sort((a, b) => a.start - b.start);
  let html = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    html += esc(value.slice(cursor, range.start));
    html += artistLink(value.slice(range.start, range.end), range.id);
    cursor = range.end;
  }
  html += esc(value.slice(cursor));
  return html;
}

export function card(item, options = {}) {
  if (!item) return '';
  const {
    queue = '',
    index = 0,
    round = false,
    wide = false,
    overlay = true,
    subtitle = item.subtitle || item.artist || '',
    playable = ['song', 'video', 'non_music_track'].includes(item.type),
  } = options;
  const title = item.title || item.name || 'Unknown';
  const thumb = thumbFor(item, wide ? 'big' : 'normal');
  const type = item.type || 'song';
  const queueAttr = queue ? ` data-queue="${esc(queue)}" data-index="${index}"` : '';
  return `<button class="card ${round ? 'round' : ''} ${wide ? 'wide' : ''}" data-action="card" data-type="${esc(
    type
  )}" data-id="${esc(item.id)}" data-title="${esc(title)}" data-artist="${esc(item.artist || '')}" data-subtitle="${esc(
    subtitle
  )}" data-thumb="${esc(thumb)}" data-duration="${item.duration || 0}" data-album="${esc(
    item.album?.name || item.album || ''
  )}" data-albumid="${esc(item.album?.id || '')}" data-artistid="${esc(item.artists?.[0]?.id || '')}" data-explicit="${
    item.explicit === true ? '1' : '0'
  }"${queueAttr} title="${esc(title)}">
    <div class="card-art" style="background:${placeholderGradient(item.id || title)}">
      ${artImg(item, 'card')}
      ${
        overlay
          ? `<span class="card-shade"></span>
      ${playable ? `<span class="card-play">${icon('play', 20)}</span>` : `<span class="card-open">${icon('arrowRight', 18)}</span>`}`
          : ''
      }
    </div>
    <div class="card-title">${titleContent(item)}</div>
    <div class="card-sub">${artistTextHtml(subtitle, item)}</div>
  </button>`;
}

// Artist cards keep the artwork clean (no arrow overlay) and put the three
// quick actions below the name and description.
function artistActions(item) {
  if (!item) return '';
  const title = item.title || item.name || 'Unknown';
  return `<div class="artist-actions">
    <button class="artist-action primary" data-action="artist-play" data-id="${esc(
      item.id
    )}" title="Play ${esc(title)}" aria-label="Play ${esc(title)}">${iconFill('play', 16)}</button>
    <button class="artist-action" data-action="artist-shuffle" data-id="${esc(
      item.id
    )}" title="Shuffle ${esc(title)}" aria-label="Shuffle ${esc(title)}">${icon('shuffle', 15)}</button>
    <button class="artist-action" data-action="artist-radio" data-id="${esc(
      item.id
    )}" title="Start radio for ${esc(title)}" aria-label="Start radio for ${esc(title)}">${icon(
      'radio',
      16
    )}</button>
  </div>`;
}

function artistCard(item, { queue = '', index = 0 } = {}) {
  if (!item) return '';
  return `<div class="artist-card">
    ${card(item, { round: true, queue, index, overlay: false })}
    ${artistActions(item)}
  </div>`;
}

// The top result keeps the round Play/Shuffle/Radio icons and adds a labelled
// Follow pill like the artist page.
function artistTopActions(item) {
  if (!item) return '';
  const title = item.title || item.name || 'Unknown';
  const saved = state.savedArtistIds.has(item.id);
  const channelId = item.channelId || (String(item.id).startsWith('UC') ? item.id : '');
  return `<div class="top-actions">
    <button class="artist-action primary" data-action="artist-play" data-id="${esc(
      item.id
    )}" title="Play ${esc(title)}" aria-label="Play ${esc(title)}">${iconFill('play', 16)}</button>
    <button class="artist-action" data-action="artist-shuffle" data-id="${esc(
      item.id
    )}" title="Shuffle ${esc(title)}" aria-label="Shuffle ${esc(title)}">${icon('shuffle', 15)}</button>
    <button class="artist-action" data-action="artist-radio" data-id="${esc(
      item.id
    )}" title="Start radio for ${esc(title)}" aria-label="Start radio for ${esc(title)}">${icon(
      'radio',
      16
    )}</button>
    <button class="btn ghost small top-follow ${saved ? 'active' : ''}" data-action="save-artist" data-id="${esc(
      item.id
    )}" data-channelid="${esc(channelId)}" data-title="${esc(title)}" data-subtitle="${esc(
      item.subtitle || item.artist || ''
    )}" data-thumb="${esc(item.thumb || '')}" title="${saved ? 'Unfollow' : 'Follow'} ${esc(
      title
    )}">${icon(saved ? 'check' : 'plus', 15)} ${saved ? 'Following' : 'Follow'}</button>
  </div>`;
}

const DOWNLOAD_RING_RADIUS = 7.6;
const DOWNLOAD_RING_CIRCUMFERENCE = 2 * Math.PI * DOWNLOAD_RING_RADIUS;

export function downloadRingOffset(percent) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  return DOWNLOAD_RING_CIRCUMFERENCE * (1 - value / 100);
}

export function trackDownloadState(id) {
  const entry = downloadEntryFor(id);
  if (!entry) return { state: 'none', progress: 0 };
  if (entry.status === 'completed') {
    return entry.exists === false
      ? { state: 'none', progress: 0 }
      : { state: 'downloaded', progress: 100 };
  }
  if (entry.status === 'downloading') {
    return {
      state: 'downloading',
      progress: Math.round(Math.max(0, Math.min(100, Number(entry.progress) || 0))),
    };
  }
  if (entry.status === 'queued') return { state: 'queued', progress: 0 };
  if (entry.status === 'error') return { state: 'error', progress: 0 };
  return { state: 'none', progress: 0 };
}

function downloadRing(percent) {
  return `<svg class="download-ring" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
    <circle class="download-ring-track" cx="10" cy="10" r="${DOWNLOAD_RING_RADIUS}" />
    <circle class="download-ring-progress" cx="10" cy="10" r="${DOWNLOAD_RING_RADIUS}" stroke-dasharray="${DOWNLOAD_RING_CIRCUMFERENCE.toFixed(
      2
    )}" stroke-dashoffset="${downloadRingOffset(percent).toFixed(
      2
    )}" transform="rotate(-90 10 10)" />
  </svg>`;
}

export function trackDownloadIndicator(id) {
  const { state: downloadState, progress } = trackDownloadState(id);
  if (downloadState === 'downloaded') {
    return `<span class="track-dl-mark downloaded">${icon('check', 14)}</span>`;
  }
  if (downloadState === 'downloading') {
    return `<span class="track-dl-ring">${downloadRing(progress)}</span>`;
  }
  if (downloadState === 'queued') {
    return `<span class="track-dl-mark queued">${icon('clock', 13)}</span>`;
  }
  if (downloadState === 'error') {
    return `<span class="track-dl-mark failed">${iconFill('error', 14)}</span>`;
  }
  return '';
}

export function trackRows(tracks, options = {}) {
  const { context = 'page', showAlbum = true, showArt = true, startIndex = 0, reorder = null } = options;
  if (!tracks?.length) {
    return `<div class="empty-inline">${icon('music', 22)}<span>No songs here yet.</span></div>`;
  }
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const reorderEnabled = Boolean(reorder?.enabled);
  const reorderUnlocked = reorderEnabled && Boolean(reorder?.unlocked);
  const dragHandle = reorderEnabled
    ? `<span class="track-drag-handle" data-action="track-drag" title="Drag to reorder" aria-hidden="true">⋮⋮</span>`
    : '';
  return `<div class="track-list${reorderEnabled ? ' reorder-enabled' : ''}${
    reorderUnlocked ? ' reorder-unlocked' : ''
  }">${tracks
    .map((track, index) => {
      const active = state.player.current?.id === track.id;
      const thumb = thumbFor(track);
      const missingOffline = offline && !isTrackDownloaded(track.id);
      const download = trackDownloadState(track.id);
      const downloadTitle =
        download.state === 'downloading'
          ? `Downloading ${download.progress}%`
          : download.state === 'queued'
            ? 'Queued'
            : download.state === 'downloaded'
              ? 'Downloaded'
              : download.state === 'error'
                ? 'Download failed'
                : '';
      const artistName =
        track.artist || (track.artists || []).map((artist) => artist.name).filter(Boolean).join(', ') || track.subtitle || '';
      const artistHtml = artistLinks(track) || (artistName ? artistLink(artistName) : esc('Unknown artist'));
      return `<div class="track-row ${active ? 'active' : ''}${
        missingOffline ? ' offline-missing-row' : ''
      }${reorderEnabled ? ' has-drag' : ''}" role="button" tabindex="0" data-action="play-track" data-id="${esc(
        track.id
      )}" data-context="${esc(context)}" data-index="${startIndex + index}" data-title="${esc(
        track.title || 'Unknown'
      )}" data-artist="${esc(artistName)}" data-thumb="${esc(thumb)}" data-duration="${track.duration || 0}" data-album="${esc(
        track.album?.name || track.album || ''
      )}" data-albumid="${esc(track.album?.id || '')}" data-artistid="${esc(track.artists?.[0]?.id || '')}" data-set-video-id="${esc(
        track.setVideoId || ''
      )}" data-explicit="${track.explicit === true ? '1' : '0'}">
        <div class="track-num" data-num="${String(index + 1).padStart(2, '0')}">
          <span class="track-num-text">${
            active && state.player.playing ? EQ_BARS : String(index + 1).padStart(2, '0')
          }</span>
          ${dragHandle}
        </div>
        <div class="track-download" data-download-id="${esc(track.id)}" data-state="${
          download.state
        }" data-progress="${download.progress}" title="${esc(downloadTitle)}">${trackDownloadIndicator(
          track.id
        )}</div>
        ${
          showArt
            ? `<div class="track-art">${artImg(track, 'list')}<span class="track-art-fallback art-fallback">${icon(
                'music',
                16
              )}</span></div>`
            : ''
        }
        <div class="track-main">
          <div class="track-title">${titleContent(track)}</div>
          <div class="track-sub">${artistHtml}</div>
        </div>
        ${
          showAlbum
            ? `<div class="track-album">${
                missingOffline
                  ? `<span class="offline-missing">${icon('cloud', 12)} Not downloaded</span>`
                  : esc(track.album?.name || track.album || '')
              }</div>`
            : `<div class="track-extra">${esc(track.plays || '')}</div>`
        }
        <div class="track-duration">${track.duration ? fmtTime(track.duration) : '—'}</div>
        <button class="icon-btn track-like ${isLiked(track.id) ? 'liked' : ''}" data-action="like" data-id="${esc(
          track.id
        )}" title="${isLiked(track.id) ? 'Remove from liked songs' : 'Add to liked songs'}">${
          isLiked(track.id) ? iconFill('heart', 17) : icon('heart', 17)
        }</button>
        <button class="icon-btn" data-action="track-menu" data-id="${esc(track.id)}" data-context="${esc(
          context
        )}" data-index="${startIndex + index}" title="More options">${icon('more', 18)}</button>
      </div>`;
    })
    .join('')}</div>`;
}

function sectionHeader(title, action = '') {
  return `<div class="section-head"><h2>${esc(title)}</h2>${action}</div>`;
}

function shelfRow(shelf, shelfIndex, { queuePrefix = 'home-shelf' } = {}) {
  if (!shelf?.items?.length) return '';
  return `<section class="section">
    ${sectionHeader(shelf.title, `<span class="section-hint">${shelf.items.length} items</span>`)}
    <div class="shelf-row">${shelf.items
      .map((item, index) => card(item, { queue: `${queuePrefix}-${shelfIndex}`, index }))
      .join('')}</div>
  </section>`;
}

function quickCard(item, index) {
  const thumb = thumbFor(item, 'big');
  return `<button class="quick-card" data-action="card" data-type="${esc(item.type)}" data-id="${esc(
    item.id
  )}" data-title="${esc(item.title)}" data-artist="${esc(item.artist || '')}" data-thumb="${esc(thumb)}" data-duration="${
    item.duration || 0
  }" data-album="${esc(item.album?.name || item.album || '')}" data-albumid="${esc(
    item.album?.id || ''
  )}" data-artistid="${esc(item.artists?.[0]?.id || '')}" data-explicit="${
    item.explicit === true ? '1' : '0'
  }" data-queue="home-quick" data-index="${index}" style="background:${placeholderGradient(item.id)}">
    ${artImg(item, 'card')}
    <span class="quick-gradient"></span>
    <span class="quick-play">${icon('play', 22)}</span>
    <span class="quick-info">
      <span class="quick-kicker">${esc(item.subtitle || (item.type === 'playlist' ? 'Playlist' : 'Song'))}</span>
      <strong>${titleContent(item)}</strong>
      <span class="quick-meta">${artistLinks(item)}</span>
    </span>
  </button>`;
}

function speedCard(item, index, shelfIndex) {
  const thumb = thumbFor(item);
  return `<button class="speed-card" data-action="card" data-type="${esc(item.type)}" data-id="${esc(
    item.id
  )}" data-title="${esc(item.title)}" data-artist="${esc(item.artist || '')}" data-thumb="${esc(thumb)}" data-duration="${
    item.duration || 0
  }" data-album="${esc(item.album?.name || item.album || '')}" data-albumid="${esc(
    item.album?.id || ''
  )}" data-artistid="${esc(item.artists?.[0]?.id || '')}" data-explicit="${
    item.explicit === true ? '1' : '0'
  }" data-queue="home-shelf-${shelfIndex}" data-index="${index}">
    <span class="speed-art">${artImg(item, 'list')}<span class="art-fallback">${icon('music', 18)}</span></span>
    <span class="speed-text"><strong>${titleContent(item)}</strong><small>${artistTextHtml(
      item.subtitle || '',
      item
    )}</small></span>
    <span class="speed-arrow">${icon('chevronRight', 18)}</span>
  </button>`;
}

function accountPlaylistShelf() {
  const playlists = (state.accountPlaylists || []).filter((item) => item?.id);
  if (!state.account.signedIn || state.settings.useLoginForBrowse === false || !playlists.length) return '';
  return `<section class="section account-shelf">
    ${sectionHeader(
      'Your YouTube Music playlists',
      `<span class="section-hint">${esc(state.account.name || state.account.email || 'Signed in')}</span>`
    )}
    <div class="shelf-row">${playlists
      .map((item, index) =>
        card(
          {
            ...item,
            subtitle:
              item.subtitle ||
              (item.trackCount
                ? `${item.trackCount} song${item.trackCount === 1 ? '' : 's'}`
                : ''),
          },
          { queue: 'account-playlists', index }
        )
      )
      .join('')}</div>
  </section>`;
}

export function viewHome() {
  if (state.homeLoading && !state.home) {
    return `<div class="page-pad"><div class="skeleton-hero"></div>${skeletonCards(6)}${skeletonRows(5)}</div>`;
  }
  if (state.homeError) {
    return `<div class="page-pad"><div class="error-state">${icon('info', 28)}<h2>Could not load your home feed</h2><p>${esc(
      state.homeError
    )}</p><button class="btn primary" data-action="reload-home">${icon('refresh', 18)} Try again</button></div></div>`;
  }
  const home = state.home;
  if (!home) return `<div class="page-pad">${skeletonRows(8)}</div>`;

  const quick = (home.quickPicks || []).slice(0, 8);
  const shelfPool = (home.shelves || []).flatMap((shelf, shelfIndex) =>
    shelf.items.filter((item) => item.type === 'song' || item.type === 'album' || item.type === 'playlist').map((item) => ({ item, shelfIndex }))
  );
  const speed = shelfPool.slice(0, 6);
  const jumpBack = home.jumpBack || [];

  return `<div class="page-pad home-page">
    <header class="home-hero">
      <div>
        <div class="eyebrow">${icon('sparkles', 15)} Just Beat for Windows</div>
        <h1>${esc(home.greeting || 'Good evening')}</h1>
        <p>Your music, your soundtrack. Pick up where you left off.</p>
      </div>
      <div class="home-stats">
        <div class="stat-pill"><strong>${state.library.liked.length}</strong><span>liked</span></div>
        <div class="stat-pill"><strong>${state.library.playlists.length}</strong><span>playlists</span></div>
        <div class="stat-pill"><strong>${state.library.downloads.filter((entry) => entry.status === 'completed').length}</strong><span>offline</span></div>
      </div>
    </header>

    ${
      quick.length
        ? `<section class="section quick-section">
            ${sectionHeader('Quick picks', `<span class="section-hint">Fresh from YouTube Music</span>`)}
            <div class="quick-row">${quick.map((item, index) => quickCard(item, index)).join('')}</div>
          </section>`
        : ''
    }

    ${
      speed.length
        ? `<section class="section">
            ${sectionHeader('Speed dial', `<span class="section-hint">Jump straight in</span>`)}
            <div class="speed-grid">${speed
              .map(({ item, shelfIndex }, index) => speedCard(item, index, shelfIndex))
              .join('')}</div>
          </section>`
        : ''
    }

    ${
      jumpBack.length
        ? `<section class="section">
            ${sectionHeader('Jump back in')}
            <div class="shelf-row">${jumpBack
              .map((item, index) => card({ ...item, subtitle: item.artist, type: 'song' }, { queue: 'jump-back', index }))
              .join('')}</div>
          </section>`
        : ''
    }

    ${accountPlaylistShelf()}

    ${(home.shelves || []).map((shelf, index) => shelfRow(shelf, index)).join('')}

    <footer class="page-footer">
      <span>${icon('wave', 18)} Just Beat · a desktop YouTube Music client</span>
      <span>Streaming provided by YouTube · ${new Date().getFullYear()}</span>
    </footer>
  </div>`;
}

function chartCountryPicker(charts, country) {
  const countries = charts?.countries || [];
  if (!countries.length) return '';
  const current =
    (country && countries.find((entry) => entry.code === country)?.code) ||
    (charts?.selected && countries.find((entry) => entry.title === charts.selected)?.code) ||
    countries[0].code;
  return `<select class="select small chart-country" data-action="charts-country" aria-label="Chart country">
    ${countries
      .map(
        (entry) =>
          `<option value="${esc(entry.code)}" ${entry.code === current ? 'selected' : ''}>${esc(entry.title)}</option>`
      )
      .join('')}
  </select>`;
}

function chartArtistCard(item, index) {
  return `<div class="chart-artist">
    <span class="chart-rank">${index + 1}</span>
    ${card(item, { round: true, overlay: false })}
  </div>`;
}

function chartSection(shelf, index, action) {
  if (!shelf?.items?.length) return '';
  const artists = shelf.items[0]?.type === 'artist';
  return `<section class="section chart-shelf">
    ${sectionHeader(shelf.title, action || `<span class="section-hint">${artists ? 'Top 20' : 'YouTube Charts'}</span>`)}
    ${
      artists
        ? `<div class="chart-artists">${shelf.items
            .map((item, position) => chartArtistCard(item, position))
            .join('')}</div>`
        : `<div class="shelf-row">${shelf.items
            .map((item, position) => card(item, { queue: `explore-shelf-${index}`, index: position }))
            .join('')}</div>`
    }
  </section>`;
}

function moodChips(section) {
  if (!section?.items?.length) return '';
  return `<div class="chip-row">${section.items
    .map(
      (item) =>
        `<button class="chip mood-chip" data-action="open-mood" data-params="${esc(item.params)}" data-title="${esc(
          item.title
        )}">${esc(item.title)}</button>`
    )
    .join('')}</div>`;
}

function exploreError(message, action, label) {
  return `<div class="explore-error">
    ${icon('info', 18)}
    <span>${esc(message)}</span>
    <button class="text-btn" data-action="${esc(action)}">${esc(label || 'Retry')}</button>
  </div>`;
}

export function viewExplore() {
  const explore = state.explore || {};
  const charts = explore.charts;
  const moods = explore.moods || [];
  const picker = chartCountryPicker(charts, explore.country);
  const chartsLoading = explore.chartsLoading && !charts;
  const moodsLoading = explore.moodsLoading && !moods.length;

  const chartBody = chartsLoading
    ? skeletonCards(6)
    : explore.chartsError
      ? exploreError(explore.chartsError, 'reload-charts', 'Try again')
      : (charts?.shelves || []).length
        ? charts.shelves.map((shelf, index) => chartSection(shelf, index, index === 0 ? picker : '')).join('')
        : `<div class="empty-inline">${icon('wave', 22)}<span>No charts available right now.</span></div>`;

  const moodBody = moodsLoading
    ? skeletonCards(4)
    : explore.moodsError
      ? exploreError(explore.moodsError, 'reload-moods', 'Try again')
      : moods.map((section) => `<section class="section">
          ${sectionHeader(section.title)}
          ${moodChips(section)}
        </section>`).join('');

  return `<div class="page-pad explore-page">
    <header class="simple-head">
      <div><div class="eyebrow">${icon('compass', 15)} Explore</div><h1>Charts, moods, and genres</h1>
      <p>What's moving on YouTube Music right now.</p></div>
      <div class="head-actions">
        <button class="btn ghost" data-action="reload-explore">${icon('refresh', 17)} Refresh</button>
      </div>
    </header>

    ${chartBody}

    ${moodBody}

    <footer class="page-footer">
      <span>${icon('wave', 18)} Charts and moods come from YouTube Music</span>
      <span>Streaming provided by YouTube · ${new Date().getFullYear()}</span>
    </footer>
  </div>`;
}

export function viewMood({ mood, loading, error, title } = {}) {
  const heading = mood?.title || title || 'Mood';
  if (loading && !mood) {
    return `<div class="page-pad"><div class="skeleton-hero small"></div>${skeletonCards(8)}</div>`;
  }
  if (error) {
    return `<div class="page-pad"><div class="error-state">${icon('info', 28)}<h2>Could not load this mood</h2><p>${esc(
      error
    )}</p><button class="btn primary" data-action="retry-mood">${icon('refresh', 18)} Try again</button></div></div>`;
  }
  if (!mood) return `<div class="page-pad">${skeletonCards(8)}</div>`;
  const shelves = (mood.shelves || []).map((shelf, index) =>
    shelfRow(shelf, index, { queuePrefix: 'mood-shelf' })
  );
  return `<div class="page-pad">
    <header class="simple-head">
      <div><div class="eyebrow">${icon('compass', 15)} Explore</div><h1>${esc(heading)}</h1>
      <p>Playlists picked for this mood or genre.</p></div>
    </header>
    ${
      shelves.length
        ? shelves.join('')
        : `<div class="empty-inline">${icon('music', 22)}<span>Nothing here right now. Try another mood.</span></div>`
    }
  </div>`;
}

function genreChips() {
  const genres = [
    'Pop',
    'Hip-hop',
    'R&B',
    'Rock',
    'Electronic',
    'Jazz',
    'Classical',
    'Lo-fi',
    'K-pop',
    'J-pop',
    'Indie',
    'Metal',
  ];
  return `<div class="chip-row">${genres
    .map((genre) => `<button class="chip" data-action="search-genre" data-query="${esc(genre)}">${esc(genre)}</button>`)
    .join('')}</div>`;
}

export function viewSearch() {
  const search = state.search;
  if (!search.query) {
    const shelves = (state.home?.shelves || []).slice(0, 4);
    return `<div class="page-pad search-empty">
      <div class="search-hero">
        <div class="eyebrow">${icon('search', 15)} Search</div>
        <h1>What do you want to hear?</h1>
        <p>Songs, albums, artists, playlists — the whole archive is one search away.</p>
      </div>
      ${
        search.history.length
          ? `<section class="section">
              ${sectionHeader('Recent searches', `<button class="text-btn" data-action="clear-search-history">Clear</button>`)}
              <div class="chip-row">${search.history
                .map(
                  (query) =>
                    `<button class="chip recent" data-action="search-query" data-query="${esc(query)}">${icon(
                      'clock',
                      14
                    )}${esc(query)}<span class="chip-x" data-action="remove-search-history" data-query="${esc(
                      query
                    )}">${icon('close', 12)}</span></button>`
                )
                .join('')}</div>
            </section>`
          : ''
      }
      <section class="section">
        ${sectionHeader('Browse everything')}
        ${genreChips()}
      </section>
      ${
        shelves.length
          ? `<section class="section">
              ${sectionHeader('Start with a mood')}
              <div class="card-grid">${shelves
                .flatMap((shelf) => shelf.items.slice(0, 3))
                .slice(0, 8)
                .map((item, index) => card(item, { queue: `search-mood-${index}`, index }))
                .join('')}</div>
            </section>`
          : ''
      }
    </div>`;
  }

  if (search.loading) {
    return `<div class="page-pad"><div class="skeleton-hero small"></div>${skeletonRows(8)}</div>`;
  }
  if (search.error) {
    return `<div class="page-pad"><div class="error-state">${icon('info', 28)}<h2>Search failed</h2><p>${esc(
      search.error
    )}</p><button class="btn primary" data-action="retry-search">${icon('refresh', 18)} Try again</button></div></div>`;
  }
  const results = search.results;
  if (!results) return `<div class="page-pad">${skeletonRows(8)}</div>`;

  const filter = search.filter || 'all';
  const top = results.top;
  const songs = results.songs || [];
  const albums = results.albums || [];
  const artists = results.artists || [];
  const playlists = results.playlists || [];
  const total = results.all?.length || 0;

  const counts = {
    all: total,
    songs: songs.length,
    albums: albums.length,
    artists: artists.length,
    playlists: playlists.length,
  };
  const filters = [
    ['all', 'All'],
    ['songs', 'Songs'],
    ['albums', 'Albums'],
    ['artists', 'Artists'],
    ['playlists', 'Playlists'],
  ];

  const showSongs = filter === 'all' || filter === 'songs';
  const showAlbums = filter === 'all' || filter === 'albums';
  const showArtists = filter === 'all' || filter === 'artists';
  const showPlaylists = filter === 'all' || filter === 'playlists';
  const topPlayable = ['song', 'video', 'non_music_track', 'episode'].includes(top?.type);
  const topArtist = top?.type === 'artist';
  const moreSongs = filter === 'all' ? songs.slice(5) : songs;

  return `<div class="page-pad search-page">
    <div class="search-summary">
      <div><div class="eyebrow">${icon('search', 15)} Results for</div><h1>${esc(results.query)}</h1></div>
      <span class="section-hint">${total} matches</span>
    </div>
    <div class="chip-row filters">${filters
      .map(
        ([value, label]) =>
          `<button class="chip ${filter === value ? 'active' : ''}" data-action="search-filter" data-filter="${value}">${label}<span class="chip-count">${counts[value]}</span></button>`
      )
      .join('')}</div>

    ${
      total === 0
        ? `<div class="error-state">${icon('search', 28)}<h2>No results</h2><p>Try a different spelling or a broader search.</p></div>`
        : ''
    }

    ${
      filter === 'all' && top
        ? `<section class="top-result ${songs.length ? '' : 'solo'}">
            ${
              topArtist
                ? `<div class="top-result-card artist-top">
                    <div class="eyebrow">Top result</div>
                    <div class="top-result-body">
                      <button class="top-art top-art-link round" data-action="card" data-type="artist" data-id="${esc(
                        top.id
                      )}" data-title="${esc(top.title)}" data-artist="${esc(top.artist || '')}" data-thumb="${esc(
                        top.thumb || ''
                      )}" title="${esc(top.title)}" style="background:${placeholderGradient(top.id)}">
                        ${artImg(top, 'card', { loading: 'eager' })}
                      </button>
                      <div class="top-info">
                        <button class="top-info-link" data-action="card" data-type="artist" data-id="${esc(
                          top.id
                        )}" data-title="${esc(top.title)}" data-artist="${esc(top.artist || '')}" data-thumb="${esc(
                          top.thumb || ''
                        )}" title="${esc(top.title)}">
                          <span class="top-title">${esc(top.title)}</span>
                          <span class="top-sub">${esc(top.artist || top.subtitle || '')}</span>
                        </button>
                        ${artistTopActions(top)}
                      </div>
                    </div>
                  </div>`
                : `<button class="top-result-card" data-action="card" data-type="${esc(top.type)}" data-id="${esc(
                    top.id
                  )}" data-queue="search-top" data-index="0" data-title="${esc(top.title)}" data-artist="${esc(
                    top.artist || ''
                  )}" data-thumb="${esc(top.thumb || '')}" data-duration="${top.duration || 0}" data-explicit="${
                    top.explicit === true ? '1' : '0'
                  }" title="${esc(
                    top.title
                  )}">
                    <div class="eyebrow">Top result</div>
                    <div class="top-result-body">
                      <div class="top-art" style="background:${placeholderGradient(top.id)}">
                        ${artImg(top, 'card', { loading: 'eager' })}
                        <span class="top-play">${icon(topPlayable ? 'play' : 'arrowRight', 17)}</span>
                      </div>
                      <div class="top-info">
                        <h2>${titleContent(top)}</h2>
                        <p>${artistTextHtml(top.subtitle || top.artist || '', top)}</p>
                        <span class="type-badge">${esc(top.type)}</span>
                      </div>
                    </div>
                  </button>`
            }
            ${
              songs.length
                ? `<div class="top-songs">
                    ${sectionHeader('Songs', `<span class="section-hint">${songs.length}</span>`)}
                    ${trackRows(songs.slice(0, 5), { context: 'search', showAlbum: false })}
                  </div>`
                : ''
            }
          </section>`
        : ''
    }

    ${
      showArtists && artists.length
        ? `<section class="section">${sectionHeader(
            'Artists',
            `<span class="section-hint">${artists.length}</span>`
          )}<div class="${filter === 'artists' ? 'card-grid artists' : 'shelf-row artists'}">${artists
            .map((item, index) => artistCard(item, { queue: 'search-artists', index }))
            .join('')}</div></section>`
        : ''
    }

    ${
      showSongs && moreSongs.length
        ? `<section class="section">${sectionHeader(
            filter === 'songs' ? 'Songs' : 'More songs',
            `<span class="section-hint">${moreSongs.length}</span>`
          )}${trackRows(moreSongs, {
            context: 'search',
            showAlbum: false,
            startIndex: filter === 'all' ? 5 : 0,
          })}</section>`
        : ''
    }

    ${
      showAlbums && albums.length
        ? `<section class="section">${sectionHeader(
            'Albums',
            `<span class="section-hint">${albums.length}</span>`
          )}<div class="card-grid">${albums
            .map((item, index) => card(item, { queue: 'search-albums', index }))
            .join('')}</div></section>`
        : ''
    }

    ${
      showPlaylists && playlists.length
        ? `<section class="section">${sectionHeader(
            'Playlists',
            `<span class="section-hint">${playlists.length}</span>`
          )}<div class="card-grid">${playlists
            .map((item, index) => card(item, { queue: 'search-playlists', index }))
            .join('')}</div></section>`
        : ''
    }
  </div>`;
}

function renderAccountHistory() {
  const status = state.accountHistoryState;
  const tracks = state.accountHistory || [];
  if (status === 'loading' || status === 'idle') {
    return skeletonRows(6);
  }
  if (status === 'signedout') {
    return `<div class="empty-state">${icon('user', 34)}<h2>Sign in to see YouTube history</h2><p>Your account history is separate from the listening history stored on this PC.</p></div>`;
  }
  if (status === 'unsupported') {
    return `<div class="empty-state">${icon('clock', 34)}<h2>YouTube Music history is not available</h2><p>YouTube Music did not return a history page for this account. Your local listening history still works.</p></div>`;
  }
  if (status === 'error') {
    return `<div class="error-state">${icon('info', 28)}<h2>Could not load YouTube history</h2><p>${esc(
      state.accountHistoryError || 'The request failed.'
    )}</p><button class="btn primary" data-action="reload-account-history">${icon('refresh', 18)} Try again</button></div>`;
  }
  if (!tracks.length) {
    return `<div class="empty-state">${icon('clock', 34)}<h2>No YouTube history yet</h2><p>Play something on YouTube Music and it will appear here.</p></div>`;
  }
  return `<div class="library-liked-head"><div><h2>YouTube Music history</h2><p>${tracks.length} recent plays from your Google account</p></div><button class="btn ghost" data-action="reload-account-history">${icon(
    'refresh',
    16
  )} Refresh</button></div>${trackRows(tracks, { context: 'account-history' })}`;
}

const ACCOUNT_LIBRARY_TABS = [
  ['liked', 'Liked songs'],
  ['playlists', 'Playlists'],
  ['songs', 'Songs'],
  ['albums', 'Albums'],
  ['artists', 'Artists'],
];

function accountSignInState(title, detail) {
  return `<div class="empty-state">${icon('login', 34)}<h2>${esc(title)}</h2><p>${esc(
    detail
  )}</p><button class="btn primary" data-action="account-sign-in">${icon(
    'login',
    18
  )} Sign in to YouTube Music</button></div>`;
}

function accountLibraryHeader(title, detail, actions = '') {
  return `<div class="library-liked-head"><div><h2>${esc(title)}</h2><p>${esc(
    detail
  )}</p></div><div class="head-actions">${actions}</div></div>`;
}

function accountRefreshButton() {
  return `<button class="btn ghost" data-action="reload-account-tab">${icon(
    'refresh',
    16
  )} Refresh</button>`;
}

function accountLibraryError(title, error) {
  return `<div class="error-state">${icon('info', 28)}<h2>${esc(
    title
  )}</h2><p>${esc(error || 'The request failed.')}</p><button class="btn primary" data-action="reload-account-tab">${icon(
    'refresh',
    18
  )} Try again</button></div>`;
}

function renderAccountLiked() {
  const status = state.accountLikedState;
  if (status === 'loading' || status === 'idle') return skeletonRows(6);
  if (status === 'signedout') {
    return accountSignInState(
      'Sign in to see your liked songs',
      'Liked songs are read from your YouTube Music account and stay live; they are not copied into the library on this PC.'
    );
  }
  if (status === 'error') {
    return accountLibraryError('Could not load liked songs', state.accountLikedError);
  }
  const tracks = state.accountLiked || [];
  if (!tracks.length) {
    return `<div class="empty-state">${icon('heart', 34)}<h2>No liked songs yet</h2><p>Like a song on YouTube Music and it will appear here.</p></div>`;
  }
  const detail = `${tracks.length} liked song${tracks.length === 1 ? '' : 's'} · ${
    state.account.name || state.account.email || 'YouTube Music'
  }`;
  return `${accountLibraryHeader(
    'Liked songs',
    detail,
    `${accountRefreshButton()}<button class="btn primary" data-action="play-account-liked">${icon(
      'play',
      17
    )} Play all</button>`
  )}${trackRows(tracks, { context: 'account-liked' })}`;
}

function renderAccountLibrary(type) {
  const status = state.accountLibraryState[type] || 'idle';
  const error = state.accountLibraryError[type] || '';
  const labels = {
    playlists: 'Playlists',
    songs: 'Songs',
    albums: 'Albums',
    artists: 'Artists',
  };
  const title = labels[type] || 'Library';
  if (status === 'loading' || status === 'idle') {
    return type === 'songs' ? skeletonRows(6) : skeletonCards(4);
  }
  if (status === 'signedout') {
    return accountSignInState(
      `Sign in to see your ${title.toLowerCase()}`,
      'Your YouTube Music library stays live in your account. Just Beat only reads it while you are signed in.'
    );
  }
  if (status === 'error') {
    return accountLibraryError(`Could not load your ${title.toLowerCase()}`, error);
  }
  const items = state.accountLibrary[type] || [];
  if (!items.length) {
    const empty = {
      playlists: ['No saved playlists', 'Playlists you save on YouTube Music will appear here.'],
      songs: ['No songs in your library', 'Songs you like on YouTube Music will appear here.'],
      albums: ['No saved albums', 'Albums you save on YouTube Music will appear here.'],
      artists: ['No followed artists', 'Artists you follow on YouTube Music will appear here.'],
    }[type] || ['Nothing here yet', 'This library section is empty.'];
    return `<div class="empty-state">${icon(
      type === 'artists' ? 'user' : type === 'albums' ? 'disc' : type === 'songs' ? 'music' : 'playlist',
      34
    )}<h2>${esc(empty[0])}</h2><p>${esc(empty[1])}</p></div>`;
  }
  const countLabels = {
    playlists: ['playlist', 'playlists'],
    songs: ['song', 'songs'],
    albums: ['album', 'albums'],
    artists: ['artist', 'artists'],
  }[type] || ['item', 'items'];
  const detail = `${items.length} ${items.length === 1 ? countLabels[0] : countLabels[1]} · ${
    state.account.name || state.account.email || 'YouTube Music'
  }`;
  if (type === 'songs') {
    return `${accountLibraryHeader(
      title,
      detail,
      `${accountRefreshButton()}<button class="btn primary" data-action="play-account-songs">${icon(
        'play',
        17
      )} Play all</button>`
    )}${trackRows(items, { context: 'account-songs' })}`;
  }
  if (type === 'artists') {
    return `${accountLibraryHeader(title, detail, accountRefreshButton())}<div class="card-grid artists">${items
      .map((item, index) => card(item, { round: true, queue: 'account-library-artists', index }))
      .join('')}</div>`;
  }
  return `${accountLibraryHeader(title, detail, accountRefreshButton())}<div class="card-grid">${items
    .map((item, index) => card(item, { queue: `account-library-${type}`, index }))
    .join('')}</div>`;
}

function renderAccountLibraryTab(tab) {
  if (!state.account.signedIn) {
    return accountSignInState(
      'Sign in to browse your YouTube Music library',
      'Your account library is read live from YouTube Music. Nothing is copied into the library on this PC.'
    );
  }
  return tab === 'liked' ? renderAccountLiked() : renderAccountLibrary(tab);
}

export function viewLibrary() {
  const source = state.librarySource === 'account' ? 'account' : 'local';
  const tab = source === 'account' ? state.accountLibraryTab || 'liked' : state.libraryTab || 'playlists';
  const tabs =
    source === 'account'
      ? ACCOUNT_LIBRARY_TABS
      : [
          ['playlists', 'Playlists'],
          ['liked', 'Liked songs'],
          ['albums', 'Albums'],
          ['artists', 'Artists'],
          ['history', 'History'],
          ...(state.account.signedIn ? [['remote-history', 'YouTube history']] : []),
        ];
  const playlists = state.library.playlists;
  const liked = state.library.liked;
  const albums = state.library.savedAlbums;
  const artists = state.library.savedArtists;
  const history = state.library.history;

  let body = '';
  if (source === 'account') {
    body = renderAccountLibraryTab(tab);
  } else if (tab === 'playlists') {
    body = playlists.length
      ? `<div class="card-grid playlists">${playlists
          .map(
            (playlist, index) =>
              `<button class="card local-playlist" data-action="open-local-playlist" data-id="${esc(playlist.id)}">
                <div class="card-art" style="background:${placeholderGradient(playlist.id)}">
                  ${artImg(playlist, 'card')}
                  <span class="playlist-fallback art-fallback">${icon(playlistModeIcon(playlist), 34)}</span>
                  <span class="card-shade"></span>
                  <span class="card-play">${icon('play', 20)}</span>
                </div>
                <div class="card-title">${esc(playlist.name)}</div>
                <div class="card-sub">${playlist.tracks.length} song${playlist.tracks.length === 1 ? '' : 's'} ${playlistSyncBadge(
                  playlist,
                  { compact: true }
                )}${playlistDownloadBadge(playlist, { compact: true })}</div>
              </button>`
          )
          .join('')}
          <button class="card create-card" data-action="new-playlist">
            <div class="card-art">${icon('plus', 32)}</div>
            <div class="card-title">New playlist</div>
            <div class="card-sub">Build your own archive</div>
          </button></div>`
      : `<div class="empty-state">${icon('playlist', 34)}<h2>Your first playlist is waiting</h2><p>Collect the songs you love into a playlist. It all stays on this PC.</p><button class="btn primary" data-action="new-playlist">${icon(
          'plus',
          18
        )} Create playlist</button></div>`;
  } else if (tab === 'liked') {
    body = liked.length
      ? `<div class="library-liked-head"><div><h2>Liked songs</h2><p>${liked.length} songs in your collection</p></div><button class="btn primary" data-action="play-liked">${icon('play', 17)} Play all</button></div>${trackRows(liked, { context: 'liked' })}`
      : `<div class="empty-state">${icon('heart', 34)}<h2>Nothing liked yet</h2><p>Tap the heart on any song and it will live here.</p></div>`;
  } else if (tab === 'albums') {
    body = albums.length
      ? `<div class="card-grid">${albums.map((item, index) => card(item, { queue: 'library-albums', index })).join('')}</div>`
      : `<div class="empty-state">${icon('disc', 34)}<h2>No saved albums</h2><p>Save an album from its page to keep it close.</p></div>`;
  } else if (tab === 'artists') {
    body = artists.length
      ? `<div class="card-grid artists">${artists
          .map((item, index) => card(item, { round: true, queue: 'library-artists', index }))
          .join('')}</div>`
      : `<div class="empty-state">${icon('user', 34)}<h2>No saved artists</h2><p>Follow an artist and they will show up here.</p></div>`;
  } else if (tab === 'remote-history') {
    body = renderAccountHistory();
  } else {
    body = history.length
      ? `<div class="library-liked-head"><div><h2>Listening history</h2><p>${history.length} recent plays</p></div><button class="btn ghost" data-action="clear-history">${icon(
          'trash',
          16
        )} Clear</button></div>${trackRows(history, { context: 'history' })}`
      : `<div class="empty-state">${icon('clock', 34)}<h2>No history yet</h2><p>Play something and it will appear here.</p></div>`;
  }

  const accountName = state.account.name || state.account.email || 'your account';
  const sourceSwitch = `<div class="library-source" role="group" aria-label="Library source">
    <button class="library-source-option ${source === 'local' ? 'active' : ''}" data-action="library-source" data-source="local">${icon(
      'headphones',
      15
    )} This PC</button>
    <button class="library-source-option ${source === 'account' ? 'active' : ''}" data-action="library-source" data-source="account">${icon(
      'music',
      15
    )} YouTube Music</button>
  </div>`;
  const headerAction =
    source === 'local'
      ? `<button class="btn primary" data-action="new-playlist">${icon('plus', 18)} New playlist</button>`
      : state.account.signedIn
      ? `<button class="btn ghost" data-action="reload-account-tab">${icon('refresh', 16)} Refresh</button>`
      : '';
  const headerTitle = source === 'local' ? 'Everything you keep' : 'Your YouTube Music library';
  const headerDetail =
    source === 'local'
      ? `${liked.length} liked songs · ${playlists.length} playlists · ${albums.length} albums · ${artists.length} artists`
      : state.account.signedIn
      ? `${esc(accountName)} · Live from your account, never copied to this PC`
      : 'Sign in to browse your liked songs, playlists, albums and artists';

  return `<div class="page-pad">
    <header class="simple-head library-head">
      <div><div class="eyebrow">${icon(source === 'local' ? 'library' : 'music', 15)} ${
    source === 'local' ? 'Your library' : 'YouTube Music'
  }</div><h1>${headerTitle}</h1>
      <p>${headerDetail}</p></div>
      <div class="library-head-actions">${sourceSwitch}${headerAction}</div>
    </header>
    <div class="chip-row tabs">${tabs
      .map(
        ([value, label]) =>
          `<button class="chip ${tab === value ? 'active' : ''}" data-action="${
            source === 'account' ? 'account-library-tab' : 'library-tab'
          }" data-tab="${value}">${label}</button>`
      )
      .join('')}</div>
    <section class="section library-body">${body}</section>
  </div>`;
}

export function viewLiked() {
  const liked = state.library.liked;
  return `<div class="page-pad">
    ${pageHero({
      kicker: 'Collection',
      title: 'Liked songs',
      subtitle: `${liked.length} song${liked.length === 1 ? '' : 's'}`,
      description: 'Every track you have hearted, in one place.',
      iconName: 'heart',
      actions: `<button class="btn primary" data-action="play-liked" ${liked.length ? '' : 'disabled'}>${icon('play', 22)} Play all</button>
      <button class="btn ghost" data-action="shuffle-liked" ${liked.length ? '' : 'disabled'}>${icon(
        'shuffle',
        17
      )} Shuffle</button>`,
    })}
    <section class="section">${trackRows(liked, { context: 'liked' })}</section>
  </div>`;
}

export function playlistSyncBadge(playlist, { compact = false } = {}) {
  const compactClass = compact ? ' compact' : '';
  if (playlistAccountMismatch(playlist)) {
    return `<span class="sync-badge locked${compactClass}" title="${esc(
      playlistAccountLockReason(playlist)
    )}">${icon('lock', 10)} Locked</span>`;
  }
  const mode =
    playlist?.syncMode ||
    (playlist?.remotePlaylistId ? (playlist.remoteOwned ? 'on' : 'remote') : 'off');
  if (mode === 'remote') {
    // An owned mirror is editable and pushes changes back, so it reads as
    // synced. A playlist owned by someone else stays a read-only import.
    return playlist?.remoteOwned
      ? `<span class="sync-badge on${compactClass}">Synced</span>`
      : `<span class="sync-badge remote${compactClass}">From YouTube</span>`;
  }
  return mode === 'on'
    ? `<span class="sync-badge on${compactClass}">Synced</span>`
    : `<span class="sync-badge off${compactClass}">Local Only</span>`;
}

// A saved mirror only reads as downloaded while it still has offline tracks.
// Deleting its last download returns the row to the plain cloud icon.
export function playlistModeIcon(playlist) {
  if (playlist?.syncMode === 'on') return 'sync';
  if (playlist?.syncMode === 'remote') {
    const stats = playlistDownloadStats(playlist);
    return stats.downloaded > 0 || stats.active > 0 ? 'cloudDownload' : 'cloud';
  }
  return 'folder';
}

function downloadEntryFor(id) {
  return (state.downloads || []).find((entry) => entry.id === id) || null;
}

export function downloadEntriesForTracks(tracks) {
  const ids = new Set(
    (Array.isArray(tracks) ? tracks : []).map((track) => track?.id).filter(Boolean)
  );
  return (state.downloads || []).filter((entry) => ids.has(entry.id));
}

export function isTrackDownloaded(id) {
  const entry = downloadEntryFor(id);
  return Boolean(entry && entry.status === 'completed' && entry.exists !== false);
}

export function playlistDownloadStats(playlist) {
  const tracks = Array.isArray(playlist?.tracks) ? playlist.tracks : [];
  let downloaded = 0;
  let active = 0;
  for (const track of tracks) {
    if (isTrackDownloaded(track?.id)) downloaded += 1;
    const entry = downloadEntryFor(track?.id);
    if (entry && (entry.status === 'queued' || entry.status === 'downloading')) active += 1;
  }
  return {
    downloaded,
    active,
    total: tracks.length,
    complete: tracks.length > 0 && downloaded === tracks.length,
  };
}

// Sidebar rows are 34px tall, so the 2px bar sits inside the name column rather
// than adding a second line. It appears as soon as a track is queued, stays
// hidden at zero downloads, and is replaced by the count check when complete.
export function sidebarDownloadState(playlist) {
  const stats = playlistDownloadStats(playlist);
  const show = Boolean(stats.total && !stats.complete && (stats.downloaded > 0 || stats.active > 0));
  const percent = stats.total
    ? Math.min(100, Math.max(show ? 2 : 0, Math.round((stats.downloaded / stats.total) * 100)))
    : 0;
  return { ...stats, show, percent };
}

export function sidebarDownloadProgress(playlist) {
  const stats = sidebarDownloadState(playlist);
  return `<span class="side-playlist-progress" data-side-progress${
    stats.show ? '' : ' hidden'
  } role="progressbar" aria-valuemin="0" aria-valuemax="${stats.total}" aria-valuenow="${
    stats.downloaded
  }"${stats.show ? ` title="${stats.downloaded} of ${stats.total} downloaded"` : ''}><span style="width:${
    stats.percent
  }%"></span></span>`;
}

export function sidebarDownloadCheck(playlist) {
  const stats = playlistDownloadStats(playlist);
  return `<span class="side-playlist-done" data-side-done${
    stats.complete ? '' : ' hidden'
  } title="All tracks downloaded">${icon('check', 11)}</span>`;
}

export function playlistDownloadBadge(playlist, { compact = false } = {}) {
  const stats = playlistDownloadStats(playlist);
  if (!stats.total) return '';
  const compactClass = compact ? ' compact' : '';
  const size = compact ? 11 : 13;
  if (stats.complete) {
    return `<span class="download-badge complete${compactClass}" title="All tracks downloaded">${icon(
      'check',
      size
    )} Downloaded</span>`;
  }
  if (stats.downloaded > 0 || stats.active > 0) {
    return `<span class="download-badge partial${compactClass}" title="${stats.downloaded} of ${
      stats.total
    } tracks downloaded">${icon('download', size)} ${stats.downloaded}/${stats.total}</span>`;
  }
  return '';
}

export function playlistDownloadBanner(playlist) {
  if (!playlist?.id) return '';
  const stats = playlistDownloadStats(playlist);
  const activeEntries = (state.downloads || []).filter(
    (entry) =>
      entry.playlistId === playlist.id &&
      (entry.status === 'queued' || entry.status === 'downloading')
  );
  if (!activeEntries.length) return '';
  const percent = stats.total ? Math.round((stats.downloaded / stats.total) * 100) : 0;
  return `<div class="playlist-download-banner" data-playlist-download="${esc(playlist.id)}">
    <span class="spinner"></span>
    <div class="playlist-download-main">
      <strong>Downloading playlist… (${stats.downloaded}/${stats.total})</strong>
      <span>${activeEntries.length} track${activeEntries.length === 1 ? '' : 's'} in the queue</span>
      <div class="progress-track"><span style="width:${Math.max(2, percent)}%"></span></div>
    </div>
    <button class="btn ghost small" data-action="cancel-playlist-download" data-id="${esc(
      playlist.id
    )}">${icon('close', 14)} Cancel</button>
  </div>`;
}

export function playlistSyncStatus(playlist) {
  if (!playlist || playlist.syncMode === 'off') return '';
  // The lock does not depend on a sync attempt: show it as soon as the route
  // renders so a playlist from the previous account can never look editable.
  if (playlistAccountMismatch(playlist)) {
    return `<span class="playlist-sync muted" title="${esc(
      playlistAccountLockReason(playlist)
    )}">${icon('lock', 12)} ${esc(playlistAccountLockReason(playlist))}</span>`;
  }
  const info = state.playlistSync[playlist.id];
  if (!info) return '';
  if (info.state === 'syncing') return '<span class="playlist-sync syncing">Syncing…</span>';
  if (info.state === 'error') {
    if (info.retry === false) {
      return `<span class="playlist-sync error">${esc(info.message || 'Could not sync this playlist')}</span>`;
    }
    return `<button type="button" class="playlist-sync error retry" data-action="retry-playlist-sync" data-id="${esc(
      playlist.id
    )}">${esc(info.message || "Couldn't sync changes. Click to retry")}</button>`;
  }
  if (info.state === 'account-mismatch') {
    return `<span class="playlist-sync muted">Linked to ${esc(
      maskEmail(info.account || playlist.remoteAccountId) || 'another account'
    )}. Sign in to that account to sync.</span>`;
  }
  if (info.state === 'signed-out') {
    return '<span class="playlist-sync muted">Sign in to sync this playlist.</span>';
  }
  return '';
}

function playlistReorderLockButton(reorder) {
  if (!reorder) return '';
  const unlocked = Boolean(reorder.enabled && reorder.unlocked);
  const title = reorder.enabled
    ? unlocked
      ? 'Lock song reordering'
      : 'Unlock song reordering'
    : reorder.reason || 'This playlist cannot be reordered.';
  if (!reorder.enabled) {
    return `<button class="btn ghost icon reorder-lock" disabled title="${esc(
      title
    )}" aria-label="${esc(title)}" aria-disabled="true">${icon('lock', 18)}</button>`;
  }
  return `<button class="btn ghost icon reorder-lock${
    unlocked ? ' active' : ''
  }" data-action="toggle-playlist-reorder-lock" title="${esc(title)}" aria-label="${esc(
    title
  )}" aria-pressed="${unlocked}">${icon(unlocked ? 'lock_open' : 'lock', 18)}</button>`;
}

export function viewLocalPlaylist(playlist) {
  if (!playlist) {
    return `<div class="page-pad"><div class="error-state">${icon('info', 28)}<h2>Playlist not found</h2><p>It may have been deleted.</p><button class="btn primary" data-action="nav-library">Back to library</button></div></div>`;
  }
  const download = playlistDownloadStats(playlist);
  const reorder = playlistReorderState(playlist);
  const locked = playlistAccountMismatch(playlist);
  const lockReason = locked ? playlistAccountLockReason(playlist) : '';
  return `<div class="page-pad">
    ${pageHero({
      kicker: 'Playlist',
      title: playlist.name,
      subtitle: `${playlist.tracks.length} song${playlist.tracks.length === 1 ? '' : 's'}`,
      description: locked
        ? 'This playlist is locked to another account. You can still play it or remove it from this PC.'
        : playlist.description ||
          (playlist.syncMode === 'on'
            ? 'A playlist synced with YouTube Music.'
            : playlist.syncMode === 'remote'
              ? playlist.remoteOwned
                ? 'Your YouTube Music playlist. Adds, removals and renames sync back.'
                : 'A playlist saved from YouTube Music.'
              : 'A playlist from your own archive.'),
      thumb: playlist.thumb,
      badges: `${playlistSyncBadge(playlist)}<span id="playlistDownloadBadge">${playlistDownloadBadge(
        playlist
      )}</span><span class="playlist-sync-host" data-playlist-sync="${esc(
        playlist.id
      )}">${playlistSyncStatus(playlist)}</span>`,
      actions: `<button class="btn primary" data-action="play-local-playlist" data-id="${esc(playlist.id)}" ${
        playlist.tracks.length ? '' : 'disabled'
      }>${icon('play', 22)} Play</button>
      <button class="btn ghost" data-action="shuffle-local-playlist" data-id="${esc(playlist.id)}" ${
        playlist.tracks.length ? '' : 'disabled'
      }>${icon('shuffle', 17)} Shuffle</button>
      ${
        locked
          ? `<button class="btn ghost" disabled title="${esc(
              lockReason
            )}" aria-disabled="true">${icon('lock', 17)} Download</button>`
          : download.complete
            ? `<button class="btn ghost" disabled>${icon('check', 17)} Downloaded</button>`
            : `<button class="btn ghost" data-action="download-local-playlist" data-id="${esc(
                playlist.id
              )}" ${playlist.tracks.length ? '' : 'disabled'}>${icon('download', 17)} Download</button>`
      }
      ${
        download.downloaded || download.active
          ? `<button class="btn ghost danger" data-action="delete-playlist-downloads" data-id="${esc(
              playlist.id
            )}" title="Delete all downloaded songs in this playlist">${icon(
              'trash',
              17
            )} Delete downloads</button>`
          : ''
      }
      <button class="btn icon" data-action="local-playlist-menu" data-id="${esc(playlist.id)}" title="Playlist options">${icon(
        'more',
        18
      )}</button>
      ${playlistReorderLockButton(reorder)}`,
    })}
    <div id="playlistDownloadBanner">${playlistDownloadBanner(playlist)}</div>
    <section class="section">
      ${
        playlist.tracks.length
          ? trackRows(playlist.tracks, { context: `local:${playlist.id}`, reorder })
          : `<div class="empty-state">${icon('playlist', 34)}<h2>This playlist is empty</h2><p>Use the ••• menu on any song to add it here.</p><button class="btn primary" data-action="nav-search">${icon(
              'search',
              17
            )} Find songs</button></div>`
      }
    </section>
  </div>`;
}

export function viewRemotePlaylist(page) {
  const mirror =
    state.library.playlists.find((entry) => entry.remotePlaylistId === page.remotePlaylistId) || null;
  const saved = Boolean(mirror);
  const owned = isOwnedPlaylistPage(page);
  const mirrorLocked = Boolean(mirror && playlistAccountMismatch(mirror));
  // An owned live page can be reordered before it has a local mirror; the
  // server creates one and pushes the move. A read-only or non-owned page has
  // no handle at all.
  const reorder = owned ? livePageReorderState(page) : null;
  // Owned and system playlists have no bookmark toggle upstream. An owned page
  // still gets a local mirror through Download (the batch route marks it owned),
  // so it does not need a Save action of its own. A mirror that already exists
  // can always be removed, unless it belongs to another account; then the lock
  // keeps the page read-only and the mirror can be removed from the Library.
  const canSave =
    !mirrorLocked &&
    !owned &&
    (saved || (!isSystemPlaylistId(page.remotePlaylistId) && page.savable !== false));
  const download = mirror ? playlistDownloadStats(mirror) : null;
  const downloadAction = mirror
    ? mirrorLocked
      ? `<button class="btn ghost" disabled title="${esc(
          playlistAccountLockReason(mirror)
        )}" aria-disabled="true">${icon('lock', 17)} Download</button>`
      : download.complete
        ? `<button class="btn ghost" disabled>${icon('check', 17)} Downloaded</button>`
        : `<button class="btn ghost" data-action="download-local-playlist" data-id="${esc(
            mirror.id
          )}">${icon('download', 17)} Download</button>`
    : canSave
      ? `<button class="btn ghost" data-action="save-download-remote-playlist">${icon(
          'download',
          17
        )} Save &amp; download</button>`
      : page.tracks.length
        ? `<button class="btn ghost" data-action="download-remote-page">${icon(
            'download',
            17
          )} Download</button>`
        : '';
  // An owned playlist can be deleted even when it has no local mirror yet. The
  // menu is the same affordance local playlists use, so the action is in one
  // predictable place next to Download.
  const menuAction =
    owned && !mirrorLocked
      ? `<button class="btn icon" data-action="remote-playlist-menu" title="Playlist options" aria-label="Playlist options">${icon(
          'more',
          18
        )}</button>`
      : '';
  return `<div class="page-pad">
    ${pageHero({
      kicker: 'Playlist',
      title: page.title,
      subtitle: page.subtitle,
      description: page.description,
      meta: page.meta,
      thumb: page.thumb,
      badges: mirror
        ? `<span id="playlistDownloadBadge">${playlistDownloadBadge(
            mirror
          )}</span><span class="playlist-sync-host" data-playlist-sync="${esc(
            mirror.id
          )}">${playlistSyncStatus(mirror)}</span>`
        : '',
      actions: `<button class="btn primary" data-action="play-page" ${page.tracks.length ? '' : 'disabled'}>${icon('play', 22)} Play</button>
      <button class="btn ghost" data-action="shuffle-page" ${page.tracks.length ? '' : 'disabled'}>${icon(
        'shuffle',
        17
      )} Shuffle</button>
      ${
        canSave
          ? `<button class="btn ghost ${saved ? 'active' : ''}" data-action="save-remote-playlist" data-saved="${
              saved ? '1' : '0'
            }">${icon(saved ? 'check' : 'plus', 17)} ${saved ? 'Saved' : 'Save to library'}</button>`
          : ''
      }
      ${downloadAction}
      ${
        mirror && (download.downloaded || download.active)
          ? `<button class="btn ghost danger" data-action="delete-playlist-downloads" data-id="${esc(
              mirror.id
            )}" title="Delete all downloaded songs in this playlist">${icon(
              'trash',
              17
            )} Delete downloads</button>`
          : ''
      }
      ${menuAction}
      ${playlistReorderLockButton(reorder)}`,
    })}
    <div id="playlistDownloadBanner">${mirror ? playlistDownloadBanner(mirror) : ''}</div>
    <section class="section">${trackRows(page.tracks, { context: 'page', reorder })}</section>
  </div>`;
}

export function viewAlbum(page) {
  const saved = state.savedAlbumIds.has(page.id);
  const albumDownloads = downloadEntriesForTracks(page.tracks);
  return `<div class="page-pad">
    ${pageHero({
      kicker: 'Album',
      title: page.title,
      subtitle: page.subtitle,
      description: page.description,
      meta: page.meta,
      thumb: page.thumb,
      actions: `<button class="btn primary" data-action="play-page" ${page.tracks.length ? '' : 'disabled'}>${icon('play', 22)} Play</button>
      <button class="btn ghost" data-action="shuffle-page" ${page.tracks.length ? '' : 'disabled'}>${icon(
        'shuffle',
        17
      )} Shuffle</button>
      <button class="btn ghost ${saved ? 'active' : ''}" data-action="save-album" data-id="${esc(page.id)}">${icon(
        saved ? 'check' : 'plus',
        17
      )} ${saved ? 'Saved' : 'Save'}</button>
      <button class="btn ghost" data-action="download-album" ${page.tracks.length ? '' : 'disabled'}>${icon(
        'download',
        17
      )} Download</button>
      ${
        albumDownloads.length
          ? `<button class="btn ghost danger" data-action="delete-album-downloads" data-id="${esc(
              page.id
            )}" title="Delete all downloaded songs from this album">${icon(
              'trash',
              17
            )} Delete downloads</button>`
          : ''
      }`,
    })}
    <section class="section">
      <div class="track-table-head"><span>#</span><span></span><span></span><span>Title</span><span>Album</span><span>Time</span><span></span><span></span></div>
      ${trackRows(page.tracks, { context: 'page' })}
    </section>
    ${
      page.artist
        ? `<section class="section artist-strip">
            <button class="artist-chip" data-action="open-artist" data-id="${esc(
              page.artistId
            )}" data-name="${esc(page.artist)}">
              <span class="artist-chip-art">${icon('user', 18)}</span>
              <span><small>Artist</small><strong>${esc(page.artist)}</strong></span>
              ${icon('chevronRight', 18)}
            </button>
          </section>`
        : ''
    }
    ${(page.shelves || []).map((shelf, index) => shelfRow(shelf, `page-${index}`)).join('')}
  </div>`;
}

export function viewArtist(page) {
  const saved = state.savedArtistIds.has(page.id);
  return `<div class="page-pad artist-page">
    ${pageHero({
      kicker: 'Artist',
      title: page.title,
      subtitle: page.subtitle,
      description: page.description,
      meta: page.meta,
      thumb: page.thumb,
      round: true,
      actions: `<button class="btn primary" data-action="play-page" ${page.tracks.length ? '' : 'disabled'}>${icon('play', 22)} Play</button>
      <button class="btn ghost" data-action="shuffle-page" ${page.tracks.length ? '' : 'disabled'}>${icon(
        'shuffle',
        17
      )} Shuffle</button>
      <button class="btn ghost ${saved ? 'active' : ''}" data-action="save-artist" data-id="${esc(page.id)}">${icon(
        saved ? 'check' : 'plus',
        17
      )} ${saved ? 'Following' : 'Follow'}</button>`,
    })}
    <section class="section">
      ${sectionHeader('Top songs')}
      ${trackRows(page.tracks, { context: 'page', showAlbum: true })}
    </section>
    ${(page.shelves || []).map((shelf, index) => shelfRow(shelf, `artist-${index}`)).join('')}
  </div>`;
}

export function downloadStatusText(entry) {
  if (entry.status === 'completed') return entry.exists === false ? 'File missing' : 'Downloaded';
  if (entry.status === 'downloading') return `${Math.round(entry.progress || 0)}%`;
  if (entry.status === 'queued') return entry.position ? `Queued · #${entry.position}` : 'Queued';
  if (entry.status === 'error') return 'Failed';
  if (entry.status === 'cancelled') return 'Cancelled';
  return 'Interrupted';
}

export function viewDownloads() {
  const downloads = state.downloads || [];
  const completed = downloads.filter((entry) => entry.status === 'completed');
  const totalSize = completed.reduce((sum, entry) => sum + (entry.size || 0), 0);
  return `<div class="page-pad">
    <header class="simple-head downloads-head">
      <div><div class="eyebrow">${icon('download', 15)} Offline</div><h1>Downloads</h1>
      <p>${completed.length} track${completed.length === 1 ? '' : 's'} · ${fmtBytes(totalSize)} on disk</p></div>
      <div class="head-actions">
        <button class="btn ghost" data-action="refresh-downloads">${icon('refresh', 17)} Refresh</button>
        <button class="btn ghost" data-action="open-download-folder">${icon('folder', 17)} Open folder</button>
        <button class="btn ghost danger" data-action="clear-downloads" ${
          downloads.length ? '' : 'disabled'
        }>${icon('trash', 17)} Delete all</button>
      </div>
    </header>
    <div class="download-path">${icon('folder', 15)}<span>${esc(state.settings.downloadDir || 'Music\\Just Beat')}</span></div>
    ${
      downloads.length
        ? `<div class="download-list">${downloads
            .map((entry) => {
              const status = downloadStatusText(entry);
              return `<div class="download-row ${entry.status}" data-id="${esc(entry.id)}" data-status="${esc(
                entry.status
              )}">
                <div class="download-art">${artImg(
                  { id: entry.id, thumb: entry.thumb, displayThumb: entry.cover },
                  'list'
                )}<span class="art-fallback">${icon('music', 18)}</span></div>
                <div class="download-main"><div class="track-title">${titleContent(entry)}</div>
                <div class="track-sub">${artistLinks(entry)} · ${status}${
                  entry.size ? ` · ${fmtBytes(entry.size)}` : ''
                }</div>
                ${
                  entry.status === 'downloading'
                    ? `<div class="progress-track"><span style="width:${Math.max(2, entry.progress || 0)}%"></span></div>`
                    : ''
                }
                ${entry.error ? `<div class="download-error">${esc(entry.error)}</div>` : ''}
                </div>
                <div class="download-actions">
                  ${
                    entry.status === 'completed'
                      ? `<button class="icon-btn" data-action="play-download" data-id="${esc(entry.id)}" title="Play offline">${icon('play', 17)}</button>`
                      : ''
                  }
                  ${
                    entry.status === 'downloading' || entry.status === 'queued'
                      ? `<button class="icon-btn" data-action="cancel-download" data-id="${esc(entry.id)}" title="Cancel">${icon(
                          'close',
                          17
                        )}</button>`
                      : `<button class="icon-btn" data-action="delete-download" data-id="${esc(entry.id)}" title="Remove">${icon(
                          'trash',
                          17
                        )}</button>`
                  }
                </div>
              </div>`;
            })
            .join('')}</div>`
        : `<div class="empty-state">${icon('download', 34)}<h2>No downloads yet</h2><p>Use the ••• menu on a song and choose “Download” to keep it offline.</p></div>`
    }
  </div>`;
}

function settingRow(label, description, control) {
  return `<div class="setting-row"><div class="setting-text"><strong>${esc(label)}</strong>${
    description ? `<span>${esc(description)}</span>` : ''
  }</div><div class="setting-control">${control}</div></div>`;
}

function toggle(key, value) {
  return `<button class="toggle ${value ? 'on' : ''}" data-action="toggle-setting" data-key="${esc(
    key
  )}" role="switch" aria-checked="${value}"><span></span></button>`;
}

function selectSetting(key, value, options, { number = false } = {}) {
  return `<select class="select" data-action="select-setting" data-key="${esc(key)}"${
    number ? ' data-number="true"' : ''
  }>${options
    .map(
      ([optionValue, label]) =>
        `<option value="${esc(optionValue)}" ${
          String(value) === String(optionValue) ? 'selected' : ''
        }>${esc(label)}</option>`
    )
    .join('')}</select>`;
}

const DISCORD_DETAIL_SOURCES = [
  ['song', 'Song title'],
  ['artist', 'Artist name'],
  ['album', 'Album name'],
];

const DISCORD_STATE_SOURCES = [
  ['artist', 'Artist name'],
  ['song', 'Song title'],
  ['album', 'Album name'],
];

const DISCORD_LARGE_TEXT_SOURCES = [
  ['album', 'Album name'],
  ['song', 'Song title'],
  ['artist', 'Artist name'],
];

const DISCORD_STATUS_OPTIONS = [
  ['online', 'Online'],
  ['idle', 'Idle'],
  ['dnd', 'Do Not Disturb'],
  ['streaming', 'Streaming'],
];

const DISCORD_ACTIVITY_LABELS = {
  0: 'Playing',
  2: 'Listening to',
  3: 'Watching',
  5: 'Competing in',
};

const DISCORD_STATUS_LABELS = {
  online: 'Online',
  idle: 'Idle',
  dnd: 'Do Not Disturb',
  streaming: 'Streaming',
};

function discordChoice(value, allowed, fallback) {
  const choice = String(value || '').trim().toLowerCase();
  return allowed.includes(choice) ? choice : fallback;
}

// The status connection line and its warning are patched in place when a
// Discord status update arrives. They are exported so app.js can refresh just
// these two spots instead of re-rendering the whole Settings page.
export function discordConnectionLine() {
  const gateway = state.discord?.gateway || {};
  if (gateway.needsReconnect) return 'Reconnect to enable account status updates';
  const presenceStatus = discordChoice(
    state.settings?.discordPresenceStatus,
    ['online', 'idle', 'dnd', 'streaming'],
    'online'
  );
  const statusLabel = DISCORD_STATUS_LABELS[presenceStatus] || DISCORD_STATUS_LABELS.online;
  return gateway.ready ? `Connected \u00b7 Status: ${statusLabel}` : 'Connected to Discord';
}

export function discordGatewayNote() {
  const gateway = state.discord?.gateway || {};
  if (gateway.needsReconnect) {
    return `<p class="discord-gateway-note">${icon(
      'info',
      14
    )} Account status updates need one more Discord permission. Log out, then connect Discord again to grant it.</p>`;
  }
  if (gateway.statusError) {
    return `<p class="discord-gateway-note">${icon(
      'info',
      14
    )} Discord did not accept the account status change. The activity card still works.</p>`;
  }
  return '';
}

function discordAlbum(item) {
  const album = item?.album;
  const value = typeof album === 'object' ? album?.name : album;
  return String(value || '').trim();
}

function discordSourceText(source, item) {
  const title = String(item?.title || '').trim();
  const artist = String(item?.artist || '').trim();
  const album = discordAlbum(item);
  if (source === 'artist') return artist || title;
  if (source === 'album') return album || title;
  return title || artist;
}

function discordPreviewTrack() {
  return {
    id: '',
    title: 'Midnight City',
    artist: 'M83',
    album: "Hurry Up, We're Dreaming",
    duration: 243,
    thumb: 'https://i.ytimg.com/vi/dX3k_QDnzHE/hqdefault.jpg',
  };
}

export function discordPreviewCard() {
  const current = state.player.current;
  const track = current?.title ? current : discordPreviewTrack();
  const live = Boolean(current?.title);
  const playing = live ? state.player.playing === true : true;
  const settings = state.settings || {};
  const activityType = [0, 2, 3, 5].includes(Number(settings.discordActivityType))
    ? Number(settings.discordActivityType)
    : 2;
  const presenceStatus = discordChoice(
    settings.discordPresenceStatus,
    ['online', 'idle', 'dnd', 'streaming'],
    'online'
  );
  const detailsSource = discordChoice(settings.discordDetailsSource, ['song', 'artist', 'album'], 'song');
  const stateSource = discordChoice(settings.discordStateSource, ['artist', 'song', 'album'], 'artist');
  const largeTextSource = discordChoice(
    settings.discordLargeTextSource,
    ['album', 'song', 'artist'],
    'album'
  );
  const details = discordSourceText(detailsSource, track) || track.title;
  const stateText = discordSourceText(stateSource, track) || track.artist;
  const largeText = discordSourceText(largeTextSource, track) || discordAlbum(track) || track.title;

  const lines = [`<strong class="discord-preview-details">${esc(details)}</strong>`];
  if (stateText && stateText !== details) {
    lines.push(`<span class="discord-preview-state">${esc(stateText)}</span>`);
  }
  if (largeText && largeText !== details && largeText !== stateText) {
    lines.push(`<span class="discord-preview-large-text">${esc(largeText)}</span>`);
  }

  const duration = live
    ? Number(track.duration) || Number(state.player.duration) || 243
    : 243;
  const position = live
    ? Math.max(0, Math.min(Number(state.player.time) || 0, duration))
    : 84;
  const progress = duration > 0 ? Math.max(2, Math.min(100, (position / duration) * 100)) : 35;

  const largeMode = discordChoice(settings.discordLargeImage, ['album', 'app'], 'album');
  const largeImage =
    largeMode === 'app' || !artPrimary(track, 'player')
      ? `<img src="assets/icon.png" alt="">`
      : artImg(track, 'player', { loading: 'eager', immediate: true });
  const smallMode = discordChoice(settings.discordSmallImage, ['playpause', 'artist'], 'playpause');
  const artistArt = live ? discordArtistThumb(track) : '';
  const smallArtwork = smallMode === 'artist' && playing && artistArt;
  const smallImage = smallArtwork
    ? `${icon(playing ? 'play' : 'pause', 15)}${artImg(artistArt, 'card', {
        loading: 'eager',
        immediate: true,
      })}`
    : icon(playing ? 'play' : 'pause', 17);

  const typeLabel = DISCORD_ACTIVITY_LABELS[activityType] || DISCORD_ACTIVITY_LABELS[2];
  const statusLabel = DISCORD_STATUS_LABELS[presenceStatus] || DISCORD_STATUS_LABELS.online;
  const buttonUrl = /^[A-Za-z0-9_-]{11}$/.test(String(track.id || ''))
    ? `https://music.youtube.com/watch?v=${track.id}`
    : 'https://music.youtube.com';

  return `<div class="discord-preview" data-discord-preview>
    <div class="discord-preview-top">
      <span class="discord-status-dot ${presenceStatus}" title="${esc(statusLabel)}" aria-label="${esc(
    statusLabel
  )}"></span>
      <span>${esc(typeLabel)} Just Beat</span>
    </div>
    <div class="discord-preview-main">
      <div class="discord-preview-art">
        ${largeImage}
        <span class="discord-preview-small">${smallImage}</span>
      </div>
      <div class="discord-preview-info">
        ${lines.join('')}
        <div class="discord-preview-progress"><i style="width:${progress.toFixed(1)}%"></i></div>
        <div class="discord-preview-times"><span>${esc(fmtTime(position))}</span><span>${esc(
    fmtTime(duration)
  )}</span></div>
      </div>
    </div>
    <button class="discord-preview-button" data-action="open-link" data-url="${esc(
      buttonUrl
    )}">${icon('play', 14)} Listen on YouTube Music</button>
  </div>`;
}

function discordPreviewSection() {
  return `<div class="discord-preview-wrap">
    <div class="discord-preview-head"><strong>Preview</strong><span>${
      state.player.current?.title ? 'Live activity preview' : 'Sample activity'
    }</span></div>
    ${discordPreviewCard()}
  </div>`;
}

export const EQ_PRESETS = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  Vocal: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
  Rock: [4, 3, 2, 0, -1, -1, 1, 2, 3, 4],
  Pop: [2, 1, 0, 1, 3, 3, 2, 1, 0, 0],
  Jazz: [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  Classical: [3, 2, 1, 0, 0, 0, -1, -2, -2, -3],
  Electronic: [5, 4, 2, 0, -2, 2, 1, 2, 4, 5],
};

function accountSettingsCard() {
  const account = state.account || {};
  const encryption = account.encryption || { available: true, reason: '' };
  if (account.signedIn) {
    const initial = String(account.name || account.email || '?').trim().charAt(0).toUpperCase() || '?';
    return `<section class="settings-card account-card">
      <h2>${icon('user', 18)} Account</h2>
      <div class="account-profile">
        <div class="avatar account-avatar">${esc(initial)}</div>
        <div class="account-identity">
          <strong>${esc(account.name || 'YouTube Music account')}</strong>
          <span>${esc(account.email || '')}</span>
          ${account.channelHandle ? `<span class="account-handle">${esc(account.channelHandle)}</span>` : ''}
        </div>
        <div class="account-actions">
          <button class="btn ghost small" data-action="account-switch" ${account.busy ? 'disabled' : ''}>${icon(
            'swap',
            15
          )} Switch</button>
          <button class="btn ghost danger small" data-action="account-sign-out" ${account.busy ? 'disabled' : ''}>${icon(
            'logout',
            15
          )} Sign out</button>
        </div>
      </div>
      ${settingRow(
        'More content',
        'This can influence what content you see and for example shows premium-only albums if you are logged in with a Premium account',
        toggle('useLoginForBrowse', state.settings.useLoginForBrowse)
      )}
      <p class="account-note">${icon('info', 14)} Likes, follows, album saves and playlist edits are sent to YouTube Music when signed in with “More content” on; otherwise they stay on this PC. Playback still streams anonymously.</p>
    </section>`;
  }
  const blocked = !encryption.available;
  return `<section class="settings-card account-card">
    <h2>${icon('user', 18)} Account</h2>
    <div class="account-profile signed-out">
      <div class="avatar account-avatar ghost">${icon('user', 18)}</div>
      <div class="account-identity">
        <strong>Not signed in</strong>
        <span>Connect a Google account to see your YouTube Music playlists and history in Just Beat.</span>
      </div>
      <div class="account-actions">
        <button class="btn primary" data-action="account-sign-in" ${blocked || account.busy ? 'disabled' : ''}>${icon(
          'login',
          16
        )} Sign in with Google</button>
      </div>
    </div>
    ${
      blocked
        ? `<p class="account-warning">${icon('info', 14)} ${esc(
            encryption.reason || 'Encrypted session storage is unavailable on this system.'
          )}</p>`
        : ''
    }
    <p class="account-note">${icon('info', 14)} Just Beat never sees your password. The YouTube session is stored encrypted on this PC.</p>
  </section>`;
}

function discordSettingsCard() {
  const discord = state.discord || {};
  const profile = discord.profile || {};
  const encryption = discord.encryption || { available: true, reason: '' };
  const blocked = !encryption.available;
  const busy = Boolean(discord.busy);
  const activityType = [0, 2, 3, 5].includes(Number(state.settings.discordActivityType))
    ? Number(state.settings.discordActivityType)
    : 2;
  const presenceStatus = discordChoice(
    state.settings.discordPresenceStatus,
    ['online', 'idle', 'dnd', 'streaming'],
    'online'
  );
  const detailsSource = discordChoice(
    state.settings.discordDetailsSource,
    ['song', 'artist', 'album'],
    'song'
  );
  const stateSource = discordChoice(
    state.settings.discordStateSource,
    ['artist', 'song', 'album'],
    'artist'
  );
  const largeTextSource = discordChoice(
    state.settings.discordLargeTextSource,
    ['album', 'song', 'artist'],
    'album'
  );
  const largeImage = discordChoice(state.settings.discordLargeImage, ['album', 'app'], 'album');
  const smallImage = discordChoice(
    state.settings.discordSmallImage,
    ['playpause', 'artist'],
    'playpause'
  );
  if (discord.loggedIn) {
    const name = profile.displayName || profile.globalName || profile.username || 'Discord account';
    const handle = profile.username ? `@${profile.username}` : '';
    return `<section class="settings-card discord-card" data-discord-signed-in="true">
      <h2>${icon('headphones', 18)} Discord Rich Presence</h2>
      <div class="account-profile discord-profile">
        <div class="avatar account-avatar discord-avatar">${
          profile.avatarUrl
            ? `<img src="${esc(profile.avatarUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
            : icon('headphones', 20)
        }</div>
        <div class="account-identity">
          <strong>${esc(name)}</strong>
          ${handle ? `<span class="discord-handle">${esc(handle)}</span>` : ''}
          <span data-discord-connection>${esc(discordConnectionLine())}</span>
        </div>
        <div class="account-actions">
          <button class="btn ghost danger small" data-action="discord-logout" ${
            busy ? 'disabled' : ''
          }>${icon('logout', 15)} Log out</button>
        </div>
      </div>
      <div data-discord-gateway-note>${discordGatewayNote()}</div>
      ${settingRow(
        'Enable Rich Presence',
        'Show the song you are listening to on your Discord profile.',
        toggle('discordRpcEnabled', state.settings.discordRpcEnabled)
      )}
      ${settingRow(
        'Show when paused',
        'Keep the activity visible while playback is paused.',
        toggle('discordShowPaused', state.settings.discordShowPaused !== false)
      )}
      ${settingRow(
        'Activity type',
        'How Discord labels the activity. Listening is the default.',
        selectSetting(
          'discordActivityType',
          activityType,
          [
            [2, 'Listening'],
            [0, 'Playing'],
            [3, 'Watching'],
            [5, 'Competing'],
          ],
          { number: true }
        )
      )}
      ${settingRow(
        'Activity status',
        'Sets your Discord account status while Rich Presence is on. Streaming keeps you Online; the activity type labels the card.',
        selectSetting('discordPresenceStatus', presenceStatus, DISCORD_STATUS_OPTIONS)
      )}
      ${settingRow(
        'Details line 1',
        'The first text line on your Discord activity.',
        selectSetting('discordDetailsSource', detailsSource, DISCORD_DETAIL_SOURCES)
      )}
      ${settingRow(
        'State line 2',
        'The second text line on your Discord activity.',
        selectSetting('discordStateSource', stateSource, DISCORD_STATE_SOURCES)
      )}
      ${settingRow(
        'Large text',
        'The tooltip on the large artwork. Album name is the default.',
        selectSetting('discordLargeTextSource', largeTextSource, DISCORD_LARGE_TEXT_SOURCES)
      )}
      ${settingRow(
        'Large image',
        'Album artwork uses the track cover; App logo uses the desktop icon.',
        selectSetting(
          'discordLargeImage',
          largeImage,
          [
            ['album', 'Album artwork'],
            ['app', 'App logo'],
          ]
        )
      )}
      ${settingRow(
        'Small image',
        'Artist artwork falls back to the play/pause icon when it is unavailable.',
        selectSetting(
          'discordSmallImage',
          smallImage,
          [
            ['playpause', 'Play/Pause icon'],
            ['artist', 'Artist artwork'],
          ]
        )
      )}
      ${discordPreviewSection()}
      <p class="account-note">${icon(
        'info',
        14
      )} Rich Presence uses Discord's local RPC for the activity card and Discord's social presence connection for your account status. Streaming keeps you Online and only changes the activity label. The <code>play</code> and <code>pause</code> Art Assets live in the Discord Developer Portal; the app logo, album and artist artwork are registered as external images. Your Discord token is stored encrypted on this PC and never leaves the main process. Discord does not officially support third-party user-session presence, so use this at your own risk.</p>
    </section>`;
  }
  return `<section class="settings-card discord-card" data-discord-signed-in="false">
    <h2>${icon('headphones', 18)} Discord Rich Presence</h2>
    <div class="account-profile signed-out discord-profile">
      <div class="avatar account-avatar discord-avatar ghost">${icon('headphones', 20)}</div>
      <div class="account-identity">
        <strong>Not connected</strong>
        <span>Connect Discord to show what you are listening to with Just Beat.</span>
      </div>
      <div class="account-actions">
        <button class="btn primary" data-action="discord-login" ${
          blocked || busy ? 'disabled' : ''
        }>${icon('link', 16)} Connect Discord</button>
      </div>
    </div>
    ${
      blocked
        ? `<p class="account-warning">${icon('info', 14)} ${esc(
            encryption.reason || 'Encrypted session storage is unavailable on this system.'
          )}</p>`
        : ''
    }
    ${discordPreviewSection()}
    <p class="account-note">${icon(
      'info',
      14
    )} Sign-in opens Discord in your browser. Just Beat only asks to identify your Discord account and use Rich Presence; it never sees your password. Rich Presence stays off until you enable it.</p>
  </section>`;
}

export function viewSettings() {
  const settings = state.settings;
  const eq = settings.eq || { gains: Array(10).fill(0), preamp: 0, enabled: false, preset: 'Flat' };
  const frequencies = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  const swatches = ['#f2c46d', '#c4b5fd', '#93c5fd', '#86efac', '#d8f26b', '#fca5a5', '#f9a8d4', '#a7f3d0'];
  const statsMinutes = Math.round((state.stats.seconds || 0) / 60);
  const imageCache = state.cache?.image;
  const cacheUsage = imageCache
    ? imageCache.limit === 0
      ? 'Off'
      : `${fmtBytes(imageCache.size)} of ${fmtBytes(imageCache.limit)}`
    : 'Checking…';
  const cacheLimits = [0, 100, 200, 500, 1000, 2048];
  const currentLimit = Number.isFinite(Number(settings.imageCacheLimit))
    ? Number(settings.imageCacheLimit)
    : 200;
  if (!cacheLimits.includes(currentLimit)) cacheLimits.push(currentLimit);
  cacheLimits.sort((a, b) => a - b);

  const audioCache = state.cache?.audio;
  const audioUsage = audioCache
    ? audioCache.limit === 0
      ? 'Off'
      : `${fmtBytes(audioCache.size)} of ${audioCache.limit < 0 ? 'unlimited' : fmtBytes(audioCache.limit)}`
    : 'Checking…';
  const audioLimits = [0, 256, 512, 1024, 2048, 4096];
  const currentAudioLimit = Number.isFinite(Number(settings.songCacheLimit))
    ? Number(settings.songCacheLimit)
    : 1024;
  if (!audioLimits.includes(currentAudioLimit)) audioLimits.push(currentAudioLimit);
  audioLimits.sort((a, b) => a - b);
  const audioLimitLabel = (mb) =>
    mb < 0 ? 'Unlimited' : mb === 0 ? 'Off' : mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`;

  return `<div class="page-pad settings-page">
    <header class="simple-head">
      <div><div class="eyebrow">${icon('settings', 15)} Preferences</div><h1>Settings</h1>
      <p>Shape Just Beat around the way you listen.</p></div>
    </header>

    ${accountSettingsCard()}

    ${discordSettingsCard()}

    <section class="settings-card">
      <h2>${icon('palette', 18)} Appearance</h2>
      ${settingRow(
        'Accent color',
        'Dynamic pulls the color out of the current artwork.',
        `<div class="accent-picker">
          <button class="accent-swatch dynamic ${settings.accent === 'dynamic' ? 'active' : ''}" data-action="accent-mode" data-mode="dynamic" title="Dynamic">${icon(
            'sparkles',
            16
          )}</button>
          ${swatches
            .map(
              (color) =>
                `<button class="accent-swatch ${settings.accent === 'custom' && settings.customAccent === color ? 'active' : ''}" style="--swatch:${color}" data-action="accent-color" data-color="${color}" title="${color}"></button>`
            )
            .join('')}
          <label class="accent-swatch custom" title="Custom color"><input type="color" id="customAccent" value="${esc(
            settings.customAccent || '#f2c46d'
          )}"></label>
        </div>`
      )}
      ${settingRow('Animations', 'Smooth transitions and little flourishes.', toggle('animations', settings.animations))}
    </section>

    <section class="settings-card">
      <h2>${icon('headphones', 18)} Playback</h2>
      ${settingRow(
        'Audio quality',
        'High uses the best available audio stream.',
        `<select class="select" data-action="select-setting" data-key="quality">
          <option value="high" ${settings.quality === 'high' ? 'selected' : ''}>High — best available</option>
          <option value="normal" ${settings.quality === 'normal' ? 'selected' : ''}>Normal — up to 128 kbps</option>
          <option value="saver" ${settings.quality === 'saver' ? 'selected' : ''}>Data saver — up to 96 kbps</option>
        </select>`
      )}
      ${settingRow(
        'Allow age-restricted content (18+)',
        settings.allowAgeRestricted === false
          ? 'Off. Age-restricted tracks play anonymously and may be unavailable.'
          : state.account.signedIn
            ? 'Uses your YouTube Music session so 18+ tracks can play and download.'
            : 'Sign in to YouTube Music to play 18+ tracks with this setting on.',
        toggle('allowAgeRestricted', settings.allowAgeRestricted !== false)
      )}
      ${settingRow(
        'Playback speed',
        'Slow down or speed up without changing pitch.',
        `<select class="select" data-action="select-setting" data-key="playbackRate" data-number="true">
          ${[0.75, 1, 1.25, 1.5, 1.75, 2]
            .map(
              (rate) =>
                `<option value="${rate}" ${Number(settings.playbackRate) === rate ? 'selected' : ''}>${rate}×</option>`
            )
            .join('')}
        </select>`
      )}
      ${settingRow('Loudness normalization', 'Even out quiet and loud tracks.', toggle('normalize', settings.normalize))}
      ${settingRow('Now playing panel', 'Show the lyrics and queue panel by default.', toggle('lyricsPanel', settings.lyricsPanel))}
    </section>

    <section class="settings-card">
      <h2>${icon('compass', 18)} Browse</h2>
      ${settingRow(
        'Hide music videos',
        'Applies to Home, Explore and Search. Videos inside playlists are kept.',
        toggle('songsOnly', settings.songsOnly)
      )}
    </section>

    <section class="settings-card eq-card">
      <h2>${icon('sliders', 18)} Equalizer ${toggle('eq.enabled', eq.enabled)}</h2>
      <div class="eq-body ${eq.enabled ? '' : 'disabled'}">
        <div class="eq-head">
          <span>10-band equalizer</span>
          <select class="select small" data-action="eq-preset">
            ${eq.preset === 'Custom' ? `<option value="Custom" selected>Custom</option>` : ''}
            ${Object.keys(EQ_PRESETS)
              .map((name) => `<option value="${name}" ${eq.preset === name ? 'selected' : ''}>${name}</option>`)
              .join('')}
          </select>
        </div>
        <div class="eq-sliders">
          ${frequencies
            .map(
              (label, index) => `<div class="eq-band">
                <span class="eq-value" id="eqValue${index}">${eq.gains[index] > 0 ? '+' : ''}${eq.gains[index] || 0}</span>
                <input type="range" min="-12" max="12" step="1" value="${eq.gains[index] || 0}" data-action="eq-band" data-index="${index}" orient="vertical">
                <span class="eq-label">${label}</span>
              </div>`
            )
            .join('')}
        </div>
        <div class="eq-preamp">
          <span>Preamp</span>
          <input type="range" min="-12" max="12" step="1" value="${eq.preamp || 0}" data-action="eq-preamp">
          <strong id="eqPreampValue">${eq.preamp > 0 ? '+' : ''}${eq.preamp || 0} dB</strong>
        </div>
      </div>
    </section>

    <section class="settings-card">
      <h2>${icon('download', 18)} Downloads & storage</h2>
      ${settingRow(
        'Download folder',
        settings.downloadDir || 'Choose where offline tracks are saved.',
        `<div class="folder-control"><code>${esc(settings.downloadDir || 'Not set')}</code><button class="btn ghost small" data-action="choose-folder">${icon(
          'folder',
          15
        )} Change</button><button class="btn icon" data-action="open-download-folder" title="Open folder">${icon(
          'external',
          15
        )}</button></div>`
      )}
      ${settingRow(
        'Artwork cache',
        'Cached covers and thumbnails. Clearing it keeps offline covers.',
        `<div class="cache-control">
          <span class="cache-usage" id="imageCacheUsage">${esc(cacheUsage)}</span>
          <select class="select small" data-action="select-setting" data-key="imageCacheLimit" data-number="true">
            ${cacheLimits
              .map(
                (mb) =>
                  `<option value="${mb}" ${currentLimit === mb ? 'selected' : ''}>${
                    mb === 0 ? 'Off' : mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`
                  }</option>`
              )
              .join('')}
          </select>
          <button class="btn ghost small" data-action="clear-image-cache">Clear</button>
        </div>`
      )}
      ${settingRow(
        'Song cache',
        'Streamed songs stay on disk so replays start instantly. Clearing it never touches downloads.',
        `<div class="cache-control">
          <span class="cache-usage" id="audioCacheUsage">${esc(audioUsage)}</span>
          <select class="select small" data-action="select-setting" data-key="songCacheLimit" data-number="true">
            ${audioLimits
              .map(
                (mb) =>
                  `<option value="${mb}" ${currentAudioLimit === mb ? 'selected' : ''}>${audioLimitLabel(mb)}</option>`
              )
              .join('')}
          </select>
          <button class="btn ghost small" data-action="clear-audio-cache">Clear</button>
        </div>`
      )}
      ${settingRow(
        'Offline tracks',
        'Remove every downloaded file from disk.',
        `<button class="btn ghost danger" data-action="clear-downloads">${icon('trash', 15)} Clear all</button>`
      )}
    </section>

    <section class="settings-card">
      <h2>${icon('swap', 18)} Data & Backup</h2>
      <div class="setting-row">
        <div class="setting-text">
          <strong>Library backup</strong>
          <span>Exports playlists, likes, history, and settings. Logins and downloaded audio files are NOT included.</span>
        </div>
        <div class="setting-control backup-actions">
          <button class="btn ghost small" data-action="export-data">${icon('download', 15)} Export Backup</button>
          <button class="btn ghost small" data-action="import-data">${icon('upload', 15)} Import Backup</button>
        </div>
      </div>
    </section>

    <section class="settings-card">
      <h2>${icon('wave', 18)} Your listening</h2>
      <div class="stats-grid">
        <div class="stat-box"><strong>${state.stats.plays || 0}</strong><span>tracks played</span></div>
        <div class="stat-box"><strong>${statsMinutes}</strong><span>minutes listened</span></div>
        <div class="stat-box"><strong>${state.library.liked.length}</strong><span>liked songs</span></div>
        <div class="stat-box"><strong>${state.library.playlists.length}</strong><span>playlists</span></div>
      </div>
      ${settingRow(
        'Listening history',
        `${state.library.history.length} recent plays stored on this PC.`,
        `<button class="btn ghost danger" data-action="clear-history">${icon('trash', 15)} Clear history</button>`
      )}
    </section>

    <section class="settings-card about-card">
      <h2>${icon('info', 18)} About</h2>
      <div class="about-row"><img src="assets/icon.png" alt="Just Beat"><div>
        <strong>Just Beat</strong>
        <span>Version ${esc(state.version)} · Windows x64</span>
        <span>A desktop YouTube Music client for Windows.</span>
        <button type="button" class="text-btn about-check" data-action="check-for-updates">Check for Updates</button>
      </div></div>
      <p class="fine-print">Built with Electron and YouTube Music. Not affiliated with YouTube or Google. Music streams are provided by YouTube; please respect the rights of artists and rights holders.</p>
    </section>
  </div>`;
}

export function pageHero({
  kicker,
  title,
  subtitle,
  description,
  meta,
  thumb,
  actions = '',
  badges = '',
  round = false,
  iconName = '',
}) {
  const heroThumb = artPrimary(thumb, 'hero');
  const art = heroThumb
    ? `${artImg(thumb, 'hero', { loading: 'eager' })}<span class="hero-fallback art-fallback">${icon(
        iconName || 'music',
        52
      )}</span>`
    : `<span class="hero-fallback">${icon(iconName || 'music', 52)}</span>`;
  return `<header class="page-hero" style="--hero-image:${heroThumb ? `url('${esc(imageSrc(heroThumb))}')` : 'none'}">
    <div class="hero-backdrop"></div>
    <div class="hero-content">
      <div class="hero-art ${round ? 'round' : ''}">${art}</div>
      <div class="hero-info">
        <div class="kicker">${esc(kicker || '')}</div>
        <h1>${esc(title || '')}</h1>
        <div class="hero-sub">${esc(subtitle || '')}${meta ? `<span class="dot">•</span>${esc(meta)}` : ''}</div>
        ${badges ? `<div class="hero-badges">${badges}</div>` : ''}
        ${description ? `<p class="hero-description">${esc(description)}</p>` : ''}
        <div class="hero-actions">${actions}</div>
      </div>
    </div>
  </header>`;
}

export function renderLyricsHtml(lyrics, loading, time, compact = false) {
  if (loading) {
    return `<div class="lyrics-loading"><span class="spinner"></span><span>Finding lyrics…</span></div>`;
  }
  if (!lyrics || (!lyrics.found && !lyrics.synced?.length && !lyrics.plain)) {
    return `<div class="lyrics-empty">${icon('mic', 30)}<h3>No lyrics found</h3><p>LRCLIB and YouTube Music did not have lyrics for this track.</p></div>`;
  }
  if (lyrics.synced?.length) {
    return `<div class="lyrics-scroll ${compact ? 'compact' : ''}" data-lyrics-scroll>
      ${lyrics.synced
        .map((line, index) => {
          const active = time >= line.time && (index === lyrics.synced.length - 1 || time < lyrics.synced[index + 1].time);
          return `<button class="lyric-line ${active ? 'active' : ''} ${line.text ? '' : 'instrumental'}" data-action="seek-lyric" data-index="${index}" data-time="${
            line.time
          }">${esc(line.text || '♪')}</button>`;
        })
        .join('')}
      <div class="lyrics-source">Lyrics via ${esc(lyrics.source || 'LRCLIB')}</div>
    </div>`;
  }
  return `<div class="lyrics-scroll plain ${compact ? 'compact' : ''}">
    ${String(lyrics.plain || '')
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `<p>${esc(line)}</p>` : '<br>'))
      .join('')}
    <div class="lyrics-source">Lyrics via ${esc(lyrics.source || 'YouTube Music')}</div>
  </div>`;
}

export function viewError(message) {
  return `<div class="page-pad"><div class="error-state">${icon('info', 28)}<h2>Something went wrong</h2><p>${esc(
    message
  )}</p><button class="btn primary" data-action="nav-home">${icon('home', 18)} Back home</button></div></div>`;
}

# Developing Just Beat

This is the developer guide for the Just Beat desktop app. For installing and
using the app, read [README.txt](README.txt). For the short project overview,
see [README.md](README.md).

## Stack

| Layer | What it uses |
|---|---|
| Desktop shell | Electron 45 (`main.js`, `preload.js`) |
| Local API | Express 5 on `127.0.0.1` with a random port (`server.js`) |
| UI | Plain HTML, CSS and ES modules in `renderer/` — no bundler, no build step |
| YouTube Music | `youtubei.js` (`lib/ytmusic.js`) |
| Audio and downloads | `tools/yt-dlp.exe` (`lib/ytdlp.js`, `lib/downloads.js`) |
| Lyrics | LRCLIB with a YouTube Music fallback (`lib/lyrics.js`) |
| Local data | JSON store plus Electron `safeStorage` (`lib/store.js`, `lib/account.js`, `lib/discord.js`) |
| Discord | OAuth2 PKCE, local RPC and a user-session Gateway (`lib/discord.js`, `lib/discord-gateway.js`) |
| Full Player backdrop | `@kawarp/core` WebGL warping, served from `node_modules` at `/vendor/kawarp` (`renderer/js/kawarp-config.js`, `renderer/js/full-bg.js`, Settings preview in `renderer/js/kawarp-preview.js`) |

## Requirements

- Windows 10 or 11 (64-bit) for the shipped app
- Node.js 22.12 or newer (**Node 22** is required by Electron 45 and the
  packaging tool; newer Node versions also work for development)
- npm
- Internet access for streaming and live YouTube Music data
- Optional: a Google account for synced content and a Discord application for
  Rich Presence

## Quick start

```powershell
cd JustBeat
npm install
npm start
```

`npm start` launches Electron, starts the Express server on a random local port,
and loads that URL in a frameless `BrowserWindow`. Check the backend at
`/api/health`; it reports the resolved `yt-dlp` path.

There is no build step. Edit a file under `renderer/`, then reload the window
with `Ctrl+R`. Changes to `main.js`, `server.js` or `lib/` need an app restart.

## Project layout

| Path | Responsibility |
|---|---|
| `main.js` | App boot, single-instance lock, window and window-state handling, media keys, IPC (including the `shell:openPath` folder allowlist), Google login window, Discord manager, library export/import (calls `downloads.syncSettings()` after `Store.reload()` so a restored concurrency limit applies to the live queue), session restore |
| `preload.js` | The `window.desktop` bridge: window controls, folder picker, external links, clipboard, media keys, account, Discord and backup IPC |
| `server.js` | Express app, every `/api` route, static `/vendor/kawarp`, stream and image proxies, download routes, account writes, caches. Rejects a non-loopback `Host` (DNS-rebinding guard), returns 400 `Invalid JSON payload` for malformed JSON and a generic 500 for unexpected failures. `PATCH /api/settings` runs `sanitizeSettingsPatch()` over all 45 shipped keys (whitelists `DEFAULT_SETTINGS` keys, drops unknown/prototype keys, ignores non-object/array bodies and malformed `eq` shapes, requires exactly 10 `eq.gains`, uses `patchNumber`/`patchNullableNumber`/`patchChoice`/`patchCanonicalChoice`/`patchBoolean` so wrong types fall back to shipped defaults and valid values clamp/round/normalize), then `store.patchSettings(patch)` re-whitelists, merges and sanitizes before saving; live side effects run only for sanitized keys present (`downloadMaxConcurrent` calls `downloads.setMaxConcurrent(...)`, cache limits call `setLimit()`, `useLoginForBrowse` re-syncs auth and clears browse caches, `songsOnly` clears the search cache). History API: `POST /api/history` (`{ track, entryId?, seconds? }`) detects `source` via `detectHistorySource(id)` (local download -> `offline_downloads`, complete `audioCache.has(id, quality)` -> `cached_streams`, else `on_this_pc`), calls `store.addHistory(track, { entryId, source })`, forwards legacy `seconds` to `addSeconds`, returns `{ ok:true, entryId, playedAt, source }`; `PATCH /api/history/:entryId` validates the id (404 invalid/unknown), rejects missing/non-finite/negative `listenedSeconds` (400), clamps 604800, stores monotonically via `store.updateHistoryEntry`, returns `{ ok:true, entryId, listenedSeconds, source }`; `DELETE /api/history` clears history only and keeps `stats` |
| `pack.mjs` | Canonical Windows packaging script (`@electron/packager`) |
| `lib/account.js` | Encrypted Google session in `account.bin`, cookie export for yt-dlp |
| `lib/ytmusic.js` | youtubei.js client, mappers, browse, search, account reads and YouTube writes |
| `lib/ytdlp.js` | Locates `yt-dlp.exe`, resolves streams, runs downloads, classifies playback errors |
| `lib/downloads.js` | Server-side download queue, retries, progress, batch downloads, bulk remove. Dynamic concurrency (`downloadMaxConcurrent` 1–10, default 2): `clampDownloadConcurrency`, `setMaxConcurrent(value, { pump })`, `syncSettings()`, FIFO pumping with a 250 ms start stagger (`schedulePump` with an `unref()`'d timer); increasing pumps waiting jobs, decreasing never cancels active jobs |
| `lib/store.js` | `library.json` persistence, defaults (all 45 shipped settings keys: legacy, Discord and Settings Expansion Phase A + B), atomic debounced writes, `reload()` for imports, `sanitizeSettings()` that rebuilds all 45 from known keys and falls back to shipped defaults for unknown keys, wrong types (including array-wrapped values) and out-of-range values (strings-only choices, strict booleans, `downloadDir` ≤4096 without NUL, `discordActivityType` `[0, 2, 3, 5]` fallback `2`, EQ gains exactly 10 numbers), `patchSettings()` that copies only known keys, drops unknown/prototype keys and malformed `eq` shapes, merges valid `eq` subkeys, re-runs `sanitizeSettings()` and skips the save when no known key remains, playlist helpers. History: `HISTORY_LIMIT` 5000, `HISTORY_SOURCES` (`on_this_pc|offline_downloads|cached_streams|unknown`), `MAX_LISTENED_SECONDS` 604800, `HISTORY_ENTRY_ID` `/^[A-Za-z0-9_-]{6,64}$/`, `normalizePlayedAt()` (ISO/date or legacy numeric ms -> ISO; invalid/missing omitted), `normalizeListenedSeconds()` (finite >= 0 floored/clamped; else omitted), `sanitizeHistory()` (drops invalid tracks, unique `entryId`s, preserves real fields, legacy source -> `unknown`, no invented dates/timing, cap 5000) and `sanitizeStats()` on every load and backup import; `addHistory(track, { entryId, source })` creates `{ ...track, entryId, playedAt, source, listenedSeconds: 0 }` with no per-track dedupe and increments `stats.plays`; `updateHistoryEntry(entryId, { listenedSeconds })` is monotonic (`Math.max`); `addSeconds()` caps each call at 120 |
| `lib/lyrics.js` | LRCLIB lookup, LRC parsing, YouTube Music fallback |
| `lib/audiocache.js` | Disposable LRU cache for streamed audio |
| `lib/imagecache.js`, `lib/imagefetch.js` | Disposable LRU artwork cache and allowlisted upstream fetch (manual redirects, max 3, same host, no private targets, image type required) |
| `lib/bodyguard.js` | 15 s upstream audio-body inactivity watchdog used by playback and prefetch |
| `lib/pathguard.js` | `resolveAllowedOpenPath()` allowlist for `shell:openPath`: exact app folders only, executable extensions rejected |
| `lib/covers.js` | Offline covers for completed downloads |
| `lib/discord.js` | Discord OAuth2 PKCE, encrypted session, RPC activity, Gateway presence |
| `lib/discord-gateway.js` | User-session Gateway transport and external-asset resolver |
| `renderer/index.html` | Static app shell: title bar, sidebar, top bar, view, panels, player bar, overlays, `<audio>` |
| `renderer/styles.css` | The entire visual system, including the amber accent, responsive layout, the Full Player's centered two-column stage, static blurred `.full-backdrop` and Kawarp fallback states, Settings subsection cards, sliders, preset pills, Kawarp preview surface (`.kawarp-preview-card .kawarp-preview` 360 px, `.kawarp-preview-fallback` accent-derived `var(--kawarp-preview-art, linear-gradient(160deg, rgba(var(--accent-rgb), 0.5), #000 75%))`, centred `.kawarp-preview-art`/`.kawarp-preview-logo` with `.has-art` switching) and lyric typography variables (`--lyric-base`, `--lyric-full`, `--lyric-spacing`). Phase B: motion tokens split into `--motion-*-base` plus unitless `--motion-speed` with derived `--motion-*: calc(<base> * var(--motion-speed))`; `--sidebar-pref`/`--sidebar-w` (capped below 1120 px to 214 px with `--panel-w: 310px`); `body.hide-explicit .explicit-badge`, `body.hide-track-numbers .track-num-index, .queue-num-index`; `.download-concurrency`/`.concurrency-warning` and the single `downloadMaxConcurrent` slider; Settings Folder Index styles `.settings-page` (named `settings` container), `.settings-index*`, `.settings-launch-card`, `.settings-detail*`, `.settings-section`/`.settings-group-label`/`.settings-block`/`.settings-reset`, `.cache-row`, `.settings-account-banner`, `.stats-*`, `.kawarp-preview-card .kawarp-preview`, container-query stacking at 700 px / 720 px with a 1220 px media fallback; About restructure adds `.settings-about-hero`/`.settings-about-logo`/`.settings-about-copy`/`.settings-about-actions`, `.settings-link-grid` link tiles (2 → 1 col), `.settings-about-legal-grid` (Legal & Source + Credits pair) and the shared thin `.settings-index-footer, .settings-about-footer` line. Listening stats dashboard: `.stats-overview-head`/`.stats-tools`/`.stats-range-pills`/`.stats-source-select`/`.stats-share-btn`/`.stats-menu-btn`, `.stats-overview-*` hero (number/unit/eyebrow/delta pill/note/side grid/streak ring), `.stats-chart-*` + native `.stats-bar-col` CSS-variable bars with `::after` hover/focus tooltips (`is-zero`/`is-current`), `.stats-rhythm-grid` (`.stats-timeline-grid` 70 cells + `.stats-streak-*`, `.stats-clock-grid` 168 cells + legend/notes), `.stats-top-grid`/`.stats-top-list`/`.stats-top-row`/`.stats-rank`/`.stats-art`, `.stats-habits-grid`/`.stats-habit-*`/`.stats-album-grid`, `.stats-sources-grid`/`.stats-source-rows`/`.stats-source-row`/`.stats-source-bar`, `.stats-discoveries-*`, `.stats-footer*`, `.stats-empty`; fluid heatmap grids, ellipsis, stacking at container 760/720 px and media 1220 px, motion only via `var(--motion-*)` tokens. Artist catalog UI adds `.latest-release-actions`, `.latest-release-*` and `.artist-catalog-state`/`.artist-catalog-retry` (Artist Songs error state) plus the original `shelfRow` shelves; the custom `.release-grid`/`.release-item`/`.release-card`/`.artist-skeleton-*`/`.artist-discography-*` styles are removed; state icons use direct-child `.empty-state > .icon, .error-state > .icon` so icons inside `Try again` buttons keep button colour and alignment |
| `renderer/js/app.js` | UI controller: boot, routes, rendering, delegated actions, modals, menus, settings. Route/search/Home/Explore loaders use monotonic request tokens and ignore stale responses; download polling is single-flight and announces one completion per download; the Full Player shell, balanced stage, cover toggle, Lyrics/Queue/Related tabs, safe queue removal, byline and lyric centering live here. Phase A wiring: `SETTINGS_DEFAULTS` and key sets, in-place range/preset/reset/toggle/select handlers, `cancelRangePatches`, `syncLiveSettingPreview`, `patchExpandedSettingsUi`, preview mount/dispose in `renderView()`, `applyLyricSettings`, lyric auto-follow gates and `sleepModalDefaults()`. Phase B wiring: `clampMotionSpeed()`, `applyMotionSettings()`, `applyInterfaceSettings()`, `clampDownloadConcurrency()`, key groups `MOTION_SETTING_KEYS`/`DOWNLOAD_CONCURRENCY_KEYS`/`INTERFACE_SETTING_KEYS`, and actions `motion-speed-preset`, `reset-motion-settings`, `reset-download-concurrency`, `sidebar-width-preset`, `reset-interface-settings`; JS-held timers use `motionMs()`. Folder Index wiring: route params for `settings` (`settingsPageId`, `SETTINGS_DETAIL_IDS`), `settings-open`/`settings-back` with `settingsReturnFocusPage` focus handling, `stats-range`/`stats-share`/`eq-preset`/`reset-equalizer`, `listeningStatsRange`, and `patchExpandedSettingsUi()` keeping detail pages in place. Listening stats wiring: `listeningStatsRange` (default `30d`) + `listeningStatsSource` (default `all`) passed as `viewSettingsStats({ statsRange, statsSource })`, `renderView()` re-syncs the source from the rendered `[data-stats-source]` select, `stats-range` re-renders preserving scroll and refocuses the clicked pill, `stats-share` copies `views.listeningStatsSummary(range, source)` (toasts “Listening summary copied” / “Could not copy listening summary”), `stats-menu-toggle` opens `openMenu()` with `menuState.kind = 'stats'` and `aria-expanded`, delegated `change` on `[data-stats-source]` validates/re-renders/refocuses, `stats-clear-history` calls `clearHistoryFlow()` (confirm; cancel restores focus to the menu trigger first, then fallback `[data-action="clear-history"], #settingsDetailTitle`; confirm awaits `state.clearHistory()`, resets source to `all` when history is empty, re-renders and focuses `#settingsDetailTitle`); outside-click menu close ignores `stats-menu-toggle`. Refinements: `kawarpPreview.attach(...)`/`setTrack`/`setActive(pageId === 'background')`/`syncPreview()`/`dispose()` in `renderView()`; `closeMenuOnPageScroll` capture-phase passive document `scroll` listener; `openTrackMenu`/`handleMenuAction` show `Remove from download` (trash icon) and call `deleteDownload(track.id)` for completed existing downloads while other tracks keep `Download`; `artistCatalogLoader`/`artistCatalog*` state with `maybeAutoLoadArtistCatalog`/`startArtistCatalogLoad`, `artist-catalog-retry`, `artist-songs-open`/`artist-songs-back`, `release-card`/`release-play`/`release-add`, `fetchReleaseTracks`, `withArtistCatalogReleases`/`releaseListForTrack` and `openAlbum` for release pages; retry actions `reload-home`/`retry-search`/`reload-explore`/`reload-charts`/`reload-moods`/`retry-mood`/`reload-account-history`/`reload-account-tab` |
| `renderer/js/views.js` | HTML templates for pages, cards, track rows and Settings. Folder Index: exported `SETTINGS_DETAIL_PAGES`, `viewSettings(params, options)` dispatching `viewSettingsRoot` + 13 detail renderers (Appearance, Playback, Lyrics, Interface, Equalizer, Full Player Background with `[data-kawarp-preview]`, Sleep timer defaults, Downloads & storage, Data & Backup, Account with Integrations, About, Discord Rich Presence with preview and 9 controls, Listening stats), helpers `settingsDetailHead`, `settingsSection`, `settingsLaunchCard`, `accountBanner`, `accountSettingsCard`, `aboutHero`, `linksCard`, `licenseSourceCard`, `creditsCard`, `legalSection`, `settingsIndexFooter`, `settingsAboutFooter`, `formatSettingValue`, `listeningStatsSummary`. The root has 11 launch cards (incl. `System` → `About Just Beat`) and a single-line footer; `viewSettingsAbout` renders the hero, Updates (optional `show-update` row), Links (repo/releases/issues/license, real URLs only), Legal & Source, Credits (9 desktop-specific entries) and footer. Listening stats dashboard: `viewSettingsStats({ statsRange, statsSource })` renders the range/source/share/menu tools in `.stats-overview-head`, `statsOverviewCard` (hero + native button bar chart with `data-tip`/`title`/`aria-label`), `statsTimelineCard` (70 `.stats-timeline-cell` spans always), `statsClockCard` (168 cells only when `model.clock.hasData`, else `.stats-empty` “No listening data in this range yet.”), `statsTopTracksCard`/`statsTopArtistsCard`, `statsHabitsSection` (On repeat + top albums), `statsSourcesSection` (`Where you play` + discoveries), `statsFooter`, `statsEmpty`, `statsArt`; `listeningStatsSummary(range, source)` builds share text from the pure `renderer/js/stats.js` model. Refinements: `viewSettingsRoot` puts the `System` → `About Just Beat` card in the left column; `viewArtist(page, { catalog, catalogLoading, catalogError })` with `latestReleaseCard` (keyboard-operable card + Play/Add pills), `artistTopSongs` (limit 5 + subtle See all), original `page.shelves` via `shelfRow`, `viewArtistSongs`/`artistSongsBody`/`sortArtistCatalogSongs`, `artistSongsTableHead`, `artistSongsSkeletonRow`, `artistCatalogErrorCard`, `artistCatalogAnnouncer`, `releaseMeta`; Background preview markup adds `img.kawarp-preview-art`, `img.kawarp-preview-logo` (`assets/icon.png`) and `.kawarp-preview-fallback`; error states render primary `Try again` buttons (`reload-home`, `retry-search`, `retry-mood`, `reload-account-history`, `reload-account-tab`), Explore chart/mood section errors use `text-btn` `Try again` (`reload-charts`, `reload-moods`) and the Explore header ghost `Refresh` uses `reload-explore` |
| `renderer/js/stats.js` | Pure ES module analytics model for Listening stats (no DOM/state imports): `STATS_RANGES`, `STATS_SOURCES`, `STATS_SOURCE_KEYS`, `CLOCK_HOUR_LABELS`, `STATS_HISTORY_LIMIT` 5000, `STATS_MAX_LISTENED_SECONDS` 604800, `formatListeningDuration`, `formatCompactDuration`, `formatHoursBig`, `pluralize`, `weekdayMon0`, `hueFromName`, `primaryArtist`, `listeningStatsModel({ history, stats, range, source, now, nowPlaying })`, `listeningStatsSummary`. Local-timezone bucketing (`30d` 30 daily buckets, `6m` 26 Monday weeks, `all` weekly <= 26 weeks else monthly); dated/timed entry rules; untimed still counts for plays/lists/habits/sources/discoveries (clock weights untimed as 1); source filter applies everywhere except `Where you play` (always all dated entries in the selected range window); `Unknown source` only when dated unknown entries exist; honest notes/legacy counters/cap note |
| `renderer/js/artist-catalog.js` | Artist catalog loader + pure model (dependency-free ES module, no DOM/state imports; runs in renderer and Node probes). `createArtistCatalogLoader` (`loadCatalog`, `abort`, `getCached`, `clearCache`): same-origin `/api/artist/:id/releases[?retry=failed]` then `/api/release/:id/tracks`, AbortSignal, max 3 in flight, exponential jitter retries (base 300 ms, 2 retries), 429 `Retry-After`, per-artist cache (`onStale`, `refresh: false`, `fromCache`), `onProgress`/`onChunk`, independent failed-page/failed-tracklist tracking. `buildArtistCatalog({ artist, catalog })` (pure): All Songs = top songs then newest-first release tracks, dedupe by id → ISRC → strict metadata (≤1 prior metadata merge), release relationships (`releaseIds`, `releases`, primary `album`), dated-first releases split into `albums`/`singlesAndEps`, `latestRelease` = first ordered release with a 4-digit year, truthful `completion` (`complete`/`partial`, `statusLabel`, warning, `sectionNote`, retry info) |
| `renderer/js/player.js` | Audio element, queue, playback, EQ graph, lyrics, media session, Discord triggers, end-of-track guards. Its master output gain feeds an `AnalyserNode`; `getAudioLevels()` exposes smoothed RMS/low-band energy for the Full Player backdrop; listening tracking `playTracking` (`MAX_TRACK_DELTA_SECONDS` 60): `accumulatePlayTime(now)` only while playing, `flushPlayTracking()` sends whole seconds once to `addListeningSeconds` + `updateHistoryListened`, `finishPlayTracking()` before track change; flushes every 15 s, `pause`, `ended` (old 120 s bonus removed), queue replacement, `visibilitychange` hidden (visible resets `lastAt`); `loadTrack(index, { record })` starts a tracker from `recordHistory(track)` only when `record` |
| `renderer/js/full-bg.js` | One lazy `Kawarp` instance for the Full Player backdrop: artwork queue/crossfade, DPR-capped resize, 30 fps audio-reactive warp/speed using `kawarp-config.js`, static blur fallback (`is-static`) when `kawarpReactive:false` / `animations:false` / `body.no-animations`, WebGL failure fallback (`kawarp-failed`), visibility gating, generation-guarded attach/dispose |
| `renderer/js/kawarp-config.js` | Shared Kawarp option mapping and motion gate: `KAWARP_DEFAULTS`, `readKawarpConfig(settings)` (clamps speed 0.2–2, blur 4–14, warp 0–1.2, audio reactivity 0–1, saturation 1–2), `kawarpOptions(settings)` (base options plus `transitionDuration: 1000`, `scale: 1.1`, tint and dithering) and `kawarpMotionEnabled(settings)` (false when animations are off, `kawarpReactive` is false or `body.no-animations`) |
| `renderer/js/kawarp-preview.js` | Independent Kawarp instance for the Settings → Full Player Background live preview: `attach(canvas)`, `setTrack(track)`, `setActive(bool)`, `syncPreview()`, `dispose()`. Runs a 40 ms-throttled rAF loop only while active on the Background detail page (`settings` route + `params.page === 'background'` via `setActive`), with motion enabled and the document visible; same audio modulation and static/`kawarp-failed` fallback as `full-bg.js`. Preview card: 360 px `.kawarp-preview` with centred square cover `img.kawarp-preview-art` (`--kawarp-preview-art`, `.has-art`, `min(calc(40% + 10px), 165px)`, 16 px radius, shadow) or centred `img.kawarp-preview-logo` (`assets/icon.png`) when there is no track/usable art; accent-derived fallback gradient (`--accent-rgb` at 50% → black) via `accentGradient()`/`loadGradient` (hardcoded `FALLBACK_GRADIENT` removed) plus a `MutationObserver` on `document.documentElement` `style` for live accent updates; failed `loadImage`/cover `error` falls back to the logo + accent gradient; `dispose()` disconnects observers/listeners. Never shares the Full Player instance |
| `renderer/js/sleep-timer.js` | Sleep timer: time / track count / queue end, one 250 ms tick for countdown, wait-for-end, fade and power countdown, bar labels, interval/volume cleanup, near-end pause and automatic-Next gate, `app:system-power` (`MOCK_OS_POWER` supported). Store-free: defaults for new modal sessions come from `app.js` `sleepModalDefaults()` and modal edits stay local |
| `renderer/js/state.js` | Shared state, event bus, settings and library sync, serialized optimistic writes (likes/saves/playlist saves), playlist writes, downloads. Holds all 45 shipped settings defaults (including the 20 Settings Expansion keys), `patchSettings()` with per-key `settingsPatchRevisions` writeback guards, and `applyTheme()` guarded to `accent`/`customAccent`/`animations`. `state.player.fullTab` holds the Full Player tab for the session only. Listening history: `recordHistory(track, options)` creates the optimistic entry (client `entryId`, ISO `playedAt` at play start, predicted `source`, `listenedSeconds: 0`), prepends with no per-track dedupe up to 5000, increments `state.stats.plays`, queues `POST /api/history { track, entryId }` on the FIFO `historyWriteChain` and adopts server `entryId`/`playedAt`/`source` when returned (tolerates legacy/mocked responses); `updateHistoryListened(entryId, totalSeconds)` updates locally monotonically and queues `PATCH /api/history/:entryId` after the POST on the same chain (errors swallowed, larger total retried next flush); `clearHistory()` awaits the chain then `DELETE /api/history` and clears history only; `addListeningSeconds(seconds)` unchanged |
| `renderer/js/util.js` | API client, formatting, escaping, HSL hue-bin accent extraction (neutral fallback for monochrome art), the scaled accent crossfade (`motionMs(650)`), lyric typography helpers (`LYRIC_FONT_PRESETS`, `LYRIC_SPACING_PRESETS`, `lyricTypography(settings)`), and Phase B motion helpers (`MOTION_SPEED_PRESETS` slow 1.5 / normal 1 / fast 0.65, `motionMs(baseMs, fallback = 1)` returning 0 when animations are off) |
| `renderer/js/artwork.js` | Artwork tiers, host-aware URL ladders, proxy helper, fallback and retry |
| `renderer/js/icons.js` | Inline Material Symbols Rounded SVG set (Apache-2.0) |
| `test/` | Throwaway probe scripts; not part of the app or the packaged build |
| `tools/yt-dlp.exe` | Bundled stream and download engine; copied to `resources/yt-dlp.exe` when packaged |

## How a request flows

```
main.js
├── Store, AccountStore, DownloadManager, ImageCache, AudioCache, DiscordManager
└── Express server (127.0.0.1:<random>)
    ├── /api/*  →  youtubei.js, yt-dlp, LRCLIB, caches, account routes
    └── static  →  renderer/
                   └── BrowserWindow (contextIsolation: true, nodeIntegration: false)
                       ├── preload.js → window.desktop
                       └── renderer/js/app.js + player.js + views.js + state.js + sleep-timer.js + full-bg.js + kawarp-config.js + kawarp-preview.js
```

- The renderer never calls YouTube directly. It uses same-origin `/api` routes,
  which avoids CORS and keeps stream URLs and account secrets in the main process.
- Audio is proxied through `/api/stream/:id` with Range support, so seeking works
  and expired googlevideo URLs never reach the renderer. yt-dlp does all stream
  resolution.
- Account cookies, `visitorData`, `dataSyncId` and the user agent stay in the
  main process and are encrypted to `account.bin`. The renderer and `/api` only
  receive the public account projection.
- Discord tokens stay in the main process and are encrypted to `discord.bin`.
  The renderer receives only the public Discord status.
- Downloads are owned by `DownloadManager`; the renderer polls `/api/downloads`
  and patches its rows in place.
- Backups are copied and restored by main-process IPC only
  (`app:export-data`/`app:import-data`). A backup is a plain `library.json`
  copy, so it never contains `account.bin`, `discord.bin` or audio files. Import
  validates `playlists`/`liked`, runs `data.settings` through
  `sanitizeSettings()` (unknown keys dropped, wrong types and out-of-range
  values fall back to shipped defaults), replaces the file atomically and calls
  `Store.reload()` so a pending debounced save cannot restore the old library.
  `mergeDefaults()` applies the same sanitizer on every normal load.

## Data locations

| Data | Default path |
|---|---|
| Library, settings, downloads, stats | `%APPDATA%\Just Beat\library.json` |
| User backup (optional, exported) | `Documents\JustBeat-Backup-YYYY-MM-DD.json` by default; any chosen `.json` path |
| Google session (encrypted) | `%APPDATA%\Just Beat\account.bin` |
| Discord session (encrypted) | `%APPDATA%\Just Beat\discord.bin` |
| Window state | `%APPDATA%\Just Beat\window-state.json` |
| Account playlist snapshot | `%APPDATA%\Just Beat\account-playlists-cache.json` |
| Artwork cache | `%APPDATA%\Just Beat\image-cache` |
| Song cache | `%APPDATA%\Just Beat\audio-cache` |
| Offline covers | `%APPDATA%\Just Beat\covers` |
| Downloads | `%USERPROFILE%\Music\Just Beat` (configurable) |

Delete `%APPDATA%\Just Beat` to reset the app for a fresh-user test. That does
not remove downloaded audio in `Music\Just Beat` unless you delete it separately.

The only `localStorage` use is the search history (`jb.searchHistory`); every
other preference and library change goes through the API and `Store`.

## Security rules

1. Keep `contextIsolation: true` and `nodeIntegration: false`. Privileged work
   goes through `preload.js` → IPC → `main.js`.
2. Never send account cookies, `visitorData`, `dataSyncId`, the user agent or
   Discord access/refresh tokens to the renderer, `/api`, IPC payloads, logs or
   error details. The public account and Discord projections are the only safe
   shapes.
3. Escape every dynamic string in HTML templates with `esc()` from `util.js`.
   Use `textContent` when plain text is enough.
4. Use `data-action` attributes for clickable elements and the single delegated
   click handler in `app.js` rather than adding one-off listeners.
5. Persist user data through the API and `Store`, not `localStorage` (search
   history is the one exception).
6. Never edit `dist/` or the release zip; both are generated. Rebuild them with
   `pack.mjs`.
7. The API only answers requests whose `Host` header is `127.0.0.1:<port>` or
   `localhost:<port>` for the bound server. Do not remove that middleware: a
   DNS-rebinding page would otherwise reach `/api/library` from a browser. No
   route sets `Access-Control-Allow-Origin`.
8. `shell:openPath` must go through `resolveAllowedOpenPath()` with the download
   folder, `userData` and `logs`. Exact folders only, never executables.

## Development workflow

- **Renderer edits:** save, then `Ctrl+R` in the app. The static server sends
  `maxAge: 0` and ETags, so a normal reload revalidates modules.
- **Main/server/lib edits:** stop and restart `npm start`.
- **Renderer errors:** `Ctrl+Shift+I` opens Electron DevTools.
- **Main-process errors:** watch the terminal or the native error dialog.
- **Backend health:** `GET /api/health` is the fastest check and reports the
  resolved `yt-dlp` path.
- **CDP debugging:** launch the dev app with a debugging port, then open
  `http://127.0.0.1:9222/json`:

  ```powershell
  node_modules\electron\dist\electron.exe . --remote-debugging-port=9222
  ```

- **Test yt-dlp directly** if a stream fails:

  ```powershell
  tools\yt-dlp.exe -g -f "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best" "https://www.youtube.com/watch?v=<id>"
  ```

- **Run just the backend and UI in a browser** with a temporary profile:

  ```powershell
  node -e "const fs=require('fs'),os=require('os'),path=require('path');const {Store}=require('./lib/store');const {DownloadManager}=require('./lib/downloads');const {startServer}=require('./server');(async()=>{const dir=path.join(os.tmpdir(),'justbeat-dev');fs.mkdirSync(dir,{recursive:true});const store=new Store(path.join(dir,'library.json'));const downloads=new DownloadManager(store,()=>path.join(dir,'downloads'),()=>path.join(dir,'covers'));const h=await startServer({store,downloads,port:4180,cacheDir:path.join(dir,'image-cache'),coversDir:path.join(dir,'covers'),audioCacheDir:path.join(dir,'audio-cache')});console.log('http://127.0.0.1:'+h.port)})()"
  ```

  The UI works in a normal browser; features that need `window.desktop` (window
  controls, account login, Discord) are unavailable or degrade gracefully.

## Code conventions

- **Backend (`main.js`, `server.js`, `lib/`)**: CommonJS, `'use strict'`, two-space
  indent, single quotes, semicolons.
- **Renderer**: native ES modules, two-space indent, single quotes, semicolons.
- No TypeScript, no bundler, no CSS preprocessor.
- Keep new API routes inside `startServer` and use the existing `route()` wrapper
  and `memo()` caches where appropriate.
- A playable track id must match `/^[A-Za-z0-9_-]{11}$/`. Never put an album,
  playlist or artist browse id into a queue, playlist, like or history entry.
- Artwork goes through `artwork.js` (`artImg`, `imageSrc`, `setArtwork`,
  `hydrateArtwork`). Do not hardcode thumbnail URLs or bypass the image proxy.
- Use incremental DOM patches for likes, playback, downloads and playlist
  changes. Reserve `renderView()` for route changes and structural updates.
- Async route/search/Home/Explore loaders capture a monotonic token before the
  request and re-check it after every `await`; a stale response must not write
  state or render. Route-conditional loaders also check the live route. Keep
  `pollDownloads()` single-flight and toast a download only on its first
  active → terminal transition.
- Settings from a backup or `library.json` go through `sanitizeSettings()`.
  Never merge a raw imported `settings` object into the store.
- All 45 settings keys (13 legacy keys including the EQ object, 3 browse/age
  gates, 9 Discord keys, 15 Phase A keys and 5 Phase B keys) are validated in
  sync across `DEFAULT_SETTINGS` in `lib/store.js`; `sanitizeSettings()` there
  (every load, store save and backup import: unknown keys dropped, wrong types
  including array-wrapped values fall back to shipped defaults, out-of-range
  numbers clamp/round, strings-only choices trim/lowercase, strict booleans,
  `downloadDir` ≤4096 chars without NUL, `discordActivityType` `[0, 2, 3, 5]`
  fallback `2`, nullable custom lyric sliders accept `null` or clamp);
  `sanitizeSettingsPatch()` in `server.js` (`PATCH /api/settings`: whitelists
  `DEFAULT_SETTINGS` keys, drops unknown/prototype keys, ignores non-object/array
  bodies and malformed `eq` shapes, requires exactly 10 `eq.gains`, uses
  `patchNumber` (finite numbers or non-empty numeric strings, clamp, integer
  round), `patchNullableNumber` (null/absent → null), `patchChoice`/
  `patchCanonicalChoice` (strings only, trim/lowercase, canonical EQ preset
  match) and `patchBoolean` (real booleans plus `1`/`0`/`'true'`/`'false'`/
  `'1'`/`'0'`)); and `Store.patchSettings(patch)` (copies only known keys,
  merges valid `eq` subkeys, re-runs `sanitizeSettings()`, skips the save when
  no known key remains). Mirror the defaults in `state.settings` in
  `renderer/js/state.js` (all 45 shipped keys) and `SETTINGS_DEFAULTS` in
  `app.js` (the 20 Phase A/B keys backing section resets). Never pass raw
  request/import input to the store; add any new setting to all of these plus
  `test/settings-patch-probe.js` and `test/store-settings-probe.js`.
- Settings Expansion Phase A ranges/choices: `kawarpAnimationSpeed` 0.2–2,
  `kawarpBlurPasses` 4–14 int, `kawarpWarpIntensity` 0–1.2,
  `kawarpAudioReactivity` 0–1, `kawarpSaturation` 1–2,
  `lyricsFontSizeCustom` 12–28 or null, `lyricsLineSpacingCustom` 1.0–2.2 or
  null, `sleepDefaultFadeSeconds` 5–20 int; choices `small|medium|large`,
  `compact|normal|relaxed`, `pause|sleep|shutdown`.
- Settings Expansion Phase B keys (`motionSpeed` 0.5–2, `downloadMaxConcurrent`
  1–10 int, `sidebarWidth` `slim|normal|wide`, `showExplicitBadge`,
  `showTrackNumbers`) follow the same 45-key contract above. Keep the key
  groups (`MOTION_SETTING_KEYS`, `DOWNLOAD_CONCURRENCY_KEYS`,
  `INTERFACE_SETTING_KEYS`) and the in-place toggle/select/range sets in sync.
- **Settings Folder Index.** Settings is a route-param folder view: route
  `settings` with no params renders `viewSettingsRoot()`;
  `{ name: 'settings', params: { page } }` renders one of the 13 detail pages
  listed in `SETTINGS_DETAIL_PAGES` exported from `views.js` (unknown ids fall
  back to root). Launch cards are `settings-open` buttons with `data-page`;
  `settings-back` returns to root and restores focus to the launching card
  (`settingsReturnFocusPage`), the detail `h1#settingsDetailTitle` is focused
  when opened, and same-key re-renders do not move focus. Sidebar
  `nav-settings` from a detail clears the return-focus card and replaces the
  entry with the root (`{ push: false, replace: true }`). Keep every Settings
  `data-action` handled in `app.js`; add new pages to `SETTINGS_DETAIL_PAGES`,
  the root launch cards, the renderer switch, and the probe expectations.
  `.settings-page` is a named inline-size container (`settings`): detail grids
  stack at `@container settings (max-width: 700px)` and root grids at `720px`
  with a `@media (max-width: 1220px)` fallback. Keep new two-column Settings
  blocks inside these queries/fallbacks so 1100×720 never overflows. The root
  keeps 11 launch cards (the 11th is the compact `System` → `About Just Beat`
  card) plus one thin footer line (`settingsIndexFooter`, version suffix, no
  links); do not put hero, legal or credits blocks back on the root. Its
  `.settings-index-columns` grid holds the four group `.settings-section`s
  directly in row-major order (row 1 `Player & content` | `Storage`, row 2
  `System` | `Listening` on the right), so System and Listening share a row
  without `.settings-col` wrappers. The About
  detail page owns the hero (`aboutHero()`), Updates, Links (`linksCard()`,
  `.settings-link-grid` tiles: GitHub Repository, Releases, Report an Issue,
  License — real URLs only, no social/donate), Legal & Source
  (`licenseSourceCard()`) + Credits (`creditsCard()`, heading
  `Acknowledgements`, `SETTINGS_CREDITS` desktop-specific one-liners) in
  `.settings-about-legal-grid`, and `settingsAboutFooter()`. Links tiles and
  the legal/credits pair stack at the 700 px container and 1220 px media query.
  Settings pages must not show `SAMPLE` labels or fabricated stats. Listening stats
  renders only the pure `renderer/js/stats.js` model over
  `state.library.history` + legacy `state.stats` counters, and Share uses
  `navigator.clipboard?.writeText` then `window.desktop.copyText`. Keep the
  SVG/`icon()` + `esc()` helpers and existing card classes.
- **Listening stats.** `docs/listening-stats-spec.md` is the source of truth.
  Keep the data pipeline aligned end to end: store sanitize/add/update
  (`lib/store.js`), server source detection + validation (`server.js`),
  state FIFO `recordHistory`/`updateHistoryListened`/`clearHistory`
  (`state.js`), player `playTracking` flushes (`player.js`), and the pure
  model `renderer/js/stats.js` used by `views.js` `viewSettingsStats`.
  Never invent dates, durations, sources or comparisons: undated entries are
  excluded from dated math, untimed entries are excluded from time totals,
  old sources are `unknown`, per-track dedupe is off and the history cap is
  5000. `Where you play` deliberately ignores the source filter so its shares
  stay comparable. Clear history keeps legacy `stats` counters (shown only as
  an earlier-counter note). Do not add chart libraries/CDNs or a build step.
  Stats interactivity/artwork follow-up: Top tracks/On repeat rows are
  `role="button" tabindex="0"` and play the full section queue
  (`data-action="play-track" data-context="stats-top-tracks"|"stats-repeat"`;
  `resolveQueue` + `playerQueueContext`, offline `displayThumb` wrapping);
  `.stats-row-play`/`.stats-row-menu` open the shared track menu; nested
  `.artist-link`/`.album-link` in `statsByline()` stop propagation;
  `openArtist` resolves missing ids via session cache → saved artists →
  `/api/search` → search page, `openAlbum` via `albumIdForTrack()` local pool →
  search. `statsArtistAvatar` priority: persisted `artist.thumb` → 500-entry
  FIFO `artistThumb` cache (`ensureArtistThumb` `/api/artist/:id`, misses
  cached `''`, in-flight dedupe) → withdraw track/album `fallbackThumb` while
  lookup is pending → `fallbackThumb` after miss → initial circle. The album
  page artist card shares that cache: `viewAlbum()` renders
  `artistThumb(page.artistId)` inside `.artist-chip-art[data-artist-id]`
  (44 px circle) with a centered `.art-fallback` user icon and the text in
  `.artist-chip-info`; `renderView()` calls `hydrateAlbumArtistArt()` on the
  album route (`ensureArtistThumb` once, patches the chip only while the album
  route and artist id still match; misses stay on the centered fallback).
  Probe: `test/album-artist-art-probe.js`.
  `hydrateStatsPage()` (220 ms after render, serialized `/api/track/:id` queue,
  300-entry `statsMetaCache`/`statsMetaAttempted`, 6 s timeout, 100 ms spacing)
  patches in-memory history and row/card/album-id DOM only — never write
  `library.json`. History entries persist sanitized `title/artist/artists/
  album/thumb/duration/explicit` (`sanitizeTrackMetadata`/`sanitizeHistoryTrack`
  mirror; missing legacy keys stay missing); `POST /api/history` returns
  `metadata`; `player.js` `hydrateTrack` (`/api/track/:id`, 1000-id attempt
  cap, `track:meta`) fills queue tracks. `.stats-album-art` is square
  (`overflow: hidden`, no padding, `img.art` `object-fit: cover`). Keep
  archive/backup metadata sanitization in sync between `lib/store.js` and
  `renderer/js/state.js`.
- Settings sliders/presets update in place. `[data-action="settings-range"]`
  optimistically writes `state.settings[key]`, `--fill` and the label, then
  debounces one 180 ms `patchSettings` per key (`rangeSettingTimers`). Preset
  pills and section resets call `cancelRangePatches(keys)` first. Expanded
  toggles/selects patch in place through `patchExpandedSettingsUi()`; only the
  `animations` toggle re-renders Settings (fresh preview canvas, `preserveScroll`).
  `patchExpandedSettingsUi()` also updates Settings Folder Index preset pills,
  read-only EQ `Custom` pill, lyric display spans and preamp fill on
  `settings:changed`. `formatSettingValue('motionSpeed')` always keeps at least
  one decimal (`1.0×`).
  `syncLiveSettingPreview()` must call `fullBg.syncSettings()`,
  `kawarpPreview.syncPreview()`, `applyLyricSettings()`,
  `applyMotionSettings()`, `applyInterfaceSettings()` and
  `patchExpandedSettingsUi()`; the `settings:changed` listener applies motion
  and interface settings live. `state.patchSettings()` keeps a per-key
  revision map and only writes back response keys whose revision did not
  change, so overlapping drags/presets/resets cannot clobber newer edits.
- Motion scaling is token-driven: `--motion-*-base` plus unitless
  `--motion-speed` derive every `--motion-*` through
  `calc(<base> * var(--motion-speed))`. Never hardcode a transition duration for
  an animated UI transition; use `motionMs(base)` for JS-held timers (menu exit
  280, modal exit 300, Full Player exit 340, lyric centering 400, accent fade
  650, toast removal 250, power overlay removal 220). Do not scale Kawarp
  `animationSpeed`, real-time controls (`--seek`/`--vol`/`--buffered`, range
  inputs, drag), download progress rings, audio timing, or non-motion timers
  (sleep timer, API debounces, scrollbar hide windows 2000, 5 s no-lyrics delay,
  350 ms click guard, 3 s lyric resume, API timeouts). `animations:false` /
  `body.no-animations` stays instant, and there is no `prefers-reduced-motion`
  override.
- Download concurrency is `settings.downloadMaxConcurrent` (1–10, default 2).
  `DownloadManager.setMaxConcurrent(value, { pump })` clamps and adapts the
  live queue: increasing starts waiting FIFO jobs through the 250 ms start
  stagger (`DOWNLOAD_START_STAGGER_MS`, `schedulePump`), decreasing never
  cancels active jobs and only delays new starts until `active < limit`.
  `PATCH /api/settings` calls `downloads.setMaxConcurrent()` when the key is
  present and `app:import-data` calls `downloads.syncSettings()` after
  `Store.reload()`. Keep 429/403 retry backoff and prefetch/audio-cache
  concurrency separate. Warning levels: 1–2 none, 3–4 info, 5–10 danger with
  the exact copy in `views.js`; the warning region is `hidden` without a level
  and both warning spans stay rendered.
- Interface settings apply through `applyInterfaceSettings()`: inline
  `--sidebar-pref` (slim 220 px, normal 236 px, wide 310 px), `--sidebar-w:
  var(--sidebar-pref)` capped at `max-width: 1120px` via `min(var(--sidebar-pref),
  214px)` with `--panel-w: 310px`, `dataset.sidebarWidth`, and body classes
  `hide-explicit` / `hide-track-numbers`. `body.hide-explicit` hides only
  `.explicit-badge` (the badge stays outside `.title-text` so ellipsis is
  unchanged); `body.hide-track-numbers` hides `.track-num-index` and
  `.queue-num-index` while `.track-num` keeps its width, drag handle and EQ
  bars. Keep zero horizontal overflow at 1440×900 and 1100×720.
- Kawarp options and the motion gate live only in `kawarp-config.js`
  (`readKawarpConfig`, `kawarpOptions`, `kawarpMotionEnabled`); `full-bg.js`
  owns the Full Player instance and `kawarp-preview.js` owns the Settings
  preview instance — never share one instance. Both fall back to `is-static`
  (remove `is-ready`, stop the loop) when `kawarpReactive:false`,
  `animations:false` or `body.no-animations`, and add `kawarp-failed` with the
  gradient/CSS backdrop on WebGL failure. The preview runs only while active,
  on the Settings Background page (`params.page === 'background'`), motion
  enabled and `!document.hidden`; leaving that page disposes it. Audio
  modulation in both: warp
  `min(1.2, base + energy * 0.35 * audioReactivity)` and speed
  `min(16, speed + energy * 1.5 * audioReactivity * max(0.5, speed))`.
- Lyric typography lives in `util.js` (`LYRIC_FONT_PRESETS`,
  `LYRIC_SPACING_PRESETS`, `lyricTypography`) and is written as
  `--lyric-base`/`--lyric-full`/`--lyric-spacing` on
  `document.documentElement` by `applyLyricSettings()`; sidebar
  `.lyric-line`, Full Player `.lyrics-scroll .lyric-line` and the Settings
  `.lyrics-preview-line` consume them. Highlighting stays paint-only and
  `.lyricsAutoFollow === false` must keep gating every follow scroll/resume
  path while `updateLyricHighlight()` still paints `.active`; re-enabling
  resets follow and re-centers once. Preset pills are active only when no
  custom value is set; picking a preset clears the custom value to `null`.
- Sleep Timer defaults are read by `sleepModalDefaults()` in `app.js` and seed
  only an inactive modal (remembered modal edits merge over them); a running
  timer reopens with its own session config and Stop. Modal edits never call
  `patchSettings` and `sleep-timer.js` must stay store-free.
- Account writes are user-initiated and optimistic: patch the UI first, send one
  request, and roll back only the affected item on failure. Do not add background
  batch sync, polling while minimized, or writes on launch.
- Playlist `syncMode` is immutable after creation (`off` or `on`); saved YouTube
  mirrors use `remote` and are editable only when `remoteOwned` is true.
- A playlist linked to a different Google account is locked. Check ownership
  before mutating and mask the owner address with `maskEmail()` in the UI.
- The player bar three-dot menu and Queue/Related row right-clicks reuse
  `openTrackMenu()`; do not add a second menu system. The document `contextmenu`
  handler matches both `.queue-list .queue-row[data-action="queue-jump"]` and
  `.queue-list .queue-row[data-action="play-related"]`, resolves the row through
  `trackForAction()`, and must keep `data-context`/`data-index` so "Play now"
  uses the right list (`resolveQueue('related')` for Related).
- The Full Player tab pill is a persistent `Lyrics | Queue | Related` bar built
  by `fullPlayerTabsHtml()`; keep `state.player.fullTab` session-only and never
  write it to `library.json`. The pill is a direct child of `.full-grid` in the
  `tabs` header area (`justify-self: end`), above the cover top and right-aligned
  with `.full-right` in split mode. It shows only the three clean buttons — no
  counts, badges or source text — and lives outside `.full-panel`, which starts
  at the cover's top Y. In centered mode `.full-tab-bar` fades out with
  `opacity: 0; visibility: hidden; pointer-events: none`, and
  `syncCoverCenteredUi()` sets `inert`, `aria-hidden="true"` and each
  `.full-tab` `tabIndex = -1`; the cover click is the way back to split and the
  base bar fades back in. `body.no-animations` flips visibility immediately. The lyrics source is a quiet footer after the last lyric line, not a
  tab-bar label. `.full-tab-body` is a
  fixed `overflow: hidden` frame and
  the active `.lyrics-scroll`/`.queue-list` must stay the scroller, or
  `centerLyricLine()` measures the wrong height. Hide the native scroller bar and
  keep the single `.full-scrollbar` overlay mounted after every panel/lyrics
  render; it must reach the panel's right edge, show only while the content
  overflows, and only for a real wheel, touch, keyboard or thumb-drag gesture
  within `FULL_SCROLLBAR_INPUT_WINDOW_MS`. Programmatic centering and lyric
  auto-follow must never reveal it (`hideFullScrollbarIfLyrics()`), and it
  fades after `FULL_SCROLLBAR_HIDE_MS` so text never shifts. The active scroller
  is `tabindex=0` for keyboard scrolling, with the inset focus ring on the list.
  Full Player queue rows use
  `queue-remove-safe` → `player.removeTrackFromQueue(id)`; the sidebar keeps
  `queue-remove` → `removeFromQueue(index)`. Re-center lyrics on open, track
  change and returning to the Lyrics tab through `settleFullPlayerLyrics()`, and
  keep manual-scroll detection input-based (`LYRIC_INPUT_WINDOW_MS`).
- Lyric follow must stay paint-only in CSS (color/text-shadow) and must never
  create horizontal overflow or dead space under the last line. `markLyricInput()`
  must cancel the programmatic smooth scroll before the first scroll event, and
  `updateLyricHighlight()` must not scroll while following is paused, or a small
  manual offset bounces back. Resume only after 3 s with the active line still
  meaningfully visible in that scroller.
- The Full Player's left side is one `.full-stack` column (cap 460 px): artwork,
  left-aligned `.full-meta` title and byline, full-width `.full-seek`, centered
  `.full-controls`, then the quiet `.full-actions`. `.full-grid` is one centered
  stage (`max-width: min(88vw, 1400px)`, `max-height: 778px`, `margin: auto`)
  with `grid-template-areas: '. tabs' / 'left right'`,
  `grid-template-rows: auto minmax(0, 1fr)`, `row-gap: 8px`,
  `padding-top: 6px`, split `38.2fr 61.8fr` with a
  `clamp(48px, 4.5vw, 96px)` column gap, so the cover is neither pinned to the
  window edge nor crowded against the panel at 1100×720 or 1440×900, the pill
  sits above the cover top, both columns start at the cover's top Y, and the
  right panel reaches the stage's right edge. Do not give the stack's children
  fixed widths; the seek
  range needs `margin: 0` or its native margin makes the bar wider than the
  column.
- The Full Player backdrop is optional decoration. One `Kawarp` instance lives
  in `full-bg.js` and is served from `/vendor/kawarp` (Express static mount over
  `node_modules/@kawarp/core/dist`); never construct it in the render loop or
  per frame. Keep the instance for a reopen, stop it when the overlay closes,
  the document is hidden or animations are off, and dispose it when the overlay
  loses its track, on `pagehide`, or when `attach()` adopts a new canvas. Load
  artwork through `artPrimary`/`imageSrc` and crossfade with `loadImage`; keep a
  gradient fallback and CSS `.full-backdrop` blur for a missing cover or WebGL
  failure. The `AnalyserNode` must stay after `masterGain` so mute and the sleep
  fade are audible to the effect, and warp/speed must be written through the
  setters at about 30 fps with eased energy. Options and motion gating come from
  `kawarp-config.js`; the Settings preview is a separate instance in
  `kawarp-preview.js` (40 ms throttle, `settings` route only, disposed on leave).
- The Full Player action row holds Like, Download, Add to playlist
  (`add-to-playlist-current` → `addToPlaylistModal(state.player.current)`,
  `playlist_add` icon alias), the sleep moon (`#fullSleep`, `patchSleepUi()`)
  and the expanding `.full-volume` (`patchFullVolumeUi()`,
  `player.setVolume()`), in that order with 7 px gaps and no divider. Both moon
  and volume stay in sync with the player bar; the volume panel closes on the
  icon, outside click, Esc or blur.
- Centered cover mode is a layout state, not a new route. `setCoverCentered()`
  toggles `.full-player.cover-centered`: the right column collapses, the stack
  widens to 520 px and the cover to
  `min(100%, calc(100vh - 390px), 510px)`, and `.full-tab-body` fades while
  `.full-tab-bar` fades out and becomes hidden/inert (not clickable or
  tab-focusable).
  The cover is a `<button data-action="toggle-cover-centered">`; a manual click
  centers immediately and a second click restores the split and fades the tab
  bar back in. A resolved track without lyrics also centers automatically after
  `NO_LYRICS_CENTER_DELAY_MS` (5000), after the empty state has been readable
  in the split right panel. The centered cover is clean — there is no floating
  "No lyrics found" pill/badge over the artwork (do not reintroduce one); the
  `.lyrics-empty` state belongs to the right panel only. Restoring the split
  restarts that delay through `syncNoLyricsCentered({ restart: true })`; plain
  lyrics count as lyrics, a track change resets the state and timers, and
  `body.no-animations` disables the transitions.
- Dynamic accent extraction: `util.accentFromImage()` downsamples the cover to
  64×64, skips alpha below 128, near-black (`L < 0.08`) and near-white
  (`L > 0.95`), converts the rest to HSL, and votes pixels with `S >= 0.2`
  into 36 ten-degree hue bins weighted by `S * (1 - |L - 0.5| * 2)`. The
  dominant bin plus its two neighbours give a circular-mean hue and weighted
  S/L, clamped to S 0.55–0.85 and L 0.58–0.75 so the accent stays readable.
  Under 6% chromatic pixels or a dominant bin under 2% of the sample resolves
  to the light neutral `#f0f0f0` / `240, 240, 240`; never average every
  chromatic pixel, pick a single most-saturated pixel, or fall back to amber
  for a monochrome cover. Amber `#f2c46d` is only for a missing cover or an
  image that fails to load. `colorCache` keys results by artwork URL.
- Dynamic accent: `state.currentAccent` caches `{ trackId, hex, rgb }` sampled
  by `player.paintAccent()` from the cover. `patchSettings()` calls
  `applyTheme()` only when `accent`, `customAccent` or `animations` changed, so
  volume/mute saves from `setVolume()`/`toggleMute()` never repaint or reset
  the album accent. `applyTheme()` applies `customAccent` for `custom` or the
  cached accent for `dynamic`, leaves a pending artwork sample alone, and falls
  back to `#f2c46d` only when there is no current track/artwork. Keep volume
  and mute paths away from direct accent CSS variable writes; both sliders
  must keep reading `var(--accent)`/`var(--accent-rgb)`.
- Accent transition: `util.animateAccentTo(hex, rgb)` interpolates
  `--accent`/`--accent-rgb` in RGB over `ACCENT_TRANSITION_MS` (650 ms,
  cubic ease-out) with one `requestAnimationFrame` loop, writing both variables
  every frame and the exact target on the final frame. `paintAccent(track,
  { animate })` animates a track load and the dynamic no-artwork amber
  fallback; a cached same-track color, a settings accent/customAccent change
  (`{ animate: false }`) and `applyAccent()` stay instant and cancel a running
  fade. A new target cancels the old frame and starts from the displayed color
  (`accentDisplayed`/inline vars via `readAccentColor()`), so rapid skips never
  snap or queue up. The first theme application, `body.no-animations`, a hidden
  document and a visible re-target during a fade all short-circuit to the exact
  target; a `visibilitychange` listener lands on the target before
  `requestAnimationFrame` stalls. Keep `trackId`/accent-mode stale-sample guards
  before any transition, and never write accent variables outside
  `util.js`.
- Player bar and Now Playing panel rules: the bottom bar, sidebar panel and
  Full Player share one `.range` style (circular 13 px seek knob,
  `--seek`/`--buffered`/`--vol` formatted with `cssPercent()`). Volume sliders
  use `.range.volume`: a 16 px-tall input with a centered 4 px track and a
  flattened pill thumb (22×8 px, `border-radius: 999px`, amber, hover/focus
  `scale(1.12)`, active `scale(1.16)`), 86 px wide in the bar and 110 px in the
  Full Player; seek knobs stay circular. The bar has an always-visible inline
  volume control — `#pbMute` is a plain mute toggle (`player.toggleMute()`,
  `aria-pressed`, icon via `volumeIconState()`, no popover) beside
  `#pbVolume` — with `barVolumeDragging` only guarding mid-drag rewrites.
  `input` calls `player.setVolume(v, false)` (unmutes above 0), `change`
  persists, and `player:volume` syncs the bar and the Full Player's expanding
  volume popover (`setFullVolumeOpen()`, closed on the icon, outside
  pointerdown/click, Esc and focusout, guarded by `fullVolumeDragging`). All
  volume paths go through `player.setVolume()` (master gain).
  `#pbSeek`/`#fullSeek` stay 0–1000 inputs guarded by `seekDragging`; `input`
  previews the time, `change` seeks, and `player.js` supplies real
  `audio.buffered` seconds through `readBufferedEnd()`/`emitTime()` (reset per
  track). The bar order is Lyrics/Queue (`aria-pressed` + filled active icons),
  Sleep moon + `#sleep-timer-text`, inline volume, Expand; it has no
  Add-to-playlist button (Add to playlist stays in the Full Player action row
  and the track menu).
- The sidebar `#panelTabs` pill mirrors the Full Player: plain `Lyrics | Queue
  | Related` labels (no counts or source text) under the artwork/title/artist/
  album metadata, with no action row. The `.lyrics-source-footer` renders only
  after synced lyrics with a source (`showSource=true`, not
  instrumental/plain/empty), never in the tab bar. The sidebar overlay scrollbar (`.panel-scrollbar`/`.panel-scrollbar-thumb`)
  stays manual-only (`PANEL_SCROLLBAR_HIDE_MS` 2000,
  `PANEL_SCROLLBAR_INPUT_WINDOW_MS` 1000), hidden during automatic lyric
  centering (`hidePanelScrollbarIfLyrics()`); its bar ignores pointer events and
  only the visible thumb drags (calling `markLyricInput(scroller)` and
  `scrollTo({ behavior: 'instant' })`). `#panelBody` remains the scroller with
  its native bar hidden; the overlay sits in the panel's right padding and must
  not create horizontal overflow on the page.
- `fitFullPlayerArt()` sets `--full-art-fit` (160–460 px) on `.full-art` on
  open, track change, resize and split restore, and clears it in centered mode,
  so 2–3 line titles keep the Full Player actions visible at 1440×900 and
  1100×720.
- Motion is centralized and tiered, not per-control. `:root` defines
  `--motion-micro` 130 ms, `--motion-fast` 160 ms, `--motion-base` 180 ms,
  `--motion-tab` 200 ms, `--motion-hover` 260 ms, `--motion-menu` 260 ms,
  `--motion-modal` 280 ms, `--motion-page` 320 ms, `--motion-full` 340 ms and
  `--motion-slow` 260 ms, plus `--motion-ease`,
  `--motion-ease-hover: cubic-bezier(0.25, 0.46, 0.45, 0.94)` and
  `--motion-ease-overlay: cubic-bezier(0.22, 1, 0.36, 1)`; the interactive
  transitions and keyframes read those tokens. Hover uses the hover tier
  (card lift 4 px, artwork scale 1.06, play/open overlays 0.9→1 over ~200 ms),
  tab/pill swaps the tab tier, menus/popovers 260 ms, modals 280 ms, page loads
  320 ms and the Full Player 340 ms. Animate only `transform` and `opacity`;
  never add transitions to `--seek`/`--vol`/`--buffered`, range inputs, download
  progress, the equalizer or lyric highlighting, which must track the pointer
  and the clock exactly.
- Page motion lives in `renderView()`. It compares a route key
  (`name + JSON.stringify(params)`) with `lastViewRouteKey` and adds
  `.page-enter` (`view-enter`, 320 ms, opacity plus a 9 px rise with the overlay
  ease) on a route change or `.page-swap` (`view-swap`, 200 ms, opacity only) on
  a same-route repaint. Both use `both` fill so a finished repaint is fully
  opaque. Do not start page animations from click handlers.
- Menus, modals and the Full Player separate logical from painted state.
  `openMenu`/`openModal` remove `.closing` and clear their timers;
  `closeMenu`/`closeModal`/the Full Player close remove `.open` immediately
  (state, hit-testing and probes see a closed overlay) and add `.closing` for
  `MENU_EXIT_MS` (280), `MODAL_EXIT_MS` (300) or `FULL_EXIT_MS` (340).
  `.closing` supplies `display: block; pointer-events: none`, so the fading node
  cannot block a follow-up click. `motionAllowed()` skips the timer entirely
  under `body.no-animations`, and `modalGeneration` prevents an old exit timer
  from clearing a modal opened during the fade. Follow the same split for any
  new overlay.
- Other motion hooks: `setHeartIcon()` removes `.like-pop`, forces a reflow
  (`void button.offsetWidth`) and re-adds it only on an off→on like, so rapid
  toggles cannot leave it stuck. Selected pills use `pill-in` through
  `.panel-tabs button.active` / `.full-tab.active`. `renderPanel()` and
  `renderFullPlayerPanel()` add `.panel-swap` only when the tab actually
  changes; its `view-swap` keyframes have no fill mode so they cannot outrank
  `.cover-centered` opacity rules. The cover-centered tab bar and tab body fade
  over `--motion-full` (340 ms) and the base bar fades back in.
- `body.no-animations` (the Animations setting) is the only motion switch:
  `transition: none !important; animation: none !important`. There is no
  `prefers-reduced-motion` media override; the OS setting must not change the
  app's motion. JS-driven motion checks the same gate: `util.animateAccentTo()`
  lands on the target instantly, and `full-bg.js` `animationsEnabled()` stops
  the Kawarp loop from `state.settings.animations` plus the body class.
  `test/motion-probe.js` covers the tokens, route enter/swap, rapid navigation,
  menu/modal/Full Player in and out, reopening mid-exit, the like pop, sidebar
  and Full Player tab swaps, no-animations, and proves an emulated
  `prefers-reduced-motion: reduce` no longer collapses durations; it asserts
  zero console errors at 1440×900 and 1100×720. Visual probes still pin
  `prefers-reduced-motion: no-preference` only to keep the host from
  confounding their screenshots.
- Discord presence is separate from the Google session. Keep OAuth as a public
  client with PKCE S256, no client secret, and never log tokens.
- Persist Discord activity choices in `library.json`; validate them in
  `PATCH /api/settings`.
- Home scrolling stays native. `.quick-row`/`.shelf-row` have no
  `scroll-snap-type`, `scroll-snap-align` or `scroll-behavior: smooth` and use
  `overflow-y: hidden`, so horizontal wheel/trackpad gestures move the shelf and
  a vertical wheel scrolls the page. Never animate `box-shadow` or
  `backdrop-filter` on Home cards: hover shadows live on `.card::before` /
  `.speed-card::before` opacity layers inside `isolation: isolate` parents and
  cards transition only `transform`; `.card-open` is solid translucent. Home
  sections use `content-visibility: auto` with matching
  `contain-intrinsic-size` (287 px, 269 px in the narrow layout). All Home art
  stays `loading="lazy" decoding="async"` and no permanent `will-change`.
- Do not add an icon font, CDN or new framework dependency. Icons are inline
  SVGs in `renderer/js/icons.js`.

## Testing

There is no formal test suite. `test/` contains probe scripts used during
development; they expect a running server or Electron instance and are not part
of the packaged build (`pack.mjs` ignores `test/`).

Run probes from the repository root. Read the top of each script for its
arguments. Spawned Electron probes create a temporary profile and pass
`--user-data-dir=<temp>` (some also set `APPDATA`). Electron on Windows resolves
`app.getPath('userData')` from the OS and ignores an `APPDATA` env override, so
the `--user-data-dir` switch is what keeps a probe off your real profile; pass
it even when also setting `APPDATA`, and never point a probe at your real
profile.

Examples:

```powershell
node test/sidebar-merge-probe.js
node test/playlist-sync-probe.js
node test/playlist-reorder-probe.js
node test/download-queue-probe.js
node test/smart-remove-probe.js
node test/account-api-probe.js
node test/ui-race-probe.js              # spawns its own mocked dev app
node test/store-settings-probe.js       # backup settings sanitizer (legacy bounds + all Phase A/B keys), no app
node test/settings-patch-probe.js       # all 45 settings keys through real Express PATCH + Store.patchSettings(), no app
node test/server-hardening-probe.js     # Host check, JSON 400, generic 500, health version
node test/open-path-probe.js            # shell:openPath allowlist, no app
node test/open-path-ipc-probe.js        # real IPC rejects paths, throwaway profile
node test/sleep-timer-cdp-probe.js   # dev Electron with --remote-debugging-port=9222
node test/sleep-timer-mock-power-probe.js   # spawns its own mocked dev app
node test/fulltabs-probe.js   # Full Player tabs, cover toggle, queue/related parity, lyric follow
node test/fullbg-probe.js    # Full Player Kawarp backdrop, audio reactivity, fallback, stop on close
node test/fullplayer-nolyrics-probe.js   # 5 s no-lyrics delay, cover-centered layout, split restore
node test/playerbar-panel-probe.js   # player bar seek/inline volume/actions, pill thumbs + sidebar panel parity (dev app, port 9222)
node test/dynamic-accent-probe.js    # accent extraction (blue/monochrome) + fade + volume/mute persistence (dev app, port 9222)
node test/home-scroll-probe.js       # Home CSS contract, lazy images, wheel pacing, chaining, hover layers (dev app, port 9222)
node test/lyric-scroll-probe.js      # rAF lyric centering, manual cancel, instant no-animations reset, CSS contract (dev app, port 9222)
node test/motion-probe.js            # motion tokens, route/tab/overlay motion, hover shadow layers, no-animations gate (dev app, port 9222)
node test/settings-phasea-probe.js   # Phase A settings API/sanitize matrix, live preview, lyrics settings, sleep defaults, layout
node test/settings-phaseb-probe.js   # Phase B settings API matrix, persistence, motion presets/slider, concurrency controls/warnings, interface controls, layout
node test/settings-folder-index-probe.js # Folder Index root (11 cards, row-major groups with System/Listening side by side, slim footer) + 13 detail pages (About hero/links/legal/credits): actions, controls, persistence, Discord, stats dashboard flow, backup import, responsive (dev app, port 9222)
node test/listening-stats-migration-probe.js # Node-only: legacy library/backup history + track metadata sanitize, store semantics, no-dedupe/cap, monotonic update (18 checks)
node test/listening-stats-probe.js  # Listening stats model + UI/flow/interact (stats queue, menu, links, cards, keyboard) + artwork (mocked images, artist/track hydration/cache, offline covers, square album layout) + history API + layout (dev app, port 9222)
node test/settings-hardening-probe.js # settings write pipeline: rollback/toasts, ordering, import live apply, focus, Kwarp retry (dev app, port 9222)
node test/release-tracks-probe.js      # Node-only: releaseTracks envelope, album { id, name }, 30-min memo identity + browse-cache reset
node test/search-resilience-probe.js   # Node-only: failing general search merges typed results with __degraded, never cached
node test/artist-page-insights-probe.js # self-spawning dev app: artist Explore catalog UI, Explore/status/sections, Latest Release Play/Add, release links
node test/menu-scroll-probe.js         # self-spawning dev app: menus close on page scroll, stay open on inside-menu scroll (JB_PROBE_PORT 9394)
node test/try-again-button-probe.js    # self-spawning dev app: error-state Try again icon/label centred, state-icon rule direct children only (9373)
node test/latest-release-actions-probe.js # self-spawning dev app: Latest Release keyboard + Play/Add pills, on-demand tracklist (9395)
node test/track-menu-remove-download-probe.js # self-spawning dev app: completed download shows Remove from download + DELETE (9362)
node test/fullbg-preview-probe.js      # self-spawning dev app: Settings preview card 360 px, centred cover/logo, accent fallback, live accent (9397)
```

For UI probes, use the Electron binary from `node_modules` and pass the profile
flag the script expects. A probe that needs a live account never asks for a
password; it relies on a saved test session or a temp profile.

Sleep/Shutdown automation: `app:system-power` runs the real Windows command
unless the app is started with `MOCK_OS_POWER=true` or `--mock-os-power`. In mock
mode it only logs `[Mock System Power] Would have executed: <command>` and
returns `{ ok:true, mocked:true }`. `sleep-timer-cdp-probe.js` still cancels the
power countdown and never reaches the handler; only
`sleep-timer-mock-power-probe.js` is allowed to let a countdown finish, because
it checks the mock guard before starting a timer. Never run the mock probe
against an installed build or remove the mock branch.

Settings Expansion Phase A probes: `test/settings-phasea-probe.js` runs
against the dev app on port 9222 with a throwaway profile and optional
`PROBE_W`/`PROBE_H` (1440×900 or 1100×720). It covers the
`PATCH /api/settings` validation/clamp matrix for the 15 new keys, the
Settings Kawarp preview lifecycle/instrumented setters/static fallbacks,
visibility pause/resume, speed/font/spacing presets and resets, lyric
typography variables on the sidebar and Full Player, auto-follow off/on, sleep
defaults seeding a modal with zero PATCHes, active-timer preservation, and zero
horizontal overflow; its Background preview check expects the card at 340–380 px
tall. `test/fullbg-probe.js` covers the Full Player backdrop's audio boost,
static fallbacks, live setters and close stopping frames.
`test/fullbg-preview-probe.js` (self-spawning Electron/CDP on
`JB_PROBE_PORT` 9397, throwaway profile, stubbed `/api/cover`/`/api/image`)
checks the single 360 px preview card (one canvas, badge, track chip and
Reactive control), the centred square Just Beat logo over the accent-derived
fallback with no track, the centred square cover about `min(40% of the card,
165 px)` with 16 px radius and shadow and the logo hidden when a track has
artwork, failed artwork returning to the logo + accent fallback, and a live
accent change updating the CSS fallback and Kawarp `loadGradient` without a
reload.
`test/store-settings-probe.js` covers the sanitize round-trip for legacy bounds
and all 15 Phase A keys; `test/settings-patch-probe.js` covers all 45 shipped
keys end to end against the real Express PATCH route and `Store.patchSettings()`
(defaults, malformed fallback, legacy clamp/round/normalize, live cache and
concurrency effects, partial/short EQ handling, malformed EQ shapes, array
bodies, unknown/prototype key dropping and direct store whitelist/sanitize).
`test/lyric-scroll-probe.js` section G covers paint-only highlighting and
auto-follow gating; `test/sleep-timer-cdp-probe.js` has a Phase A section for
sleep modal defaults.

Settings Expansion Phase B probes: `test/settings-phaseb-probe.js` runs
against the dev app on port 9222 with a throwaway profile, resets baseline
settings through `PATCH /api/settings`, reloads and clears console errors, then
checks the 5-key validation/clamp matrix (`motionSpeed`, `downloadMaxConcurrent`,
`sidebarWidth`, `showExplicitBadge`, `showTrackNumbers`), persistence across
reload, Motion presets/slider/reset plus derived CSS `calc(...)` values and JS
`motionMs()` numbers, concurrency slider/warnings/
reset, Interface sidebar width/body classes/toggles/reset, and zero horizontal
overflow at 1440×900 and 1100×720 (set `PROBE_W`/`PROBE_H` to pin one viewport).
`test/motion-probe.js` checks the base/derived token contract plus all existing
motion checks; `test/download-queue-probe.js` covers dynamic concurrency, live
increase stagger, decrease without killing active jobs and clamping;
`test/store-settings-probe.js` covers sanitize fallbacks and bounds on load and
import including all Phase A/B keys, and `test/settings-patch-probe.js` covers
all 45 shipped keys through PATCH and `Store.patchSettings()`. Run these plus
`test/settings-patch-probe.js`, `test/store-settings-probe.js` and the Phase A
probes after changing settings, `motionMs()`, motion tokens or download
scheduling. If Electron reports
`outerW: 0`/`IsIconic=false` yet rAF stalls, restart the dev app before
debugging CSS.

Refinement wave probes: `test/menu-scroll-probe.js` (self-spawning,
`JB_PROBE_PORT` 9394) proves an open `#menuRoot` menu closes when the view
scrolls through the single capture-phase passive document `scroll` listener
while scrolls inside `.context-menu` keep it open. `test/try-again-button-probe.js`
(self-spawning, `JB_PROBE_PORT` 9373) proves the error-state `Try again` icon
and label are centred as a pair and the state-icon accent rule matches only
direct children. `test/track-menu-remove-download-probe.js` (self-spawning,
`JB_PROBE_PORT` 9362) proves a completed existing download renders
`Remove from download`, sends `DELETE /api/downloads/<id>` without starting a
download and toasts, while other tracks keep `Download` and POST a download.
`test/latest-release-actions-probe.js` (self-spawning, `JB_PROBE_PORT` 9395)
covers the Latest Release card keyboard activation, the two right-side
Play/Add pills, lazy `/api/release/:id/tracks` loads (no request before click,
repeat clicks ignored), release-order queueing and the Add picker.
`test/release-tracks-probe.js` (Node-only) covers the release-tracklist
envelope, track shape and memo identity/reset; `test/search-resilience-probe.js`
(Node-only) covers the degraded general-search merge, non-enumerability of
`__degraded`, no degraded cache stickiness and error cases. Artist catalog
probes: `test/artist-catalog-loader-probe.js` and
`test/artist-catalog-model-probe.js` (Node-only),
`test/artist-page-insights-probe.js` (plus thin
`test/artist-catalog-probe.js`), `test/artist-releases-probe.js` and
`test/artist-insights-probe.js`.

Settings & state hardening: `state.patchSettings()` is a single-flight pipeline
(one in-flight `PATCH /api/settings`, coalesced pending patch, per-key revisions
in `settingsPatchRevisions`, last-confirmed `confirmedSettings` snapshot). It
resolves `true` / `false` / `'superseded'` and never rejects; failures roll back
only unchanged-revision keys and show one clickable error toast. New settings
UI code must call `invalidateSettingsPatches(keys)` on direct edits, use
`cancelRangePatches(keys)` in presets/resets, restore controls on `false` with
`restoreSettingControl(key)`, and let `patchExpandedSettingsUi()` skip focused
inputs. Backup import awaits `flushSettingsWrites()` before calling
`window.desktop.importData()`, then resets the pipeline and re-emits
`settings:changed`. `test/settings-hardening-probe.js` runs against the dev app
on port 9222 with a throwaway profile and `JB_TEST_IMPORT_PATH` pointing at a
writable JSON fixture (the probe overwrites it and reads
`window.desktop.paths().testImportPath`); it covers scenarios A–H and expects
exactly 5 intentional `[settings]` console errors. `applyLyricSettings()`
cancels lyric scroll motion when auto-follow turns off, and `kawarp-preview.js`
retries a failed init in place after a Reactive off→on toggle, a config change
or a 1 s cooldown. Keep rAF probes foregrounded; a restored (non-minimized)
window is required. CDP probes now enable
`Emulation.setFocusEmulationEnabled { enabled: true }` after `Page.bringToFront`
so CSS transitions and `requestAnimationFrame` keep running even when the OS
foreground is on another window; keep that call when adding probes.

Settings Folder Index probes: `test/settings-folder-index-probe.js` runs against
the dev app on port 9222 with a throwaway profile. It covers the 11 root launch
cards/groups (incl. `System` → `About Just Beat` beside `Listening` on the
second row, Listening on the right) and the single-line footer
with no buttons, all 13 detail pages (`SETTINGS_TITLES`), the About detail
(hero, real-only links, 4 link tiles, 3 legal rows, 9 credits, update buttons,
footer, link-grid columns 2 at 1440×900 / 1 at 1100×720), every `data-action`
being handled, open/back/breadcrumb/sidebar/history/focus,
every control mapping to its real setting and persisting, live in-place patching,
backup import round-trip, Discord connection/preview/all 9 controls, the
stats dashboard (range pills, source filter incl. Unknown, chart buttons,
timeline/clock cells, Share, `...` menu open/Escape/cancel/confirm Clear and
focus restoration, empty state) and no fabricated labels, zero `SAMPLE` text,
and responsive layout at 1440×900 and 1100×720 with zero console errors.
Listening stats probes: `test/listening-stats-migration-probe.js` is Node-only
(no Electron/network) and verifies old `library.json`/backup normalization,
unique ids, cap 5000, no per-track dedupe, monotonic `updateHistoryEntry`,
`addSeconds` cap and old/new backup round-trips. `test/listening-stats-probe.js`
runs against the dev app on port 9222 with a throwaway profile: it imports
`renderer/js/stats.js` directly for model assertions, clears stored history at
setup, injects UI state only (no fake server data), tests empty/populated
states, range/source focus retention, chart tooltips, 70 timeline cells,
168 clock cells when dated data exists, streak, top lists, habits, sources,
discoveries, Share clipboard/toast, menu + confirm/cancel Clear (legacy
`stats` kept, source reset, focus), state FIFO helpers, `POST`/
`PATCH /api/history` validation/source/monotonic/clamp/404, removes its real
test entries and checks 1440×900 two-column / 1100×720 stacked layouts with
zero console errors. Probes that touch
Settings controls now open the matching page first via the in-page
`openSettingsPage(page)` adapter (root `nav-settings` click →
`#view .settings-launch-card[data-page]` click → wait for
`#settingsDetailTitle` + `state.route.params.page`): `settings-hardening`,
`settings-phasea`, `settings-phaseb`, `account-ui`, `account-ui-refresh`,
`settings-account-cache`, `audio-app`, `audio-ui`, `lyric-scroll`,
`dynamic-accent`, `motion`, `fullbg`, `playerbar-panel`, `sleep-timer-cdp`, and
the `packaged-account`/`packaged-cache`/`packaged-ui` selectors. When adding a
Settings control, add it to the probe or open its page in the matching existing
probe.

## Packaging

The Windows build is an NSIS installer produced by `electron-builder`. From
`desktop-app/`:

```powershell
npm run build:win
```

This writes `dist/Just-Beat-Setup-<version>.exe`, its `.blockmap`,
`latest.yml` and `win-unpacked/`. The installer embeds `LICENSE`, uses
`build/icon.ico` for the installer, header and uninstaller, creates Desktop and
Start menu shortcuts, and puts `tools/yt-dlp.exe` at `resources/yt-dlp.exe`.

To keep the package small, `build.electronLanguages` ships only `en-US`
(`locales/en-US.pak`), and `build.files` excludes source maps, the unused
`youtubei.js/bundle/` browser bundles and the source-only backup icon modules
(`icons.coolicons.js`, `icons.legacy.js`). The `files` list stays an allowlist
so tests, tools and `dist/` never reach `app.asar`. After changing packaging,
check `locales/` has one file and `app.asar` stays around 12 MB instead of the
untrimmed ~30 MB.

Startup likewise keeps `electron-updater` (`getAutoUpdater()` in `main.js`),
`@xhayper/discord-rpc` (`rpcClientClass()` in `lib/discord.js`) and `ws`
(`DiscordGateway` constructor) lazy until first use. `lib/ytmusic.js` keeps its
top-level eager `youtubei.js` require because lazy loading regressed Home
readiness, and the renderer starts updater/Discord status alongside the
account->library chain (see `docs/agents/renderer-core.md`).

Publishing needs a GitHub token with write access to `Nas1-Goreng/JustBeat`:

```powershell
$env:GH_TOKEN = 'ghp_xxx'
npm run release:win
```

`electron-builder` uploads the installer, `.blockmap` and `latest.yml` to the
GitHub release for the current `version`. `latest.yml` tells `electron-updater`
which version exists and its SHA512; the `.blockmap` enables delta updates.
`npm start` never checks for updates, and unpackaged builds skip the check
entirely.

Verify a build by installing it into a temp folder, checking the license page
and the Just Beat icon, confirming `resources/yt-dlp.exe` and
`resources/app-update.yml` exist, and checking Settings → About shows the
current version. Uninstalling must remove the shortcuts while keeping
`%APPDATA%\Just Beat` and downloads.

The legacy portable pipeline (`pack.mjs` and `npm run pack`) is kept only as a
fallback and is no longer used for releases.

## Where to change what

| Task | Start here |
|---|---|
| Add a page or card | `renderer/js/views.js`, `renderer/js/app.js` route/action, `renderer/styles.css` |
| Change the Settings index or a Settings detail page | `renderer/js/views.js` (`SETTINGS_DETAIL_PAGES`, `viewSettingsRoot` + `viewSettings<Page>`, `settingsDetailHead`, `settingsLaunchCard`), `renderer/js/app.js` (`settings-open`/`settings-back`, focus restoration, `patchExpandedSettingsUi`), `renderer/styles.css` (`.settings-index*`, `.settings-detail*`, container queries), `test/settings-folder-index-probe.js` |
| Change the About page, project links or credits | `renderer/js/views.js` (`SETTINGS_LINKS`, `SETTINGS_CREDITS`, `aboutHero`, `linksCard`, `licenseSourceCard`, `creditsCard`, `legalSection`, `settingsIndexFooter`, `settingsAboutFooter`, `viewSettingsAbout`, and the root About card in `viewSettingsRoot`), `renderer/styles.css` (`.settings-about-*`, `.settings-link-grid`, `.settings-about-legal-grid`, thin footer), `test/settings-folder-index-probe.js` + `test/settings-hardening-probe.js` |
| Change Listening stats or history tracking | `renderer/js/stats.js` (pure model), `renderer/js/views.js` (`viewSettingsStats`, `stats*` card helpers, `listeningStatsSummary`), `renderer/js/app.js` (range/source/share/menu/clear wiring), `renderer/js/state.js` (`recordHistory`/`updateHistoryListened`/`clearHistory` FIFO), `renderer/js/player.js` (`playTracking` flushes), `lib/store.js` (history sanitize/add/update, cap 5000), `server.js` (`POST`/`PATCH /api/history`, `detectHistorySource`), `docs/listening-stats-spec.md`, `test/listening-stats-probe.js`, `test/listening-stats-migration-probe.js` |
| Add an API route | `server.js` inside `startServer`, the matching `lib/` module |
| Change playback or the queue | `renderer/js/player.js` |
| Change the sleep timer | `renderer/js/sleep-timer.js`, the modal/overlay in `renderer/js/app.js` (`sleepModalDefaults()` seeds only an inactive modal; modal edits stay local), `player.js` guards, `app:system-power` in `main.js` |
| Change a setting default or validation | `lib/store.js` (`DEFAULT_SETTINGS`, `sanitizeSettings()`), `PATCH /api/settings` in `server.js`, `renderer/js/state.js` defaults, `SETTINGS_DEFAULTS` in `renderer/js/app.js` — keep all four in sync |
| Change the Full Player panel, tabs or cover toggle | `renderer/js/app.js` (`fullPlayerPanelHtml`, `renderFullPlayerPanel`, `settleFullPlayerLyrics`, `setCoverCentered`, `syncNoLyricsCentered`, `toggleFullCoverCentered`), `renderer/styles.css` (`.full-stack`, `.full-meta`, `.full-seek`, `.full-grid`, `.full-actions`, `.full-volume`, `.full-art`, `.cover-centered`), `renderer/js/state.js` (`state.player.fullTab`) |
| Change the Full Player backdrop or Settings preview | `renderer/js/kawarp-config.js` (clamping, options, motion gate), `renderer/js/full-bg.js` (Full Player instance; unchanged fallback), `renderer/js/kawarp-preview.js` (Settings Background page preview: accent gradient, cover/logo fallback, `MutationObserver`), the analyser in `renderer/js/player.js`, the Background detail page in `renderer/js/views.js` (`viewSettingsBackground`: `img.kawarp-preview-art`, `img.kawarp-preview-logo`, `.kawarp-preview-fallback`) and `app.js` (`SETTINGS_DETAIL_IDS` guard, `renderView` attach/setTrack/setActive/syncPreview/dispose), `.full-backdrop`/`.full-kawarp`/`.kawarp-preview`/`.kawarp-preview-card`/`.kawarp-preview-fallback`/`.kawarp-preview-art`/`.kawarp-preview-logo`/`.has-art` in `renderer/styles.css`, the `/vendor/kawarp` mount in `server.js`, `test/fullbg-preview-probe.js` + `test/settings-phasea-probe.js` |
| Change the artist page catalog, Latest Release or release actions | `renderer/js/artist-catalog.js` (loader + pure model), `renderer/js/views.js` (`viewArtist`, `viewArtistSongs`, `latestReleaseCard`, `artistTopSongs`, `artistSongsBody`), `renderer/js/app.js` (catalog state/loader, `artist-catalog-retry`, `artist-songs-open`/`artist-songs-back`, `release-card`/`release-play`/`release-add`, `fetchReleaseTracks`), `server.js` (`/api/artist/:id/releases`, `/api/release/:id/tracks`), `lib/ytmusic.js` (`artistReleases`, `releaseTracks`), `test/artist-*probe.js` + `test/latest-release-actions-probe.js` + `test/release-tracks-probe.js` |
| Change lyric typography or auto-follow | `renderer/js/util.js` (`LYRIC_FONT_PRESETS`, `LYRIC_SPACING_PRESETS`, `lyricTypography`), `applyLyricSettings()`/follow gates in `renderer/js/app.js`, lyric preview in `renderer/js/views.js`, `--lyric-base`/`--lyric-full`/`--lyric-spacing` rules in `renderer/styles.css` |
| Change Sleep Timer defaults | `sleepModalDefaults()` in `renderer/js/app.js`, the Sleep timer defaults page (`viewSettingsSleep`) in `renderer/js/views.js`, `DEFAULT_SETTINGS`/`sanitizeSettings()` in `lib/store.js`, `PATCH /api/settings` in `server.js` (do not add store writes to `sleep-timer.js`) |
| Change motion speed or motion timing | `renderer/styles.css` (`--motion-*-base`, `--motion-speed`, derived `--motion-*`), `renderer/js/util.js` (`MOTION_SPEED_PRESETS`, `motionMs`), `clampMotionSpeed()`/`applyMotionSettings()` in `renderer/js/app.js`, the Motion subsection in `renderer/js/views.js`; remember Kawarp speed, real-time controls and non-motion timers stay unscaled |
| Change download concurrency | `lib/downloads.js` (`clampDownloadConcurrency`, `setMaxConcurrent`, `syncSettings`, `schedulePump` stagger), `PATCH /api/settings` + `downloads.setMaxConcurrent()` in `server.js`, `app:import-data` in `main.js`, the Downloads & storage page (`viewSettingsStorage`) in `renderer/js/views.js` and handlers in `renderer/js/app.js` |
| Change Interface controls | `applyInterfaceSettings()` and `INTERFACE_SETTING_KEYS` in `renderer/js/app.js`, the Interface page (`viewSettingsInterface`) in `renderer/js/views.js`, `--sidebar-pref`/`--sidebar-w` caps, `body.hide-explicit`/`body.hide-track-numbers` in `renderer/styles.css` |
| Change downloads or retries | `lib/downloads.js`, `/api/downloads` routes, `renderer/js/views.js` |
| Change the database or defaults | `lib/store.js` |
| Change backup or restore | `main.js` IPC, `lib/store.js` (`reload`), the Data & Backup page (`viewSettingsBackup`) in `renderer/js/views.js` and `renderer/js/app.js` |
| Change YouTube browsing or mapping | `lib/ytmusic.js` |
| Change stream resolution | `lib/ytdlp.js` |
| Change lyrics | `lib/lyrics.js` |
| Change the account session or login | `lib/account.js`, `main.js`, `lib/ytmusic.js` |
| Change Discord presence | `lib/discord.js`, `lib/discord-gateway.js`, `renderer/js/views.js` |
| Change the visual theme | CSS variables at the top of `renderer/styles.css` |
| Change animation timing or a transition | Motion base tokens (`--motion-*-base`) and keyframes near the top of `renderer/styles.css`; `renderView()`, `openMenu()`/`openModal()` and other JS-held exits via `motionMs()` in `renderer/js/app.js` |
| Change icons | `renderer/js/icons.js` |

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| "Could not resolve stream" | yt-dlp is outdated or YouTube changed. Test the binary directly and replace `tools/yt-dlp.exe` with the latest release. |
| Blank window | The Express server failed to start or the renderer threw. Check the terminal and DevTools. |
| Artwork missing | The host is not allowlisted in `lib/imagefetch.js`, the thumbnail URL is invalid, or the image cache is disabled. Check `/api/cache` and `X-Image-Cache`. |
| Song cache stays empty | `songCacheLimit` is `0`, the response was a partial range, or the track exceeded the per-entry cap. |
| Account routes return 401 | Signed out or expired. Sign in again; `account.bin` is deleted on expiry. |
| Import says "Invalid file format" | The file must be a JSON object exported by Just Beat, with `playlists` and `liked` arrays. Re-export from Settings → Data & Backup. |
| Old library returns after an import | The pending debounced save was not cleared. `app:import-data` must call `Store.reload()`, which clears the timer before re-reading. |
| Packaging hangs | Use the Node 22 command above, not the system Node. |
| SmartScreen warning | The build is unsigned. Choose "More info → Run anyway". |
| `yt-dlp.exe was not found` in the packaged app | `resources/yt-dlp.exe` is missing; rebuild with `pack.mjs`. |
| Full Player backdrop stays static | `kawarpReactive` or Animations is off, the document is hidden, WebGL failed (`kawarp-failed`), or `body.no-animations` is set. Check the `[kawarp]` warnings. |
| Settings preview is blank or frozen | It only runs on the Settings Background page (`params.page === 'background'`) while the document is visible and motion is enabled; leaving that page or Settings disposes it (including its accent `MutationObserver`) and the `animations` toggle rebuilds it with a fresh canvas. With no track or failed artwork expect the centred Just Beat logo over the accent-derived fallback; `--kawarp-preview-art`/`.has-art` drive the cover. Check the `[kawarp] preview artwork fallback:` warning and run `test/fullbg-preview-probe.js`. |
| Lyrics do not scroll to the active line | Auto-follow is off in Settings → Lyrics (the active line still highlights), or the user scrolled manually and the resume wait is still active. |
| A Settings link opens the Settings root instead of a page | The `params.page` id is not in `SETTINGS_DETAIL_PAGES`; unknown ids intentionally fall back to the root. |
| A Settings detail overflows sideways at 1100×720 | Put two-column blocks inside the `@container settings (max-width: 700px)` stacking rules and the 1220 px media fallback; run `test/settings-folder-index-probe.js` at both viewports. |
| Sleep Timer dialog ignores new defaults | Defaults seed only an inactive dialog; a running timer reopens with its own config. Reload Settings or reopen after stopping the timer. |
| Motion speed does nothing | `applyMotionSettings()` writes an inline `--motion-speed` on `document.documentElement`; make sure transitions use the derived `--motion-*` variables and JS-held timers call `motionMs()`. With Animations off (or `body.no-animations`) everything is intentionally instant, and Kawarp speed, seek/volume/progress, download rings and audio timing are never scaled. |
| Changing Download concurrency does not change the live queue | `PATCH /api/settings` must call `downloads.setMaxConcurrent(settings.downloadMaxConcurrent)` when the key is present, and backup import must call `downloads.syncSettings()` after `Store.reload()`. Raising the limit pumps waiting FIFO jobs with the 250 ms stagger; lowering it never cancels active jobs and only delays new starts until `active < limit`. |
| Wide sidebar causes horizontal scrolling at 1100×720 | The `max-width: 1120px` media query must cap `--sidebar-w` with `min(var(--sidebar-pref), 214px)` and set `--panel-w: 310px`; `applyInterfaceSettings()` only sets `--sidebar-pref` (220 / 236 / 310 px). Run `node test/settings-phaseb-probe.js` at both viewports. |
| Explicit badges or track numbers stay hidden after turning them back on | `applyInterfaceSettings()` toggles `body.hide-explicit` / `body.hide-track-numbers` from `showExplicitBadge === false` / `showTrackNumbers === false`; check `settings:changed` ran and that the `body` class was removed. Titles ellipsize through `.title-text`, with the badge outside it. |
| `npm install` fails | Check Node/npm versions and that you are in the repository root. |

## Contributing

Pull requests are welcome. Keep changes focused, follow the conventions above,
run the probes that cover your change, and update `README.txt` and/or this guide
when user-facing behavior changes. Never include account cookies, tokens, real
library files or downloaded music in a commit or issue.

By contributing, you agree that your changes are licensed under the project's
GPL-3.0 license. See [LICENSE](LICENSE) and the credits in
[README.txt](README.txt).

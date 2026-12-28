# Just Beat – 2026-12-16 change notes

## 2026-12-26 - Smaller package and faster startup (still v1.0.5)

### Packaging and startup

- **Trimmed the Windows package.** `package.json` sets
  `build.electronLanguages: ["en-US"]` (win-unpacked locales drop from 55 files
  / 51,195,034 bytes to `en-US.pak` / 592,299 bytes) and excludes `!**/*.map`,
  `!node_modules/youtubei.js/bundle/**`, `!renderer/js/icons.coolicons.js` and
  `!renderer/js/icons.legacy.js` from `build.files`. The backup icon sets stay in
  the source tree for reverting and credits; the allowlist still keeps `test/`,
  `tools/` and `dist/` out of `app.asar`.
- **Final package on 2026-12-26:** installer `dist/Just-Beat-Setup-1.0.5.exe`
  137,670,597 bytes (baseline 148,493,259; -10,822,662 / -7.29%), SHA-256
  `e160696e41b4b2d0c651b288d03e705d15034eb8a73cdcfb6d4cea888c6ad606`;
  win-unpacked 359,513,958 bytes / 24 files (baseline 427,759,906 / 78;
  -68,245,948 / -15.95%); app.asar 11,979,062 bytes / 2,024 files (baseline
  29,622,275 / 3,632; -17,643,213 / -59.56%). `latest.yml` matches version,
  filename, size and sha512; packaged `resources/yt-dlp.exe` matches the source
  and the packaged splash JSON is byte-identical. Zero `.map`, youtubei bundle
  or test files remain in `app.asar`.
- **Lazy main-process requires where they cost startup time.**
  `getAutoUpdater()` in `main.js` caches the first `require('electron-updater')`
  for checks, downloads and installs; `rpcClientClass()` in `lib/discord.js`
  requires `@xhayper/discord-rpc` on the first RPC connect; `DiscordGateway` in
  `lib/discord-gateway.js` accepts an injectable `WebSocketImpl` and otherwise
  resolves `require('ws')` in its constructor.
- **Renderer boot overlaps independent work.** `init()` in
  `renderer/js/app.js` starts `loadUpdater()` and `loadDiscord()` in parallel
  with the `loadAccount()` -> `loadLibrary()` chain and awaits them after the
  library loads; account stays before library and `splashReady` is still
  awaited before `renderAll()`.
- **Kept `youtubei.js` eager.** Lazy-loading `require('youtubei.js')` in
  `lib/ytmusic.js` sped up first paint but regressed HomeReady by 400-600 ms;
  direct internal submodule imports hit circular-init failures and
  `Module.enableCompileCache` showed no measurable gain. Background async
  preload blocked the event loop ~1001 ms and hit
  `ERR_REQUIRE_ESM_RACE_CONDITION`. All were reverted. Scheduled post-boot
  preload, renderer module deferral and earlier `/api/home` were deferred as low
  gain for the risk.
- **Measured result (5 fresh + 5 warm medians, baseline -> final).** Fresh:
  Target 859 -> 664 ms, FCP 1796.2 -> 1558.9 ms, DCL 1234.5 -> 1001.8 ms, Shell
  1314 -> 1110.6 ms, HomeReady 2501.7 -> 2314.3 ms, total working set 541.6 ->
  511.5 MB. Warm: Target 826 -> 707 ms, FCP 1365.1 -> 1294.9 ms, DCL 1166.5 ->
  1065.4 ms, Shell 1256.9 -> 1172.4 ms, HomeReady 2365.3 -> 2359.7 ms, total
  working set 544.2 -> 514.3 MB. A trace shows `/api/home` dominates HomeReady
  (~0.9-1.1 s).

### Probes and docs

- `test/audio-app-probe.js` and `test/audio-ui-probe.js` now pass
  `--user-data-dir=<temp>` (and `APPDATA`) so they can never use the real
  profile; Electron on Windows ignores `APPDATA` env overrides for `userData`.
- Retry-hardened `Runtime.evaluate` against the faster boot's transient context
  races in `smart-remove-ui-probe.js`, `playlist-reorder-queue-probe.js`,
  `account-ui-probe.js`, `account-ui-refresh-probe.js`, `brand-chrome-probe.js`,
  `account-confirm-dialog-probe.js` and `playlist-optimistic-ui-probe.js`.
- Verification: 38/38 self-launching Electron probes pass; Node sweep 41/42
  (the Electron-only `account-safeStorage-probe.js` passes under Electron);
  comprehensive dev and packaged smoke flows pass at 1440×900 and 1100×720 with
  zero console errors; CDP probes pass 14/14 against the dev app on port 9222 in
  a throwaway profile (the two import scenarios rerun with
  `JB_TEST_IMPORT_PATH`); the settings contract stays at 45 keys
  (`settings-patch-probe.js`, `store-settings-probe.js`).
- Updated `docs/agents/` (`packaging-release.md`, `overview-architecture.md`,
  `renderer-core.md`, `file-map.md`, `conventions-and-quirks.md`,
  `debugging.md`), `DEVELOPMENT.md`, `README.txt` and `README.md`.

## 2026-12-26 - Personal Home splash bank (still v1.0.5)

### Home

- **Replaced `renderer/data/splash-texts.json`** with the user-supplied splash
  bank: 22 `allTime` lines, 4 lines per greeting bucket (`morning`,
  `afternoon`, `evening`, `lateNight`) and four `hourGated` groups (hours 0-1,
  2-3, 4, and 11-14). Fixed two JSON syntax errors from the supplied snippet: a
  dangling unclosed `"` in `morning` and the missing closing quote/bracket on
  `"Kebab Timeeee"` in the hour 11-14 group.
- **Simple customization guide.** `README.txt` now has a "Customize the Home
  splash lines" section explaining each key, hour ranges, the `hourGated`
  shape, valid JSON rules and the built-in fallback line. Code and probe
  behavior are unchanged.

## 2026-12-26 - Time-of-day Home splash line (still v1.0.5)

### Home

- **The Home hero subtitle is now a time-of-day splash line.** The static
  `Your music, your soundtrack. Pick up where you left off.` line is replaced
  in `renderer/js/views.js` by a normal-flow row with the existing Sparkles
  icon (`icon('sparkles', 15)`) on the left and a muted text line on the right.
  The row keeps `var(--muted)`, 8 px gap, first-line icon alignment, safe
  wrapping and no accent colour, rotation, bobbing, animation or transition;
  `.home-hero-copy` gets `min-width: 0`. The Home eyebrow stays removed.
- **New `renderer/data/splash-texts.json`** holds one array per greeting bucket
  (`morning`, `afternoon`, `evening`, `lateNight`), an `allTime` array eligible
  at every hour, and optional `hourGated` entries `{ "hours": [...], "texts":
  [...] }`. The merged pool is the matching bucket plus `allTime` plus matching
  `hourGated` lines, deduped. Server greeting mapping (already in
  `lib/ytmusic.js` `greetingForHour()`): `Still up?` 00:00-04:59 → `lateNight`,
  `Good morning` 05:00-11:59 → `morning`, `Good afternoon` 12:00-17:59 →
  `afternoon`, `Good evening` 18:00-23:59 → `evening`; unknown greetings fall
  back to the hour bucket.
- **Picker and load.** `views.initSplashTexts()` fetches the JSON once at boot
  in `app.js` (`await splashReady` before `renderAll()`, so there is no
  fallback flash). `splashTextForGreeting()` randomly picks a line when the app
  opens and whenever the greeting changes, excludes the previous pick to avoid
  consecutive repeats, and caches the selection keyed by greeting + bucket so
  same-greeting rerenders stay stable. If the JSON fails to load or parse, the
  old static subtitle is rendered inside the same Sparkles row with no throw or
  console error spam.
- **Probe and docs.** `test/quick-picks-ui-probe.js` now stages `Good morning`
  → `Good afternoon` → `Good evening`, checks the JSON shape, greeting/hour
  mapping, merged pools, `allTime` pickability across buckets, non-repeating
  picks, same-greeting stability, failed-load fallback, the no-eyebrow/muted/
  motionless Sparkles row and layout at 1440x900 and 1100x720; passed with zero
  console errors. Updated `README.txt` and `docs/agents/`
  (`feature-status.md`, `renderer-core.md`, `file-map.md`, `debugging.md`,
  `changelog-history.md`).

## 2026-12-26 - Jump back in shows each song once (still v1.0.5)

### Home

- **Jump back in no longer repeats songs.** `GET /api/home` in `server.js` now
  dedupes `store.data.history` by track id before mapping and capping
  `jumpBack`. History is newest-first, so replaying a song keeps one card and
  moves it back to the left; old duplicate plays no longer take extra slots.
  `songsOnly` video filtering still runs before dedupe, and the row still caps
  at 10 unique songs. `store.addHistory()` is unchanged: listening history and
  Listening stats still record every play.
- **Probe and docs.** `test/quick-picks-api-probe.js` now asserts one card per
  song newest-first, replaying a song moving it to the left without a duplicate,
  and `songsOnly` skipping video history entries; passed. Updated `README.txt`
  and `docs/agents/` (`http-api.md`, `feature-status.md`, `file-map.md`,
  `debugging.md`, `changelog-history.md`).

## 2026-12-26 - Neutral Settings > About wording (still v1.0.5)

### About and Acknowledgements

- **Removed the last two user-visible "for Windows" phrases.** In
  `renderer/js/views.js`, the `aboutHero()` tagline is now
  `A desktop YouTube Music client.` (was `A desktop YouTube Music client for
  Windows.`) and the `creditsCard()` Acknowledgements description is now
  `Just Beat builds on the work of these open-source projects.` (was `Just Beat
  for Windows builds on the work of these open-source projects.`). The hero
  logo/title, version pill, Release notes and Check for Updates buttons, Links,
  Credits (9 entries), Legal & Source, footer and all updater behavior are
  unchanged.
- **`Windows x64` platform labels left untouched.** Both `aboutHero()`'s
  version pill (`Version ${state.version} · Windows x64`) and the Updates
  "Current version" row (`Just Beat ${state.version} · Windows x64`) still
  hardcode `Windows x64` in `renderer/js/views.js`; they are platform metadata,
  not the "for Windows" phrase, and are now reported as future work.
- **Renderer audit.** `renderer/**` has zero case-insensitive "for Windows"
  occurrences. The only `Windows` strings left in renderer output are those two
  `Windows x64` labels; other hits are CSS/code comments about windows. No
  other user-visible renderer text was changed.
- **Probe and docs.** `test/settings-folder-index-probe.js` now asserts the
  neutral tagline and Acknowledgements description, and that the rendered About
  view contains no "for Windows" text, while still expecting `Version 1.0.5 ·
  Windows x64`; it passed with zero console errors. Updated `README.txt` and
  `docs/agents/` (`renderer-settings.md`, `feature-status.md`, `file-map.md`,
  `changelog-history.md`).

## 2026-12-26 - Home brand eyebrow removed, test-only multi-platform build matrix (still v1.0.5)

### Home hero

- **"Just Beat for Windows" eyebrow removed.** `viewHome()` in
  `renderer/js/views.js` no longer renders the `.eyebrow` badge above the
  greeting. The greeting (`h1`), subtitle, stats pills, Quick picks and all
  other Home sections are unchanged. `.eyebrow` stays in `styles.css` because
  Explore, Search, Downloads, Settings and Stats still use it; `.home-hero`
  padding and the `h1` margin keep balanced top spacing.
- **Other user-visible "for Windows" strings were left unchanged at this
  point** (neutralized later the same day; see the entry above): the Settings →
  About tagline `A desktop YouTube Music client for Windows.` and the
  Acknowledgements line `Just Beat for Windows builds on the work of these
  open-source projects.` (both in `renderer/js/views.js`). About/version also
  shows `Windows x64`. The sidebar subtitle already shows the version instead
  of "for Windows".
- **Probe and docs.** `test/quick-picks-ui-probe.js` now checks the Home hero
  has no eyebrow or "Just Beat for Windows" text, keeps the greeting `Probe`,
  the subtitle, three stat pills and balanced top spacing. Updated
  `desktop-app/README.txt`, this changelog and `docs/agents/*` (renderer core,
  feature status, file map, debugging, packaging/release, changelog history).

### Multi-platform CI build matrix

- **New `.github/workflows/build-matrix.yml` (test-only, no publish).** Runs on
  pushes to `main`, pull requests and `workflow_dispatch` (no tag/release
  triggers) across `windows-latest`, `macos-latest` and `ubuntu-latest` with
  Node 22: `actions/checkout@v4`, `actions/setup-node@v4` with npm cache,
  `npm ci`, then the platform-specific `npx electron-builder --win|--mac|--linux
  --publish never` step. `actions/upload-artifact@v4` uploads only final
  installers/packages, `.blockmap` files and `latest*.yml` from `dist/`
  (never unpacked folders). No credentials/tokens, `--publish always`, or
  `package.json` publish changes were added; `pack.mjs` and existing release
  scripts are untouched.
- **Documented future platform gaps in the workflow comments:** macOS needs a
  Developer ID certificate and notarization for clean user installs; Linux
  auto-update needs `latest-linux.yml` and the AppImage flow; Windows signing
  needs a certificate (unsigned builds show SmartScreen); bundled `yt-dlp` is
  still Windows-only (`tools/yt-dlp.exe`), while `ytdlpBinaryName()` in
  `lib/ytdlp.js` already maps `darwin` to `yt-dlp_macos` and Linux to `yt-dlp`.

## 2026-12-26 - Cleaner window chrome: title bar brand removed, version in sidebar (still v1.0.5)

### Title bar and sidebar brand

- **Top title bar brand removed.** `renderer/index.html` drops the
  `.titlebar-left` block (app icon, "Just Beat" name and "Desktop" pill), so the
  38 px title bar holds only the drag strip and minimize/maximize/close
  controls. `renderer/styles.css` removes the dead `.titlebar-left`,
  `.titlebar-icon`, `.titlebar-name` and `.titlebar-tag` rules plus the title
  bar's left padding. F11 full screen still hides the bar as before.
- **Sidebar subtitle shows the version.** `.brand-text` keeps "Just Beat" and
  its `#brandVersion` span now reads `Version 1.0.5` (uppercased by the
  existing CSS) instead of "for Windows". `init()` syncs `#brandVersion` from
  `state.version` after `app.getVersion()`, and the bundled `state.version`
  fallback is bumped from `1.0.1` to `1.0.5`.
- **Docs and probe.** Updated `desktop-app/README.txt`, this changelog and
  `docs/agents/*` (renderer core, feature status, file map, debugging,
  changelog history). New `test/brand-chrome-probe.js` (Electron/CDP,
  throwaway profile/APPDATA, port 9398, override `JB_PROBE_PORT`) checks the
  title bar has no legacy brand/tag elements or text and keeps the drag strip
  plus the three window controls at 38 px, the sidebar shows "Just Beat" with
  `Version 1.0.5` in uppercase and no "for Windows", `state.version` matches
  `package.json`, the brand fits without horizontal overflow at 1440×900 and
  1100×720, and zero console errors.

## 2026-12-25 - Full Player badge alignment, About column order, date-only Quick picks (still v1.0.5)

### Full Player explicit badge

- **Badge centered on the title's first-line cap height.** `.full-meta h1` is
  now a flex row (`align-items: flex-start; gap: 9px; --full-title-size:
  clamp(22px, 2vw, 27px)`) and the 19 px `.full-meta .explicit-badge` uses
  `margin-top: calc(var(--full-title-size) * 0.612 - 9.5px)`. The `0.612`
  factor comes from Chromium's "Segoe UI Variable Display" metrics on Windows
  11 (0.963em first baseline minus half the 0.704em cap height), so the badge
  is centered on uppercase and lowercase titles alike. Multi-line titles keep
  the badge beside the first line; `.title-text` stays its own element and the
  title's height is unchanged, so `fitFullPlayerArt()` still measures the same
  `.full-meta`.
- **Docs and probe.** Updated `desktop-app/README.txt`, this changelog and
  `docs/agents/*` (player UI, feature status, file map, debugging,
  changelog history). New `test/fullplayer-badge-probe.js` (Electron/CDP,
  throwaway profile/APPDATA, port 9383, override `JB_PROBE_PORT`) checks the
  `BUSSIT` badge center against the measured cap-height center at 1440×900
  (27 px title) and 1100×720 (22 px title), the 9 px title gap, a wrapped
  5-line title staying inside the player column on its first line, hidden
  badges (`body.hide-explicit`) leaving title position and height unchanged,
  an in-place track patch staying centered, and zero console errors.

### Settings About column order

- **Credits left, Legal & Source right.** `renderer/js/views.js`
  `legalSection()` now renders the `Credits` section first and `Legal & Source`
  second inside `.settings-about-legal-grid`, so Credits sits in the left
  column at 1440×900 and both stack in the same left-to-right reading order at
  1100×720.
- **Probe.** `test/settings-folder-index-probe.js` now asserts the About
  section order (`Updates|Links|Credits|Legal & Source`) and that the two
  legal-row columns have Credits left of Legal & Source on the same row.

### Home no-repaint and calendar-day Quick picks

- **No stats-driven Home reload or repaint.** Removed
  `homeStatsRevision`/`seenHomeStatsRevision` and the `stats:changed`
  listener. Plays and listening flushes no longer mark Home stale or call
  `renderView()`, so a same-day Home stays untouched. `homePicksNeedRefresh()`
  is now day-only via `homeDayChanged()`: `state.home.quickPicksDay` differs
  from the local calendar date. `clearHistoryFlow()` and
  `afterAccountChange()` set `state.home = null`, so the next Home load
  rebuilds after clearing history or an account switch.
- **Silent day rotation.** `loadHome(force = false)` now returns whether it
  rendered. When cached Home is already on screen it skips the pre-fetch
  skeleton `renderView()` and swaps the fresh feed with
  `renderView({ animate: false })`; `renderView({ preserveScroll, animate })`
  only adds the page-enter/page-swap animation classes when `animate` is true.
  `loadRoute()` calls `renderView()` only when `loadHome()` returned false.
  `refreshAccountPlaylists()` snapshots the playlist list before/after its
  fetch and skips the Home/Explore rerender when the list is unchanged (the
  sidebar still re-renders), removing the boot flash. No polling timer is
  added: the date check still runs on app open/Home return and on window
  `focus`/visible `visibilitychange` through `syncHomePicksOnFocus()`.
- **Probe.** `test/quick-picks-ui-probe.js` verifies a stale-day Home return
  refetches once, `stats:changed` plus focus neither refetches nor repaints
  Home (same DOM node), an unchanged same-day revisit keeps picks, a stale-day
  focus silently swaps to the new picks without the page animation, exactly
  three `/api/home` requests happen (boot, stale-day navigation, stale-day
  focus) and zero console errors.

## 2026-12-25 - F11 full-screen toggle (still v1.0.5)

### Borderless full screen

- **F11 toggles native full screen.** `main.js` handles F11 in the main
  window's `webContents` `before-input-event` hook (auto-repeat ignored) and
  calls `mainWindow.setFullScreen(...)`, so it works even while typing in an
  input and cannot be swallowed by renderer shortcuts.
- **Title bar hides in full screen.** Maximize/unmaximize and
  `enter-full-screen`/`leave-full-screen` now send `win:state`
  `{ maximized, fullscreen }`. `preload.js` exposes
  `window.desktop.isFullScreen()`; `bindWindowControls()` toggles
  `body.is-fullscreen` from the event and initial query. `styles.css` sets
  `--titlebar-h: 0px` and hides `.titlebar` under `body.is-fullscreen`, so both
  `.app-shell` and `.full-player` start at the top edge. F11 again restores the
  title bar, the previous window bounds and the normal `window-state.json`
  behavior; full screen itself is not persisted.
- **Docs and probe.** Updated `desktop-app/README.txt`, this changelog,
  `docs/agents/feature-status.md`, `docs/agents/renderer-core.md`,
  `docs/agents/file-map.md`, `docs/agents/persistence.md`,
  `docs/agents/changelog-history.md` and `docs/agents/debugging.md`. New
  `test/fullscreen-probe.js` (Electron/CDP, throwaway profile/APPDATA, port
  9382) proves F11 enter/exit through real CDP key events, title-bar/shell/
  full-player geometry, display-covering window bounds, the auto-repeat guard,
  focus retained while typing in search, bounds restore and zero console
  errors.

## 2026-12-25 - Shared track-table column headers (still v1.0.5)

### One header for every track list

- **Shared header helper.** `renderer/js/views.js` adds internal
  `trackTableHead({ showArt, showAlbum, showPlays, showDownload, className })`,
  which emits `.track-table-head[aria-hidden="true"]` with one span per
  `trackRows` cell (`#`, blank download/art slots, `Title`, the fifth
  `Album`/`Plays`/`Release` column, right-aligned `Time`, then blank like and
  "..." slots). `trackRows()` now defaults to `showHead: true` with `showHead:
  false` available; the header is emitted only after the empty-list guard and
  directly before `.track-list` (outside it), so reorder drag logic, empty
  states and row queries are unchanged.
- **Labels match what each list renders.** Default lists (Liked page, Library
  liked/history, local and remote playlists, albums, account liked/songs/
  history) show `# Title Album Time`; search top/More songs and Artist Top
  Songs show `# Title Plays Time`; Artist Songs shows
  `# Title Plays Release Time`. Plays and Time spans carry `.track-head-right`;
  `#` is centered via `.track-table-head > span:first-child`. The hardcoded
  Album header was removed from `viewAlbum()` because `trackRows()` supplies
  it now.
- **Artist Songs unchanged.** `artistSongsTableHead()` delegates to
  `trackTableHead({ showDownload: false, showAlbum: true, showPlays: true,
  className: 'artist-songs-head-row' })`, and `artistSongsBody()` passes
  `showHead: false` so the dedicated page keeps its exact single header,
  skeleton and error markup. The existing 8-column `.artist-songs-*` grid and
  narrow-width overrides still apply.
- **Responsive alignment and exclusions.** Base `.track-table-head` shares the
  `.track-row` grid (`40px 20px 44px minmax(0,2fr) minmax(0,1.1fr) 60px 40px
  40px`, 12px gap; tightened at `1330px` and `1220px`); at `1220px` the hidden
  fifth row column and header `span:nth-child(5)` drop out together except on
  Artist Songs, whose CSS keeps Plays/Release visible. Empty states render no
  header. Downloads uses its custom `.download-list`/`.download-row` card
  layout and intentionally gets no track header.
- **Docs and probes.** Updated `desktop-app/README.txt`, this changelog,
  `docs/agents/renderer-core.md`, `docs/agents/file-map.md`,
  `docs/agents/feature-status.md`, `docs/agents/changelog-history.md` and
  `docs/agents/debugging.md`. New `test/track-table-head-probe.js`
  (Electron/CDP, throwaway profile/APPDATA, port 9381): pure markup checks plus
  24 rendered fixtures covering every `trackRows` table, all empty states,
  Downloads exclusion, labels, header-before-list placement, centered `#`,
  right-aligned Plays/Time, matching header/row column edges and header style
  across 1440x900 and 1100x720, zero console errors. Existing
  `test/artist-page-insights-probe.js`, `test/playlist-reorder-ui-probe.js`,
  `test/playlist-optimistic-ui-probe.js`, `test/download-playlist-ui-probe.js`,
  `test/account-ui-probe.js`, `test/account-library-probe.js`,
  `test/search-cleanup-probe.js`, `test/search-resilience-probe.js`,
  `test/settings-phaseb-probe.js`, `test/ui-race-probe.js`,
  `test/try-again-button-probe.js` and the Quick picks probes still pass.

## 2026-12-25 - Daily, history-based Home Quick picks (still v1.0.5)

### Daily rotation and play-history personalization

- **Quick picks refresh every local day.** New pure `lib/quickpicks.js` module
  (`dayKey`, `aggregatePlays`, `selectRadioSeeds`, `relatedPicks`,
  `buildDailyQuickPicks`) builds 10 deduped picks from `store.data.history`
  using deterministic FNV-1a daily jitter plus play affinity (play count,
  listened seconds and recency). Each day mixes up to four played songs
  ("You play this"), up to four discoveries from up to two distinct-artist
  radio seeds ("More like <artist>") and two fresh trending/shelf picks; a new
  day rotates the order and radio seeds, while same-day requests stay stable.
  With no history (or a radio failure) it fills from daily-rotated fresh picks,
  and played picks still work when radio is unavailable.
- **Server route and caches.** `GET /api/home` now caches the base feed per
  local day (`homeCache` keyed `${browseKey('home')}:${day}`), caches radio per
  `day:seedId` (`quickPickRadioCache`, 24 h), computes the greeting fresh with
  the exported `music.greetingForHour(now)`, and returns additive
  `quickPicksDay` and `quickPicksPersonalized` fields. `songsOnly` filters
  video picks, video radio seeds and video fresh candidates; radio errors are
  logged and skipped without failing Home. `clearBrowseCaches()` clears the new
  radio memo too.
- **Home UI refresh.** `views.viewHome()` switches the hint between
  "From your plays · refreshed daily" and "Fresh daily from YouTube Music" and
  `quickCard()` prefers `item.quickKicker`; `.quick-kicker` ellipsizes long
  labels. `loadHome()` treats a stale `quickPicksDay` or a new
  `stats:changed` revision (plays, listening flush, cleared history) as stale,
  and `syncHomePicksOnFocus()` checks the same on window focus/visibility while
  on Home — no timers or background polling.
- **Docs and probes.** Updated `docs/agents/http-api.md`,
  `docs/agents/renderer-core.md`, `docs/agents/feature-status.md`,
  `docs/agents/file-map.md`, `docs/agents/changelog-history.md`,
  `docs/agents/debugging.md`, `desktop-app/README.txt` and this changelog. New
  `test/quick-picks-probe.js` (11 checks: day key, aggregation, seeds, mix,
  daily rotation, radio fallback, empty history, songsOnly, small/malformed
  pools), `test/quick-picks-api-probe.js` (real Express `/api/home`: history
  mix, same-day cache, radio outage, empty history, songsOnly, cache clears)
  and `test/quick-picks-ui-probe.js` (Electron/CDP: hint/kickers, stale-day
  refetch, new-play refetch, unchanged revisit makes no extra request, zero
  console errors). Existing `test/account-api-probe.js`,
  `test/server-hardening-probe.js`, `test/account-ui-refresh-probe.js`,
  `test/try-again-button-probe.js` and `test/ui-race-probe.js` still pass.

## 2026-12-25 - Compact Artist page and dedicated Artist Songs page (still v1.0.5)

### Artist page cleanup

- **The Artist page is compact again.** `views.viewArtist()` renders the hero,
  the Latest Release card, Top Songs (at most five rows, with play counts when
  available) and then the original artist shelves straight from the page
  payload (Singles & EPs, Videos, Fans also like and so on). The Top Songs
  header carries a subtle "See all" button (`artist-songs-open`) that opens the
  new Artist Songs page. The inline Explore/Hide/Show discography button, its
  catalog slot, progress text, warning banner, partial label, section notes,
  "Show All Songs" and "Retry Failed Releases" are gone. The catalog still
  loads automatically for Top Songs, Latest Release and the shared Artist Songs
  cache: failed pages and tracklists retry quietly in the background, partial
  results render silently, and only a total failure falls back to the page's
  own Top Songs and Latest release on the main Artist page with no inline
  error UI.
- **Custom Albums and Singles & EPs blocks removed.** The inline
  `#artistDiscography` release grids (`.artist-albums`, `.artist-singles-eps`,
  `.release-grid`, `button.release-card`, their fixed-height skeleton cards and
  the "Discography unavailable" card) are gone. The original YouTube shelves
  below Top Songs are kept untouched, as are release pages, the Latest Release
  Play/Add actions and the catalog model. The Artist Songs page still shows a
  calm "Songs unavailable" state with a small Retry when nothing loads.

### Artist Songs page

- **Full song list on its own page.** Route `artist-songs` (`{ id, name }`)
  shows a Back button, the artist's thumbnail and name, a reserved empty
  `.artist-songs-tools` slot for future sort/filter pills, and eight columns:
  index, cover, title and artist, plays, release, duration, like and "..." .
  Songs are deduped across Top Songs and every release (same rules as the
  catalog model) and sorted by most played first, then newest release year,
  title and original order; songs without a play count come last. Ten
  fixed-height skeleton rows show while loading, a total failure shows a calm
  "Songs unavailable" state with a small Retry, and an empty catalog says so.
- **Playback, menus and Back.** Clicking a row (or pressing Enter/Space) plays
  the full sorted list as the queue; like and "..." actions resolve the full
  merged song, including "Appears on" releases. Back returns to the Artist
  page where you left off (same scroll position and focus on See all).
- **No duplicate requests.** Both pages share one catalog loader and cache.
  Opening Artist Songs from the artist page, pressing Back or revisiting the
  same artist makes no extra requests; leaving the artist or switching artists
  aborts the loader while keeping the cache. A failed load waits for an
  explicit Retry instead of retrying on route switches.
- **Responsive.** All eight columns stay visible at 1440x900 and 1100x720 with
  60 px rows and no horizontal scrolling; animations respect the Animations
  setting.
- **Clean artist-only header and aligned # column.** The Artist Songs header
  shows only the Back button, the artist's profile picture and the artist name:
  the "All songs" eyebrow and its music icon are removed. The `#` column
  heading is centered over the two-digit row numbers
  (`.track-table-head > span:first-child`), so it sits directly above them at
  every width. `test/artist-page-insights-probe.js` asserts the header has no
  eyebrow or icon and measures zero horizontal drift between the `#` glyph and
  the row numbers at 1440x900 and 1100x720.
- **Probes and docs updated.** `test/artist-page-insights-probe.js` (and the
  thin `test/artist-catalog-probe.js`) now cover the compact Artist page (no
  custom Albums/Singles blocks or skeletons, original shelves preserved,
  fallback to page tracks on total failure), the
  new Artist Songs page, sorting, playback, like/menu actions, cache reuse,
  keyboard activation, scroll/focus restoration, motion bypass and both window
  sizes with zero console errors.

### Settings layout

- **Listening stats sits beside System.** On the Settings root index the
  `System` group (About Just Beat) and the `Listening` group (Listening stats)
  share the second row: System on the left, Listening on the right, under the
  first row of `Player & content` (left) and `Storage` (right). The four index
  groups are direct grid children of `.settings-index-columns`.
  `test/settings-folder-index-probe.js` checks the row-major group order, each
  group's cards and the shared-row placement of System and Listening.
- **Equalizer panel combined.** Settings > Equalizer now renders Preamp, Preset
  and Bands as three `.settings-block` sections inside one `.eq-panel-card`
  card, separated by thin dividers instead of three separate cards and the
  `PRESET` / `BANDS` headings. Every control and id (`#eqPreampValue`,
  `eq-preset` pills, `#eqValue0..9`, `eq-band`, `eq-preamp`, Reset equalizer)
  is unchanged. `test/settings-folder-index-probe.js` checks the single panel
  and the Preamp → Preset → Bands block order.

## 2026-12-24 - Search resilience, release actions, artist Explore catalog and preview card (still v1.0.5)

### Search and menus

- **Search survives a failed general request.** When the general
  `yt.music.search()` call fails, `search()` in `lib/ytmusic.js` still runs the
  typed artist, album and playlist searches and merges their results into the
  standard response shape. `GET /api/search` sees the non-enumerable
  `__degraded` flag and deletes the memo entry immediately, so a failed or
  partial response is never cached; searching again, or searching after signing
  in again, fetches fresh results. If nothing usable survives (for example a
  single-character query whose typed searches are skipped), the original
  general error is thrown so the normal error state is shown. New
  `test/search-resilience-probe.js`.
- **Menus close when the page scrolls.** `bindKeyboard()` installs one
  capture-phase passive document scroll listener (`closeMenuOnPageScroll`) and
  closes the open menu when a scroll starts outside `#menuRoot`; scrolling
  inside the menu itself keeps it open. New `test/menu-scroll-probe.js`.

### Latest release Play and Add

- **The Latest release card can now play and add the whole release.**
  `latestReleaseCard()` in `views.js` adds a Play button (`release-play`, `play`
  icon) and an Add button (`release-add`, `playlist_add` icon). Play loads
  `GET /api/release/:id/tracks` on demand through `fetchReleaseTracks()`, shows
  a spinner and "Loading…" while busy, queues all tracks in order with
  `playQueue(..., { type: 'album', id })` and shows "Could not load this
  release" without playing anything on failure.
  Add loads the same track list and opens the playlist picker with all songs
  and the subtitle "N songs · <release title>" ("1 song" for a single-track
  release), which adds them to a playlist or New playlist. Clicking the card
  or pressing Enter still opens the release page; both pills stop propagation
  so they win over the card click. New `test/latest-release-actions-probe.js`
  and `test/release-tracks-probe.js`.

### Artist page Explore catalog

- **Artist pages now load the full discography on demand.** `viewArtist()`
  keeps the header, Latest Release card and Top Songs (capped at 15) and adds
  an Explore button ("Explore the complete available discography from albums,
  singles and EPs."). `startArtistCatalogLoad()` and
  `renderer/js/artist-catalog.js` fetch `/api/artist/:id/releases` and each
  release's `/api/release/:id/tracks`, showing "Loading catalog... X / Y
  releases" while they run. A complete load swaps Explore for Show All Songs
  and shows "N unique songs"; Show All Songs reveals All Songs (Top Songs first,
  then release tracks newest-first with each song's primary album) and separate
  Albums and Singles & EPs sections whose cards open release pages. Partial
  loads show "N unique songs · partial", a warning, the note "may be
  incomplete — x of y pages loaded" and Retry Failed Releases, which retries
  only the failed pages/releases. A total failure keeps Top Songs with the
  error and retry controls. New `artist-catalog-loader-probe.js`,
  `artist-catalog-model-probe.js`, `artist-page-insights-probe.js`,
  `artist-catalog-probe.js` and `artist-releases-probe.js`. This supersedes
  the 2026-12-22 entry's Top songs / New releases / Old releases list switcher
  and its display-only release description.

### Settings, track menu and error states

- **Settings root About card placement.** The two-column Settings index now
  puts the System group and its single About Just Beat card in the left column
  under Player & content; Listening and Storage remain in the right column
  (`test/settings-folder-index-probe.js`). This supersedes the 2026-12-21
  entry's right-column System placement.
- **Remove from download in the track menu.** Right-clicking a completed
  downloaded track shows "Remove from download" with a trash icon instead of
  Download (`app.js` `openTrackMenu()`/`handleMenuAction()`). Activating it
  calls `deleteDownload(track.id)` and shows a "Removed from download" toast;
  it never starts a new download, and non-downloaded tracks keep the normal
  Download action. New `test/track-menu-remove-download-probe.js`.
- **Centred Try again buttons.** Error-state buttons now centre the refresh
  icon and "Try again" label as a pair; the icon rule is scoped to direct
  children (`.empty-state > .icon, .error-state > .icon`) so icons inside
  buttons are unaffected (`styles.css`). New `test/try-again-button-probe.js`.
- **Full Player Background preview card redesign.** The Settings preview card
  is now about 360 px tall (was 268 px) and shows the current song's artwork as
  a centred square cover (about 16 px rounded corners, soft shadow) over the
  animated blur; with no track or usable artwork it shows the centred Just Beat
  logo (`views.js` `#kawarpPreview`, `styles.css`). The hardcoded brown
  fallback gradient is gone: both the CSS preview fallback and
  `kawarp-preview.js` (`accentGradient()`/`applyAccentGradient()`) derive a
  ~50% accent-to-black gradient from `--accent-rgb`, follow accent changes
  live, and fall back to the logo/accent gradient when artwork fails
  (`applyFrameArtwork()`, `handleArtError()`, `handleAccentStyleMutation()`).
  Badge, track chip, canvas and controls are unchanged and the real Full Player
  is untouched. New `test/fullbg-preview-probe.js`; `settings-phasea-probe.js`
  expects the 340–380 px preview height. This supersedes earlier preview-size
  and fixed fallback-gradient descriptions.

## 2026-12-22 - Artwork row colours, cleaner search, artist insights (still v1.0.5)

### Stats colours, search filtering and artist pages

- **Listening stats rows take their colour from the artwork.** Top tracks
  sample their own cover and Top artists their picture through the existing
  `accentFromImage()` pipeline; `safeTrackAccent()` / `safeArtistAccent()`
  lighten a sample only until it clears 3:1 contrast on the dark stats card, so
  artwork hues 30 degrees apart still read at least 20 degrees apart. Missing,
  grey or unusable artwork falls back to the default accent or the artist-name
  hue, and art that loads later re-colours the row.
- **Search results are cleaned up before ranking.** Podcasts and episodes are
  removed, non-music uploads of 20 minutes or more are hidden unless the
  metadata names music (Official Audio, Full Album), incidental letter matches
  are hidden for word queries while CJK substring search still works, and one
  row per video id survives with the song preferred. Response shape,
  case/spacing folding and ranking are unchanged.
- **Artist pages show releases and play counts.** `/api/artist/:id` also
  returns `releases`, `latestRelease` and a raw `plays` label (for example
  `1.4M plays`) per top track.
  The page adds a `LATEST RELEASE` card above the list (hidden with no release
  data) and a Top songs / New releases (newest four) / Old releases switcher
  with empty messages; rows show plays only when the data had a count, and
  release rows stay display-only.
- **Probes and docs updated.** `test/listening-stats-probe.js`,
  `search-cleanup-probe.js`, `artist-insights-probe.js` and
  `artist-page-insights-probe.js`; `dynamic-accent-probe.js` was only
  re-run for regression, unchanged. Also `docs/agents/file-map.md`,
  `http-api.md`, `feature-status.md`, `renderer-core.md`,
  `renderer-settings.md` and `changelog-history.md`.

## 2026-12-21 - Simpler Download concurrency control (still v1.0.5)

### One slider instead of five controls

- **Settings > Downloads & storage > Download concurrency is now a single
  1–10 slider.** The `−/+` stepper, the 1–4 preset pills, the Custom number
  box and the duplicate Custom limit slider are gone. The remaining
  `downloadMaxConcurrent` slider is labelled `Songs at once`, keeps the
  `1`/`10` end labels, the 250 ms stagger description, the 3–4 note, the 5–10
  stronger warning and `Reset concurrency`.
- **Probes and docs updated.** `settings-folder-index-probe.js`,
  `settings-phaseb-probe.js`, `settings-hardening-probe.js`,
  `docs/agents/renderer-settings.md`, `docs/agents/file-map.md`,
  `DEVELOPMENT.md` and `README.txt` now cover the slider-only control and
  remove the retired `download-concurrency-step` / `download-concurrency-preset`
  actions and custom-input selectors.

## 2026-12-21 - Settings About restructure (still v1.0.5)

### Slim Settings root, full About page

- **Settings root is slimmer.** The old full-width About hero, the Legal &
  Credits cards and the footer links are gone from the Settings folder index.
  In their place the right column gets a new `System` group with one compact
  `About Just Beat` card (subtitle "Version 1.0.5 · Updates, license, credits",
  right meta `v1.0.5`), bringing the root to 11 launch cards. The footer is a
  single thin centered line: "Just Beat · not affiliated with YouTube or Google
  · v1.0.5", with no buttons or links.
- **Settings > About Just Beat now holds everything.** Header with Back and the
  `Settings / About Just Beat` breadcrumb, the hero (app logo, Just Beat,
  `Version 1.0.5 · Windows x64` badge, tagline, Release notes and Check for
  Updates), the Updates card (current version, update checks, optional "Update
  available — v…" / Show update row when an update is known), a `Links` card
  with four tiles — GitHub Repository, Releases, Report an Issue and License —
  real URLs only, then two columns for `Legal & Source` (GPL-3.0 License, Source
  code on GitHub, Release notes) and `Credits` (`Acknowledgements`: Electron,
  youtubei.js, yt-dlp, LRCLIB, @xhayper/discord-rpc, ws, Kawarp, Material
  Symbols Rounded, Coolicons, each with a one-line desktop-specific role; no
  invented contributors), and a compact one-line footer. No Website, social,
  Telegram or Donate links.
- **Layout and behavior.** At 1440×900 the Links tiles and the Legal & Source /
  Credits pair sit in two columns; at 1100×720 they stack into one column with
  no horizontal overflow. Existing Folder Index navigation, focus restore to the
  About card, update-check flow, settings validation/rollback, backup restore,
  lyric follow, Kawarp preview, dynamic accent and the motion system (including
  Animations off) are unchanged. The About badge is a plain pill, not a button.
- **Probes and docs.** `test/settings-folder-index-probe.js` and
  `test/settings-hardening-probe.js` now expect 11 root cards, the System group,
  the slim footer, the new About detail sections and the two-to-one column
  behavior at both viewports. Full regression pass recorded in
  `docs/settings-redesign-spec.md` (Section 11).

## 2026-12-21 - Album artist card profile art + centered fallback (still v1.0.5)

### Album page artist card

- **The artist card in the album hero now shows the artist's profile picture.**
  `viewAlbum()` renders the cached `artistThumb(page.artistId)` (if any) as an
  `artImg({ thumb }, 'list')` image inside the 44 px circular
  `.artist-chip-art[data-artist-id]` next to "ARTIST / name", with a sibling
  `.art-fallback` user icon. `renderView()` calls the new
  `hydrateAlbumArtistArt()` on the album route, which shares the existing
  500-entry artist thumbnail cache: persisted/previous art paints immediately,
  otherwise one lazy `ensureArtistThumb(id)` (`/api/artist/:id`) fills the chip
  in place. Successes and misses are cached, so later album visits render
  without another request, and a lookup that resolves after leaving the album
  never paints another route.
- **The fallback user icon is centered in the circle.** The old
  `.artist-chip span { display: flex; flex-direction: column }` rule overrode
  `.artist-chip-art`'s `display: grid; place-items: center`, pushing the 18 px
  icon to the top-left. The text column is now `.artist-chip-info`, and
  `.artist-chip-art` is a `position: relative; flex: none; overflow: hidden`
  grid with the image filling the circle (`object-fit: cover`, centered) and
  `.artist-chip-art .art-fallback { color: inherit }` centered underneath.
  Pending lookups, failed lookups and albums without an artist id all keep
  the centered user icon.
- **Probe.** New `test/album-artist-art-probe.js` uses a throwaway profile and
  mocked `/api/album`, `/api/artist` and image responses to cover pending
  fallback centering (dx/dy = 0), profile-image load, cached revisit (one
  artist request), cached miss, album without artist id (no request), album
  without artist name (card omitted), and a slow lookup resolving after
  navigating to another album (no leak, result cached). It booted the real
  Electron renderer with zero console errors; the real album
  `MPREb_9s9aTDmsevD` and its artist page were also checked live for the
  circular profile photo and hero artwork. `test/listening-stats-probe.js`
  rich-timeline expectation was made weekday-independent (`6 - Monday-based
  weekday` future cells) and re-passed; `test/ui-race-probe.js` passed.

## 2026-12-20 - Listening stats dashboard (still v1.0.5)

### Dashboard

- **Settings > Listening stats is now a full dashboard built from real local
  history only.** The header keeps Back, title and breadcrumb, then adds range
  pills (`30 days` default, `6 months`, `All time`), a source dropdown
  (`All sources`, `On this PC`, `Offline downloads`, `Cached streams`, plus
  `Unknown source` only when old dated entries have no source), a `Share`
  button and a `...` menu whose one item is `Clear listening history` with the
  existing confirmation dialog.
- **Overview**: total listening time (`—` without a unit when no play has
  timing), honest notes for partial/untimed/undated data, comparison with the
  previous period (30 days / 6 months only), daily average, best day, current
  streak ring, and a native CSS bar chart whose bars are keyboard-focusable
  buttons with tooltips.
- **Rhythm**: a 10-week timeline (70 cells) and a weekday x hour listening
  clock (168 cells, only rendered when dated data exists), with peak hour and
  loudest day notes.
- **Top listening**: Top tracks and Top artists ranked by plays in the selected
  range/source. **Habits this month**: On repeat and top albums for the current
  calendar month. **Sources & discoveries**: `Where you play` source shares
  (always built from all sources in the selected range so it stays comparable)
  and discoveries.
- **Honest legacy handling**: old entries without a date are excluded from
  dated calculations; entries without `listenedSeconds` are excluded from time
  totals instead of being given a fake duration; old entries get source
  `unknown`; the old all-time `stats.plays`/`stats.seconds` counters are kept
  and shown only as an earlier-counter note. Nothing is uploaded; no chart
  library or CDN is used. Fits 1440x900 (two columns) and 1100x720 (stacked)
  without sideways scrolling, and respects `body.no-animations`.

### Interactivity and artwork

- **Stats rows now play and navigate for real.** Top tracks and On repeat rows
  (and their play buttons) start the full ranked queue for that card, so the
  player bar next/previous, queue panel and keyboard media shortcuts work over
  the real stats list. The `...` button on each row (and right-clicking a row)
  opens the shared track menu with Play now, Play next, Add to queue, Like, Add
  to playlist, Download, Go to artist/album and the rest of the usual actions.
- **Artist and album links inside rows stop propagation**, so clicking an
  artist or album name opens that page instead of starting playback. Top
  artists, Discoveries and Top albums cards are clickable and keyboard
  operable (Enter/Space with a focus ring); missing artist ids resolve through
  saved artists then search, and missing album ids resolve from local track
  pools then a combined search.
- **History keeps track metadata.** New plays store title, artist, artist list
  with ids/thumbs, album id/name/thumb, thumb, duration and explicit flag,
  sanitized on the server and in the client (trimmed/bounded strings, only
  http(s) or same-app `/api/` thumbnail URLs, max 8 artists, duration capped,
  missing keys stay missing for old entries). `POST /api/history` returns the
  normalized `metadata` and the optimistic entry adopts it. Backups keep and
  validate the metadata.
- **Artwork that resolves and stays cached.** Track rows use the shared
  artwork fallback ladder (offline cover first when the song is downloaded,
  then the persisted thumbnail), album cards show square `object-fit: cover`
  covers, and artist avatars try persisted artist art, then a bounded 500-entry
  in-memory cache backed by one lazy `/api/artist/:id` lookup per id (successes
  and misses cached), then track/album art from the same artist, then the
  initial circle. Opening Listening stats also lazily fills missing track
  metadata for rows/albums (one request per track id, serialized, 300-entry
  cache, 6 s timeout, in-memory only - no library file writes). No data is
  fabricated.

### Tracking, storage and API

- **Each play is now its own history entry.** Entries gain `entryId` (unique),
  ISO `playedAt` at play start, server-authoritative `source` and per-play
  `listenedSeconds`; the history cap rises from 250 to 5000 and new plays are
  no longer deduplicated by track id, so repeated plays count.
- **Real playback time.** `player.js` accumulates wall-clock seconds only
  while audio is playing (60 s gap clamp), flushes whole seconds every 15 s and
  on pause, ended, track change, queue replacement and when the app is hidden,
  and feeds `state.recordHistory()` / `state.updateHistoryListened()`
  (`POST /api/history` then `PATCH /api/history/:entryId` on a FIFO chain).
  The old 120 s "ended" bonus was removed so `stats.seconds` is no longer double
  counted. Failed patches are retried with the larger cumulative total.
- **Server**: `POST /api/history` returns `{ ok, entryId, playedAt, source }`
  and detects `offline_downloads` (local file), `cached_streams` (complete song
  cache for the current quality) or `on_this_pc`. `PATCH /api/history/:entryId`
  validates `listenedSeconds` (400 invalid, 404 unknown/invalid id), clamps to
  7 days and stores the value monotonically. `DELETE /api/history` still clears
  history only.
- **Migration and backups**: `sanitizeHistory()`/`sanitizeStats()` run on
  every load and backup import. Legacy numeric `playedAt` values become ISO,
  missing dates stay undated, missing timing stays untimed, legacy sources
  become `unknown`, duplicate/missing ids get fresh unique ids, invalid track
  ids are dropped. Old backups import cleanly without invented dates or
  durations and new fields round-trip.

### Probes

- **New** `test/listening-stats-probe.js` covers the pure model
  (`renderer/js/stats.js`), empty and populated UI, range/source filtering,
  Share, menu/Escape/cancel/confirm Clear, state helpers, the history API,
  stats interactivity (`interact`: rows/play buttons/queue/next/prev/track
  menu/nested artist & album links/legacy id resolution/cards/Enter+Space),
  artwork (`artwork` with mocked image and cover responses: persisted art,
  one-call cached artist lookups, cached misses, fallback ladder, lazy track
  hydration with zero library writes, offline cover preference), square Top
  albums cover layout, and responsive layouts at 1440x900 and 1100x720 with
  zero console errors.
- **New** `test/listening-stats-migration-probe.js` (Node-only, 18 checks)
  covers old library normalization, store semantics, cap/no-dedupe, monotonic
  PATCH storage, track metadata sanitization/persistence/round-trip and
  old/new backup round-trips.
- `test/settings-folder-index-probe.js` was migrated to the new dashboard
  selectors and flow (range pills, source filter incl. Unknown, chart buttons,
  timeline/clock counts, Share, `...` menu clear confirm/cancel + focus
  restoration, empty state).
- Regression probes re-run: `settings-folder-index`, `settings-phasea`,
  `settings-phaseb`, `dynamic-accent`, `motion`, `sleep-timer-cdp`,
  `lyric-scroll`, `playerbar-panel`, `settings-hardening` (5 intentional
  `[settings]` console errors, pass), plus earlier `store-settings`,
  `track-id`, `fullbg`, `audio-ui`.

## 2026-12-20 — Settings Folder Index (still v1.0.5)

### Settings navigation and layout

- **Settings is a folder index instead of one long page.** The root shows the
  account banner, `Essentials` launch cards (Appearance, Playback, Lyrics,
  Interface), `Player & content` (Equalizer, Full Player Background, Sleep
  timer defaults), `Listening` (Listening stats), `Storage` (Downloads &
  storage, Data & Backup), the About hero, legal/credits links and a footer.
  Each card is a `settings-open` button that pushes the route
  `settings` + `{ page }`; unknown pages fall back to the root.
- **13 detail pages** (`SETTINGS_DETAIL_PAGES` in `views.js`): Appearance,
  Playback, Lyrics, Interface, Equalizer, Full Player Background, Sleep timer
  defaults, Downloads & storage, Data & Backup, Account, About Just Beat,
  Discord Rich Presence and Listening stats. Every detail page has a back
  circle, eyebrow, `h1#settingsDetailTitle` and `Settings / <Page>` breadcrumb.
  Back returns to the root and restores focus to the launching card; opening a
  page focuses its title; topbar Back/Forward traverses pages; sidebar Settings
  from a detail replaces the entry with the root.
- **Responsive container queries.** `.settings-page` is a named inline-size
  container (`settings`, max 1080 px). Two-column detail grids stack at 700 px
  and the root grids/hero cards stack at 720 px, with a `max-width: 1220px`
  media fallback. 1440×900 shows the two-column root; 1100×720 stacks cleanly
  with no horizontal overflow.

### Settings content and fixes

- **Account** moved to its own page (profile/sign-in/out/switch, local-library
  note, More content toggle) with an **Integrations** card that opens **Discord
  Rich Presence**. Discord now has a dedicated page whose 9 controls (7 selects,
  2 toggles) render even while signed out, with the connection card and
  preview; the old sample tags are gone.
- **Full Player Background**, **Lyrics**, **Sleep timer defaults**,
  **Interface**, **Equalizer**, and **Downloads & storage** each have their own
  page. Reset buttons now match their scope and label: `Reset to defaults`
  (Motion, Kawarp/Background, Lyrics, Sleep, Interface), `Reset concurrency`,
  `Reset equalizer`; Playback has no reset.
- **Equalizer** presets are clickable pills (`eq-preset`), with a read-only
  `Custom` pill shown only when the preset is Custom; values read `N dB`;
  the band body is `inert`/dimmed when the EQ is off.
- **Lyrics** preview is a 12-line sample with the active line in the middle;
  font pills read `Small 15 px` / `Medium 17 px` / `Large 20 px`, spacing pills
  `Compact 1.2` / `Normal 1.35` / `Relaxed 1.55`.
- **Downloads & storage** renders the artwork/song cache rows (`.cache-row`),
  concurrency stepper/pills/custom box/slider/all warnings kept in sync, and
  `Delete downloads`; storage no longer duplicates the old wrapping.
- **Motion** value always shows at least one decimal (`1.0×`, `1.5×`,
  `0.65×`) and updates in place.
- **Listening stats** is real local data only: the dashboard described in the
  new section above, with range pills, Source dropdown, Share summary and a
  `...` menu with Clear history.
- **About Just Beat** has its own page (version, Check for Updates, repo /
  releases / license links, 9 credits, GPL-3.0 notice); all external links use
  `open-link` only.

### Hardening and behavior preserved

- All existing keys, defaults, `PATCH /api/settings` validation, single-flight
  `patchSettings()` ordering, failed-save rollback + clickable toast,
  `invalidateSettingsPatches`/`cancelRangePatches`, focused-input protection in
  `patchExpandedSettingsUi`, backup import live re-apply, sidebar preset cancel,
  lyric auto-follow cancel, and Kawarp preview retry remain unchanged.
  `settings:changed` patches preset pills, labels, slider fills, EQ pills, lyric
  display spans and preamp fills in place; only the `animations` toggle
  re-renders Settings.
- **Probes.** New `test/settings-folder-index-probe.js` (root, all 13 pages,
  every action, control→setting persistence, backup round-trip, Discord,
  stats, responsive at 1440×900/1100×720, zero console errors).
  `settings-hardening-probe.js`, `settings-phasea-probe.js`,
  `settings-phaseb-probe.js`, account/cache/audio/lyric probes and the
  `packaged-*` probes now open the relevant detail page via
  `openSettingsPage(page)`. rAF/transition-dependent CDP probes enable
  `Emulation.setFocusEmulationEnabled` after `Page.bringToFront` so they run
  reliably while the window is not the OS foreground.

## v1.0.5 — Full Player redesign, tabs & lyrics follow

### Motion & transitions

- **One tiered motion system instead of dozens of one-off timings.** `:root`
  now defines `--motion-micro` 130 ms, `--motion-fast` 160 ms, `--motion-base`
  180 ms, `--motion-tab` 200 ms, `--motion-hover` 260 ms, `--motion-menu`
  260 ms, `--motion-modal` 280 ms, `--motion-page` 320 ms, `--motion-full`
  340 ms and `--motion-slow` 260 ms, plus `--motion-ease`,
  `--motion-ease-hover` and `--motion-ease-overlay`. Buttons acknowledge in
  ~130 ms, controls in 160–180 ms, hover in ~260 ms, menus 260 ms, dialogs
  280 ms, page loads 320 ms and the Full Player 340 ms, so similar controls move
  at the same speed.
- **Hover effects are restored.** Cards lift 4 px with a soft shadow and their
  artwork zooms to 1.06 inside the clipped frame; the shade and play/open
  controls fade in from 90% scale over 200 ms. Search cards, quick picks, speed
  dials, track rows, sidebar playlists and buttons respond again, all quick
  enough to feel immediate.
- **Pages arrive instead of snapping.** A route change fades the new page in
  while lifting it 9 px over 320 ms. Repainting the same route — switching a
  Library tab, refreshing a list — only fades over 200 ms, so the scroll
  position and the surrounding chrome stay put. Only opacity and transform
  animate, never layout.
- **Menus and dialogs close as well as open.** The track menu fades and scales
  in and out over 260 ms; modals and their backdrop take 280 ms; the Full Player
  glides out over 340 ms instead of vanishing. Closing removes the logical open
  state immediately, so a second click cannot hit the dismissing overlay, while
  the painted copy finishes its exit. Reopening during the exit replaces it
  cleanly.
- **Small acknowledgements.** Liking a song pops the heart once (180 ms),
  selected tab pills scale in, and the sidebar tab body and Full Player panel
  fade their new content in without moving lyrics or the scroll offset. The
  animated equalizer bars, shimmer skeletons and download progress ring are
  unchanged.
- **The Animations switch is the only motion control.** Turning it off in
  Settings (`body.no-animations`) makes every transition and animation instant,
  skips the menu/modal/Full Player exit holds, turns the Kawarp backdrop off and
  makes the accent change instant. The Windows “reduce motion” preference no
  longer overrides the app. Real-time controls keep their no-transition
  behavior: volume and seek drags, progress ticks, download progress and lyric
  highlighting never ease behind the pointer.
- **Lyrics glide instead of jumping.** When the active line changes, the lyrics
  list eases it into the center over 400 ms with a cubic ease-out. A newer line
  retargets from wherever the list is at that moment, so rapid line changes never
  queue or snap, and the wheel, a touch, a pointer drag, a scrollbar thumb or an
  arrow/page/home/end key stops the glide immediately and keeps your offset. The
  sidebar panel, Full Player, page view, playlist list, dialogs and picker also
  use smooth scrolling with contained overscroll, while a route change, a tab
  switch and a preserved-scroll restore still jump instantly. With Animations
  off, every scroll and lyric jump is instant.

### Home scrolling

- **Native horizontal shelves again.** Quick picks had `scroll-snap-type: x
  mandatory` and each quick card had `scroll-snap-align: start`, so a
  horizontal wheel or trackpad gesture re-snapped to the first card instead of
  scrolling the shelf. Both are removed, the horizontal rows clip vertically
  (`overflow-y: hidden`) and keep native scrolling with no smooth override, so
  a horizontal gesture moves the shelf and a vertical wheel over a shelf still
  scrolls the page.
- **Hover shadows no longer repaint while scrolling.** The hover shadow was
  animated on `.card-art`/`.quick-card` and `.speed-card` itself, and the
  card's open button used `backdrop-filter: blur(10px)`. Cards and speed dials
  now fade a separate `::before` shadow layer with opacity over 260 ms inside
  their own stacking context, keeping the saved-art shadow static; the open
  button uses a solid translucent fill. Lift and artwork zoom are unchanged.
- **Below-the-fold shelves skip work.** Home sections use
  `content-visibility: auto` with a remembered intrinsic height (287 px, 269 px
  at the narrower layout), so off-screen shelves avoid layout and paint while
  the scroll height stays stable as they appear.
- **Measured result.** A live CDP wheel bench at 1440×900 measured the quick row
  stuck at `scrollLeft: 2` before the fix and reaching its end (`1566`) after;
  vertical Home wheel pacing improved from `avg 6.7 ms / p95 15 ms / max 65 ms`
  to `avg 5.4–5.8 ms / p95 10–15 ms / max 15–20 ms` with no frames over 32 ms at
  1440×900 and 1100×720. `test/home-scroll-probe.js` and `test/motion-probe.js`
  cover the fix.

### Player bar & Now Playing panel

- **The bottom bar now matches the Full Player.** The seek bar has the same
  amber played fill, lighter buffered track and visible round handle that grows
  slightly on hover or focus. Drag or click to seek smoothly; the time labels
  stay aligned and the row never shifts while you drag. The buffered segment
  reflects the audio that has actually downloaded.
- **Inline volume in the player bar.** The speaker icon is now a plain mute
  toggle next to an always-visible horizontal volume slider — no popover to
  open. Drag the slider to change the master level; clicking the icon mutes or
  unmutes (dragging above zero unmutes automatically), and the inline slider
  stays in sync with the Full Player's volume control. Volume sliders use a
  flat, pill-shaped handle (22×8 px) that is easier to grab, while seek bars
  keep their round 13 px knob.
- **Cleaner player-bar actions.** Icon sizes, tooltips and filled active states
  are consistent, and the awkward vertical dividers are gone. The bar holds the
  Lyrics/Queue toggles, the Sleep timer moon, the inline volume control and
  Expand. Add to playlist remains in the Full Player action row and the track
  menu. The Sleep timer moon remains a plain button that turns amber while a
  timer runs.
- **The side Now Playing panel mirrors the Full Player's tabs.** It shows
  artwork, title, artist and album followed by a clean `Lyrics | Queue |
  Related` pill with no counts or source text, and it has no action row. The
  lyrics source (`Lyrics via LRCLIB` or `YouTube Music`) appears as a quiet
  footer after the last synced lyric instead of in the tab bar. Right-clicking
  a Queue or Related row opens the shared track menu without starting playback.
- **The side panel gets the fading scrollbar.** Lyrics, Queue and Related use
  the same thin overlay scrollbar at the panel's far right. It stays hidden at
  rest and while lyrics follow the song, appears when you scroll or drag the
  thumb, and fades out about 2 seconds after you stop. It sits over the panel,
  so text never shifts and no horizontal page scrollbar appears.
- **Long titles stay tidy in the Full Player.** When a title wraps to two or
  three lines, the artwork shrinks just enough to keep the transport and
  action row on screen at 1440×900 and 1100×720 instead of pushing them off.

### Full Player

- **A balanced two-column stage.** The full player now centers one composition
  in the window: a golden-ratio split of 38.2% for the player column and 61.8%
  for the Lyrics/Queue/Related panel, inside a stage capped at
  `min(88vw, 1400px)` with a 48–96 px gap. The left column (cap 460 px) holds the
  cover, a left-aligned 24–28 px title with the explicit badge immediately after
  it, one muted 13–14 px `Artist • Album` byline, a full-width scrub bar with its
  times underneath, the transport centered on a large amber play button, and the
  quiet action row. The right panel reaches the stage's right edge and is capped
  at 720 px tall. At 1100×720 the stage narrows and the gap shrinks instead of
  clipping or pinning the artwork to the window edge. Titles stay white,
  secondary text muted, and the accent amber.
- **A quiet scrollbar that stays out of the way.** Lyrics, Queue and Related
  share one thin overlay scrollbar at the panel's far right. It is invisible
  while the list fits and while lyrics follow the song, and appears only when
  you scroll yourself — wheel, touch, arrow/Page/Home/End keys, or dragging the
  bar. It fades out about 2 seconds after you stop, and auto-centering a lyric
  line never flashes it. It draws over the panel instead of reserving a gutter,
  so switching tabs or scrolling never shifts the text.
- **The backdrop is the album, moving.** A full-viewport WebGL layer paints a
  soft, warped, enlarged copy of the current cover behind the full player and
  crossfades over one second when the track changes. While music plays it
  listens to the actual output: bass energy and overall level push the warp and
  drift speed up, then ease back down. Turning animations off, or a machine
  without WebGL, leaves a static blurred cover; the layer stops when the full
  player closes.
- **Lyrics, Queue and Related are now tabs.** The full player has a clean
  segmented pill with just `Lyrics | Queue | Related` — no counts or badges.
  `Lyrics` is the default, and the tab you pick stays selected until you close
  the app. The pill sits above the cover top, right-aligned with the panel, so
  the cover and the Lyrics/Queue/Related content start on the same line.
  In centered cover-only mode the tab bar fades out and is no longer clickable
  or reachable with Tab; clicking the cover brings the split and the bar back.
- **The lyrics source moved back under the lyrics.** A quiet
  `Lyrics via LRCLIB` (or `YouTube Music`) line sits after the last synced line,
  separated by a hairline divider. It scrolls with the lyrics and stays out of
  the tab bar; plain, instrumental and missing-lyrics states show no footer.
- **No more layout jump.** The panel keeps the same width and height on every
  tab. The list inside is the only thing that scrolls, so switching between
  lyrics and a long queue no longer resizes or shifts the artwork side.
- **The extra queue button is gone.** The small queue icon under the full
  player's playback controls was easy to mistake for "shuffle the queue". Like,
  Download, Add to playlist, Sleep timer and Volume remain, and the player bar's
  own queue button still opens the side panel as before.
- **Add to playlist is in the action row.** A playlist-plus button now sits
  between Download and the Sleep timer moon, with no vertical divider in the
  row. It opens the same Add to playlist picker as the track menu for the song
  that is playing; picking a playlist adds the song and shows the usual
  confirmation without touching playback.
- **Queue tab works like the sidebar.** It shows the current song and what plays
  next, clicking a row jumps to that song, and the list stays in sync while
  songs change. Removing a row uses the playback-safe removal, so taking a song
  out never interrupts the track that is playing.
- **Related tab matches the sidebar.** Same suggestions, same click behavior,
  and it starts a radio from a suggestion without losing the tab you are on.
  Right-click a row for the same track menu as the player bar and queue (Play
  now, Play next, Add to queue, Like, Add to playlist, Download, Go to artist,
  Go to album, Copy link); right-clicking never starts playback.
- **Sleep timer and volume are in the action row.** The moon opens the same
  Sleep timer as the player bar, stays filled amber while a timer runs, and
  shows the remaining time or tracks in its tooltip. The volume icon expands a
  compact slider in place with the same pill handle; it drives the same output
  gain as the inline player-bar slider, closes on the icon, an outside click,
  Esc or blur, and its icon reflects muted and normal levels.
- **Click the cover to focus it.** The album art is a button. Clicking it hides
  the right panel and centers the cover, title, controls and actions; clicking it
  again brings the split back. A subtle hover/focus wash and a “Show cover only”
  / “Show lyrics panel” tooltip make the toggle discoverable, and Enter or Space
  works when it has focus.
- **A track with no lyrics now uses the space.** “No lyrics found” stays
  readable in the right panel for five seconds, then the right panel fades away
  and the artwork, title, artist, explicit badge, controls, progress and action
  row center in the full player, and the `Lyrics | Queue | Related` tab bar
  fades away so it cannot be clicked or tabbed to while the cover is centered.
  The centered cover stays clean — there is no floating "No lyrics found" pill
  over the artwork; the message lives only in the split-view right panel.
  Clicking the cover centers immediately and clicking it again brings the split
  and the tab bar back. Restoring the split restarts the five-second rule, a new
  track resets it, and plain or synced lyrics cancel it; reduced motion turns
  the fade and layout transitions off.
- **Dynamic album accent survives volume and mute.** With the dynamic accent
  selected, dragging the volume slider in the bottom bar or Full Player, or
  clicking mute, no longer snaps the accent back to default amber. The sampled
  album color is cached for the current track and re-applied after volume/mute
  settings saves; custom accent still uses your chosen color, and a track with
  no artwork falls back to amber as before.
- **The accent color now glides between songs.** With the dynamic accent on,
  changing track fades the whole theme over about 650 ms from the color that is
  on screen to the new album color instead of jumping. Every amber element —
  nav highlight, buttons, sliders, the player bar, the Full Player — moves
  together. Skipping quickly restarts the fade from whatever color is showing,
  so it never snaps back to an old color or wears through intermediate songs.
  Volume and mute changes still never touch the accent, custom accent still
  applies instantly, a song without artwork fades back to amber, and turning
  animations off makes every color change instant again.
- **Album colors are read properly now.** The dynamic accent sampler downsamples
  the cover, ignores near-black and near-white pixels, and votes saturated
  pixels into 10-degree hue bins weighted toward the largest vibrant region.
  A blue cover with faces or a warm logo now stays blue instead of averaging
  into a muddy cream. Black-and-white covers use a light neutral accent instead
  of black or amber; amber remains only for a song with no cover or an image
  that cannot be loaded.

### Lyrics

- **Full player lyrics follow the song.** Opening the full player, changing
  track, or returning to the `Lyrics` tab now centers the current line
  immediately. It used to sit where the previous song left it until the next
  line came around.
- **Scrolling stays yours.** Scrolling the lyrics pauses following, and it only
  resumes after three seconds if the highlighted line is still meaningfully on
  screen (at least a sliver, or 10% of its height). A line you scrolled fully out
  of view keeps following paused until you come back to it.
- **No more bounce-back.** A wheel, touch, scrollbar drag or arrow/Page/Home/End
  key now cancels an in-flight smooth centering scroll at once. While follow is
  paused the highlight loop cannot scroll the list, so a small 5–20 px manual
  offset stays exactly where you put it instead of springing back to the active
  line.
- **Long lines no longer jitter.** The active line only changes color and glow,
  so a wrapped line cannot push its neighbours around. Lyrics never create a
  horizontal scrollbar, long words wrap, and the empty strip under the last line
  is gone.
- **Plain lyrics and instrumentals never auto-scroll.**

### Settings expansion (Phase A)

- **Full Player Background controls.** Settings → Appearance gains a Full
  Player Background section: a reactive toggle, Slow 0.6× / Normal 1× / Fast
  1.5× speed pills plus a 0.2–2.0 custom slider, blur passes (4–14), warp
  intensity (0–1.2), audio reactivity (0–100%), saturation (1–2) and Reset to
  defaults. The values drive the existing Kawarp backdrop live. Defaults are
  reactive on, speed 1×, 8 blur passes, warp intensity 0.65, audio reactivity
  60% and saturation 1.5. Turning the effect off, turning Animations off or
  `body.no-animations` stops the WebGL loop and shows the static blurred cover
  instead. Audio energy scales warp by `0.35 × audioReactivity` and speed by
  `1.5 × audioReactivity × max(0.5, speed)`, capped at 1.2 / 16.
- **Live backdrop preview.** Settings → Appearance renders a small preview
  over the current cover (or the app mark). It is a separate Kawarp instance
  from the Full Player's, updates through the same option setters and audio
  modulation, runs only while Settings is open and the document is visible,
  pauses when the window is hidden, falls back to a gradient/cover on artwork or
  WebGL failure, and disposes when you leave Settings or change the Animations
  switch (which rebuilds the Settings view with a fresh canvas).
- **Lyrics settings.** Settings → Appearance → Lyrics adds an auto-follow
  toggle, font sizes Small 15/22, Medium 17/26, Large 20/30 px plus a 12–28 px
  custom slider, line spacing Compact 1.2, Normal 1.35, Relaxed 1.55 plus a
  1.0–2.2 custom slider, a live 2–3-line preview and Reset to defaults (Medium
  and Normal). The selected typography applies to the sidebar Now Playing
  panel, Full Player lyrics and the preview through CSS variables, and active
  lines remain paint-only (color/text-shadow) with no layout jump. Preset pills
  are active only when no custom value is set; choosing a preset clears the
  custom value. With auto-follow off, the active line still highlights but the
  lyrics list never scrolls or schedules a resume; turning it back on centers
  the active line immediately.
- **Sleep Timer defaults.** Settings → Playback gains Sleep Timer defaults: fade
  seconds (5–20, default 10), default action (Pause, Sleep, Shut down; default
  Pause), Finish current song (default on) and Count skipped tracks (default on)
  with Reset to defaults. An inactive Sleep Timer dialog starts from these
  values; a running timer reopens with its own session settings and Stop.
  Editing the dialog never patches settings or writes the store, and starting
  a timer uses the edited dialog values.
- **Persistence and validation.** All 15 settings live in `library.json` and
  both default maps, persist through `PATCH /api/settings` (numbers clamp into
  range and integer fields round; choices validate; booleans accept real
  booleans and `1`/`0`/`'true'`/`'false'`/`'1'`/`'0'`; invalid or non-numeric
  numeric/boolean payloads fall back to defaults; nullable custom lyric sliders
  accept null or clamp), and are rebuilt by `sanitizeSettings()` on load and
  Backup import so unknown keys, wrong types and out-of-range values fall back
  to shipped defaults. Sliders update in place with one debounced 180 ms patch
  per key and per-key revision guards, so overlapping drags, presets and
  section resets cannot overwrite newer edits. `settings:changed` keeps the
  backdrop, preview, lyrics and sleep defaults in sync.

### Settings expansion (Phase B)

- **Motion speed.** Settings → Appearance → Motion adds Slow 1.5× (`1.5`),
  Normal 1.0× (`1`) and Fast 0.65× (`0.65`) preset pills, a custom `motionSpeed`
  slider from 0.5× to 2× in 0.05 steps with a `1.25×`-style value label, a
  note that above 1× is slower and below 1× is faster with live application,
  and Reset to defaults (`reset-motion-settings`). Motion tokens in
  `renderer/styles.css` split every transition into `--motion-*-base` (micro
  130 ms, fast 160 ms, base 180 ms, tab 200 ms, hover/menu 260 ms, modal
  280 ms, page 320 ms, full 340 ms, slow 260 ms) plus unitless
  `--motion-speed`, with derived `--motion-*: calc(<base> * var(--motion-speed))`.
  `util.js` `motionMs(base, fallback)` scales JS-held timers (menu exit 280,
  modal exit 300, Full Player exit 340, lyric centering 400, accent fade 650,
  toast removal 250, power overlay removal 220) and returns 0 when animations
  are off. Kawarp `animationSpeed`, real-time controls (seek, volume, progress,
  drag), download progress rings and audio timing are not scaled; non-motion
  timers keep fixed durations; `animations: false` / `body.no-animations` stays
  instant.
- **Download concurrency.** Settings → Downloads → Download concurrency
  (1–10, default 2) renders a `.concurrency-stepper` (−/+ around the value),
  1–4 preset pills, a Custom number box, a Custom limit slider and Reset to
  defaults, with a description mentioning the 250 ms stagger. The warning
  region is hidden at 1–2, shows `"More than 2 concurrent downloads may
  increase CPU and network usage."` at 3–4 and
  `"High concurrency can heavily load CPU/network and may trigger YouTube rate
  limits."` at 5–10. `DownloadManager` clamps 1–10,
  starts queued jobs FIFO with a 250 ms stagger, pumps waiting jobs
  immediately when the limit rises, never cancels active jobs when it drops
  (new starts wait until `active < limit`), and keeps the 403/429 retry
  backoff. `PATCH /api/settings` calls `downloads.setMaxConcurrent()` when the
  key is present and backup import calls `downloads.syncSettings()` after
  `Store.reload()`.
- **Interface controls.** Settings → Appearance → Interface adds Slim, Normal
  and Wide sidebar width pills (220 / 236 / 310 px via `--sidebar-pref`, capped
  at 214 px below 1120 px with a 310 px now-playing panel), Show explicit badges
  (`showExplicitBadge`) and Show track numbers (`showTrackNumbers`) toggles,
  and Reset to defaults. `body.hide-explicit` hides `.explicit-badge` globally
  (the badge stays outside `.title-text`, so title ellipsis is unchanged) and
  `body.hide-track-numbers` hides `.track-num-index`/`.queue-num-index` while
  the number cell keeps its width so the drag handle and equalizer bars do not
  move. No horizontal overflow at 1440×900 or 1100×720.
- **Persistence and validation.** All 5 settings live in `library.json` and
  both default maps, are clamped/validated by `PATCH /api/settings`
  (`motionSpeed` 0.5–2, `downloadMaxConcurrent` 1–10 integer, `sidebarWidth`
  `slim|normal|wide`, booleans), and `sanitizeSettings()` rebuilds all 20
  settings on load and Backup import so unknown, wrong-type or out-of-range
  values fall back to shipped defaults. `settings:changed` applies motion and
  interface settings live; sliders, presets, stepper, number box and resets use
  the in-place handlers, `cancelRangePatches()` and per-key revision guards.
- **Probes.** `test/settings-phaseb-probe.js` covers the 5-key validation/clamp
  matrix, persistence across reload, Motion presets/slider/reset plus derived
  CSS calc and `motionMs()`, concurrency stepper/pills/input/slider/warnings/
  reset, Interface width/classes/toggles/reset and zero horizontal overflow at
  both viewports. `test/motion-probe.js` checks the base/derived tokens and all
  existing motion checks; `test/download-queue-probe.js` covers dynamic
  concurrency, live increase stagger, decrease without killing active jobs and
  clamping; `test/store-settings-probe.js` covers the 20-key sanitize
  round-trip. Phase A probes stay green.

### Settings & state hardening

- **Settings saves are serialized, latest-intent-wins.** `state.patchSettings()`
  now runs one `PATCH /api/settings` at a time, coalesces newer edits into a
  single pending patch, and tracks a per-key revision plus the last
  server-confirmed snapshot. A slow response only adopts keys whose revision
  did not move, and a failed request only rolls back keys with no newer intent,
  so a delayed slider save can no longer overwrite a preset or reset in state,
  in the UI or on disk. `patchSettings()` resolves `true` (saved), `false`
  (failed) or `'superseded'` (replaced by a newer write) and never rejects.
- **Failed saves roll back visibly and tell you.** When a settings save fails,
  the affected keys revert to the confirmed snapshot, live CSS variables and
  previews are re-applied, the focused slider/concurrency/color/select/EQ
  control and its labels are restored, and one clickable error toast
  ("Couldn't save setting. Please try again.") opens the error details. Cache
  limits only move after the server accepts a new limit.
- **Presets and resets cancel pending writes.** Preset buttons and section
  resets (including sidebar width presets and Reset interface) clear the
  debounced slider timer and invalidate queued or in-flight writes for those
  keys before sending the new value, so rapid preset clicks coalesce and only
  the final intent reaches disk.
- **Focused controls survive round-trips.** While a range slider, EQ band,
  preamp, preset select or concurrency input has focus, live settings updates
  and server responses never write over it; dragging and keyboard stepping keep
  working while an older save is still in flight, and rollback restores the
  control once the save fails.
- **Backup import re-applies settings live.** Import first flushes pending
  settings writes and invalidates debounced edits so a pre-import save cannot
  overwrite the restored file, then adopts the reloaded settings snapshot and
  re-emits `settings:changed`. Motion speed, sidebar width, explicit badges,
  track numbers, download concurrency (with warning), cache limits, lyric
  typography and auto-follow (re-centering the active line) apply immediately
  without restarting; `app:import-data` also syncs downloads, cache limits and
  auth-aware caches from the reloaded store.
- **Lyrics and Kawarp preview edge cases.** Turning auto-follow off while a
  lyric line is still centering cancels the animation at its current offset
  immediately; turning it back on re-centers the active line. A Settings Kawarp
  preview that failed to initialize recovers by toggling Reactive off and on
  again, changing a relevant option, or after a short cooldown, without
  rebuilding the Settings view.
- **Verification.** `test/settings-hardening-probe.js` covers scenarios A-H:
  failed PATCH rollback/toasts for range, concurrency, EQ preset, custom accent
  and cache-limit select; delayed PATCH then preset with disk and reload
  checks; import live re-apply with lyric re-centering; focused slider drag and
  keyboard stepping during delayed saves; sidebar preset/reset invalidating
  queued writes; auto-follow off mid-centering; Kawarp preview failure recovery
  in place; and layout at 1440x900 and 1100x720 with zero unexpected console
  errors.

### Fixes

- Reopening the full player on the same song keeps like/download state and the
  selected tab correct.
- With animations off, the centered-mode tab bar hides and reappears
  immediately instead of fading, and the action row no longer has a divider
  between Download and the Sleep timer.
- A delayed scroll event at the end of a wheel gesture no longer counts as user
  scrolling, so auto-follow cannot be paused by a scroll the app itself made.
- The full player's queue removal no longer risks stopping playback or skipping
  a song when the removed row is the one that is playing.
- Dragging a volume slider or a Sleep timer fade can no longer be overwritten
  by a queued settings save that fires after you let go.
- Long wrapped titles in the full player no longer push the transport or action
  row off the bottom of the window.

## v1.0.4 — Security & Stability Hotfix

### Security & Core Fixes

- **SSRF protection.** The artwork proxy (`/api/image`) now follows redirects
  manually: at most three hops, each one must stay on the original allowlisted
  host, and loopback, private and link-local targets are rejected. The final
  response must declare a real image type, so a redirect to an HTML page or an
  internal service can no longer be used as an SSRF pivot.
- **Discord race condition.** A Gateway or RPC handshake that finishes after
  Log out (or after a new sign-in) now closes its socket and is discarded
  instead of publishing a client for the old token. A slow handshake can no
  longer restore a cleared session or receive activity updates.
- **API hardening.** The local server accepts only requests whose `Host` header
  is `127.0.0.1:<port>` or `localhost:<port>` for its bound port, which blocks
  DNS-rebinding pages. Malformed JSON returns `400 Invalid JSON payload`,
  unexpected failures return a generic `Internal Server Error` while the detail
  stays in the main-process log, and no route sends a wildcard CORS header.
- **Restricted local path access.** `shell:openPath` opens only the configured
  download folder or the app's own data folders, and refuses executables
  (`.exe`, `.bat`, `.cmd`, `.ps1`, `.lnk` and similar), so a compromised
  renderer cannot launch arbitrary programs.
- **Download engine update.** The bundled yt-dlp engine is updated from
  2026.10.26 to 2026.12.06, restoring downloads and stream resolution after
  YouTube's backend change produced "Requested format is not available". Every
  resolve and download now uses the
  `bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best` chain, so a track that
  offers no m4a or webm audio tries any available audio and finally any best
  format instead of failing.
- **Health and download errors.** `/api/health` reports the real running version
  instead of `1.0.0`. A failed download start or batch returns a stable message
  while the raw yt-dlp error stays in the main-process console.

### Stability & Performance

- **UI race conditions.** Navigating quickly (album A → album B, Home →
  Settings, an Explore mood, or two searches in a row) now ignores a slower
  response from the page or query you already left, so the newest page, results
  and scroll position stay put. The "Go to album" fallback issues one search
  instead of two, and a forced Home refresh requested while Home is loading runs
  as soon as that load finishes instead of being dropped.
- **Optimistic UI fixes.** Likes, saved albums, followed artists and playlist
  saves send rapid clicks one at a time. Only the last click may roll back, and
  it restores the last server-confirmed state, so Like → Unlike with failing
  requests can no longer leave the heart opposite to the library.
- **Stream timeout.** A playback or prefetch response that stops delivering
  bytes for 15 seconds is aborted instead of hanging forever; the player skips
  on with the normal stream error handling.
- **Memory leak.** The Discord artist-thumbnail cache is FIFO-capped at 500
  entries, so a long session with many artists no longer keeps every image URL
  in memory.
- **Download polling.** Download polling is single-flight, so the 2.5-second
  timer cannot overlap itself or leave duplicate completion announcements.

### Polish

- Fixed duplicate "Download Complete" toasts: a completion toast fires once when
  a download moves from queued or downloading to finished, and files that were
  already complete before the app saw them stay silent.
- Backup imports now strictly validate settings. Imported settings are rebuilt
  from the known keys: unknown keys are dropped, wrong types and out-of-range
  values fall back to the shipped defaults, and the EQ always keeps exactly ten
  bands, so a hand-edited or corrupt backup cannot break playback, caches or
  Discord settings.
- Fixed the in-app Update Modal showing raw HTML tags instead of formatted
  text. Release notes now render from either Markdown or GitHub's HTML release
  feed, with styled headings, lists and bold text.

## v1.0.2 — Sleep Timer, Data & Backup and in-app updates

- **New Sleep Timer.** The moon button beside the volume control opens a timer
  with **Time**, **Tracks** and **End of queue** modes, 5m–1h presets, a live
  "stops at" clock, optional **Fade out** (5–20 seconds) and **Finish current
  song**. It can **Pause**, put the PC to **Sleep** or **Shut down**. Sleep and
  shutdown need a press-and-hold start and a cancellable 10-second countdown.
  The fade uses the player's master output gain, so it lowers the real speaker
  level, and the timer pauses at the end of the current song instead of
  advancing the queue.
- **Data & Backup.** Settings → Data & Backup exports playlists, likes,
  history, saved albums and artists, and settings to one JSON file, and imports
  it back after a confirmation. Logins and downloaded audio are not included.
  Import replaces `library.json` atomically and reloads the library immediately.
- **Dynamic update pill.** The redundant Explore button in the top-right is
  replaced by an in-app updater. When GitHub has a newer build, an amber pill
  fades in showing `v1.0.1 → v1.0.2`; it becomes `Downloading... N%` during a
  user-started download and then `Restart to Update`. Clicking it opens the
  release notes with View on GitHub / Later / Update Now. Nothing downloads
  until you ask, and Settings → About adds a manual Check for Updates button.
- The Windows build is an NSIS installer with delta updates from the published
  `.blockmap`. The detailed notes below cover the sleep timer and the earlier
  1.0.1 work.

## Sleep timer in detail

- A moon button sits in the player bar beside the volume control and shows the
  remaining time (`01:00`) or song count (`Tracks: 3 left`) next to it. It opens
  a redesigned sleep timer panel: a **Sleep timer** header, three tabs
  (**Time**, **Tracks**, **End of queue**), scrollable presets from 5 minutes to
  1 hour, a large minutes/tracks dial, a live **Stops at** clock line, and two
  large switches for **Finish current song** and **Fade out** (5–20 seconds,
  default 10).
- The action row uses compact **Pause**, **Sleep** and **Shut down** tabs. Sleep
  and shutdown show the red warning and require a 1.4-second press-and-hold on
  Start, then run a full-screen 10-second countdown with Cancel and Esc.
- The timer now reliably waits for the current song to finish, fades the volume
  and then pauses. One 250 ms tick drives the countdown, the wait-for-track-end
  phase, the fade and the power countdown, so a missed event cannot leave audio
  playing. The fade now runs through the player's master output gain (the same
  path as the volume slider), so the speakers fade too, and the saved level is
  restored after pausing.
- The timer stops the current song before it can advance. A near-end check
  pauses half a second before `ended`, and every automatic Next is blocked while
  the timer is waiting, fading or counting down. Trace logs show
  `[SleepTimer] Timer hit 0. Waiting for track end...`,
  `[SleepTimer] Track reached end (or near end). Executing pause...`,
  `[SleepTimer] Fading volume step: 0.42` and
  `[SleepTimer] Fade complete. Restoring volume.`.
- Tracks mode counts the song that is already playing and can ignore skipped
  songs (off means only 90%-played songs count). Reopening the panel shows the
  active timer with a Stop button.
- System power actions are live: when the 10-second countdown reaches zero,
  Windows shuts down or sleeps. Save your work first; Cancel or Esc aborts the
  countdown before anything happens. There is no dry-run switch.
- The window disables Chromium background timer throttling so a countdown stays
  accurate while minimized, and the fade never overwrites the saved volume
  setting.
- Cleanup and edge-case fixes: cancelling during the fade, pausing, or changing
  track now restores the captured volume immediately; a replacement timer clears
  the previous interval and any live power countdown; closing the window clears
  the tick through `pagehide`; and the panel and `normalizeConfig()` clamp 0 to a
  1-minute / 1-track minimum (fade stays 5–20 seconds).
- Automation can now test the full countdown safely. Launch the dev app with
  `MOCK_OS_POWER=true` (or `--mock-os-power`): `app:system-power` only logs
  `[Mock System Power] Would have executed: <command>` and returns
  `{ ok:true, mocked:true }`. Real launches keep the actual Windows command and
  there is no user-facing dry run.
- New `test/sleep-timer-mock-power-probe.js` verifies the mocked shutdown end to
  end (hold, 10-second countdown, toast, overlay removal), Escape cancellation,
  one live interval after replacing a timer, the 0 → 1 clamps, and volume
  restore on cancel, pause, track change and window close. The existing
  `test/sleep-timer-cdp-probe.js` still cancels the countdown before it fires.

## 1.0.1 — Windows installer, in-app updates and backups

- Settings → Data & Backup can export the library to a JSON file and import it
  again. A backup carries playlists, likes, history, saved albums and artists,
  and settings. Logins and downloaded audio files are not included.
- Import validates the file, asks for confirmation, replaces `library.json`
  atomically and reloads the in-memory store, so a pending save from before the
  import cannot overwrite the restored data. The renderer reloads the library
  immediately; an invalid file is rejected with a clear message.
- Just Beat now ships as a Windows installer instead of a portable zip.
  `Just-Beat-Setup-1.0.1.exe` installs per-user by default, lets you choose the
  install folder, creates Desktop and Start menu shortcuts, and shows the
  GPL-3.0 license before installing.
- The installer is built with `electron-builder` and uses the Just Beat icon for
  the setup, header and uninstaller. `resources\yt-dlp.exe` ships inside the
  installed `resources` folder.
- Updates happen in the app. The top-right Explore pill is replaced by a hidden
  amber update pill that fades in when GitHub has a newer version, showing
  `v1.0.1 → v1.0.2`. Clicking it opens an in-app dialog with the version change,
  scrollable release notes, and View on GitHub / Later / Update Now. The pill
  shows `Downloading... N%` while the installer downloads and becomes
  `Restart to Update` when it is ready.
- `electron-updater` checks GitHub Releases at launch, but nothing downloads
  until the user presses Update Now. A finished download still installs when the
  app quits. The native "Update Ready" dialog is gone.
- Settings → About now shows the running version from `app.getVersion()` and has
  a Check for Updates button for a manual check. Delta downloads use the
  `.blockmap` published next to the installer.
- The old portable zip is retired. Install the `.exe` once and delete the old
  extracted folder; the library in `%APPDATA%\Just Beat`, downloads in
  `Music\Just Beat` and both encrypted sessions are kept.

This build introduces Just Beat with a new amber identity. The name, executable,
window title, About box and every screen say Just Beat, the icon is a new mark,
and the default accent is amber `#F2C46D` instead of pink. The data folder is new
as well, so this is a fresh start. Everything below from the 2026-12-07 build is
included.

## Just Beat identity

- The product is now **Just Beat**. The AppUserModelId is
  `io.github.nas1goreng.justbeat`, and the release folder is
  `Just Beat-Desktop-Windows`. The window title, sidebar, About card, login
  notice, error text and README all use the new name. JUST BEAT appears only as
  a small uppercase eyebrow on the cover artwork.
- Amber is the default accent: `#F2C46D` with `#2A1C08` ink. The pink
  `#F2B8C6`/`#2A1219` pair is gone from the stylesheet, defaults, player accent
  code and Discord card. A custom accent still works, and artwork colour
  extraction is unchanged.
- The new icon uses the "Icon 256 - Dark tile" variant for the exe, desktop,
  Start menu, taskbar and Alt-Tab, and "Icon 256 - Dark tile (trasparant)" for
  the title bar, sidebar and About mark. `desktop-app/build/icon.ico` and the two
  renderer assets were re-exported from `figcraft/icon.figcraft`.
- The data folder is `%APPDATA%\Just Beat`, and the default download folder is
  `Music\Just Beat`. Library, likes, playlists, history, settings, the Google
  session and the Discord session start empty.
- The UI/UX review document `figcraft/ui-ux.figcraft` was refreshed with the new
  name, amber tokens and 38 new 1480 × 940 screenshots of the real app.

## App icon

- The icon is drawn on a 256 px canvas with a seven-size ICO (16, 24, 32, 48,
  64, 128 and 256 px) built from the same source, so small sizes stay sharp.
- The executable, desktop shortcut and taskbar use "Icon 256 - Dark tile"; the
  in-app brand mark uses "Icon 256 - Dark tile (trasparant)" so it sits cleanly
  on the dark title bar and sidebar.
- The icon source and all variants live in `figcraft/icon.figcraft`.

---

# Previous release — 2026-12-07 change notes (included)

This build lets Discord Rich Presence change your real Discord account status.
The Activity status choice in Settings now drives Online, Idle and Do Not
Disturb through Discord's social presence Gateway and writes the same value to
your Discord account settings, so the dot changes on every Discord client, not
only on this connection. The activity card still shows the current song.
Streaming keeps the account Online and only changes the card label. The feature
needs one more OAuth permission, so a Discord session saved by an older build has
to log out and connect again once. Invisible is gone; an old stored value becomes
Online.

## Discord account status

- Settings → Discord Rich Presence → Activity status now offers Online, Idle,
  Do Not Disturb and Streaming. Online, Idle and Do Not Disturb show the
  matching dot in Discord. Streaming sends `online` and only changes the
  activity label; use the Activity type dropdown to label the card Listening,
  Playing, Watching or Competing. There is no Invisible option because the
  Gateway cannot hide an activity without also leaving the account online.
- A status change is applied on the next presence update: changing the status,
  play, pause, seek or a track change. Nothing is written at launch, so opening
  the app does not overwrite the status you set on another device until
  playback or a Discord setting changes.
- The account status and the activity card use two transports. The local
  `@xhayper/discord-rpc` pipe still renders the card and works when Discord is
  running; the new Gateway connection applies the account status and also
  carries the activity, so it works while the Discord desktop app is closed.
  Both run side by side and share one queue, with the existing five-second
  progress throttle and immediate play/pause/seek/track-change updates.
- `desktop-app/lib/discord-gateway.js` opens
  `wss://gateway.discord.gg/?v=9&encoding=json` with `ws`. It handles HELLO,
  starts the heartbeat, sends IDENTIFY with the user token and the Social SDK
  intents/capabilities, waits for READY, then sends one op 3 `PRESENCE_UPDATE`
  per change.
  It only sends presence: no message reads, guild joins, voice connections or
  gateway intents beyond the Social SDK presence set. The connection is opened
  lazily on the first presence sync and reused.
- The OAuth scope list is now `openid identify sdk.social_layer_presence rpc`.
  The shipped Discord application already has `sdk.social_layer_presence`
  enabled. A session saved before this build reports
  `gateway.supported: false` and the Settings card shows "Reconnect to enable
  account status updates"; log out and connect Discord again to grant it. The
  activity card keeps working in the meantime.
- Token refresh is shared with the existing session code. A Gateway close with
  code `4004` (authentication failed) triggers one refresh and reconnect; if
  that fails, or another fatal close (`4010`–`4014`) arrives, the card sets a
  reconnect notice instead of retrying forever. Recoverable closes (op 7, op 9,
  missed heartbeat, network loss) reconnect with exponential backoff from 10
  seconds up to 2 minutes, and the last requested presence is replayed.
- The Gateway frame alone only sets the status of this connection, and Discord
  aggregates presence across clients, so an Online desktop client can keep
  showing Online while the Gateway reports Do Not Disturb. Before each Gateway
  frame the app also PATCHes `/users/@me/settings` with the overall `status`.
  That is the value Discord syncs to every client. The
  `sdk.social_layer_presence` scope already implies `activities.write`, which
  the endpoint accepts, so no extra permission is requested. The value is only
  written when it changes, on a Gateway reconnect, and when Rich Presence is
  turned off or the account logs out (back to Online), so the app never leaves
  the account stuck on Do Not Disturb.
- Gateway artwork is different from the local card. Covers and artist photos are
  registered with `POST /applications/<id>/external-assets` and sent as
  `mp:<external_asset_path>` in `assets.large_image`/`assets.small_image`.
  Play and pause are uploaded application assets, and the Gateway addresses
  those by their snowflake id rather than the RPC key name, so `play` and
  `pause` are mapped to `1577723978590588938` and `1577723978582335649`. The
  app logo is not an uploaded asset, so it uses the public Just Beat icon as
  an external image. `large_url`/`small_url` are never sent on the Gateway
  payload.
- The Settings preview shows the new status dot (green Online/Streaming, yellow
  Idle, red Do Not Disturb) and the connected line reads
  `Connected · Status: <choice>` while the Gateway is ready. The footer explains
  that the status uses Discord's social presence connection and that Discord
  does not officially support third-party user-session presence, so the account
  risk is visible before connecting.
- The saved session stays encrypted in `%APPDATA%\Just Beat\discord.bin` and
  only the main process sees the access and refresh tokens. The renderer and
  IPC receive `{ loggedIn, profile, enabled, encryption, gateway }`, where
  `gateway` is `{ supported, ready, status, error, needsReconnect }`. Logout
  revokes the token best-effort, clears the RPC card, closes the Gateway and
  deletes the file; an expired refresh clears the session and the status.
- Stored `invisible` values migrate to `online` on load. `PATCH /api/settings`
  accepts only `online`, `idle`, `dnd` and `streaming`, and
  `discordPresenceStatus` still defaults to `online`. The other five activity
  choices and their defaults are unchanged.
- Implementation: `lib/discord-gateway.js` owns the WebSocket transport and the
  external asset resolver; `lib/discord.js` owns the scope list, status mapping,
  Gateway payloads, connection lifecycle, token refresh and the shared presence
  queue. `lib/store.js` migrates old statuses, `server.js` validates the new
  options, and `views.js`, `state.js`, `app.js` and `styles.css` render the
  status select, preview dot, reconnect notice and footer copy.

## Settings card fix

- Changing a Discord option, including Activity status, no longer rebuilds the
  whole Settings page. The card's connection line, its warning (reconnect or
  status rejection), the two Rich Presence switches and the activity preview
  are patched in place, so the page does not flash while the new status is
  sent.
- A login, logout or expired session still swaps the whole card, because that
  changes the card's structure.

## Notes

- If the status does not change, log out and connect Discord again to grant
  `sdk.social_layer_presence`, check that Rich Presence is on, and check the
  Settings card's connection line. A status is applied on the next presence
  update, not at launch. If Settings says Discord did not accept the account
  status change, the activity card still works; the account status needs the
  social presence scope.
- A Discord application used with this build needs the redirect
  `http://127.0.0.1:3000/callback`, the `sdk.social_layer_presence` and `rpc`
  scopes, and the `play` and `pause` Art Assets. The 512×512 sources are in the
  `discord-assets` folder in this build. The app logo is loaded from the public
  Just Beat icon and does not need to be uploaded.
- Album and artist artwork on the Gateway card are external assets registered
  through Discord's API; Discord fetches them itself. A failed registration only
  omits that image instead of falling back to a bare asset key.

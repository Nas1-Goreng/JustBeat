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
| `main.js` | App boot, single-instance lock, window and window-state handling, media keys, IPC (including the `shell:openPath` folder allowlist), Google login window, Discord manager, library export/import, session restore |
| `preload.js` | The `window.desktop` bridge: window controls, folder picker, external links, clipboard, media keys, account, Discord and backup IPC |
| `server.js` | Express app, every `/api` route, static renderer, stream and image proxies, download routes, account writes, caches. Rejects a non-loopback `Host` (DNS-rebinding guard), returns 400 `Invalid JSON payload` for malformed JSON and a generic 500 for unexpected failures |
| `pack.mjs` | Canonical Windows packaging script (`@electron/packager`) |
| `lib/account.js` | Encrypted Google session in `account.bin`, cookie export for yt-dlp |
| `lib/ytmusic.js` | youtubei.js client, mappers, browse, search, account reads and YouTube writes |
| `lib/ytdlp.js` | Locates `yt-dlp.exe`, resolves streams, runs downloads, classifies playback errors |
| `lib/downloads.js` | Server-side download queue, retries, progress, batch downloads, bulk remove |
| `lib/store.js` | `library.json` persistence, defaults, atomic debounced writes, `reload()` for imports, `sanitizeSettings()` for imported/loaded settings, playlist helpers |
| `lib/lyrics.js` | LRCLIB lookup, LRC parsing, YouTube Music fallback |
| `lib/audiocache.js` | Disposable LRU cache for streamed audio |
| `lib/imagecache.js`, `lib/imagefetch.js` | Disposable LRU artwork cache and allowlisted upstream fetch (manual redirects, max 3, same host, no private targets, image type required) |
| `lib/bodyguard.js` | 15 s upstream audio-body inactivity watchdog used by playback and prefetch |
| `lib/pathguard.js` | `resolveAllowedOpenPath()` allowlist for `shell:openPath`: exact app folders only, executable extensions rejected |
| `lib/covers.js` | Offline covers for completed downloads |
| `lib/discord.js` | Discord OAuth2 PKCE, encrypted session, RPC activity, Gateway presence |
| `lib/discord-gateway.js` | User-session Gateway transport and external-asset resolver |
| `renderer/index.html` | Static app shell: title bar, sidebar, top bar, view, panels, player bar, overlays, `<audio>` |
| `renderer/styles.css` | The entire visual system, including the amber accent and responsive layout |
| `renderer/js/app.js` | UI controller: boot, routes, rendering, delegated actions, modals, menus, settings. Route/search/Home/Explore loaders use monotonic request tokens and ignore stale responses; download polling is single-flight and announces one completion per download |
| `renderer/js/views.js` | HTML templates for pages, cards and track rows |
| `renderer/js/player.js` | Audio element, queue, playback, EQ graph, lyrics, media session, Discord triggers, end-of-track guards |
| `renderer/js/sleep-timer.js` | Sleep timer: time / track count / queue end, one 250 ms tick for countdown, wait-for-end, fade and power countdown, bar labels, interval/volume cleanup, near-end pause and automatic-Next gate, `app:system-power` (`MOCK_OS_POWER` supported) |
| `renderer/js/state.js` | Shared state, event bus, settings and library sync, serialized optimistic writes (likes/saves/playlist saves), playlist writes, downloads |
| `renderer/js/util.js` | API client, formatting, escaping, accent extraction |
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
                       └── renderer/js/app.js + player.js + views.js + state.js + sleep-timer.js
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
- Account writes are user-initiated and optimistic: patch the UI first, send one
  request, and roll back only the affected item on failure. Do not add background
  batch sync, polling while minimized, or writes on launch.
- Playlist `syncMode` is immutable after creation (`off` or `on`); saved YouTube
  mirrors use `remote` and are editable only when `remoteOwned` is true.
- A playlist linked to a different Google account is locked. Check ownership
  before mutating and mask the owner address with `maskEmail()` in the UI.
- The player bar three-dot menu and a Queue row right-click reuse
  `openTrackMenu()`; do not add a second menu system.
- Discord presence is separate from the Google session. Keep OAuth as a public
  client with PKCE S256, no client secret, and never log tokens.
- Persist Discord activity choices in `library.json`; validate them in
  `PATCH /api/settings`.
- Do not add an icon font, CDN or new framework dependency. Icons are inline
  SVGs in `renderer/js/icons.js`.

## Testing

There is no formal test suite. `test/` contains probe scripts used during
development; they expect a running server or Electron instance and are not part
of the packaged build (`pack.mjs` ignores `test/`).

Run probes from the repository root. Read the top of each script for its
arguments. Many accept `--user-data-dir` or create their own temporary profile;
never point a probe at your real profile.

Examples:

```powershell
node test/sidebar-merge-probe.js
node test/playlist-sync-probe.js
node test/playlist-reorder-probe.js
node test/download-queue-probe.js
node test/smart-remove-probe.js
node test/account-api-probe.js
node test/ui-race-probe.js              # spawns its own mocked dev app
node test/store-settings-probe.js       # backup settings sanitizer, no app
node test/server-hardening-probe.js     # Host check, JSON 400, generic 500, health version
node test/open-path-probe.js            # shell:openPath allowlist, no app
node test/open-path-ipc-probe.js        # real IPC rejects paths, throwaway profile
node test/sleep-timer-cdp-probe.js   # dev Electron with --remote-debugging-port=9222
node test/sleep-timer-mock-power-probe.js   # spawns its own mocked dev app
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
| Add an API route | `server.js` inside `startServer`, the matching `lib/` module |
| Change playback or the queue | `renderer/js/player.js` |
| Change the sleep timer | `renderer/js/sleep-timer.js`, the modal/overlay in `renderer/js/app.js`, `player.js` guards, `app:system-power` in `main.js` |
| Change downloads or retries | `lib/downloads.js`, `/api/downloads` routes, `renderer/js/views.js` |
| Change the database or defaults | `lib/store.js` |
| Change backup or restore | `main.js` IPC, `lib/store.js` (`reload`), the Settings card in `renderer/js/views.js` and `renderer/js/app.js` |
| Change YouTube browsing or mapping | `lib/ytmusic.js` |
| Change stream resolution | `lib/ytdlp.js` |
| Change lyrics | `lib/lyrics.js` |
| Change the account session or login | `lib/account.js`, `main.js`, `lib/ytmusic.js` |
| Change Discord presence | `lib/discord.js`, `lib/discord-gateway.js`, `renderer/js/views.js` |
| Change the visual theme | CSS variables at the top of `renderer/styles.css` |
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
| `npm install` fails | Check Node/npm versions and that you are in the repository root. |

## Contributing

Pull requests are welcome. Keep changes focused, follow the conventions above,
run the probes that cover your change, and update `README.txt` and/or this guide
when user-facing behavior changes. Never include account cookies, tokens, real
library files or downloaded music in a commit or issue.

By contributing, you agree that your changes are licensed under the project's
GPL-3.0 license. See [LICENSE](LICENSE) and the credits in
[README.txt](README.txt).

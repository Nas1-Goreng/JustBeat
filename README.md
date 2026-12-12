<p align="center">
  <img src="renderer/assets/icon.png" width="88" height="88" alt="Just Beat">
</p>

<h1 align="center">Just Beat</h1>

<p align="center">
  <strong>A proper Windows desktop client for YouTube Music.</strong><br>
  Stream, download, browse and sync your music — with synced lyrics, a 10-band EQ,
  offline playback and optional Discord Rich Presence.
</p>

<p align="center">
  <a href="https://github.com/Nas1-Goreng/JustBeat/releases/latest">
    <img src="https://img.shields.io/badge/Download-Windows%20build-2ea44f?style=for-the-badge&logo=windows&logoColor=white" alt="Download the Windows build">
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows 10/11">
  <img src="https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square" alt="GPL-3.0">
</p>

![Just Beat home screen](docs/screenshots/home.jpg)

Just Beat is a from-scratch Electron desktop client for YouTube Music.
It streams from YouTube Music, plays through yt-dlp, and keeps your likes,
playlists, downloads and history on your PC. Available as a standard Windows
installer or a portable build. No account required, no telemetry.

## What's new in v1.0.4

### Security & Core Fixes

- **SSRF protection** — the artwork proxy only follows up to three redirects,
  each one staying on the original YouTube/Google image host, rejects loopback
  and private addresses, and requires a real image response. A malicious
  redirect can no longer be used to reach another service.
- **Discord race condition** — logging out and signing into a different Discord
  account quickly no longer lets a slow handshake restore the old session or
  send presence for the previous token.
- **API hardening** — the local server only answers requests addressed to
  `127.0.0.1` or `localhost` on its own port, returns a clean 400 for malformed
  JSON, hides internal error text behind a generic 500, and sends no wildcard
  CORS header. The folder bridge only opens the download folder or app data
  folders and refuses executables.
- **Download engine update** — the bundled yt-dlp engine is updated to
  2026.12.06 with an m4a → webm → best audio → best fallback chain, restoring
  downloads and stream resolution after YouTube's backend change produced
  "Requested format is not available".
- **Cleaner failures** — `/api/health` reports the real running version, and a
  failed download start returns a simple message while the raw yt-dlp error
  stays in the console log.

### Stability & Performance

- **UI race conditions** — a slow response for a page, mood or search you
  already left can no longer replace the current view or reset its scroll
  position. The "Go to album" fallback searches once, and a forced Home refresh
  requested during an in-flight load now runs instead of being dropped.
- **Optimistic UI fixes** — rapid Like/Unlike, Save or Follow clicks are sent
  one at a time, and only the last click can roll back to the last
  server-confirmed state, so the UI and server stay in sync.
- **Stream timeout** — audio streams now abort after 15 seconds without data
  instead of hanging playback forever.
- **Memory leak** — the artist thumbnail cache is capped at 500 entries with
  FIFO eviction, so a long session cannot grow it without bound.
- **Download polling** — overlapping polls are prevented, so completion
  announcements cannot duplicate.

### Polish

- Fixed duplicate "Download Complete" toasts.
- Backup imports now strictly validate settings: unknown keys are dropped,
  wrong types and out-of-range values fall back to defaults, and the EQ keeps
  exactly ten bands, so an invalid volume or playback rate cannot crash the app.
- Fixed the in-app Update Modal showing raw HTML tags instead of formatted
  text; release notes now render with styled headings, lists and bold text.

## What's new in v1.0.2

- **Sleep timer** — stop playback from the moon button beside the volume
  control. Choose **Time** (1–480 minutes), **Tracks** (1–100 songs) or **End of
  queue**, with 5m–1h presets, an optional **Fade out** over 5–20 seconds,
  **Finish current song** so a track is never cut off, and **Pause**, **Sleep**
  or **Shut down** as the action. The player bar shows the countdown or songs
  left.
- **Data & Backup** — Settings → Data & Backup exports your playlists, likes,
  history, saved albums and artists, and settings to one JSON file, and imports
  it back after a confirmation. Logins and downloaded audio are not included.
  Import replaces the library atomically and reloads the app immediately.
- **Dynamic update pill** — the redundant Explore button in the top-right is
  gone. When a newer build is on GitHub, an amber pill fades in showing
  `v1.0.1 → v1.0.2`, turns into `Downloading... N%` when you start the download,
  and then offers `Restart to Update`. The in-app dialog shows the release notes
  with View on GitHub / Later / Update Now. Nothing downloads until you ask, and
  Settings → About has a manual Check for Updates button.

## What it does

- **Play nearly anything on YouTube Music** — songs, albums, artists, playlists,
  radio, charts, moods and genres.
- **Download for offline listening** — a two-slot queue with per-track progress;
  downloaded songs play from disk and show offline covers.
- **Keep a real library** — liked songs, local playlists, saved albums, followed
  artists, history and listening stats, with one-file backup and restore from
  Settings. Logins and downloaded audio are not part of a backup.
- **Sign in only if you want to** — read your YouTube Music playlists and
  library, like songs, follow artists and edit playlists. Synced playlists push
  changes both ways.
- **Listen your way** — 10-band EQ with presets, normalization, playback speed,
  dynamic or custom accent colors, and a sleep timer with time, track-count and
  end-of-queue modes, presets, a player-bar countdown, optional fade-out and
  Pause / Sleep / Shut down actions.
- **Follow the lyrics** — synced LRCLIB lyrics in the full player, with a queue,
  related tracks and media keys.
- **Show what you're playing** — Discord Rich Presence with album art, progress,
  play/pause state and a real Online / Idle / Do Not Disturb status.

## Sleep timer

Click the moon button next to the volume control to stop playback without
leaving the app. The player bar shows the remaining time (`01:00`) or, in
Tracks mode, the songs left (`Tracks: 3 left`).

- **Time** — stop after 1–480 minutes, with 5m–1h presets and a live
  `STOPS AT 3:48 PM` clock line.
- **Tracks** — stop after 1–100 songs. Count skipped songs on (default) or only
  songs you listened to at least 90% of.
- **End of queue** — stop when the last song in the current queue finishes.

In every mode you can finish the current song instead of cutting it off, fade
the volume out over 5–20 seconds, and choose **Pause**, **Sleep** or
**Shut down** as the action. The fade restores your original volume if you
cancel, pause or change track before it ends.

Sleep and Shut down require a short press-and-hold on Start, then show a
full-screen 10-second countdown with Cancel and Esc. When it reaches zero,
Windows really sleeps or shuts down — save your work first. Closing the app
during the countdown cancels it.

## Screenshots

<p align="center">
  <img src="docs/screenshots/explore.jpg" width="49%" alt="Explore charts, moods and genres">
  <img src="docs/screenshots/search.jpg" width="49%" alt="Search results">
</p>
<p align="center">
  <img src="docs/screenshots/playlist.jpg" width="49%" alt="Playlist page and now-playing panel">
  <img src="docs/screenshots/player.jpg" width="49%" alt="Full player with synced lyrics">
</p>
<p align="center">
  <img src="docs/screenshots/settings.jpg" width="74%" alt="Settings and Discord Rich Presence">
</p>

## Download

The easiest way to install Just Beat is the Windows installer:

1. Download `Just-Beat-Setup-1.0.2.exe` from the
   [latest release](https://github.com/Nas1-Goreng/JustBeat/releases/latest).
2. Run it and choose an install folder, or keep the default.
3. Launch Just Beat from the desktop shortcut or Start menu.

The installer is per-user by default, so it does not need administrator rights.
It creates Desktop and Start menu shortcuts and includes the full GPL-3.0
license text. Windows SmartScreen may warn because the build is unsigned —
choose **More info → Run anyway**.

Just Beat updates itself from GitHub Releases. It checks after launch and shows
an update pill in the top bar when a new version is available. Review the notes,
download it in the background, then restart from the same pill to install.
Settings → About also has a manual **Check for Updates** button.

If you prefer a portable build, the legacy `Just-Beat-Desktop-Windows.zip` is
still available on the
[v1.0.0 release](https://github.com/Nas1-Goreng/JustBeat/releases/tag/v1.0.0),
but it is no longer maintained and will not receive updates.

**Coming from the portable zip?** Install the `.exe` once, then delete the
extracted `Just Beat-Desktop-Windows` folder. Your library, settings and
downloads live in `%APPDATA%\Just Beat` and `Music\Just Beat`, so they are kept.

**Requirements:** Windows 10 or 11 (64-bit), an internet connection for
streaming and live YouTube Music data, and around 500 MB of free space for the
installed app (plus room for downloads).

If no build is listed yet, you can [run it from source](#build-from-source).
Release notes are in [CHANGELOG.md](CHANGELOG.md).

## Build from source

```powershell
git clone https://github.com/Nas1-Goreng/JustBeat.git
cd JustBeat
npm install
npm start
```

Build the Windows installer with `npm run build:win`; publishing needs
`GH_TOKEN` and runs with `npm run release:win`.
Node.js 22.12 or newer is required. The Windows build uses the bundled
`tools/yt-dlp.exe`.
See the [development guide](DEVELOPMENT.md) for the project layout, API, probes
and release steps.

## Good to know

- **Your files:** settings and library live in `%APPDATA%\Just Beat`; downloads
  go to `%USERPROFILE%\Music\Just Beat` by default (changeable in Settings).
  Deleting the app folder does not delete your downloads.
- **Accounts are optional:** signed out, likes and playlists stay on this PC.
  Sign in and enable "More content" to read and edit your YouTube Music account.
  Sessions are encrypted with Windows DPAPI (`safeStorage`).
- **No telemetry:** the app talks to YouTube Music, LRCLIB, and Discord only when
  you connect it. Nothing is sent to the developer.
- **Playback is powered by yt-dlp:** if YouTube changes something, replace
  `resources\yt-dlp.exe` with the latest official release.
- **Not included:** uploads, podcast UI, Spotify import, Last.fm scrobbling,
  casting, Android Auto, and private/members-only playback.
- **Not affiliated with YouTube or Google.** Content availability depends on
  your region and YouTube Music.

## Credits

Built with
[Electron](https://www.electronjs.org/), [youtubei.js](https://github.com/LuanRT/YouTube.js),
[yt-dlp](https://github.com/yt-dlp/yt-dlp) and [LRCLIB](https://lrclib.net/).
Icons are Material Symbols Rounded (Apache-2.0) with the Coolicons 5.5.0 set
(MIT) kept as a backup. Discord support uses
[@xhayper/discord-rpc](https://github.com/xhayper/discord-rpc) and
[ws](https://github.com/websockets/ws). Full credits are in
[README.txt](README.txt).

## License

[GPL-3.0](LICENSE). Just Beat is free software; you can redistribute it and/or
modify it under the terms of the GNU General Public License.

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
  <a href="https://github.com/Nas1-Goreng/JustBeat/releases">
    <img src="https://img.shields.io/badge/Download-Windows%20build-2ea44f?style=for-the-badge&logo=windows&logoColor=white" alt="Download the Windows build">
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows 10/11">
  <img src="https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square" alt="GPL-3.0">
</p>

![Just Beat home screen](docs/screenshots/home.jpg)

Just Beat is a from-scratch Electron desktop client for YouTube Music.
It streams from YouTube Music, plays through yt-dlp, and keeps your likes,
playlists, downloads and history on your PC. No installer, no account required,
no telemetry.

## What it does

- **Play nearly anything on YouTube Music** — songs, albums, artists, playlists,
  radio, charts, moods and genres.
- **Download for offline listening** — a two-slot queue with per-track progress;
  downloaded songs play from disk and show offline covers.
- **Keep a real library** — liked songs, local playlists, saved albums, followed
  artists, history and listening stats.
- **Sign in only if you want to** — read your YouTube Music playlists and
  library, like songs, follow artists and edit playlists. Synced playlists push
  changes both ways.
- **Listen your way** — 10-band EQ with presets, normalization, playback speed,
  dynamic or custom accent colors.
- **Follow the lyrics** — synced LRCLIB lyrics in the full player, with a queue,
  related tracks and media keys.
- **Show what you're playing** — Discord Rich Presence with album art, progress,
  play/pause state and a real Online / Idle / Do Not Disturb status.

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

The portable Windows build is published on the
[Releases](https://github.com/Nas1-Goreng/JustBeat/releases) page.

1. Download `Just-Beat-Desktop-Windows.zip`.
2. Extract it anywhere, for example `C:\Apps\Just Beat`.
3. Run `Just Beat.exe`.

There is no installer and no background service. Windows SmartScreen may warn
because the build is unsigned — choose **More info → Run anyway**.

**Requirements:** Windows 10 or 11 (64-bit), an internet connection for
streaming and live YouTube Music data, and around 500 MB of free space for the
app (plus room for downloads).

If no build is listed yet, you can [run it from source](#build-from-source).
Release notes are in [CHANGELOG.md](CHANGELOG.md).

## Build from source

```powershell
git clone https://github.com/Nas1-Goreng/JustBeat.git
cd JustBeat
npm install
npm start
```

Node.js 22.12 or newer is required; the packaging script runs under Node 22.
The Windows build uses the bundled `tools/yt-dlp.exe`.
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

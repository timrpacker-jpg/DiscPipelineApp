# Disc Pipeline

A desktop app (Electron, Windows and Mac) that takes a disc from **rip** to
**trimmed** to **exported file** in one simple, Apple-style flow —
**Rip → Trim → Export** — without ever showing you a codec, a bitrate or a
track list.

It doesn't reimplement any of the hard parts. It orchestrates three proven
tools from the command line: [MakeMKV](https://www.makemkv.com/) to read the
disc, and [ffmpeg](https://ffmpeg.org/) for lossless cutting and for
exporting. It's meant for making personal backups of discs you own.

## What it does

**Rip**
- Notices a disc in the drive and offers to read it. The disc itself is
  only read when you ask.
- Guesses whether it's a movie or a TV series, groups the titles to match,
  and lets you tick, rename or overrule. Only ticked titles are ripped.
- "Rip and Export" lets you pick format, quality and destination up front,
  then rips and exports back to back with nothing left to click.

**Trim**
- Every ripped disc or video file is a source; each kept range is a clip.
  Split, delete, drag the red handles (with frame-by-frame nudging), and
  scrub with the green playhead.
- Each clip reads as its own video, `0:00` to its own length.
- Chapters from the disc show as dotted lines; add your own (dashed) and
  jump between them.
- The output track at the bottom is the final sequence: drag clips to
  reorder, right-click to rename one for export, and choose **One Merged
  File** or **One File Per Segment**.
- Lossless cuts snap to the nearest keyframe; choose a re-encoded quality on
  Export for frame-exact cuts.

**Export**
- MKV, MP4 or MOV, at Full Lossless, High, Medium or Small, with an
  estimated size for each. Full Lossless copies the original streams
  untouched (MKV only).
- Optionally deletes the ripped files afterwards (only files the app made).

Also: one-click disc eject, and **Check for updates** inside the installed
Windows app.

Your project (sources, cuts, clip order) lives in memory only — closing the
app clears it. Ripped and exported files are ordinary files on disk.

## Install

Download the latest Windows installer from the
[Releases page](https://github.com/timrpacker-jpg/DiscPipelineApp/releases).
It isn't code-signed yet, so Windows SmartScreen will warn on first run
("More info" → "Run anyway").

**MakeMKV must be installed separately** — its license doesn't allow
bundling it. The app tells you if it can't find it. ffmpeg and ffprobe are
bundled.

Mac: installers can be built (see below) but aren't signed or notarized, so
macOS Gatekeeper currently blocks them, and in-app updating doesn't apply.

## Run from source

```
npm install
npm start          # or double-click run.bat on Windows
npm test           # disc-classification tests
```

`npm run probe:makemkv` prints what MakeMKV reports for the inserted disc
(handy for debugging disc detection).

## Build an installer

```
npm run dist:win   # Windows installer  -> dist/
npm run dist:mac   # Mac .dmg (must be run on a Mac, or via GitHub Actions)
npm run pack       # unpacked app folder, fast, for smoke tests
```

The **Build installers** workflow (Actions tab → Run workflow) builds the
Windows and Mac installers on GitHub and attaches them to the run.

## Releasing an update

```
npm run release
```

This bumps the version, tags it (`v0.0.N`) and pushes. The **Release**
workflow then builds the Windows installer and publishes it as a GitHub
Release along with the `latest.yml` file the app reads. Anyone running the
installed Windows app can then press **Check for updates → Update to vX →
Restart to update**. Nothing downloads or installs without a click, and it
won't restart mid-rip or mid-export.

## How it's put together

- `src/main.js` — Electron main process: disc detection, ripping, probing,
  preview proxies, export, settings, eject.
- `src/preload.js` — the locked-down bridge between the page and the main
  process (the page has no Node access).
- `src/makemkv.js`, `src/ffmpeg.js`, `src/exporter.js` — the MakeMKV, ffmpeg
  and export wrappers. `src/settings.js` — storage folders and disk-space
  checks. `src/updater.js` — in-app updates.
- `src/renderer/` — the UI: one module per screen (`rip.js`, `trim.js`,
  `export.js`), the shared project model (`project.js`, `store.js`,
  `sources.js`) and `disc-classify.js` (movie / TV / unsure guess).
- `disc-pipeline-app-brief.md` and `mockups/` — the original design brief and
  static mockups. The app has since moved on in places (for example the Rip
  screen's title list), so treat them as history, not a spec.

## License

The source is public to read, but it isn't open-source licensed: all rights
reserved.

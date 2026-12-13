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
- Keeps every audio track (surround stays surround) and every subtitle
  track. The only exceptions are shown on screen before you start: disc
  subtitles are pictures, which MP4 / MOV can't hold (choose MKV), and a
  merged export can only join tracks that every clip has.
- If a file with the same name is already in the folder, the screen says so
  before you start and offers **Replace** (the old file goes to the Recycle
  Bin / Trash) or **Keep both** ("Name (2)"). You can convert a video and
  save it back over itself, smaller.
- Files are written under a temporary name and only take their real name
  once the whole export has finished, so a failed or cancelled export leaves
  the folder exactly as it was. A failure says what went wrong in plain
  words, with the technical detail under "Show details".
- Optionally deletes the ripped files afterwards (only files the app made,
  and never a file the export just wrote).

**Batch Convert** (File → Batch Convert…, Ctrl+B / Cmd+B)
- Pick a pile of videos, choose format, quality and where to save once, and
  let it work through them one at a time — for "make all of these smaller".
- Save next to each original or all into one folder; Replace or Keep both
  when a name is taken (Replace with the same name and format converts in
  place). Optionally move each original to the Recycle Bin / Trash once its
  new version is done.
- Each file is finished and saved before the next starts, so one failure
  never costs the others, and the rest carry on. The summary lists what
  failed and why.

Also: one-click disc eject, **Check for updates** inside the installed
Windows app, and **Show log** (top-right corner) for when something goes
wrong.

Your project (sources, cuts, clip order) lives in memory only — quitting the
app clears it. (On a Mac, closing the window only hides it; Cmd-Q quits.)
Ripped and exported files are ordinary files on disk.

## When something goes wrong: the log

Click **Show log** in the top-right corner. The log notes each launch
(version, and whether MakeMKV, ffmpeg and ffprobe were found and run) and
every failure, in plain text. It lives at:

- Mac: `~/Library/Logs/Disc Pipeline/main.log`
- Windows: `%APPDATA%\Disc Pipeline\logs\main.log`

## Install

Download the latest Windows installer from the
[Releases page](https://github.com/timrpacker-jpg/DiscPipelineApp/releases).
It isn't code-signed yet, so Windows SmartScreen will warn on first run
("More info" → "Run anyway").

**MakeMKV must be installed separately** — its license doesn't allow
bundling it. The app tells you if it can't find it. ffmpeg and ffprobe are
bundled.

### Mac (Apple Silicon)

The Mac app isn't on the Releases page yet: build it with the **Build
installers** workflow (Actions tab → Run workflow) and download the
`mac-installer` artifact, which holds the `.dmg`. It's signed only with a
free "ad-hoc" signature, not a paid Apple one, so:

- **Always move the `.dmg`, never a loose `Disc Pipeline.app` folder.** An
  app copied through Windows or a USB stick loses the links and permissions
  inside it and won't open. The `.dmg` is a single file that keeps it intact.
- **Copied from a USB stick:** opens normally (macOS only checks files that
  were downloaded).
- **Downloaded in a browser:** macOS blocks the first launch. Try to open it
  once, then go to System Settings → Privacy & Security and click **Open
  Anyway**. (Right-click → Open no longer gets round this on recent macOS.)
  Or, in Terminal, after dragging it to Applications:
  `xattr -dr com.apple.quarantine "/Applications/Disc Pipeline.app"`
- Install **MakeMKV for Mac** separately, into Applications. It has the
  same beta key / registration as on Windows.
- Expect macOS to ask permission the first time the app uses a disc or a
  folder like Documents or Desktop. Say yes, or the rip or export can't
  read or write there.
- No in-app updates on the Mac: replacing a Mac app in place needs a paid
  Apple developer certificate. Install a new `.dmg` over the old one.

Disc detection and eject on the Mac haven't been tried on a real Mac yet.
If they misbehave, the log (above) says what macOS answered.

## Run from source

```
npm install
npm start          # or double-click run.bat on Windows
npm test           # disc-classification and Mac disc-parsing tests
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
Windows and Mac installers on GitHub and attaches them to the run. On the
Mac it then smoke-tests the finished app: checks the signatures, checks
everything is built for Apple Silicon, runs the bundled ffmpeg and ffprobe,
and runs the app's own `--smoke-test` (which checks its tools and quits).
Gatekeeper's `spctl` reports "rejected" there; that's expected without a
paid Apple certificate.

Never build or zip the Mac app on Windows — it breaks the app bundle.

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
  checks. `src/updater.js` — in-app updates. `src/log.js` — the log file.
  `src/mac-disc.js` — reading the Mac's disc tools.
- `scripts/after-sign-mac.js` — free ad-hoc signing of the Mac app and its
  bundled ffmpeg / ffprobe, plus a check that both are built for the Mac's
  processor.
- `scripts/before-pack-mac.js` — swaps in a genuine Apple Silicon ffprobe
  for the Mac build (the ffprobe-static package's "arm64" copy is really an
  Intel program, which a Mac without Rosetta refuses).
- `src/tracks.js` — which audio / subtitle tracks an export keeps.
- `src/renderer/` — the UI: one module per screen (`rip.js`, `trim.js`,
  `export.js`, `batch.js`), the shared project model (`project.js`, `store.js`,
  `sources.js`) and `disc-classify.js` (movie / TV / unsure guess).
- `disc-pipeline-app-brief.md` and `mockups/` — the original design brief and
  static mockups. The app has since moved on in places (for example the Rip
  screen's title list), so treat them as history, not a spec.

## License

The source is public to read, but it isn't open-source licensed: all rights
reserved.

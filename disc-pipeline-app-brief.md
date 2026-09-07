# Disc Pipeline App — Project Brief

## What this is
A desktop app that combines three separate tools into one elegant, Apple-style
interface: ripping Blu-ray/DVD discs (via MakeMKV), lossless trimming/combining
of the ripped footage (LosslessCut-style), and final export (via ffmpeg /
HandBrakeCLI). The goal is to make the *experience* feel like one seamless app,
even though under the hood it's orchestrating three separate, battle-tested
engines via their command-line interfaces — not reimplementing any of them.

The three-stage pipeline is always visible as a stepper: **Rip → Trim → Export**.

## Why this architecture (not reinventing the engines)
- Disc decryption (AACS for Blu-ray, CSS for DVD) is legally and technically
  specialist territory. We are NOT building our own decryption. MakeMKV
  already solves this and ships `makemkvcon`, a command-line interface built
  specifically for automation/scripting like this.
- MakeMKV's license prohibits redistributing/bundling its binary, so the user
  installs MakeMKV separately (one-time), and the app detects it and shells
  out to it.
- ffmpeg and HandBrakeCLI are both open source (LGPL/GPL) and CAN be bundled
  directly inside the app installer — no separate install needed for those.
- This "orchestrate via subprocess" pattern is the same one used by the
  open-source Automatic Ripping Machine (ARM) project and is standard,
  legally uncontroversial practice for GPL tools (mere aggregation, not a
  derivative work).
- Lossless trimming = ffmpeg stream copy (`-c copy`), no re-encoding.

## Tech stack decisions (already made)
- **Framework: Electron** (chosen over Tauri specifically because the builder
  — Claude — has vastly more prior art/examples to work from in JS than Rust,
  which matters a lot given the user has zero coding background and Claude is
  doing all the implementation).
- **Platforms: Windows AND Mac from day one.**
- **Primary dev machine: Windows PC.**
- **Distribution: direct-download installer (free), like HandBrake/MakeMKV
  themselves distribute.** App stores are a "maybe eventually" stretch goal,
  not a near-term target — Apple's Mac App Store costs $99/year AND is very
  likely to reject a disc-ripping app on policy grounds regardless of payment.
  Don't spend that $99 until the app actually works and the user decides it's
  worth attempting.
- **Version control: Git + GitHub** (free), which also unlocks free CI builds
  of both Windows and Mac installers via GitHub Actions later (important
  since you can't easily build a Mac installer FROM Windows, or vice versa).

## First milestone (deliberately NOT the UI)
Before building any screens, prove the riskiest technical assumption works:
successfully call `makemkvcon` from Node.js (via `child_process`) and parse
back a real list of disc titles (name, duration, size, chapter count) from an
actual inserted disc. This is the load-bearing piece everything else depends
on — get it working standalone first.

## Design language (established via mockups — see attached screenshots)
Apple-style: light background (#f5f5f7), white cards, rounded corners
(12–24px), soft shadows, single blue accent (#0071e3), -apple-system/SF Pro
Display type. Deliberately hides technical complexity from the user:
- No raw filenames, file paths, codecs, bitrates, or track jargon (DTS-HD MA,
  PGS, etc.) shown anywhere in the main flow.
- A persistent 3-step pill stepper (Rip / Trim / Export) sits at the top of
  every screen so the user always knows where they are.
- Anything that needs to surface an error or status uses an inline banner,
  never a modal/popup dialog (explicit user preference).
- An "Advanced options" text link (not a button) exists as an escape hatch
  for power-user detail, collapsed/hidden by default.

### Rip screen
- Identifies the disc by its movie title (e.g. "The Matrix"), not a filename.
- Two simple toggles: "Include extras" (off by default), "Include subtitles"
  (on by default). No visible track list, no audio/subtitle language table.
- Big primary button: "Rip This Disc."
- If MakeMKV isn't installed, an inline (non-modal) amber banner says "One-time
  setup needed... a small free helper tool" with an Install button/link.

### Trim screen
- **Left sidebar "Source Segments":** every ripped disc (or PC video file, via
  a second "+ Add Video Files from PC" button below "+ Rip Another Disc")
  appears as its own card. This is how a multi-disc project (e.g. combining a
  movie trilogy into one export) starts — rip each disc, THEN move to Trim.
- **Center: video preview + LosslessCut-style scrubber** for whichever clip is
  currently selected. Kept ranges are solid/colored, discarded ranges are a
  hatched pattern. Toolbar is just three tools: Split, Select Multiple, Delete
  — deliberately no separate "trim" tool.
- **Trim handles:** the selected kept segment shows thick red bracket-shaped
  handles ("[" and "]") at its start/end, sized to the timeline row's full
  height (not sticking out beyond it — a `overflow: hidden` on the timeline
  row will clip anything that tries to extend past the row, so keep handles
  contained within it). Click-and-drag to adjust. Clicking a handle also pops
  up a small floating control above it with back/forward frame-nudge arrow
  buttons; the keyboard left/right arrow keys also nudge whichever handle (or
  the playhead) was last clicked, frame by frame.
- **Playhead** is green (not red, to visually distinguish from the red trim
  handles) and thicker than a normal line, and gets the identical frame-nudge
  popover — used to position precisely before hitting Split.
- **Bottom: one shared selection state, not two editing surfaces.** The
  Source Segments list (left) and the Output track (bottom) are two different
  VIEWS of the same underlying set of clips — selecting a clip in either one
  highlights it in both and loads it into the one shared preview/scrubber.
  Neither panel is "in charge."
- **Output track (bottom):** a horizontal row of chips, one per kept clip, in
  play order, each showing its source name, trimmed duration, and a drag
  handle (⠿) to reorder. A simple two-way segmented toggle above the row —
  "One Merged File" vs. "One File Per Segment" — controls whether the whole
  sequence exports as a single file or each chip becomes its own separate
  output file. (We deliberately rejected a more complex manual
  "insert-a-split-marker-anywhere" mechanism in favor of this simpler toggle.)

### Export screen
- Header recaps exactly what's being exported by name (e.g. "Export 3 Files
  — The Matrix, The Matrix Reloaded, The Matrix Revolutions"), carrying
  forward the consequence of the Trim screen's merge/split toggle.
- **Format:** a 3-way segmented control — MP4 / MOV / MKV — MKV is the
  default. No other container options exposed.
- **Quality:** four plain-English radio options, each with a one-line
  description and an estimated output size, NO technical settings (no CRF,
  no bitrate sliders) ever shown:
  - **Full Lossless** — "Original frame rate & settings, nothing
    re-encoded" (this is the default-selected option)
  - **High** — "Visually identical, much smaller"
  - **Medium** — "Great for most TVs and devices"
  - **Small** — "Best for phones & limited storage"
- One global Format + Quality setting applies to ALL output files from this
  export batch — there are no per-file overrides. This was a deliberate,
  confirmed simplification.
- **Destination** shown as a plain folder name only (e.g. "Movies"), never a
  raw file path, with a "Change" link.
- Big primary "Export" button, with a plain estimated time + total size line
  underneath.

## Mockup files (attached / already generated)
- `app-mockup-rip-v2.html` — final approved Rip screen
- `app-mockup-trim.html` — final approved Trim screen (with all the handle/
  nudge/toggle iterations folded in)
- `app-mockup-export.html` — final approved Export screen

These are static HTML/CSS only — no real interactivity, no backend — but they
are the exact visual/interaction target for the real Electron UI. Treat them
as the source of truth for spacing, color, type, and component behavior.

## About the person building this with you
Tim is a complete coding beginner. He thinks architecturally and wants to
understand the reasoning behind decisions, but expects the actual
implementation to be fully delegated. He dislikes modal/popup UI patterns
strongly (already reflected above). He wants honest, non-hyped assessments of
tools and trade-offs, not feature-list marketing language. Explain what
you're doing and why as you go, in plain terms — don't assume prior
programming knowledge.

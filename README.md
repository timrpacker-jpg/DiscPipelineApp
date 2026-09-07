# Disc Pipeline App

Desktop app (Electron, Windows + Mac) that gives a single Apple-style
interface — **Rip → Trim → Export** — over three separate, battle-tested
command-line tools: MakeMKV (disc ripping), ffmpeg (lossless trim),
ffmpeg/HandBrakeCLI (export). It orchestrates them via `child_process`;
it does not reimplement any of them.

## Start here

- `disc-pipeline-app-brief.md` — the full project brief: architecture
  decisions, why Electron, why this isn't reinventing disc decryption,
  and detailed screen-by-screen behaviour for Rip / Trim / Export. Read
  this first — it's the source of truth for what to build and why.
- `mockups/` — the three approved static HTML mockups (Rip, Trim, Export).
  These are the exact visual/interaction target: spacing, color, type,
  and component behaviour should match them. No backend, no real
  interactivity — just the design reference.

## Current state

This repo currently has just a minimal Electron skeleton (`src/main.js`
opens a blank placeholder window) and nothing else. No UI has been built
yet — deliberately.

## Milestone 1 — do this first, before any screens

Prove the riskiest assumption works: call `makemkvcon` from Node and get
back a real, parsed list of titles from an actual inserted disc.

```
npm install
npm run probe:makemkv
```

See `src/makemkv-probe.js` for details and why it prints raw output
before parsing (the exact MakeMKV robot-mode field codes need confirming
against a real run, not guessed at).

## Notes for whoever's picking this up (e.g. Claude Code)

- Tim (the project owner) is a coding beginner who thinks architecturally
  and wants the reasoning behind decisions explained, but expects
  implementation to be fully delegated.
- No modal/popup dialogs anywhere — inline banners only. This is a firm,
  stated preference, already reflected in the mockups.
- Tech stack, distribution plan, and all screen behaviour are locked in
  via the brief — treat it as settled unless Tim raises a change.

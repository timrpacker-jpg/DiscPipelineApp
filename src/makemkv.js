// MakeMKV integration — the one place that knows how to find makemkvcon,
// run it, and turn its robot-mode output into clean JavaScript objects.
//
// Both the command-line probe (src/makemkv-probe.js) and the Electron app
// (src/main.js) use this module, so there's a single source of truth.
//
// Proven end-to-end against a real DVD (MakeMKV v1.18.4, 2026-09-07). A
// sample of the raw output this parses lives at
// fixtures/makemkv-info-dvd-sample.txt.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exitMessage, startMessage } = require('./exit-reason');

// --- locating makemkvcon --------------------------------------------
//
// The user installs MakeMKV separately (its licence forbids bundling it),
// so the app has to go find it. Order: an explicit override, then PATH,
// then the standard per-OS install locations.

const WINDOWS_CANDIDATES = [
  'C:\\Program Files (x86)\\MakeMKV\\makemkvcon64.exe',
  'C:\\Program Files\\MakeMKV\\makemkvcon64.exe',
  'C:\\Program Files (x86)\\MakeMKV\\makemkvcon.exe',
  'C:\\Program Files\\MakeMKV\\makemkvcon.exe',
];
const MAC_CANDIDATES = [
  '/Applications/MakeMKV.app/Contents/MacOS/makemkvcon',
  // Installed just for this user (dragged into the Applications folder in
  // the home folder rather than the main one).
  path.join(os.homedir(), 'Applications', 'MakeMKV.app', 'Contents', 'MacOS', 'makemkvcon'),
];
const LINUX_CANDIDATES = [
  '/usr/bin/makemkvcon',
  '/usr/local/bin/makemkvcon',
];

/**
 * Returns the path to a working makemkvcon, or null if none is found.
 * `MAKEMKVCON_PATH` in the environment always wins if set.
 */
function findMakemkvcon() {
  if (process.env.MAKEMKVCON_PATH && fs.existsSync(process.env.MAKEMKVCON_PATH)) {
    return process.env.MAKEMKVCON_PATH;
  }

  const candidates =
    process.platform === 'win32'
      ? WINDOWS_CANDIDATES
      : process.platform === 'darwin'
        ? MAC_CANDIDATES
        : LINUX_CANDIDATES;

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Last resort: hope it's on PATH. spawn() will surface ENOENT if not.
  return null;
}

// --- robot-mode line parsing ---------------------------------------
//
// See the header comment in src/makemkv-probe.js for the record format.
// The `code` numbers below were read off a real run, not guessed.

const INFO = {
  TYPE: 1, // "DVD disc"
  NAME: 2, // disc: volume label; title: a title name, if the disc gives one
  CHAPTER_COUNT: 8,
  DURATION: 9, // "H:MM:SS"
  SIZE_HUMAN: 10, // "4.7 GB"
  SIZE_BYTES: 11, // "5151520768"
  SOURCE_TITLE_ID: 24, // the disc's own title number
  SEGMENT_COUNT: 25,
  SEGMENT_MAP: 26, // "1-21,22"
  OUTPUT_FILENAME: 27, // "B1_t00.mkv"
  SOURCE_FILE_ID: 49, // "B1"
};

const STREAM = {
  TYPE: 1, // "Video" | "Audio" | "Subtitles"
  LAYOUT: 2, // "Stereo" | "Surround 5.1"
  LANG_CODE: 3, // "eng"
  LANG_NAME: 4, // "English"
  CODEC_ID: 5, // "V_MPEG2" | "A_AC3" | "S_VOBSUB"
  CODEC_SHORT: 6, // "DD"
  CODEC_LONG: 7, // "Dolby Digital"
  BITRATE: 13, // "384 Kb/s"
  CHANNELS: 14, // "6"
  RESOLUTION: 19, // "720x576"
  ASPECT: 20, // "16:9"
  FPS: 21, // "25"
};

// Splits a robot-mode line body into fields, respecting MakeMKV's quoting
// (only trailing free-text fields are quoted; embedded quotes are \").
function splitRobotFields(body) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '\\' && body[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseRobotOutput(raw) {
  const disc = { raw: {} };
  const messages = [];
  const drives = [];
  const titlesById = new Map();
  let titleCount = 0;

  const titleFor = (id) => {
    if (!titlesById.has(id)) {
      titlesById.set(id, { id: Number(id), raw: {}, streamsById: new Map() });
    }
    return titlesById.get(id);
  };
  const streamFor = (title, sid) => {
    if (!title.streamsById.has(sid)) {
      title.streamsById.set(sid, { id: Number(sid), raw: {} });
    }
    return title.streamsById.get(sid);
  };

  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const tag = line.slice(0, colon);
    const fields = splitRobotFields(line.slice(colon + 1));

    if (tag === 'TCOUNT') {
      titleCount = Number(fields[0]) || 0;
    } else if (tag === 'MSG') {
      messages.push({ code: Number(fields[0]), text: fields[3] ?? '' });
    } else if (tag === 'DRV') {
      const [index, visible, , flags, driveName, discName, device] = fields;
      if (device) {
        drives.push({
          index: Number(index),
          visible: Number(visible),
          flags: Number(flags),
          driveName,
          discName,
          device,
        });
      }
    } else if (tag === 'CINFO') {
      const [code, , value] = fields;
      disc.raw[code] = value;
    } else if (tag === 'TINFO') {
      const [id, code, , value] = fields;
      titleFor(id).raw[code] = value;
    } else if (tag === 'SINFO') {
      const [id, sid, code, , value] = fields;
      streamFor(titleFor(id), sid).raw[code] = value;
    }
  }

  disc.type = disc.raw[INFO.TYPE] ?? null;
  disc.volumeLabel = disc.raw[INFO.NAME] ?? null;
  disc.name = disc.volumeLabel ? prettifyLabel(disc.volumeLabel) : null;

  const titles = [...titlesById.values()]
    .sort((a, b) => a.id - b.id)
    .map((t) => {
      const streams = [...t.streamsById.values()].sort((a, b) => a.id - b.id);
      const pick = (type) =>
        streams
          .filter((s) => (s.raw[STREAM.TYPE] ?? '').toLowerCase() === type)
          .map((s) => ({
            langCode: s.raw[STREAM.LANG_CODE] ?? null,
            langName: s.raw[STREAM.LANG_NAME] ?? null,
            codec: s.raw[STREAM.CODEC_LONG] ?? s.raw[STREAM.CODEC_ID] ?? null,
            channels: s.raw[STREAM.CHANNELS] ? Number(s.raw[STREAM.CHANNELS]) : null,
            layout: s.raw[STREAM.LAYOUT] ?? null,
            bitrate: s.raw[STREAM.BITRATE] ?? null,
          }));

      const video = streams.find(
        (s) => (s.raw[STREAM.TYPE] ?? '').toLowerCase() === 'video',
      );

      return {
        id: t.id,
        sourceTitleId: t.raw[INFO.SOURCE_TITLE_ID]
          ? Number(t.raw[INFO.SOURCE_TITLE_ID])
          : null,
        name: t.raw[INFO.NAME] ?? null, // most discs don't name their titles
        outputFileName: t.raw[INFO.OUTPUT_FILENAME] ?? null,
        durationText: t.raw[INFO.DURATION] ?? null,
        durationSeconds: hmsToSeconds(t.raw[INFO.DURATION]),
        sizeText: t.raw[INFO.SIZE_HUMAN] ?? null,
        sizeBytes: t.raw[INFO.SIZE_BYTES] ? Number(t.raw[INFO.SIZE_BYTES]) : null,
        chapterCount: t.raw[INFO.CHAPTER_COUNT]
          ? Number(t.raw[INFO.CHAPTER_COUNT])
          : null,
        video: video
          ? {
              codec:
                video.raw[STREAM.CODEC_LONG] ?? video.raw[STREAM.CODEC_ID] ?? null,
              resolution: video.raw[STREAM.RESOLUTION] ?? null,
              aspect: video.raw[STREAM.ASPECT] ?? null,
              fps: video.raw[STREAM.FPS] ? Number(video.raw[STREAM.FPS]) : null,
              bitrate: video.raw[STREAM.BITRATE] ?? null,
            }
          : null,
        audio: pick('audio'),
        subtitles: pick('subtitles'),
      };
    });

  let mainFeature = null;
  for (const t of titles) {
    if (
      !mainFeature ||
      (t.durationSeconds ?? 0) > (mainFeature.durationSeconds ?? 0)
    ) {
      mainFeature = t;
    }
  }
  const extras = titles.filter((t) => t !== mainFeature);

  return { disc, drives, messages, titleCount, titles, mainFeature, extras };
}

// "THE_SUPER_MARIO_GALAXY_MOVIE" -> "The Super Mario Galaxy Movie"
// "THE_MATRIX" -> "The Matrix". "THEWRONGMAN#8833" -> "Thewrongman"
// (can't split run-together words, but at least drop the disc-ID junk).
// Generic authoring-tool labels carry no real title — return null so the
// UI can fall back to "Untitled disc".
const JUNK_LABELS = new Set([
  'DVD', 'DVDVIDEO', 'DVD_VIDEO', 'VIDEO', 'VIDEO_TS', 'VIDEOTS', 'AUDIO_TS',
  'BLURAY', 'BLU_RAY', 'BD_ROM', 'BDROM', 'BDMV', 'BLURAY_DISC',
  'UNTITLED', 'UNKNOWN', 'NEW', 'NEW_VOLUME', 'NONAME', 'NO_NAME',
  'DISC', 'DISC1', 'DISC_1', 'MOVIE', 'FILM', 'LOGICAL_VOLUME_ID',
  'DEFAULT', 'MY_DISC', 'ROOT',
]);
function prettifyLabel(label) {
  const bare = String(label).trim().replace(/#\d+$/, '');
  const key = bare.toUpperCase().replace(/[\s.]+/g, '_');
  if (
    !bare ||
    JUNK_LABELS.has(key) ||
    /^\d+$/.test(bare) || // all digits
    bare.replace(/[^A-Za-z]/g, '').length < 2 // no real letters
  ) {
    return null;
  }
  return bare
    .replace(/[._]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

// "1:34:05" -> 5645
function hmsToSeconds(hms) {
  if (!hms) return null;
  const parts = hms.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

// --- running makemkvcon -------------------------------------------

/**
 * Runs `makemkvcon -r info disc:<index>` and returns the raw stdout.
 * Rejects with a tagged error if makemkvcon can't be found or run.
 */
function runInfo(discIndex, makemkvconPath) {
  return new Promise((resolve, reject) => {
    const exe = makemkvconPath || findMakemkvcon() || 'makemkvcon';
    let child;
    try {
      child = spawn(exe, ['-r', '--cache=1', 'info', `disc:${discIndex}`]);
    } catch (err) {
      // Some start failures (an Intel program on a Mac without Rosetta)
      // throw here instead of arriving as an 'error' event.
      const tagged = new Error(startMessage('makemkvcon', err));
      tagged.code = 'MAKEMKV_SPAWN_FAILED';
      reject(tagged);
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));

    child.on('error', (err) => {
      const tagged = new Error(
        err.code === 'ENOENT'
          ? 'makemkvcon not found — is MakeMKV installed?'
          : startMessage('makemkvcon', err),
      );
      tagged.cause = err;
      tagged.code = err.code === 'ENOENT' ? 'MAKEMKV_NOT_FOUND' : 'MAKEMKV_SPAWN_FAILED';
      reject(tagged);
    });

    child.on('close', (code, signal) => {
      if (code !== 0 && stdout.length === 0) {
        const err = new Error(exitMessage('makemkvcon', code, signal, stderr));
        err.code = 'MAKEMKV_FAILED';
        reject(err);
      } else {
        resolve(stdout);
      }
    });
  });
}

/**
 * Scan a disc and return parsed title data.
 *
 *   { available, disc, drives, titleCount, titles, mainFeature, extras, error? }
 *
 * `available` is false (with `error.code === 'MAKEMKV_NOT_FOUND'`) when
 * MakeMKV isn't installed — that's the app's cue to show the amber
 * "one-time setup needed" banner rather than treating it as a crash.
 */
async function scanDisc(discIndex = 0, opts = {}) {
  const makemkvconPath = opts.makemkvconPath ?? findMakemkvcon();

  if (!makemkvconPath && !opts.allowPathLookup) {
    return {
      available: false,
      error: { code: 'MAKEMKV_NOT_FOUND', message: 'MakeMKV is not installed.' },
    };
  }

  try {
    const raw = await runInfo(discIndex, makemkvconPath);
    const parsed = parseRobotOutput(raw);

    const openFailed = parsed.messages.some((m) =>
      /failed to open disc/i.test(m.text),
    );
    if (openFailed && parsed.titleCount === 0) {
      return {
        available: true,
        makemkvconPath,
        drives: parsed.drives,
        error: {
          code: 'NO_DISC',
          message: 'No readable disc in the drive.',
        },
      };
    }

    return { available: true, makemkvconPath, ...parsed };
  } catch (err) {
    if (err.code === 'MAKEMKV_NOT_FOUND') {
      return { available: false, error: { code: err.code, message: err.message } };
    }
    return {
      available: true,
      error: { code: err.code ?? 'MAKEMKV_FAILED', message: err.message },
    };
  }
}

// --- ripping ------------------------------------------------------
//
// `makemkvcon mkv disc:N <title> <destDir>` writes one .mkv per title.
// In robot mode it reports progress as it goes:
//
//   PRGC:code,id,"name"     what it's doing right now
//   PRGT:code,id,"name"     the overall operation
//   PRGV:current,total,max  progress values, scaled to `max` (65536)
//
// We surface `total/max` as the headline percentage, and the PRGC name as
// the human-readable "what's happening" line.

// Windows forbids \ / : * ? " < > | in filenames; also trim trailing dots.
function sanitizeFolderName(name) {
  return (
    (name || 'Disc')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.+$/, '')
      .slice(0, 80) || 'Disc'
  );
}

/**
 * Rip titles from a disc.
 *
 *   titleSpec      'all', or a MakeMKV title index as a number/string
 *   destDir        folder to write .mkv files into (created if missing)
 *   expectedFileName  the exact name MakeMKV will give this title's output
 *                  (from the scan's title.outputFileName), if known. When
 *                  given, success is "does this file exist" rather than
 *                  "what's new in the folder" — the latter silently reports
 *                  zero files when re-ripping into a folder that already
 *                  has a same-named file from an earlier attempt, since
 *                  MakeMKV just overwrites it and nothing looks "new".
 *   desiredFileName  rename the output to this once ripping finishes (the
 *                  name the user typed or was shown on the Rip screen for
 *                  this title) — already sanitized and made unique by the
 *                  caller. MakeMKV always names its own output after the
 *                  disc/title, so without this the file in Explorer would
 *                  never match what was typed before ripping.
 *   onProgress     ({ percent, currentPercent, task, message }) => void
 *
 * Resolves { files: [absolute paths], destDir }. The returned promise has
 * a `.cancel()` you can call to stop the rip.
 */
function ripTitles({
  discIndex = 0,
  titleSpec = 'all',
  destDir,
  makemkvconPath,
  expectedFileName,
  desiredFileName,
  onProgress,
}) {
  let child = null;
  let cancelled = false;

  const promise = new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });

    const before = new Set(
      fs.readdirSync(destDir).filter((f) => f.toLowerCase().endsWith('.mkv')),
    );

    const exe = makemkvconPath || findMakemkvcon() || 'makemkvcon';
    try {
      child = spawn(exe, [
        '-r',
        '--progress=-same', // send progress to stdout with the messages
        'mkv',
        `disc:${discIndex}`,
        String(titleSpec),
        destDir,
      ]);
    } catch (err) {
      const tagged = new Error(startMessage('makemkvcon', err));
      tagged.code = 'MAKEMKV_SPAWN_FAILED';
      reject(tagged);
      return;
    }

    let stderr = '';
    let buffer = '';
    let task = '';
    let lastMessage = '';
    // MakeMKV runs an analyze/decrypt pass (its own progress scale) before
    // it starts writing the MKV. The write is ~all the wall-clock time, so
    // we hold the bar as "preparing" until saving begins, then track the
    // save 0->100 (clamped monotonic — its `total` value spans every title
    // of a multi-title rip, but don't trust it to never blip backwards).
    let phase = 'prep';
    let maxPct = 0;

    const handleLine = (line) => {
      const colon = line.indexOf(':');
      if (colon === -1) return;
      const tag = line.slice(0, colon);
      const f = splitRobotFields(line.slice(colon + 1));

      if (tag === 'PRGC') {
        task = f[2] ?? '';
        if (/sav/i.test(task)) phase = 'saving';
      } else if (tag === 'PRGV') {
        const total = Number(f[1]) || 0;
        const max = Number(f[2]) || 65536;
        if (phase === 'saving') {
          maxPct = Math.max(maxPct, Math.min(100, Math.round((total / max) * 100)));
        }
        onProgress?.({ phase, percent: maxPct, task, message: lastMessage });
      } else if (tag === 'MSG') {
        lastMessage = f[3] ?? '';
        if (/saving .*to .*mkv/i.test(lastMessage)) phase = 'saving';
        onProgress?.({ phase, percent: maxPct, task, message: lastMessage });
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });
    child.stderr.on('data', (c) => (stderr += c.toString()));

    child.on('error', (err) => {
      const tagged = new Error(
        err.code === 'ENOENT'
          ? 'makemkvcon not found — is MakeMKV installed?'
          : startMessage('makemkvcon', err),
      );
      tagged.code = err.code === 'ENOENT' ? 'MAKEMKV_NOT_FOUND' : 'MAKEMKV_SPAWN_FAILED';
      reject(tagged);
    });

    child.on('close', (code, signal) => {
      if (cancelled) {
        const err = new Error('Rip cancelled.');
        err.code = 'CANCELLED';
        reject(err);
        return;
      }

      // Prefer checking for the exact file we know MakeMKV should have
      // written — robust against re-ripping into a folder that already
      // has one from a previous attempt (see the doc comment above).
      // Only fall back to "whatever's new" when we don't know the name.
      let files = expectedFileName
        ? (fs.existsSync(path.join(destDir, expectedFileName))
            ? [path.join(destDir, expectedFileName)]
            : [])
        : fs
            .readdirSync(destDir)
            .filter((f) => f.toLowerCase().endsWith('.mkv') && !before.has(f))
            .map((f) => path.join(destDir, f));

      if (code !== 0 && files.length === 0) {
        const err = new Error(`Ripping failed: ${exitMessage('makemkvcon', code, signal, stderr)}`);
        err.code = 'RIP_FAILED';
        reject(err);
        return;
      }

      // Rename to what was shown on the Rip screen. Best-effort — a file
      // still momentarily held by an AV scanner or similar shouldn't lose
      // the rip itself, just keep MakeMKV's original name in that case.
      if (files.length === 1 && desiredFileName) {
        const renamedPath = path.join(destDir, desiredFileName);
        if (files[0] !== renamedPath) {
          try {
            fs.renameSync(files[0], renamedPath);
            files = [renamedPath];
          } catch {
            /* keep the original name */
          }
        }
      }

      resolve({ files, destDir });
    });
  });

  promise.cancel = () => {
    cancelled = true;
    child?.kill();
  };
  return promise;
}

// Turns the names shown on the Rip screen into safe, collision-free .mkv
// filenames — sanitized the same way as a disc's folder name, and
// disambiguated with "(2)", "(3)"... on the rare chance two titles in one
// batch would otherwise land on the same name (e.g. two left un-renamed
// with an identical suggested name). A null/blank entry stays null —
// ripTitles just keeps MakeMKV's own name for that title.
function uniqueFileNames(names, count) {
  const seen = new Map();
  const out = [];
  for (let i = 0; i < count; i++) {
    const raw = names?.[i];
    if (!raw) {
      out.push(null);
      continue;
    }
    const base = sanitizeFolderName(raw);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push(`${n > 1 ? `${base} (${n})` : base}.mkv`);
  }
  return out;
}

/**
 * Rip a specific set of titles, one after another into the same folder.
 *
 * `makemkvcon` only rips one title (or "all") per run, so a chosen subset
 * means one run each. Slightly slower to start each (the drive re-seeks)
 * but it keeps junk titles off the disk entirely.
 *
 *   titleIds        array of MakeMKV title indexes (numbers)
 *   outputFileNames  parallel array — each title's expected output name
 *                    (from the scan), if known. See ripTitles' doc comment
 *                    for why this matters more than it might sound like.
 *   desiredNames    parallel array — the name shown for each title on the
 *                   Rip screen (typed or suggested), if any. Sanitized and
 *                   made unique here, then each title's file is renamed to
 *                   match once it's ripped — so what you typed pre-rip is
 *                   what shows up in Explorer, not MakeMKV's own naming.
 *   onProgress ({ ...ripTitles fields, titleIndex, titleTotal, overallPercent })
 *
 * Resolves { files: [...all paths], destDir }. `.cancel()` stops after the
 * current title.
 */
function ripManyTitles({
  discIndex = 0,
  titleIds,
  outputFileNames,
  desiredNames,
  destDir,
  makemkvconPath,
  onProgress,
}) {
  let cancelled = false;
  let current = null;

  const promise = (async () => {
    const ids = (titleIds ?? []).map(String);
    const desiredFileNames = uniqueFileNames(desiredNames, ids.length);
    const files = [];
    for (let i = 0; i < ids.length; i++) {
      if (cancelled) {
        const err = new Error('Rip cancelled.');
        err.code = 'CANCELLED';
        throw err;
      }
      current = ripTitles({
        discIndex,
        titleSpec: ids[i],
        destDir,
        makemkvconPath,
        expectedFileName: outputFileNames?.[i] || null,
        desiredFileName: desiredFileNames[i],
        onProgress: (p) =>
          onProgress?.({
            ...p,
            titleIndex: i,
            titleTotal: ids.length,
            overallPercent: Math.min(
              100,
              Math.round(((i + (p.percent || 0) / 100) / ids.length) * 100),
            ),
          }),
      });
      const { files: got } = await current;
      files.push(...got);
    }
    return { files, destDir };
  })();

  promise.cancel = () => {
    cancelled = true;
    current?.cancel?.();
  };
  return promise;
}

module.exports = {
  findMakemkvcon,
  scanDisc,
  runInfo,
  ripTitles,
  ripManyTitles,
  sanitizeFolderName,
  parseRobotOutput,
  splitRobotFields,
  hmsToSeconds,
  prettifyLabel,
};

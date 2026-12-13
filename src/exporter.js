// Export engine — cut each clip's range from its ORIGINAL source file and
// assemble the output(s). Runs in the main process.
//
// A "job" is one output file:
//   { name, clips: [{ srcPath, startSeconds, endSeconds }] }
// Merged mode  -> one job with every clip.
// Per-segment  -> one job per clip.
//
// Quality:
//   lossless -> -c copy. Fast, bit-exact, but each cut snaps to the
//               nearest keyframe (that's inherent to stream copy).
//   high/medium/small -> re-encode H.264/AAC, frame-accurate.
//
// For a merged job we cut each clip to a temp segment, then concat them
// with the concat demuxer. Re-encoded segments always share parameters so
// that concatenates cleanly; lossless segments only do when the clips come
// from sources with matching codecs (checked before we start).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { exitMessage, startMessage } = require('./exit-reason');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ffmpeg = require('./ffmpeg');
const { planTracks, aacBitrate } = require('./tracks');

const QUALITY = {
  lossless: { copy: true, label: 'Full Lossless' },
  high: { crf: 18, preset: 'slow', maxHeight: null, label: 'High' },
  medium: { crf: 22, preset: 'medium', maxHeight: null, label: 'Medium' },
  small: { crf: 27, preset: 'medium', maxHeight: 720, label: 'Small' },
};

const CONTAINER_EXT = { mkv: 'mkv', mp4: 'mp4', mov: 'mov' };

// Lossless keeps the original codecs, which only MKV can always hold.
function resolveContainer(format, quality) {
  if (quality === 'lossless') return 'mkv';
  return CONTAINER_EXT[format] ? format : 'mp4';
}

// Windows-safe file name.
function safeName(name) {
  return (
    String(name || 'Export')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.+$/, '')
      .slice(0, 120) || 'Export'
  );
}

// Windows and (by default) macOS treat "Film.MP4" and "film.mp4" as the
// same file.
function pathKey(p) {
  const abs = path.resolve(p);
  return process.platform === 'linux' ? abs : abs.toLowerCase();
}

// Decide every output's final file name before anything is written.
//
// `onClash` is what to do when a file with that name is already in the
// folder: 'replace' (the old one goes to the Recycle Bin / Trash once the
// new one has finished) or 'keep' (save the new one as "Name (2)").
// Two outputs of the SAME export never share a name either way.
//
// Each planned output says whether it `replaces` an existing file, whether
// that file `isSource` (one of the videos this export reads), and, when
// kept-both pushed it to a new name, `renamedFrom`.
function planOutputs(jobs, ext, destDir, onClash = 'replace') {
  const taken = new Set();
  return jobs.map((job) => {
    const base = safeName(job.name);
    const wanted = `${base}.${ext}`;
    let n = 1;
    let outPath;
    let bumpedForDisk = false;
    for (;;) {
      outPath = path.join(destDir, n === 1 ? wanted : `${base} (${n}).${ext}`);
      if (taken.has(pathKey(outPath))) {
        n++;
        continue;
      }
      if (onClash === 'keep' && fs.existsSync(outPath)) {
        bumpedForDisk = true;
        n++;
        continue;
      }
      break;
    }
    taken.add(pathKey(outPath));
    const replaces = fs.existsSync(outPath);
    const isSource =
      replaces && (job.clips ?? []).some((c) => c.srcPath && pathKey(c.srcPath) === pathKey(outPath));
    return { ...job, outPath, replaces, isSource, renamedFrom: bumpedForDisk ? wanted : null };
  });
}

// Asks ffprobe what tracks a video has. One look per file per export
// (and per screen check) is plenty; `cache` is a Map shared by the caller.
function probeCached(srcPath, cache) {
  if (!cache.has(srcPath)) cache.set(srcPath, ffmpeg.probeFile(srcPath));
  return cache.get(srcPath);
}

async function planJobTracks(job, container, quality, cache) {
  const probes = await Promise.all(job.clips.map((c) => probeCached(c.srcPath, cache)));
  return planTracks(probes, { container, copy: !!QUALITY[quality]?.copy });
}

// What an export with these settings would write — for the Export and
// Batch screens to warn about name clashes, and about any track that
// can't be kept, before anything starts. Nothing is written.
async function previewOutputs({ jobs, format, quality, destDir, onClash, probeCache = new Map() }) {
  const container = resolveContainer(format, quality);
  const ext = CONTAINER_EXT[container];
  const plans = planOutputs(jobs, ext, destDir, onClash);
  return Promise.all(
    plans.map(async (o) => {
      let tracks = null;
      try {
        tracks = await planJobTracks(o, container, quality, probeCache);
      } catch {
        /* unreadable source — the export itself will say so */
      }
      return {
        fileName: path.basename(o.outPath),
        replaces: o.replaces,
        isSource: o.isSource,
        renamedFrom: o.renamedFrom,
        tracks: tracks && {
          audio: tracks.audio.length,
          subtitles: tracks.subtitles.length,
          dropped: tracks.dropped,
        },
      };
    }),
  );
}

// The first "Name (n).ext" not already in the folder.
function freePath(outPath) {
  const ext = path.extname(outPath);
  const base = outPath.slice(0, -ext.length);
  for (let n = 2; ; n++) {
    const p = `${base} (${n})${ext}`;
    if (!fs.existsSync(p)) return p;
  }
}

// --- turning a failure into words --------------------------------

// The raw error is usually ffmpeg's own output, which means nothing to
// most people. Give the likely cause in a sentence; the raw text stays
// available under "Show details" (and in the log).
function describeError(err) {
  const text = `${err?.code ?? ''} ${err?.message ?? err}`;
  const mac = process.platform === 'darwin';
  let message;
  if (/ENOSPC|No space left/i.test(text)) {
    message = 'The drive is full — there wasn’t room to finish the file.';
  } else if (/EBUSY|being used by another process|resource busy/i.test(text)) {
    message = 'A file is open in another program. Close it and try again.';
  } else if (/EACCES|EPERM|Permission denied|Operation not permitted/i.test(text)) {
    message = mac
      ? 'The app wasn’t allowed to read or save a file there. Check System Settings → Privacy & Security → Files and Folders, or pick another folder.'
      : 'The app wasn’t allowed to read or save a file there. Pick another folder and try again.';
  } else if (/ENOENT|No such file or directory/i.test(text)) {
    message = 'A video this export needs is missing — it may have been moved, renamed, or its drive unplugged.';
  } else if (/Invalid data found|moov atom not found|Error while decoding|could not find codec/i.test(text)) {
    message = 'One of the videos couldn’t be read — it may be damaged or incomplete.';
  } else if (/FFMPEG_NOT_FOUND|FFMPEG_SPAWN_FAILED/.test(text)) {
    message = 'The app’s video converter couldn’t start.';
  } else {
    message = 'Something went wrong while converting.';
  }
  return { message, detail: String(err?.message ?? err) };
}

// --- one ffmpeg run, with progress --------------------------------

function runFfmpeg(args, { onSeconds, onChild } = {}) {
  return new Promise((resolve, reject) => {
    const exe = ffmpeg.ffmpegPath();
    if (!exe) {
      const e = new Error('Bundled ffmpeg is missing.');
      e.code = 'FFMPEG_NOT_FOUND';
      return reject(e);
    }
    let child;
    try {
      child = spawn(exe, ['-hide_banner', '-y', ...args, '-progress', 'pipe:1', '-nostats']);
    } catch (err) {
      // Some start failures (an Intel program on a Mac without Rosetta)
      // throw here instead of arriving as an 'error' event.
      const e = new Error(startMessage('ffmpeg', err));
      e.code = 'FFMPEG_SPAWN_FAILED';
      return reject(e);
    }
    onChild?.(child);

    let tail = '';
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        const [k, v] = line.split('=');
        if (k === 'out_time_ms') onSeconds?.(Number(v) / 1_000_000);
      }
    });
    child.stderr.on('data', (c) => {
      tail = (tail + c).slice(-4000);
    });
    child.on('error', (err) => {
      const e = new Error(startMessage('ffmpeg', err));
      e.code = err.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_SPAWN_FAILED';
      reject(e);
    });
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else {
        const e = new Error(exitMessage('ffmpeg', code, signal, tail));
        e.code = 'FFMPEG_FAILED';
        reject(e);
      }
    });
  });
}

// --- cutting one clip into a segment -----------------------------

// `tracks` comes from planTracks (src/tracks.js): which audio and subtitle
// tracks this output keeps. `keepChapters` keeps the source's own chapters
// (a whole-file conversion, where they still line up).
function cutArgs(
  { srcPath, startSeconds, endSeconds },
  quality,
  segPath,
  chapterMetaPath,
  { tracks, container, keepChapters = false } = {},
) {
  const dur = Math.max(0.05, endSeconds - startSeconds);
  const q = QUALITY[quality];
  const args = ['-ss', String(startSeconds), '-i', srcPath];

  // A second input just for chapter metadata — see buildFfmetadata below.
  // It has to go here, right after the source's own -i and BEFORE -t:
  // ffmpeg attaches an input option (-t included) to whichever -i comes
  // NEXT, not the one before it, so -t placed after this would silently
  // start limiting the metadata "input" instead of the real cut. Putting
  // -t after both inputs makes it an output option instead — same result
  // for a single output, and unambiguous either way.
  if (chapterMetaPath) args.push('-f', 'ffmetadata', '-i', chapterMetaPath);
  args.push('-t', String(dur));

  // Every track is named explicitly. Left to itself ffmpeg picks ONE video,
  // ONE audio and ONE subtitle track, quietly dropping the rest — which is
  // how extra languages and subtitles used to go missing. "V" (capital) is
  // real video, not cover art.
  const plan = tracks ?? { audio: [{ index: 0, channels: 2 }], subtitles: [], attachments: false };
  args.push('-map', q.copy ? '0:V?' : '0:V:0?');
  for (const a of plan.audio) args.push('-map', `0:a:${a.index}`);
  for (const sub of plan.subtitles) args.push('-map', `0:s:${sub.index}`);
  if (plan.attachments) args.push('-map', '0:t?');

  if (q.copy) {
    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
  } else {
    if (q.maxHeight) args.push('-vf', `scale=-2:'min(${q.maxHeight},ih)'`);
    args.push(
      '-c:v', 'libx264',
      '-crf', String(q.crf),
      '-preset', q.preset,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-ar', '48000',
    );
    // Each audio track keeps its own channel layout (5.1 stays 5.1), with
    // enough bitrate for it. -ac per track also makes merged pieces agree.
    plan.audio.forEach((a, i) => {
      args.push(`-ac:a:${i}`, String(a.channels), `-b:a:${i}`, aacBitrate(a.channels));
    });
    if (plan.subtitles.length) {
      // MKV holds any subtitle as-is; MP4/MOV need their own text format.
      args.push('-c:s', container === 'mkv' ? 'copy' : 'mov_text');
    }
    if (plan.attachments) args.push('-c:t', 'copy');
  }
  // Chapters are their own thing in ffmpeg, separate from -map_metadata
  // (which only covers file/stream tags) — -map_chapters is what actually
  // points the output's chapter table at the ffmetadata input instead of
  // whatever chapters the source already had. -map_metadata 0 keeps the
  // source's own tags flowing through as before.
  //
  // This is set EITHER way, not just when there are marks to write: left
  // unspecified, ffmpeg's default is to copy whatever of the source's own
  // chapters survive within the cut — which, re-based to a five-minute
  // clip pulled from a two-hour film, is a stray "Chapter 5" pointing at
  // nothing in particular. Worse than no chapters at all, so a clip with
  // nothing to say explicitly gets none. The exception is converting a
  // whole file, where the source's chapters still fit exactly.
  if (chapterMetaPath) args.push('-map_metadata', '0', '-map_chapters', '1');
  else if (keepChapters) args.push('-map_metadata', '0', '-map_chapters', '0');
  else args.push('-map_chapters', '-1');
  args.push(segPath);
  return { args, dur };
}

// --- chapters ------------------------------------------------
//
// Each clip in a job carries `chapterOffsets` — seconds into THAT clip
// (already computed in the renderer from the project's source chapters,
// see src/renderer/project.js chapterOffsetsForClip) where a chapter
// should start. Concatenated jobs need those offsets shifted by a running
// total across every earlier clip in the job.

function jobChapterMarks(job) {
  const marks = [];
  let offset = 0;
  for (const clip of job.clips) {
    for (const rel of clip.chapterOffsets ?? []) marks.push(offset + rel);
    offset += Math.max(0.05, clip.endSeconds - clip.startSeconds);
  }
  return marks;
}

// ffmpeg's ffmetadata chapter format needs a start AND end per chapter —
// end of one is the start of the next, and the last one runs to the end
// of the file.
function buildFfmetadata(marks, totalDurationSeconds) {
  const bounds = [0, ...marks, totalDurationSeconds];
  let text = ';FFMETADATA1\n';
  for (let i = 0; i < bounds.length - 1; i++) {
    text +=
      `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(bounds[i] * 1000)}\n` +
      `END=${Math.round(bounds[i + 1] * 1000)}\ntitle=Chapter ${i + 1}\n`;
  }
  return text;
}

// Writes the metadata file for a job's chapters, or returns null if the
// job has none (no point forcing a single spurious "Chapter 1" spanning
// the whole file).
async function writeChapterMeta(job, tmpDir) {
  const marks = jobChapterMarks(job);
  if (!marks.length) return null;
  const total = job.clips.reduce(
    (s, c) => s + Math.max(0.05, c.endSeconds - c.startSeconds),
    0,
  );
  const metaPath = path.join(tmpDir, `chapters-${crypto.randomUUID()}.txt`);
  await fsp.writeFile(metaPath, buildFfmetadata(marks, total), 'utf8');
  return metaPath;
}

// --- the export -------------------------------------------------

/**
 * @returns a promise resolving to { files: [absolute paths] }.
 *          The promise has `.cancel()`.
 */
// Every output is written under a temporary name in the destination folder
// first (`.Name.exporting-xxxx.ext`), and only becomes "Name.ext" once
// EVERY output has finished. So a failed or cancelled export leaves the
// folder exactly as it was, and an export can read a file and replace that
// same file ("convert this and save it back smaller") — ffmpeg never writes
// over a video it's still reading. A replaced file goes to the Recycle Bin
// / Trash via `trash`, never straight to deletion.
//
// Resolves { files, replaced, keptBoth }:
//   files     final paths written
//   replaced  paths whose old file went to the Recycle Bin / Trash
//   keptBoth  [{ wanted, savedAs, reason }] — saved under another name,
//             either because the user chose "Keep both" or because the old
//             file couldn't be moved aside (open in another program)
function runExport({
  jobs,
  format,
  quality,
  destDir,
  tmpRoot,
  onProgress,
  onClash = 'replace',
  trash,
}) {
  let currentChild = null;
  let cancelled = false;
  const cleanup = [];

  const promise = (async () => {
    if (!QUALITY[quality]) throw new Error(`Unknown quality "${quality}"`);

    // mkdir on an existing drive root ("D:\") throws EPERM on Windows.
    if (!fs.existsSync(destDir)) await fsp.mkdir(destDir, { recursive: true });
    const container = resolveContainer(format, quality);
    const ext = CONTAINER_EXT[container];
    const probeCache = new Map();
    const withPaths = planOutputs(jobs, ext, destDir, onClash).map((job) => {
      const tmpPath = path.join(
        destDir,
        `.${path.basename(job.outPath, `.${ext}`)}.exporting-${crypto.randomBytes(3).toString('hex')}.${ext}`,
      );
      // Gone on success too (renamed away), so this only bites on failure.
      cleanup.push(() => fsp.rm(tmpPath, { force: true }));
      return { ...job, tmpPath };
    });

    const totalSeconds = withPaths.reduce(
      (sum, j) => sum + j.clips.reduce((s, c) => s + (c.endSeconds - c.startSeconds), 0),
      0,
    );
    let doneSeconds = 0;
    const report = (segDone) =>
      onProgress?.({
        percent: totalSeconds
          ? Math.max(0, Math.min(99, Math.round(((doneSeconds + segDone) / totalSeconds) * 100)))
          : 0,
      });

    const tmpDir = path.join(tmpRoot, crypto.randomUUID());
    await fsp.mkdir(tmpDir, { recursive: true });
    cleanup.push(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    for (const [jobIndex, job] of withPaths.entries()) {
      if (cancelled) throw cancelError();
      try {
        await exportJob(job, jobIndex);
      } catch (err) {
        // Cancel stops ffmpeg mid-file, which ffmpeg reports as a failure.
        // It isn't one — say "cancelled", not "Export failed".
        if (cancelled) throw cancelError();
        if (err.code !== 'CANCELLED') err.fileName = path.basename(job.outPath);
        throw err;
      }
    }

    async function exportJob(job, jobIndex) {
      const chapterMetaPath = await writeChapterMeta(job, tmpDir);
      const tracks = await planJobTracks(job, container, quality, probeCache);
      const trackOpts = { tracks, container };

      // one clip -> cut straight to the output
      if (job.clips.length === 1) {
        const { args, dur } = cutArgs(job.clips[0], quality, job.tmpPath, chapterMetaPath, {
          ...trackOpts,
          keepChapters: !!job.keepSourceChapters,
        });
        await runFfmpeg(args, {
          onChild: (c) => (currentChild = c),
          onSeconds: (s) => report(Math.min(s, dur)),
        });
        doneSeconds += dur;
        return;
      }

      // multiple clips -> cut each to a segment, then concat. Chapters
      // apply once, to the final concatenated file, not the segments —
      // each segment's own chapter table would only confuse the concat.
      const segPaths = [];
      for (let i = 0; i < job.clips.length; i++) {
        if (cancelled) throw cancelError();
        const segPath = path.join(tmpDir, `seg-${jobIndex}-${i}.${ext}`);
        const { args, dur } = cutArgs(job.clips[i], quality, segPath, null, trackOpts);
        await runFfmpeg(args, {
          onChild: (c) => (currentChild = c),
          onSeconds: (s) => report(Math.min(s, dur)),
        });
        doneSeconds += dur;
        segPaths.push(segPath);
      }

      if (cancelled) throw cancelError();
      const listPath = path.join(tmpDir, `list-${jobIndex}.txt`);
      await fsp.writeFile(
        listPath,
        segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8',
      );
      // -map 0: every track the pieces carry. Without it, joining picks one
      // audio and one subtitle track and drops the rest.
      const concatArgs = ['-f', 'concat', '-safe', '0', '-i', listPath];
      if (chapterMetaPath) {
        concatArgs.push(
          '-f', 'ffmetadata', '-i', chapterMetaPath,
          '-map', '0', '-map_metadata', '0', '-map_chapters', '1',
        );
      } else {
        concatArgs.push('-map', '0');
        // The segments are never cut with chapters of their own (chapters
        // for a merged job apply once, here, to the whole thing) — but
        // make the "none" case explicit rather than relying on that.
        concatArgs.push('-map_chapters', '-1');
      }
      concatArgs.push('-c', 'copy', job.tmpPath);
      await runFfmpeg(concatArgs, { onChild: (c) => (currentChild = c) });
    }

    // Everything converted. Only now touch the real file names: move each
    // replaced file to the Recycle Bin / Trash, then give the new file its
    // name. Done for all outputs at the end, not per output, because a
    // later output may still have been reading a file an earlier one
    // replaces.
    if (cancelled) throw cancelError();
    const files = [];
    const replaced = [];
    const keptBoth = withPaths
      .filter((j) => j.renamedFrom)
      .map((j) => ({ wanted: j.renamedFrom, savedAs: path.basename(j.outPath), reason: 'kept both' }));
    try {
      for (const job of withPaths) {
        let finalPath = job.outPath;
        if (fs.existsSync(finalPath)) {
          try {
            // "Keep both" never replaces, even a file that turned up mid-export.
            if (onClash === 'keep') throw new Error('a file with that name appeared during the export');
            if (!trash) throw new Error('No Recycle Bin available.');
            await trash(finalPath);
            replaced.push(finalPath);
          } catch (err) {
            // Couldn't move the old one aside (usually: open in another
            // program). Don't lose the new one — keep both.
            finalPath = freePath(job.outPath);
            keptBoth.push({
              wanted: path.basename(job.outPath),
              savedAs: path.basename(finalPath),
              reason: `the old file couldn’t be moved to the ${process.platform === 'darwin' ? 'Trash' : 'Recycle Bin'} (${err.message})`,
            });
          }
        }
        await fsp.rename(job.tmpPath, finalPath);
        files.push(finalPath);
      }
    } catch (err) {
      // Past the point of "nothing changed" — some files may already be in
      // place. Say so rather than promising an untouched folder.
      err.folderChanged = files.length > 0 || replaced.length > 0;
      throw err;
    }

    onProgress?.({ percent: 100 });
    return { files, replaced, keptBoth };
  })();

  const settled = promise.finally(async () => {
    for (const fn of cleanup) {
      try {
        await fn();
      } catch {
        /* best effort */
      }
    }
  });

  settled.cancel = () => {
    cancelled = true;
    currentChild?.kill();
  };
  return settled;
}

function cancelError() {
  const e = new Error('Export cancelled.');
  e.code = 'CANCELLED';
  return e;
}

// --- estimates (rough, for the UI) -----------------------------

// Bytes per second of output, very approximately, by tier. 1080p-ish
// baseline; scaled down for lower resolutions.
const REENCODE_BPS = { high: 1_100_000, medium: 550_000, small: 190_000 };

function estimateBytes({ clips, sources, quality }) {
  const bySource = new Map(sources.map((s) => [s.id, s]));
  if (quality === 'lossless') {
    // proportion of each source's size, by kept duration
    return clips.reduce((sum, c) => {
      const s = bySource.get(c.sourceId);
      if (!s?.sizeBytes || !s?.durationSeconds) return sum;
      const frac = (c.endSeconds - c.startSeconds) / s.durationSeconds;
      return sum + s.sizeBytes * frac;
    }, 0);
  }
  const bps = REENCODE_BPS[quality] ?? REENCODE_BPS.medium;
  const totalSec = clips.reduce((s, c) => s + (c.endSeconds - c.startSeconds), 0);
  return bps * totalSec;
}

module.exports = {
  runExport,
  previewOutputs,
  describeError,
  estimateBytes,
  QUALITY,
  resolveContainer,
  // for tests
  planOutputs,
};

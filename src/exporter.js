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

// Disambiguate identical names within one export.
function uniqueNames(jobs, ext, destDir) {
  const seen = new Map();
  return jobs.map((job) => {
    let base = safeName(job.name);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    if (n > 1) base = `${base} (${n})`;
    return { ...job, outPath: path.join(destDir, `${base}.${ext}`) };
  });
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

function cutArgs({ srcPath, startSeconds, endSeconds }, quality, segPath, chapterMetaPath) {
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
  //
  // Adding this second input also changes ffmpeg's default stream
  // selection (from "everything in the one input" to "one stream per
  // type, best input"), so an explicit -map is needed to keep every
  // audio/subtitle track once there's a second input in the picture.
  if (chapterMetaPath) args.push('-f', 'ffmetadata', '-i', chapterMetaPath);
  args.push('-t', String(dur));

  if (q.copy) {
    if (chapterMetaPath) args.push('-map', '0');
    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
  } else {
    args.push('-map', '0:v:0', '-map', '0:a:0?');
    if (q.maxHeight) args.push('-vf', `scale=-2:'min(${q.maxHeight},ih)'`);
    args.push(
      '-c:v', 'libx264',
      '-crf', String(q.crf),
      '-preset', q.preset,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
    );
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
  // nothing to say explicitly gets none.
  if (chapterMetaPath) args.push('-map_metadata', '0', '-map_chapters', '1');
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
function runExport({ jobs, format, quality, destDir, tmpRoot, onProgress }) {
  let currentChild = null;
  let cancelled = false;
  const cleanup = [];

  const promise = (async () => {
    if (!QUALITY[quality]) throw new Error(`Unknown quality "${quality}"`);

    // mkdir on an existing drive root ("D:\") throws EPERM on Windows.
    if (!fs.existsSync(destDir)) await fsp.mkdir(destDir, { recursive: true });
    const ext = CONTAINER_EXT[resolveContainer(format, quality)];
    const withPaths = uniqueNames(jobs, ext, destDir);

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

    const files = [];

    for (const job of withPaths) {
      if (cancelled) throw cancelError();
      const chapterMetaPath = await writeChapterMeta(job, tmpDir);

      // one clip -> cut straight to the output
      if (job.clips.length === 1) {
        const { args, dur } = cutArgs(job.clips[0], quality, job.outPath, chapterMetaPath);
        await runFfmpeg(args, {
          onChild: (c) => (currentChild = c),
          onSeconds: (s) => report(Math.min(s, dur)),
        });
        doneSeconds += dur;
        files.push(job.outPath);
        continue;
      }

      // multiple clips -> cut each to a segment, then concat. Chapters
      // apply once, to the final concatenated file, not the segments —
      // each segment's own chapter table would only confuse the concat.
      const segPaths = [];
      for (let i = 0; i < job.clips.length; i++) {
        if (cancelled) throw cancelError();
        const segPath = path.join(tmpDir, `seg-${files.length}-${i}.${ext}`);
        const { args, dur } = cutArgs(job.clips[i], quality, segPath);
        await runFfmpeg(args, {
          onChild: (c) => (currentChild = c),
          onSeconds: (s) => report(Math.min(s, dur)),
        });
        doneSeconds += dur;
        segPaths.push(segPath);
      }

      if (cancelled) throw cancelError();
      const listPath = path.join(tmpDir, `list-${files.length}.txt`);
      await fsp.writeFile(
        listPath,
        segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8',
      );
      const concatArgs = ['-f', 'concat', '-safe', '0', '-i', listPath];
      if (chapterMetaPath) {
        concatArgs.push(
          '-f', 'ffmetadata', '-i', chapterMetaPath,
          '-map', '0', '-map_metadata', '0', '-map_chapters', '1',
        );
      } else {
        // The segments are never cut with chapters of their own (chapters
        // for a merged job apply once, here, to the whole thing) — but
        // make the "none" case explicit rather than relying on that.
        concatArgs.push('-map_chapters', '-1');
      }
      concatArgs.push('-c', 'copy', job.outPath);
      await runFfmpeg(concatArgs, { onChild: (c) => (currentChild = c) });
      files.push(job.outPath);
    }

    onProgress?.({ percent: 100 });
    return { files };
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

module.exports = { runExport, estimateBytes, QUALITY, resolveContainer };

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
    const child = spawn(exe, ['-hide_banner', '-y', ...args, '-progress', 'pipe:1', '-nostats']);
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
      err.code = err.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_SPAWN_FAILED';
      reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else {
        const e = new Error(`ffmpeg exited ${code}\n${tail}`);
        e.code = 'FFMPEG_FAILED';
        reject(e);
      }
    });
  });
}

// --- cutting one clip into a segment -----------------------------

function cutArgs({ srcPath, startSeconds, endSeconds }, quality, segPath) {
  const dur = Math.max(0.05, endSeconds - startSeconds);
  const q = QUALITY[quality];
  const args = ['-ss', String(startSeconds), '-i', srcPath, '-t', String(dur)];

  if (q.copy) {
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
  args.push(segPath);
  return { args, dur };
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

      // one clip -> cut straight to the output
      if (job.clips.length === 1) {
        const { args, dur } = cutArgs(job.clips[0], quality, job.outPath);
        await runFfmpeg(args, {
          onChild: (c) => (currentChild = c),
          onSeconds: (s) => report(Math.min(s, dur)),
        });
        doneSeconds += dur;
        files.push(job.outPath);
        continue;
      }

      // multiple clips -> cut each to a segment, then concat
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
      await runFfmpeg(
        ['-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', job.outPath],
        { onChild: (c) => (currentChild = c) },
      );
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

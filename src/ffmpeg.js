// ffmpeg / ffprobe integration — the one place that knows how to find the
// bundled binaries, inspect a video file, and build the preview proxy the
// Trim screen plays.
//
// WHY A PROXY
// ----------
// Ripped discs are MPEG-2 (DVD) or HEVC (4K Blu-ray) video with AC3 / DTS
// / TrueHD audio. Electron's <video> element is Chromium's, which plays
// none of those. So right after a rip we transcode a small, seekable
// H.264 + AAC MP4 that Chromium plays perfectly. Scrubbing and cut points
// are chosen against the proxy; the real cut later runs losslessly on the
// untouched original. Same approach LosslessCut uses.
//
// The binaries come from ffmpeg-static / ffprobe-static (LGPL/GPL ffmpeg,
// which the app licence permits bundling -- unlike MakeMKV).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { exitMessage, startMessage } = require('./exit-reason');

// --- locating the binaries ---------------------------------------
//
// In development these resolve straight out of node_modules. In a packaged
// app the binaries get unpacked next to the asar archive, so we also patch
// the path for that case (electron-builder "asarUnpack").

function resolveBinary(mod, subPathGetter) {
  let p;
  try {
    p = subPathGetter(require(mod));
  } catch {
    return null;
  }
  if (!p) return null;
  // node_modules/... inside app.asar -> node_modules/... in app.asar.unpacked
  const unpacked = p.replace('app.asar', 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) return unpacked;
  if (fs.existsSync(p)) return p;
  return null;
}

const ffmpegPath = () =>
  process.env.FFMPEG_PATH || resolveBinary('ffmpeg-static', (m) => m);
const ffprobePath = () =>
  process.env.FFPROBE_PATH || resolveBinary('ffprobe-static', (m) => m.path);

// --- probing a file ---------------------------------------------

/**
 * Inspect a video file. Returns:
 *   { durationSeconds, sizeBytes, container,
 *     video: { codec, width, height, fps } | null,
 *     audio: [{ codec, channels, langCode }],
 *     subtitles: [{ codec, langCode }],
 *     playableInChromium }   // can <video> play it directly?
 */
function probeFile(filePath) {
  return new Promise((resolve, reject) => {
    const exe = ffprobePath();
    if (!exe) {
      reject(
        taggedError('ffprobe not found (bundled binary missing).', 'FFPROBE_NOT_FOUND'),
      );
      return;
    }

    let child;
    try {
      child = spawn(exe, [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-show_chapters',
        filePath,
      ]);
    } catch (err) {
      // Some start failures (an Intel program on a Mac without Rosetta)
      // throw here instead of arriving as an 'error' event.
      reject(taggedError(startMessage('ffprobe', err), 'FFPROBE_SPAWN_FAILED'));
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (err) =>
      reject(taggedError(startMessage('ffprobe', err), 'FFPROBE_SPAWN_FAILED')),
    );
    child.on('close', (code, signal) => {
      if (code !== 0) {
        reject(taggedError(exitMessage('ffprobe', code, signal, stderr), 'FFPROBE_FAILED'));
        return;
      }
      try {
        resolve(shapeProbe(JSON.parse(stdout)));
      } catch (err) {
        reject(
          taggedError(`Could not parse ffprobe output: ${err.message}`, 'FFPROBE_PARSE'),
        );
      }
    });
  });
}

// Chromium (and so Electron <video>) reliably plays H.264 video with
// AAC/MP3 audio in an MP4/MKV container, plus VP8/VP9/AV1 + Opus/Vorbis in
// WebM. Anything else needs the proxy.
const CHROMIUM_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'theora']);
const CHROMIUM_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);

function shapeProbe(raw) {
  const streams = raw.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const audio = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => ({
      codec: s.codec_name,
      channels: s.channels ?? null,
      langCode: s.tags?.language ?? null,
    }));
  const subtitles = streams
    .filter((s) => s.codec_type === 'subtitle')
    .map((s) => ({ codec: s.codec_name, langCode: s.tags?.language ?? null }));

  const video = v
    ? {
        codec: v.codec_name,
        width: v.width ?? null,
        height: v.height ?? null,
        fps: parseFps(v.r_frame_rate),
      }
    : null;

  const playableInChromium =
    !!video &&
    CHROMIUM_VIDEO.has(video.codec) &&
    (audio.length === 0 || audio.some((a) => CHROMIUM_AUDIO.has(a.codec)));

  // Real chapter marks baked into the file (MakeMKV writes these from the
  // disc's own PGC/playlist chapter breaks). Only the "add real chapter
  // support" feature reads this — everything else ignores it.
  const chapters = (raw.chapters ?? [])
    .map((c) => ({
      startSeconds: c.start_time != null ? Number(c.start_time) : null,
      title: c.tags?.title ?? null,
    }))
    .filter((c) => Number.isFinite(c.startSeconds))
    .sort((a, b) => a.startSeconds - b.startSeconds);

  return {
    durationSeconds: raw.format?.duration ? Number(raw.format.duration) : null,
    sizeBytes: raw.format?.size ? Number(raw.format.size) : null,
    container: raw.format?.format_name ?? null,
    video,
    audio,
    subtitles,
    chapters,
    playableInChromium,
  };
}

// "25/1" -> 25 ; "30000/1001" -> 29.97
function parseFps(ratio) {
  if (!ratio || ratio === '0/0') return null;
  const [n, d] = ratio.split('/').map(Number);
  if (!d) return null;
  return Math.round((n / d) * 1000) / 1000;
}

// --- building the proxy ---------------------------------------

/**
 * Transcode `srcPath` to a small, seekable H.264/AAC MP4 at `destPath`.
 *
 *   height       vertical resolution of the proxy (default 360)
 *   onProgress   ({ percent, seconds }) => void   (percent may be null
 *                until we know the duration)
 *
 * Returns a promise resolving to { path, sizeBytes }. The promise has a
 * `.cancel()` that stops ffmpeg and deletes the partial file.
 */
function makeProxy({ srcPath, destPath, height = 360, durationSeconds, onProgress }) {
  let child = null;
  let cancelled = false;

  const promise = new Promise((resolve, reject) => {
    const exe = ffmpegPath();
    if (!exe) {
      reject(taggedError('ffmpeg not found (bundled binary missing).', 'FFMPEG_NOT_FOUND'));
      return;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    try {
      child = spawn(exe, [
        '-y',
        '-i',
        srcPath,
        '-map',
        '0:v:0', // first video stream
        '-map',
        '0:a:0?', // first audio stream if present
        '-vf',
        `scale=-2:${height}`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '26',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1', // machine-readable progress on stdout
        '-nostats',
        destPath,
      ]);
    } catch (err) {
      reject(taggedError(startMessage('ffmpeg', err), 'FFMPEG_SPAWN_FAILED'));
      return;
    }

    let stderrTail = '';

    child.stdout.on('data', (chunk) => {
      // -progress emits "key=value" lines; out_time_ms is what we want.
      for (const line of chunk.toString().split(/\r?\n/)) {
        const [key, value] = line.split('=');
        if (key === 'out_time_ms') {
          const seconds = Number(value) / 1_000_000;
          onProgress?.({
            seconds,
            percent: durationSeconds
              ? Math.min(100, Math.round((seconds / durationSeconds) * 100))
              : null,
          });
        }
      }
    });
    child.stderr.on('data', (c) => {
      stderrTail = (stderrTail + c).slice(-2000);
    });

    child.on('error', (err) =>
      reject(taggedError(startMessage('ffmpeg', err), 'FFMPEG_SPAWN_FAILED')),
    );
    child.on('close', (code, signal) => {
      if (cancelled) {
        safeUnlink(destPath);
        reject(taggedError('Proxy generation cancelled.', 'CANCELLED'));
        return;
      }
      if (code !== 0 || !fs.existsSync(destPath)) {
        safeUnlink(destPath);
        reject(taggedError(exitMessage('ffmpeg', code, signal, stderrTail), 'FFMPEG_FAILED'));
        return;
      }
      resolve({ path: destPath, sizeBytes: fs.statSync(destPath).size });
    });
  });

  promise.cancel = () => {
    cancelled = true;
    child?.kill();
  };
  return promise;
}

// --- helpers -------------------------------------------------

function taggedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function safeUnlink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    /* already gone */
  }
}

module.exports = {
  ffmpegPath,
  ffprobePath,
  probeFile,
  makeProxy,
};

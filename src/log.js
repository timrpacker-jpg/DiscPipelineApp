// A plain-text log file you can find, open and photograph when something
// goes wrong — especially on the Mac, where there's no other way to see
// what the app was doing.
//
//   Mac:      ~/Library/Logs/Disc Pipeline/main.log
//   Windows:  %APPDATA%\Disc Pipeline\logs\main.log
//
// "Show log" in the top-right corner of the app opens it. It holds a line
// for each launch (version, platform, which MakeMKV / ffmpeg / ffprobe were
// found and whether they run) plus every failure the app hits. When it grows
// past 1 MB it's moved aside to main.old.log and a fresh one starts.

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const MAX_BYTES = 1024 * 1024;
let file = null;

function logFile() {
  if (file) return file;
  const dir = app.getPath('logs');
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'main.log');
  try {
    if (fs.statSync(file).size > MAX_BYTES) {
      fs.renameSync(file, path.join(dir, 'main.old.log'));
    }
  } catch {
    /* no log yet */
  }
  return file;
}

function describe(detail) {
  if (detail === undefined) return '';
  if (detail instanceof Error) {
    return ` ${detail.code ? `[${detail.code}] ` : ''}${detail.message}`;
  }
  if (typeof detail === 'string') return ` ${detail}`;
  try {
    return ` ${JSON.stringify(detail)}`;
  } catch {
    return ` ${String(detail)}`;
  }
}

function write(level, message, detail) {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${describe(detail)}`;
  // Never let logging itself break the app (disk full, folder not writable).
  try {
    fs.appendFileSync(logFile(), `${line}\n`);
  } catch {
    /* nowhere to write — the console line below still helps when run from source */
  }
  (level === 'error' ? console.error : console.log)(line);
}

module.exports = {
  info: (message, detail) => write('info', message, detail),
  warn: (message, detail) => write('warn', message, detail),
  error: (message, detail) => write('error', message, detail),
  path: logFile,
};

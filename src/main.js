// Electron main process — the "backstage" Node.js program.
//
// Responsibilities:
//   - create the app window and load the renderer (the visible UI)
//   - serve preview proxies to the page over a locked-down media:// scheme
//   - handle requests the UI sends across the preload bridge:
//       settings, disk space, scanning a disc, ripping it, probing a file,
//       building the preview proxy
//
// The renderer is sandboxed and can't run subprocesses or touch the
// filesystem directly — it has to ask us, here, via ipcMain handlers.

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, screen, powerSaveBlocker } =
  require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');

const makemkv = require('./makemkv');
const ffmpeg = require('./ffmpeg');
const exporter = require('./exporter');
const settings = require('./settings');
const { registerUpdater } = require('./updater');

const MAKEMKV_DOWNLOAD_URL = 'https://www.makemkv.com/download/';

// A rip or export can run for an hour with nobody at the keyboard, and Windows
// will happily put the PC to sleep mid-job. Hold the system awake (the screen
// may still turn off) for exactly as long as one is running; call the returned
// function when it ends, however it ends.
function keepAwake() {
  const id = powerSaveBlocker.start('prevent-app-suspension');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
  };
}

let mainWindow = null;
let activeRip = null; // in-flight ripTitles() promise
const activeProxies = new Map(); // sourceId -> in-flight makeProxy() promise

// Original files the renderer is allowed to stream directly (already in a
// Chromium-playable format, so no proxy needed). id -> absolute path.
// Nothing is streamable unless it was explicitly registered here.
const mediaFiles = new Map();

const proxyDir = () => path.join(app.getPath('userData'), 'proxies');
const exportTmpRoot = () => path.join(app.getPath('userData'), 'export-tmp');

// Preview proxies and export scratch files are disposable — this is a
// quick, no-save app. Wipe them on the way out (best effort; a file still
// open by the OS just stays until next launch).
function wipeScratch() {
  for (const dir of [proxyDir(), exportTmpRoot()]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* held open — leave it */
    }
  }
}

// The renderer plays video via:
//   media://proxy/<file>   a generated preview proxy (proxyDir only)
//   media://file/<id>      an original file previously registered as safe
// Both are locked down: proxy names can't contain path separators, and
// file ids must be in the mediaFiles allowlist.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true },
  },
]);

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

function registerMediaProtocol() {
  protocol.handle('media', async (request) => {
    const url = new URL(request.url);
    let filePath = null;

    if (url.hostname === 'proxy') {
      const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      if (name && !/[\\/]|\.\./.test(name)) {
        filePath = path.join(proxyDir(), name);
      }
    } else if (url.hostname === 'file') {
      const id = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      filePath = mediaFiles.get(id) ?? null;
    }

    if (!filePath || !fs.existsSync(filePath)) {
      return new Response('not found', { status: 404 });
    }

    // Serve byte ranges ourselves. Without this the <video> element can
    // load the file but can't SEEK — v.seekable stays [0,0].
    const stat = await fsp.stat(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const rangeHeader = request.headers.get('range');

    const toWeb = (stream) => Readable.toWeb(stream);

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
      let start = match && match[1] ? parseInt(match[1], 10) : 0;
      let end = match && match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
      }
      end = Math.min(end, stat.size - 1);
      return new Response(toWeb(fs.createReadStream(filePath, { start, end })), {
        status: 206,
        headers: {
          'Content-Type': type,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }

    return new Response(toWeb(fs.createReadStream(filePath)), {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(stat.size),
        'Accept-Ranges': 'bytes',
      },
    });
  });
}

const DEFAULT_WINDOW = { width: 1200, height: 820 };

// Is a saved window rectangle still usable — i.e. does a meaningful chunk
// of it land on a display that's currently connected? (Guards against a
// monitor being unplugged since last run.)
function boundsAreOnScreen(b) {
  if (!b || typeof b.x !== 'number') return false;
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    const overlapX = Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x);
    const overlapY = Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y);
    return overlapX > 120 && overlapY > 80; // enough to grab the title bar
  });
}

function createWindow() {
  const saved = settings.load().windowBounds;
  const useSaved = boundsAreOnScreen(saved);

  mainWindow = new BrowserWindow({
    ...DEFAULT_WINDOW,
    ...(useSaved ? saved : {}),
    minWidth: 940,
    minHeight: 640,
    backgroundColor: '#f5f5f7',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Remember where the user leaves it. Debounced on move/resize so a crash
  // doesn't lose the position, and again on close.
  let saveTimer = null;
  const rememberBounds = () => {
    if (!mainWindow || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      settings.saveSync({ windowBounds: mainWindow.getBounds() });
    }, 400);
  };
  mainWindow.on('move', rememberBounds);
  mainWindow.on('resize', rememberBounds);
  mainWindow.on('close', () => {
    if (mainWindow && !mainWindow.isMinimized() && !mainWindow.isMaximized()) {
      settings.saveSync({ windowBounds: mainWindow.getBounds() });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- disc ---------------------------------------------------------

ipcMain.handle('disc:scan', async (_event, discIndex = 0) =>
  makemkv.scanDisc(discIndex),
);
ipcMain.handle('makemkv:locate', async () => ({ path: makemkv.findMakemkvcon() }));

// A fast, OS-level "is there a disc in the drive" check — no MakeMKV, no
// reading the disc itself. The app never touches the drive on its own;
// this is what lets it show "a disc is here, want to access it?" instead
// of launching straight into a multi-minute MakeMKV read.
function runFor(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve({ err, stdout: stdout ?? '' }));
  });
}

// The last optical drive a presence check found ("F:"). Looking a drive up
// can take several seconds on a USB drive, so eject from a screen that
// doesn't know the drive (Trim, Export) uses this instead of asking again.
let lastDiscDevice = null;

async function checkDiscPresence() {
  const result = await checkDiscPresenceUncached();
  if (result.device) lastDiscDevice = result.device;
  return result;
}

async function checkDiscPresenceUncached() {
  if (process.platform === 'win32') {
    // Not Win32_CDROMDrive: that WMI query talks to the drive hardware, and
    // on a USB drive that's busy — spinning up a freshly inserted disc, or
    // being read by MakeMKV — it takes 20+ seconds or never answers. .NET's
    // DriveInfo asks the volume Windows has already mounted instead: a few
    // hundred milliseconds even while MakeMKV is reading the same drive.
    const { err, stdout } = await runFor('powershell', [
      '-NoProfile',
      '-Command',
      "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'CDRom' } | " +
        'ForEach-Object { $ready = $false; $label = $null; ' +
        'try { $ready = $_.IsReady; if ($ready) { $label = $_.VolumeLabel } } catch {} ; ' +
        "[pscustomobject]@{ Drive = $_.Name.TrimEnd('\\'); MediaLoaded = $ready; VolumeName = $label } } | " +
        'ConvertTo-Json -Compress',
    ]);
    // A failed or timed-out check is "couldn't tell", NOT "no disc" — the
    // screen keeps showing whatever it already was instead of flipping to
    // "no disc" because the drive was busy for a moment.
    if (err) return { hasDisc: false, device: null, volumeLabel: null, unknown: true };
    let rows = [];
    try {
      const parsed = JSON.parse(stdout || '[]');
      rows = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      /* no optical drives at all -> empty JSON or blank output */
    }
    const loaded = rows.find((r) => r?.MediaLoaded);
    return {
      hasDisc: !!loaded,
      device: loaded?.Drive ?? rows[0]?.Drive ?? null,
      volumeLabel: loaded?.VolumeName || null,
    };
  }

  if (process.platform === 'darwin') {
    const { err, stdout } = await runFor('drutil', ['status']);
    if (err) return { hasDisc: false, device: null, volumeLabel: null };
    const hasDisc = /Type:\s*\S/.test(stdout) && !/no media/i.test(stdout);
    const name = /Name:\s*(.+)/.exec(stdout)?.[1]?.trim() || null;
    return { hasDisc, device: null, volumeLabel: name };
  }

  // Not a target platform — don't block the flow on a check we can't do
  // reliably; let the user hit Access Disc and find out.
  return { hasDisc: true, device: null, volumeLabel: null };
}

ipcMain.handle('disc:presence', async () => {
  const presence = await checkDiscPresence();
  return {
    ...presence,
    discName: presence.volumeLabel ? makemkv.prettifyLabel(presence.volumeLabel) : null,
  };
});

// Eject the optical drive. `device` is the OS device path from a scan
// ("F:" on Windows) — callers that don't know it (the Trim and Export
// screens) pass nothing and we look the drive up ourselves. Harmless and
// instant, so no confirmation — except mid-rip, where pulling the disc
// would wreck the file being written.
ipcMain.handle('disc:eject', async (_event, device) => {
  if (activeRip) {
    return { ok: false, busy: true, error: 'A rip is in progress.' };
  }
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 15000 }, (err) =>
        resolve({ ok: !err, error: err?.message ?? null }),
      );
    });

  if (process.platform === 'win32') {
    const letters = (d) => String(d || '').replace(/[^A-Za-z]/g, '');
    let drive = letters(device) || letters(lastDiscDevice);
    if (!drive) drive = letters((await checkDiscPresence()).device);
    if (!drive) return { ok: false, error: 'No drive to eject.' };
    return run('powershell', [
      '-NoProfile',
      '-Command',
      `(New-Object -comObject Shell.Application).Namespace(17).ParseName('${drive}:').InvokeVerb('Eject')`,
    ]);
  }
  if (process.platform === 'darwin') {
    return run('drutil', ['tray', 'eject']);
  }
  return run('eject', device ? [device] : []);
});
ipcMain.handle('makemkv:openDownloadPage', async () => {
  await shell.openExternal(MAKEMKV_DOWNLOAD_URL);
});

// --- settings + disk space --------------------------------------

ipcMain.handle('settings:get', async () => settings.load());

ipcMain.handle('settings:workingDirStatus', async () => {
  const { workingDir } = settings.load();
  return { workingDir, freeBytes: await settings.freeSpaceFor(workingDir) };
});

ipcMain.handle('settings:checkSpace', async (_event, neededBytes) => {
  const { workingDir } = settings.load();
  return { workingDir, ...(await settings.checkSpace(workingDir, neededBytes)) };
});

ipcMain.handle('settings:chooseWorkingDir', async () => {
  const current = settings.load().workingDir;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where ripped discs are stored',
    defaultPath: current,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };

  const workingDir = result.filePaths[0];
  await settings.save({ workingDir });
  return {
    canceled: false,
    workingDir,
    freeBytes: await settings.freeSpaceFor(workingDir),
  };
});

ipcMain.handle('settings:revealWorkingDir', async () => {
  const { workingDir } = settings.load();
  await fsp.mkdir(workingDir, { recursive: true });
  await shell.openPath(workingDir);
});

// --- ripping ---------------------------------------------------

ipcMain.handle(
  'rip:start',
  async (event, { discIndex = 0, discName, titleSpec, titleIds, outputFileNames, desiredNames }) => {
    if (activeRip) {
      return { ok: false, error: { code: 'BUSY', message: 'Already ripping.' } };
    }

    const { workingDir } = settings.load();
    const destDir = path.join(workingDir, makemkv.sanitizeFolderName(discName));
    const send = (channel, payload) => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
    };

    const releaseAwake = keepAwake();
    try {
      activeRip =
        Array.isArray(titleIds) && titleIds.length
          ? makemkv.ripManyTitles({
              discIndex,
              titleIds,
              outputFileNames,
              desiredNames,
              destDir,
              onProgress: (p) => send('rip:progress', p),
            })
          : makemkv.ripTitles({
              discIndex,
              titleSpec,
              destDir,
              onProgress: (p) => send('rip:progress', p),
            });
      const { files } = await activeRip;
      send('rip:done', { files, destDir });
      return { ok: true, files, destDir };
    } catch (err) {
      const payload = { code: err.code ?? 'RIP_FAILED', message: err.message };
      send('rip:error', payload);
      return { ok: false, error: payload };
    } finally {
      activeRip = null;
      releaseAwake();
    }
  },
);

ipcMain.handle('rip:cancel', async () => {
  activeRip?.cancel?.();
  return { ok: true };
});

// Jump straight to a specific rip's output folder — not the whole working
// directory (which may hold other discs too), just the one just ripped.
ipcMain.handle('rip:revealDestDir', async (_event, destDir) => {
  if (destDir) await shell.openPath(destDir);
});

// --- probing + preview proxy --------------------------------

ipcMain.handle('probe:file', async (_event, filePath) => {
  try {
    return { ok: true, ...(await ffmpeg.probeFile(filePath)) };
  } catch (err) {
    return { ok: false, error: { code: err.code ?? 'PROBE_FAILED', message: err.message } };
  }
});

// A native multi-select picker for existing video files (Rip screen's
// "Add Video Files" and the Trim sidebar both use this). An OS affordance,
// not an in-app modal.
const VIDEO_EXTENSIONS = ['mkv', 'mp4', 'mov', 'm4v', 'avi', 'wmv', 'ts', 'm2ts', 'webm', 'mpg', 'mpeg'];
ipcMain.handle('files:pickVideos', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose video files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Video files', extensions: VIDEO_EXTENSIONS },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (result.canceled) return { canceled: true };
  return { canceled: false, filePaths: result.filePaths };
});

// Best-effort delete of a batch of files — used by Export's optional
// "delete ripped files after export" cleanup. Never throws on an
// individual failure (a file still open elsewhere, permissions, already
// gone) — reports which ones didn't go so the caller can say so, but one
// stuck file shouldn't stop the rest from being cleaned up.
ipcMain.handle('files:deleteMany', async (_event, filePaths) => {
  const failed = [];
  for (const p of filePaths ?? []) {
    try {
      await fsp.rm(p, { force: true });
    } catch (err) {
      failed.push({ path: p, message: err.message });
    }
  }
  return { failed };
});

// Mark an original file as safe for the renderer to stream directly.
// Returns the id to use in media://file/<id>.
ipcMain.handle('media:registerFile', async (_event, filePath) => {
  const id = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 16);
  mediaFiles.set(id, filePath);
  return { id };
});

// Build (or reuse) the preview proxy for a source. Progress streams as
// 'proxy:progress' { sourceId, percent }.
ipcMain.handle('proxy:generate', async (event, { sourceId, srcPath, durationSeconds }) => {
  const send = (payload) => {
    if (!event.sender.isDestroyed()) event.sender.send('proxy:progress', payload);
  };

  try {
    await fsp.mkdir(proxyDir(), { recursive: true });

    // Deterministic name keyed by the source path, so re-adding the same
    // file reuses its proxy instead of rebuilding it. (Keyed on path only
    // — a size that shifts mid-write must not spawn a second proxy.)
    const key = crypto.createHash('sha1').update(srcPath).digest('hex').slice(0, 16);
    const destPath = path.join(proxyDir(), `${key}.mp4`);

    if (fs.existsSync(destPath)) {
      send({ sourceId, percent: 100 });
      return { ok: true, proxyPath: destPath, reused: true };
    }

    // Fill in duration from a probe if the caller didn't have it.
    let dur = durationSeconds;
    if (!dur) {
      try {
        dur = (await ffmpeg.probeFile(srcPath)).durationSeconds;
      } catch {
        /* progress just won't have a percentage */
      }
    }

    const job = ffmpeg.makeProxy({
      srcPath,
      destPath,
      height: 360,
      durationSeconds: dur,
      onProgress: ({ percent }) => send({ sourceId, percent }),
    });
    activeProxies.set(sourceId, job);

    const { path: proxyPath } = await job;
    return { ok: true, proxyPath, durationSeconds: dur ?? null };
  } catch (err) {
    return {
      ok: false,
      error: { code: err.code ?? 'PROXY_FAILED', message: err.message },
    };
  } finally {
    activeProxies.delete(sourceId);
  }
});

ipcMain.handle('proxy:cancel', async (_event, sourceId) => {
  activeProxies.get(sourceId)?.cancel?.();
  return { ok: true };
});

// --- export ---------------------------------------------------

let activeExport = null;

ipcMain.handle('export:dirStatus', async () => {
  const { exportDir } = settings.load();
  return { exportDir, freeBytes: await settings.freeSpaceFor(exportDir) };
});

ipcMain.handle('export:checkSpace', async (_event, neededBytes) => {
  const { exportDir } = settings.load();
  return { exportDir, ...(await settings.checkSpace(exportDir, neededBytes)) };
});

ipcMain.handle('export:chooseDir', async () => {
  const current = settings.load().exportDir;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where exported videos are saved',
    defaultPath: current,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };
  const exportDir = result.filePaths[0];
  await settings.save({ exportDir });
  return {
    canceled: false,
    exportDir,
    freeBytes: await settings.freeSpaceFor(exportDir),
  };
});

// jobs: [{ name, clips: [{ srcPath, startSeconds, endSeconds }] }]
ipcMain.handle('export:start', async (event, { jobs, format, quality }) => {
  if (activeExport) {
    return { ok: false, error: { code: 'BUSY', message: 'Already exporting.' } };
  }
  const { exportDir } = settings.load();
  const send = (channel, payload) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
  };

  const releaseAwake = keepAwake();
  try {
    activeExport = exporter.runExport({
      jobs,
      format,
      quality,
      destDir: exportDir,
      tmpRoot: path.join(app.getPath('userData'), 'export-tmp'),
      onProgress: (p) => send('export:progress', p),
    });
    const { files } = await activeExport;
    send('export:done', { files, destDir: exportDir });
    return { ok: true, files, destDir: exportDir };
  } catch (err) {
    const payload = { code: err.code ?? 'EXPORT_FAILED', message: err.message };
    send('export:error', payload);
    return { ok: false, error: payload };
  } finally {
    activeExport = null;
    releaseAwake();
  }
});

ipcMain.handle('export:cancel', async () => {
  activeExport?.cancel?.();
  return { ok: true };
});

ipcMain.handle('export:reveal', async () => {
  const { exportDir } = settings.load();
  await fsp.mkdir(exportDir, { recursive: true });
  await shell.openPath(exportDir);
});

// --- app lifecycle -------------------------------------------

app.whenReady().then(() => {
  registerMediaProtocol();
  registerUpdater({
    getWindow: () => mainWindow,
    // Restarting mid-rip or mid-export would throw that work away.
    isBusy: () => !!activeRip || !!activeExport,
  });
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  activeRip?.cancel?.();
  activeExport?.cancel?.();
  for (const job of activeProxies.values()) job.cancel?.();
});

// After everything's torn down, clear the disposable files.
app.on('will-quit', wipeScratch);

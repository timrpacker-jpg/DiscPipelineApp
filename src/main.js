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

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, screen, powerSaveBlocker, Menu } =
  require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');

const makemkv = require('./makemkv');
const ffmpeg = require('./ffmpeg');
const exporter = require('./exporter');
const settings = require('./settings');
const log = require('./log');
const { exitMessage, startMessage } = require('./exit-reason');
const { parseDrutilStatus, parseDiskutilVolumeName } = require('./mac-disc');
const { registerUpdater } = require('./updater');

const MAKEMKV_DOWNLOAD_URL = 'https://www.makemkv.com/download/';

// `--smoke-test`: start, check the bundled tools actually run, print the
// result and quit — no window. The Mac build on GitHub runs this against
// the finished app, so a broken bundle is caught before it reaches a Mac.
const SMOKE_TEST = process.argv.includes('--smoke-test');

// Anything that slips past every other error handler still gets written
// down, so a "nothing happened" has a reason in the log.
process.on('uncaughtException', (err) => log.error('Unexpected error', err?.stack || err));
process.on('unhandledRejection', (reason) =>
  log.error('Unhandled failure', reason?.stack || String(reason)),
);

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
let quitting = false; // set once the app is really quitting (see the Mac close handling)
let activeRip = null; // in-flight ripTitles() promise
const activeProxies = new Map(); // sourceId -> in-flight makeProxy() promise

// Original files the renderer is allowed to stream directly (already in a
// Chromium-playable format, so no proxy needed). id -> absolute path.
// Nothing is streamable unless it was explicitly registered here.
const mediaFiles = new Map();

const proxyDir = () => path.join(app.getPath('userData'), 'proxies');
const exportTmpRoot = () => path.join(app.getPath('userData'), 'export-tmp');
// A source's preview proxy, named after its path (see proxy:generate).
const proxyPathFor = (srcPath) =>
  path.join(proxyDir(), `${crypto.createHash('sha1').update(srcPath).digest('hex').slice(0, 16)}.mp4`);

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
  mainWindow.on('close', (event) => {
    if (mainWindow && !mainWindow.isMinimized() && !mainWindow.isMaximized()) {
      settings.saveSync({ windowBounds: mainWindow.getBounds() });
    }
    // On a Mac, closing the window doesn't quit the app (Cmd-Q does). Hide
    // it instead of destroying it: the project, and any rip or export in
    // progress, live in this window, and clicking the Dock icon should
    // bring them back rather than a blank new window.
    if (process.platform === 'darwin' && !quitting) {
      event.preventDefault();
      if (mainWindow.isFullScreen()) {
        mainWindow.once('leave-full-screen', () => mainWindow?.hide());
        mainWindow.setFullScreen(false);
      } else {
        mainWindow.hide();
      }
    }
  });

  // Errors inside the page itself (a bug in the UI code) go in the log too.
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) log.error('Page error', `${message} (${path.basename(sourceId || '')}:${line})`);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) =>
    log.error('The window’s page stopped', details),
  );
  mainWindow.webContents.on('preload-error', (_event, _path, err) =>
    log.error('The page bridge failed to load', err),
  );

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- disc ---------------------------------------------------------

ipcMain.handle('disc:scan', async (_event, discIndex = 0) => {
  log.info('Reading disc with MakeMKV', { discIndex });
  const result = await makemkv.scanDisc(discIndex);
  if (result.error) {
    log[result.error.code === 'NO_DISC' ? 'warn' : 'error']('Disc read failed', result.error);
  } else {
    log.info('Disc read', { titles: result.titles?.length ?? 0 });
  }
  return result;
});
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
let lastPresenceNote = null;

async function checkDiscPresence() {
  const result = await checkDiscPresenceUncached();
  if (result.device) lastDiscDevice = result.device;

  // The check runs every couple of seconds; only note it when the answer
  // changes, so the log shows the disc going in and out, not a flood.
  const note = result.unknown
    ? `couldn’t tell (${result.reason || 'no answer'})`
    : result.hasDisc
      ? `disc in ${result.device || 'the drive'}${result.volumeLabel ? ` named "${result.volumeLabel}"` : ''}`
      : 'no disc';
  if (note !== lastPresenceNote) {
    lastPresenceNote = note;
    (result.unknown ? log.warn : log.info)(`Disc check: ${note}`);
  }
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
    if (err) {
      return { hasDisc: false, device: null, volumeLabel: null, unknown: true, reason: err.message };
    }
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
    // Untested on a real Mac so far — see src/mac-disc.js.
    const { err, stdout } = await runFor('drutil', ['status']);
    // As on Windows: a failed check is "couldn't tell", not "no disc".
    if (err) {
      return { hasDisc: false, device: null, volumeLabel: null, unknown: true, reason: err.message };
    }
    const status = parseDrutilStatus(stdout);
    if (!status.hasDisc) return { hasDisc: false, device: null, volumeLabel: null };
    // drutil's "Name:" is the device (/dev/disk4); the disc's own title
    // comes from diskutil.
    let volumeLabel = null;
    if (status.device) {
      const info = await runFor('diskutil', ['info', status.device]);
      if (!info.err) volumeLabel = parseDiskutilVolumeName(info.stdout);
    }
    return { hasDisc: true, device: status.device, volumeLabel };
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
    if (!drive) {
      log.warn('Eject: no drive found');
      return { ok: false, error: 'No drive to eject.' };
    }
    const result = await run('powershell', [
      '-NoProfile',
      '-Command',
      `(New-Object -comObject Shell.Application).Namespace(17).ParseName('${drive}:').InvokeVerb('Eject')`,
    ]);
    if (!result.ok) log.warn('Eject failed', result.error);
    return result;
  }
  if (process.platform === 'darwin') {
    // Untested on a real Mac. `drutil eject` unmounts and ejects (tray or
    // slot drives alike); if the drive won't take that, ask diskutil, then
    // just try opening the tray.
    const dev = String(device || '').startsWith('/dev/') ? device : lastDiscDevice;
    const attempts = [
      ['drutil', ['eject']],
      ...(dev ? [['diskutil', ['eject', dev]]] : []),
      ['drutil', ['tray', 'eject']],
    ];
    let last = null;
    for (const [cmd, args] of attempts) {
      last = await run(cmd, args);
      if (last.ok) return last;
      log.warn(`Eject: ${cmd} ${args.join(' ')} failed`, last.error);
    }
    return last;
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
    log.info('Rip started', { discName, titles: titleIds ?? titleSpec, destDir });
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
      log.info('Rip finished', { files: files.length });
      send('rip:done', { files, destDir });
      return { ok: true, files, destDir };
    } catch (err) {
      const payload = { code: err.code ?? 'RIP_FAILED', message: err.message };
      (payload.code === 'CANCELLED' ? log.info : log.error)('Rip stopped', payload);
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
    log.error(`Couldn’t read ${path.basename(String(filePath))}`, err);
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
      log.warn(`Couldn’t delete ${p}`, err);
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
    const destPath = proxyPathFor(srcPath);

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
    if (err.code !== 'CANCELLED') {
      log.error(`Preview build failed for ${path.basename(String(srcPath))}`, err);
    }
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

// What the export would write, and which names are already taken in the
// folder — so the Export screen can ask "replace or keep both?" BEFORE
// anything starts. Nothing is written.
//
// The screens ask again whenever a setting changes, so what each video
// contains is remembered between asks (and forgotten after every export,
// which may have replaced a file).
let screenProbeCache = new Map();
const forgetProbes = () => {
  screenProbeCache = new Map();
};

ipcMain.handle('export:checkNames', async (_event, { jobs, format, quality, onClash }) => {
  const { exportDir } = settings.load();
  try {
    return {
      ok: true,
      exportDir,
      outputs: await exporter.previewOutputs({
        jobs,
        format,
        quality,
        destDir: exportDir,
        onClash,
        probeCache: screenProbeCache,
      }),
    };
  } catch (err) {
    log.warn('Couldn’t check export names', err);
    return { ok: false, exportDir, outputs: [] };
  }
});

// jobs: [{ name, clips: [{ srcPath, startSeconds, endSeconds }] }]
// onClash: 'replace' | 'keep' — see src/exporter.js
ipcMain.handle('export:start', async (event, { jobs, format, quality, onClash = 'replace' }) => {
  if (activeExport) {
    return { ok: false, error: { code: 'BUSY', message: 'Already exporting.' } };
  }
  if (activeBatch) {
    return {
      ok: false,
      error: { code: 'BUSY', message: 'A batch conversion is running. Let it finish, or cancel it first.' },
    };
  }
  const { exportDir } = settings.load();
  const send = (channel, payload) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
  };

  const releaseAwake = keepAwake();
  log.info('Export started', { files: jobs?.length ?? 0, format, quality, onClash, exportDir });
  try {
    activeExport = exporter.runExport({
      jobs,
      format,
      quality,
      onClash,
      destDir: exportDir,
      tmpRoot: path.join(app.getPath('userData'), 'export-tmp'),
      onProgress: (p) => send('export:progress', p),
      // Replaced files go to the Recycle Bin / Trash, never straight to deletion.
      trash: (filePath) => shell.trashItem(filePath),
    });
    const { files, replaced, keptBoth } = await activeExport;
    // A replaced file may have had a preview built from its OLD contents;
    // drop it so the new file gets a fresh one if it's added again.
    for (const p of replaced) fs.rmSync(proxyPathFor(p), { force: true });
    log.info('Export finished', { files: files.length, replaced, keptBoth });
    const result = { files, replaced, keptBoth, destDir: exportDir };
    send('export:done', result);
    return { ok: true, ...result };
  } catch (err) {
    const payload =
      err.code === 'CANCELLED'
        ? { code: 'CANCELLED', message: err.message }
        : {
            code: err.code ?? 'EXPORT_FAILED',
            ...exporter.describeError(err),
            fileName: err.fileName ?? null,
            folderChanged: !!err.folderChanged,
          };
    (payload.code === 'CANCELLED' ? log.info : log.error)('Export stopped', payload);
    send('export:error', payload);
    return { ok: false, error: payload };
  } finally {
    activeExport = null;
    forgetProbes();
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

// --- batch conversion --------------------------------------------
//
// File → Batch Convert…: many whole files, the same settings, one after
// another. Each file is a complete export of its own (src/exporter.js), so
// it's finished and in place before the next starts: a failure on file 9
// costs nothing from files 1–8, and the rest still run.
//
// files: [{ path, durationSeconds }]
// destMode: 'beside' (each file's own folder) | 'folder' (settings.batchDir)

let activeBatch = null;

const batchFolder = () => {
  const s = settings.load();
  return s.batchDir || s.exportDir;
};
const batchName = (filePath) => path.basename(filePath, path.extname(filePath));
const batchDestDir = (filePath, destMode) =>
  destMode === 'beside' ? path.dirname(filePath) : batchFolder();
const batchJob = (f) => ({
  name: batchName(f.path),
  keepSourceChapters: true, // whole file: its own chapters still line up
  clips: [{ srcPath: f.path, startSeconds: 0, endSeconds: f.durationSeconds }],
});

ipcMain.handle('batch:folder', async () => {
  const batchDir = batchFolder();
  return { batchDir, freeBytes: await settings.freeSpaceFor(batchDir) };
});

ipcMain.handle('batch:chooseFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where converted videos are saved',
    defaultPath: batchFolder(),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true };
  const batchDir = result.filePaths[0];
  await settings.save({ batchDir });
  return { canceled: false, batchDir, freeBytes: await settings.freeSpaceFor(batchDir) };
});

// Per file: its output name, whether that name is taken (and whether the
// taken file is the original itself), and which tracks it keeps.
ipcMain.handle('batch:check', async (_event, { files, format, quality, destMode, onClash }) => {
  const rows = [];
  for (const f of files ?? []) {
    try {
      const [o] = await exporter.previewOutputs({
        jobs: [batchJob(f)],
        format,
        quality,
        destDir: batchDestDir(f.path, destMode),
        onClash,
        probeCache: screenProbeCache,
      });
      rows.push({ path: f.path, ...o });
    } catch (err) {
      rows.push({ path: f.path, error: err.message });
    }
  }
  return { rows };
});

ipcMain.handle(
  'batch:start',
  async (event, { files, format, quality, destMode, onClash = 'replace', trashOriginals = false }) => {
    if (activeExport || activeBatch) {
      return {
        ok: false,
        error: { code: 'BUSY', message: 'An export is already running. Let it finish first.' },
      };
    }
    const send = (channel, payload) => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
    };
    const bin = process.platform === 'darwin' ? 'Trash' : 'Recycle Bin';
    const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

    let cancelled = false;
    let current = null;
    activeBatch = {
      cancel() {
        cancelled = true;
        current?.cancel?.();
      },
    };
    const releaseAwake = keepAwake();
    log.info('Batch started', { files: files.length, format, quality, destMode, onClash, trashOriginals });

    const results = [];
    try {
      for (const [index, f] of files.entries()) {
        if (cancelled) {
          results.push({ index, state: 'skipped' });
          send('batch:progress', results.at(-1));
          continue;
        }
        send('batch:progress', { index, state: 'working', percent: 0 });
        let result;
        try {
          current = exporter.runExport({
            jobs: [batchJob(f)],
            format,
            quality,
            onClash,
            destDir: batchDestDir(f.path, destMode),
            tmpRoot: exportTmpRoot(),
            trash: (p) => shell.trashItem(p),
            onProgress: ({ percent }) => send('batch:progress', { index, state: 'working', percent }),
          });
          const r = await current;
          for (const p of r.replaced) fs.rmSync(proxyPathFor(p), { force: true });
          const outBytes = r.files.reduce(
            (sum, p) => sum + (fs.statSync(p, { throwIfNoEntry: false })?.size ?? 0),
            0,
          );

          // "Move the originals to the Recycle Bin afterwards" — only once
          // this file's conversion is safely in place, and never the new file.
          let originalNote = null;
          let originalTrashed = r.replaced.some((p) => sameFile(p, f.path));
          if (
            trashOriginals &&
            !originalTrashed &&
            fs.existsSync(f.path) &&
            !r.files.some((p) => sameFile(p, f.path))
          ) {
            try {
              await shell.trashItem(f.path);
              originalTrashed = true;
            } catch (err) {
              originalNote = `The original couldn’t be moved to the ${bin} (${err.message}).`;
            }
          }
          result = {
            index,
            state: 'done',
            files: r.files,
            replaced: r.replaced,
            keptBoth: r.keptBoth,
            outBytes,
            originalTrashed,
            originalNote,
          };
        } catch (err) {
          if (err.code === 'CANCELLED') {
            cancelled = true;
            result = { index, state: 'cancelled' };
          } else {
            result = { index, state: 'failed', ...exporter.describeError(err) };
            log.error(`Batch: ${path.basename(f.path)} failed`, result);
          }
        }
        results.push(result);
        send('batch:progress', result);
      }
    } finally {
      activeBatch = null;
      current = null;
      forgetProbes();
      releaseAwake();
    }
    const count = (state) => results.filter((r) => r.state === state).length;
    log.info('Batch finished', { done: count('done'), failed: count('failed'), cancelled });
    send('batch:done', { results, cancelled });
    return { ok: true, results, cancelled };
  },
);

ipcMain.handle('batch:cancel', async () => {
  activeBatch?.cancel();
  return { ok: true };
});

// Show a converted file in Explorer / Finder.
ipcMain.handle('batch:reveal', async (_event, filePath) => {
  if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
  else if (filePath) await shell.openPath(path.dirname(filePath));
});

// --- the menu bar ------------------------------------------------
//
// Replaces Electron's stock menu (which had developer items like "Toggle
// Developer Tools"). Batch Convert lives here on purpose: it's a power
// feature, and the main screen stays Rip → Trim → Export.
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const toPage = (channel) => () => {
    if (!mainWindow) return;
    mainWindow.show();
    mainWindow.webContents.send(channel);
  };
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Batch Convert…', accelerator: 'CmdOrCtrl+B', click: toPage('menu:batch') },
        { type: 'separator' },
        { label: 'Show Log', click: () => openLog() },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: 'Exit' },
      ],
    },
    { role: 'editMenu' }, // copy / paste in the rename boxes
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        // For working on the app itself, never in the installed copy.
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- the log + self-check ----------------------------------------

// Opens the log file in the system's viewer (Notepad on Windows, Console
// on a Mac); if that fails, shows it in Explorer / Finder instead.
ipcMain.handle('app:showLog', () => openLog());

async function openLog() {
  const file = log.path();
  if (!fs.existsSync(file)) log.info('Log opened');
  const problem = await shell.openPath(file);
  if (!problem) return { ok: true, path: file };
  log.warn('Couldn’t open the log file directly', problem);
  shell.showItemInFolder(file);
  return { ok: true, path: file };
}

// Run a bundled tool with -version: proves it's there, allowed to run
// (signed, right processor type) and working.
// Never rejects: one broken tool is reported, not allowed to hide the rest.
function toolVersion(exe) {
  return new Promise((resolve) => {
    if (!exe) return resolve({ path: null, ok: false, error: 'not found' });
    const name = path.basename(exe);
    const failed = (error) => resolve({ path: exe, ok: false, error });
    try {
      execFile(exe, ['-version'], { timeout: 15000 }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ path: exe, ok: true, version: String(stdout).split(/\r?\n/)[0] });
        } else if (err.signal) {
          failed(exitMessage(name, null, err.signal));
        } else if (typeof err.code === 'number') {
          failed(exitMessage(name, err.code, null, stderr));
        } else {
          failed(startMessage(name, err));
        }
      });
    } catch (err) {
      // e.g. an Intel program on a Mac without Rosetta ("system error -86")
      failed(startMessage(name, err));
    }
  });
}

async function selfCheck() {
  const [ffmpegInfo, ffprobeInfo] = await Promise.all([
    toolVersion(ffmpeg.ffmpegPath()),
    toolVersion(ffmpeg.ffprobePath()),
  ]);
  return {
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    os: os.release(),
    packaged: app.isPackaged,
    makemkvcon: makemkv.findMakemkvcon() ?? 'not found in the usual places',
    ffmpeg: ffmpegInfo,
    ffprobe: ffprobeInfo,
    log: log.path(),
  };
}

async function logStartup() {
  const info = await selfCheck();
  log.info(`Disc Pipeline ${info.version} started`, {
    platform: info.platform,
    arch: info.arch,
    os: info.os,
    packaged: info.packaged,
  });
  log.info('MakeMKV', info.makemkvcon);
  for (const name of ['ffmpeg', 'ffprobe']) {
    const t = info[name];
    if (t.ok) log.info(name, `${t.path} — ${t.version}`);
    else log.error(`${name} can’t run`, `${t.path ?? '(no path)'} — ${t.error}`);
  }
}

async function runSmokeTest() {
  let ok = false;
  try {
    const info = await selfCheck();
    ok = info.ffmpeg.ok && info.ffprobe.ok;
    fs.writeSync(1, `${JSON.stringify(info, null, 2)}\n`);
    fs.writeSync(1, ok ? 'SMOKE TEST PASSED\n' : 'SMOKE TEST FAILED\n');
  } catch (err) {
    fs.writeSync(2, `SMOKE TEST CRASHED: ${err?.stack || err}\n`);
  }
  app.exit(ok ? 0 : 1);
}

// --- app lifecycle -------------------------------------------

app.whenReady().then(() => {
  if (SMOKE_TEST) return runSmokeTest();

  registerMediaProtocol();
  registerUpdater({
    getWindow: () => mainWindow,
    // Restarting mid-rip or mid-export would throw that work away.
    isBusy: () => !!activeRip || !!activeExport || !!activeBatch,
  });
  buildMenu();
  createWindow();
  logStartup().catch((err) => log.error('Startup check failed', err));
  app.on('activate', () => {
    // Mac: clicking the Dock icon brings back the hidden window (with its
    // project and any rip in progress) rather than starting a fresh one.
    if (mainWindow) mainWindow.show();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  activeRip?.cancel?.();
  activeExport?.cancel?.();
  activeBatch?.cancel?.();
  for (const job of activeProxies.values()) job.cancel?.();
});

// After everything's torn down, clear the disposable files.
app.on('will-quit', wipeScratch);

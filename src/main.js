// Electron main process — the "backstage" Node.js program.
//
// Responsibilities:
//   - create the app window and load the renderer (the visible UI)
//   - handle requests the UI sends across the preload bridge:
//       reading settings, checking disk space, scanning a disc, ripping it
//
// The renderer is sandboxed and can't run makemkvcon or touch the
// filesystem directly — it has to ask us, here, via ipcMain handlers.

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');

const makemkv = require('./makemkv');
const settings = require('./settings');

const MAKEMKV_DOWNLOAD_URL = 'https://www.makemkv.com/download/';

let mainWindow = null;
let activeRip = null; // the in-flight ripTitles() promise, if any

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 940,
    minHeight: 640,
    backgroundColor: '#f5f5f7', // matches the Apple-style design language
    show: false, // avoid a white flash — show once the page is painted
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Security defaults. The renderer gets no direct Node access; it can
      // only call the specific functions preload.js chooses to expose.
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- requests from the renderer, over the preload bridge -----------

// "Scan the disc in drive <index>."
ipcMain.handle('disc:scan', async (_event, discIndex = 0) =>
  makemkv.scanDisc(discIndex),
);

// "Is MakeMKV installed?" — fast, no disc access.
ipcMain.handle('makemkv:locate', async () => ({ path: makemkv.findMakemkvcon() }));

// "Open the MakeMKV download page" — the Install button on the setup banner.
ipcMain.handle('makemkv:openDownloadPage', async () => {
  await shell.openExternal(MAKEMKV_DOWNLOAD_URL);
});

// --- settings + disk space ----------------------------------------

ipcMain.handle('settings:get', async () => settings.load());

// Returns { workingDir, freeBytes } so the UI can show the current folder.
ipcMain.handle('settings:workingDirStatus', async () => {
  const { workingDir } = settings.load();
  return { workingDir, freeBytes: await settings.freeSpaceFor(workingDir) };
});

// "Would a rip of <bytes> be safe in the current working folder?"
// See src/settings.js — this enforces a floor of free space REMAINING
// after the rip, not merely that the rip fits.
ipcMain.handle('settings:checkSpace', async (_event, neededBytes) => {
  const { workingDir } = settings.load();
  return { workingDir, ...(await settings.checkSpace(workingDir, neededBytes)) };
});

// A native folder picker. This is an OS affordance, not an in-app modal —
// the no-popups rule in the brief is about status and errors, which we
// still surface as inline banners.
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

// Reveal the working folder in Explorer/Finder — the one place the user
// legitimately needs to get at the files themselves. Created on demand so
// "Open folder" works even before the first rip has written anything.
ipcMain.handle('settings:revealWorkingDir', async () => {
  const { workingDir } = settings.load();
  await fsp.mkdir(workingDir, { recursive: true });
  await shell.openPath(workingDir);
});

// --- ripping ------------------------------------------------------

// Start a rip. Progress is pushed back to the window as 'rip:progress'
// events rather than returned, since it streams for many minutes.
ipcMain.handle('rip:start', async (event, { discIndex = 0, discName, titleSpec }) => {
  if (activeRip) return { ok: false, error: { code: 'BUSY', message: 'Already ripping.' } };

  const { workingDir } = settings.load();
  const destDir = path.join(workingDir, makemkv.sanitizeFolderName(discName));

  const send = (channel, payload) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload);
  };

  try {
    activeRip = makemkv.ripTitles({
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
  }
});

ipcMain.handle('rip:cancel', async () => {
  activeRip?.cancel?.();
  return { ok: true };
});

// --- app lifecycle ------------------------------------------------

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => activeRip?.cancel?.());

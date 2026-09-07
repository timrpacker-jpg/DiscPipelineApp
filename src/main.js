// Electron main process — the "backstage" Node.js program.
//
// Responsibilities:
//   - create the app window and load the renderer (the visible UI)
//   - handle requests the UI sends across the preload bridge
//     (right now: "scan the disc in the drive")
//
// The renderer itself is sandboxed and can't run makemkvcon or touch the
// filesystem directly — it has to ask us, here, via ipcMain handlers.

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

const makemkv = require('./makemkv');

function createWindow() {
  const win = new BrowserWindow({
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

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
}

// --- requests from the renderer, over the preload bridge -----------

// "Scan the disc in drive <index>." Returns the parsed result object from
// src/makemkv.js — including the { available: false } / { error } shapes,
// which the UI turns into inline banners rather than treating as crashes.
ipcMain.handle('disc:scan', async (_event, discIndex = 0) => {
  return makemkv.scanDisc(discIndex);
});

// "Is MakeMKV installed?" — a fast check with no disc access, used to
// decide up front whether to show the setup banner.
ipcMain.handle('makemkv:locate', async () => {
  return { path: makemkv.findMakemkvcon() };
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

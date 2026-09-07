// Electron main process entry point.
//
// This is a deliberately minimal starting point. Per the project brief,
// the very first thing to build is NOT this window — it's proving that
// `makemkvcon` can be called from Node and parsed (see
// src/makemkv-probe.js, run with `npm run probe:makemkv`).
//
// Once that's proven, this file grows into the real app shell that loads
// the Rip / Trim / Export screens (built from the approved mockups in
// /mockups) into a BrowserWindow.

const { app, BrowserWindow } = require('electron');
const path = require('node:path');

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    backgroundColor: '#f5f5f7', // matches the Apple-style design language
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // Placeholder screen until the real Rip/Trim/Export UI is wired up.
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

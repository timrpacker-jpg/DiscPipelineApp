// In-app updates: "Check for updates" -> download -> restart into the new
// version. New versions are published as GitHub Releases (see the
// `publish` block in package.json and .github/workflows/release.yml).
//
// Windows only for now: updating a Mac app in place requires it to be
// signed with a paid Apple developer certificate, which this app doesn't
// have yet. Everywhere else (and when running from source with `npm start`)
// the renderer is told updates aren't supported and shows nothing.
//
// Every step is the user's choice — nothing downloads or installs on its
// own, and nothing restarts the app while a rip or export is running.

const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const log = require('./log');

function registerUpdater({ getWindow, isBusy }) {
  // Testing only: a copy run from source (never the installed app) can be
  // pointed at a local feed to try the whole flow without publishing anything.
  const testFeed = !app.isPackaged ? process.env.DISC_PIPELINE_UPDATE_FEED : null;
  if (testFeed) {
    // A packaged app gets this config file from electron-builder; a source
    // copy has none, so write one (with its own download cache folder, so it
    // can never touch the real installer's).
    const config = path.join(app.getPath('userData'), 'test-app-update.yml');
    fs.writeFileSync(
      config,
      `provider: generic\nurl: ${testFeed}\nupdaterCacheDirName: disc-pipeline-app-updater-test\n`,
    );
    autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.updateConfigPath = config;
  }
  const supported = (app.isPackaged || !!testFeed) && process.platform === 'win32';

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  let current = { state: 'idle' };
  const push = (status) => {
    current = status;
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('update:status', status);
  };

  autoUpdater.on('checking-for-update', () => push({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => push({ state: 'none' }));
  autoUpdater.on('update-available', (info) =>
    push({ state: 'available', version: info.version }),
  );
  autoUpdater.on('download-progress', (p) =>
    push({
      state: 'downloading',
      version: current.version,
      percent: Math.max(0, Math.min(100, Math.round(p.percent))),
    }),
  );
  autoUpdater.on('update-downloaded', (info) =>
    push({ state: 'downloaded', version: info.version }),
  );
  autoUpdater.on('error', (err) => {
    // The raw message is a wall of HTTP detail; the person clicking a
    // button wants to know what to do about it. The log keeps the detail.
    const text = String(err?.message ?? err);
    log.warn('Update check failed', text.slice(0, 500));
    const offline = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|net::/i.test(text);
    const noneYet = /404|no published versions|Cannot find latest/i.test(text);
    push({
      state: 'error',
      message: offline
        ? 'Couldn’t reach the update server — are you online?'
        : noneYet
          ? 'No updates have been published yet.'
          : 'Couldn’t check for updates.',
    });
  });

  ipcMain.handle('update:info', () => ({
    supported,
    version: app.getVersion(),
    ...current,
  }));

  ipcMain.handle('update:check', async () => {
    if (!supported) return { ok: false, unsupported: true };
    try {
      await autoUpdater.checkForUpdates();
      return { ok: true };
    } catch {
      return { ok: false }; // the 'error' event above already told the page
    }
  });

  ipcMain.handle('update:download', async () => {
    if (!supported) return { ok: false, unsupported: true };
    try {
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  // Closes the app, runs the installer quietly, and opens the new version.
  ipcMain.handle('update:install', () => {
    if (!supported) return { ok: false, unsupported: true };
    if (isBusy()) return { ok: false, busy: true };
    autoUpdater.quitAndInstall(true, true);
    return { ok: true };
  });
}

module.exports = { registerUpdater };

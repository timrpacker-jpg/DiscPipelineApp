// Preload — the locked-down bridge between the main process and the web
// page. This runs with Node access, but the page does not; the page only
// sees exactly what `contextBridge.exposeInMainWorld` hands it below.
//
// No fs, no child_process, no general ipcRenderer surface — just these
// named calls, each backed by an ipcMain.handle in src/main.js.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('discPipeline', {
  // disc
  scanDisc: (discIndex = 0) => ipcRenderer.invoke('disc:scan', discIndex),
  checkDiscPresence: () => ipcRenderer.invoke('disc:presence'),
  ejectDisc: (device) => ipcRenderer.invoke('disc:eject', device),
  locateMakemkv: () => ipcRenderer.invoke('makemkv:locate'),
  openMakemkvDownloadPage: () => ipcRenderer.invoke('makemkv:openDownloadPage'),

  // settings + disk space
  getSettings: () => ipcRenderer.invoke('settings:get'),
  getWorkingDirStatus: () => ipcRenderer.invoke('settings:workingDirStatus'),
  checkSpace: (neededBytes) => ipcRenderer.invoke('settings:checkSpace', neededBytes),
  chooseWorkingDir: () => ipcRenderer.invoke('settings:chooseWorkingDir'),
  revealWorkingDir: () => ipcRenderer.invoke('settings:revealWorkingDir'),

  // ripping
  startRip: (opts) => ipcRenderer.invoke('rip:start', opts),
  cancelRip: () => ipcRenderer.invoke('rip:cancel'),
  revealRipDestDir: (destDir) => ipcRenderer.invoke('rip:revealDestDir', destDir),

  // adding existing files
  pickVideoFiles: () => ipcRenderer.invoke('files:pickVideos'),
  registerMediaFile: (filePath) => ipcRenderer.invoke('media:registerFile', filePath),
  deleteFiles: (filePaths) => ipcRenderer.invoke('files:deleteMany', filePaths),

  // probing + preview proxy
  probeFile: (filePath) => ipcRenderer.invoke('probe:file', filePath),
  generateProxy: (opts) => ipcRenderer.invoke('proxy:generate', opts),
  cancelProxy: (sourceId) => ipcRenderer.invoke('proxy:cancel', sourceId),

  // export
  getExportDirStatus: () => ipcRenderer.invoke('export:dirStatus'),
  checkExportSpace: (neededBytes) => ipcRenderer.invoke('export:checkSpace', neededBytes),
  checkExportNames: (opts) => ipcRenderer.invoke('export:checkNames', opts),
  chooseExportDir: () => ipcRenderer.invoke('export:chooseDir'),
  startExport: (opts) => ipcRenderer.invoke('export:start', opts),
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  revealExportDir: () => ipcRenderer.invoke('export:reveal'),

  // batch conversion (File → Batch Convert…)
  getBatchFolder: () => ipcRenderer.invoke('batch:folder'),
  chooseBatchFolder: () => ipcRenderer.invoke('batch:chooseFolder'),
  checkBatch: (opts) => ipcRenderer.invoke('batch:check', opts),
  startBatch: (opts) => ipcRenderer.invoke('batch:start', opts),
  cancelBatch: () => ipcRenderer.invoke('batch:cancel'),
  revealBatchFile: (filePath) => ipcRenderer.invoke('batch:reveal', filePath),

  // app updates
  getUpdateInfo: () => ipcRenderer.invoke('update:info'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),

  // the app's log file (src/log.js)
  showLog: () => ipcRenderer.invoke('app:showLog'),

  // Progress events. Each returns an unsubscribe function so the renderer
  // can't accumulate duplicate listeners.
  onRipProgress: (cb) => subscribe('rip:progress', cb),
  onRipDone: (cb) => subscribe('rip:done', cb),
  onRipError: (cb) => subscribe('rip:error', cb),
  onProxyProgress: (cb) => subscribe('proxy:progress', cb),
  onExportProgress: (cb) => subscribe('export:progress', cb),
  onExportDone: (cb) => subscribe('export:done', cb),
  onExportError: (cb) => subscribe('export:error', cb),
  onUpdateStatus: (cb) => subscribe('update:status', cb),
  onBatchProgress: (cb) => subscribe('batch:progress', cb),
  onBatchDone: (cb) => subscribe('batch:done', cb),
  onMenuBatch: (cb) => subscribe('menu:batch', cb),
});

function subscribe(channel, cb) {
  const listener = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Preload — the locked-down bridge between the main process and the web
// page. This runs with Node access, but the page does not; the page only
// sees exactly what `contextBridge.exposeInMainWorld` hands it below.
//
// After this runs, renderer code can call:
//
//   window.discPipeline.scanDisc()        -> Promise<result object>
//   window.discPipeline.locateMakemkv()   -> Promise<{ path: string|null }>
//
// and nothing else. No fs, no child_process, no ipcRenderer surface beyond
// these two calls.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('discPipeline', {
  scanDisc: (discIndex = 0) => ipcRenderer.invoke('disc:scan', discIndex),
  locateMakemkv: () => ipcRenderer.invoke('makemkv:locate'),
});

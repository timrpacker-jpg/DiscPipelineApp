// Persistent app settings.
//
// Small and deliberately boring: a single JSON file in Electron's per-user
// data folder. The only setting that matters right now is where ripped
// files land, but this is where anything else durable will go.
//
// Design note: the working folder is never shown as a raw path in the main
// flow (see the brief). It surfaces only under "Advanced options", and in
// the one place the user genuinely needs to know about it — when the drive
// is too full to hold the rip.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

let cache = null;
let resolvedPaths = null;

// Resolved lazily: `app` isn't usable until Electron is ready, and the
// CLI probe requires this module without Electron at all.
function paths() {
  if (resolvedPaths) return resolvedPaths;

  let userData;
  let videos;
  try {
    const { app } = require('electron');
    userData = app.getPath('userData');
    videos = app.getPath('videos');
  } catch {
    // Non-Electron context (e.g. tests, CLI). Fall back to the home dir.
    const os = require('node:os');
    userData = path.join(os.homedir(), '.disc-pipeline');
    videos = path.join(os.homedir(), 'Videos');
  }

  resolvedPaths = {
    userData,
    videos,
    settingsFile: path.join(userData, 'settings.json'),
  };
  return resolvedPaths;
}

function defaults() {
  const { videos } = paths();
  return {
    // Conventional, discoverable, and cross-platform. If it doesn't have
    // room the app says so inline and offers to change it — it does not
    // silently pick some other drive.
    workingDir: path.join(videos, 'Disc Pipeline'),
  };
}

function load() {
  if (cache) return cache;
  const { settingsFile: file } = paths();
  try {
    cache = { ...defaults(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    cache = defaults();
  }
  // Exports default to an "Exports" folder on the drive rips go to — the
  // drive the user has already pointed at space, but kept separate from
  // the raw rips (and never a bare drive root).
  if (!cache.exportDir) cache.exportDir = path.join(cache.workingDir, 'Exports');
  return cache;
}

async function save(patch) {
  const { settingsFile: file } = paths();
  cache = { ...load(), ...patch };
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(cache, null, 2), 'utf8');
  return cache;
}

// Synchronous variant, for the window-close path where the app may exit
// before an async write finishes.
function saveSync(patch) {
  const { settingsFile: file } = paths();
  cache = { ...load(), ...patch };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache, null, 2), 'utf8');
  } catch {
    /* best effort — losing a window position isn't worth crashing over */
  }
  return cache;
}

/**
 * Free space in bytes on the volume containing `dir`, walking up to the
 * nearest existing ancestor (the working dir may not exist yet).
 * Returns null if it can't be determined.
 */
async function freeSpaceFor(dir) {
  let probe = path.resolve(dir);
  for (let i = 0; i < 10; i++) {
    try {
      const st = await fsp.statfs(probe);
      return st.bavail * st.bsize;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
  return null;
}

// --- space safety ---------------------------------------------------
//
// "Does the rip fit?" is the WRONG question, and we learned that the hard
// way: a 4.7 GB rip technically fit in 6.6 GB of free space and left the
// system drive at 1.9 GB, which is low enough to destabilise Windows.
//
// So the real rule is: after the rip, the volume must still have a safe
// amount of room left. That floor is much higher on the drive the OS
// lives on, because everything else on the machine also needs to write
// there (updates, swap, temp files).

const GB = 1024 ** 3;
const FLOOR_SYSTEM_DRIVE = 20 * GB;
const FLOOR_OTHER_DRIVE = 5 * GB;

/** Is `dir` on the volume the operating system lives on? */
function isOnSystemDrive(dir) {
  const resolved = path.resolve(dir);
  if (process.platform === 'win32') {
    const root = path.parse(resolved).root.toUpperCase();
    const sys = ((process.env.SystemDrive || 'C:') + path.sep).toUpperCase();
    return root === sys;
  }
  // POSIX: statfs doesn't hand us a mount point, so treat anything outside
  // the usual external-mount roots as being on the system volume.
  return !/^\/(Volumes|mnt|media)\//.test(resolved);
}

/**
 * Decide whether a rip of `neededBytes` should be allowed into `dir`.
 * Returns everything the UI needs to explain itself:
 *   { ok, freeBytes, neededBytes, floorBytes, remainingBytes, onSystemDrive }
 */
async function checkSpace(dir, neededBytes) {
  const freeBytes = await freeSpaceFor(dir);
  const onSystemDrive = isOnSystemDrive(dir);
  const floorBytes = onSystemDrive ? FLOOR_SYSTEM_DRIVE : FLOOR_OTHER_DRIVE;

  if (freeBytes == null) {
    // Couldn't read the volume — don't block the user on our own ignorance.
    return {
      ok: true,
      freeBytes: null,
      neededBytes,
      floorBytes,
      remainingBytes: null,
      onSystemDrive,
      unknown: true,
    };
  }

  const remainingBytes = freeBytes - (neededBytes || 0);
  return {
    ok: remainingBytes >= floorBytes,
    freeBytes,
    neededBytes,
    floorBytes,
    remainingBytes,
    onSystemDrive,
  };
}

module.exports = {
  load,
  save,
  saveSync,
  defaults,
  freeSpaceFor,
  checkSpace,
  isOnSystemDrive,
  FLOOR_SYSTEM_DRIVE,
  FLOOR_OTHER_DRIVE,
};

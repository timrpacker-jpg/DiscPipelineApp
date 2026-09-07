// Rip screen logic (runs in the sandboxed web page).
//
// It can't touch the drive or filesystem itself — it calls
// window.discPipeline.*, which preload.js wired to the main process.
// See src/preload.js / src/main.js.

const api = window.discPipeline;

// The screen has mutually-exclusive states; show one, hide the rest.
const states = {
  scanning: document.getElementById('state-scanning'),
  noDisc: document.getElementById('state-no-disc'),
  disc: document.getElementById('state-disc'),
  ripping: document.getElementById('state-ripping'),
  ripped: document.getElementById('state-ripped'),
  error: document.getElementById('state-error'),
};

const $ = (id) => document.getElementById(id);

function showState(name) {
  for (const [key, el] of Object.entries(states)) {
    el.hidden = key !== name;
  }
}

// --- state for this screen ------------------------------------------
const selection = {
  includeExtras: false,
  includeSubtitles: true,
};

let lastScan = null; // most recent api.scanDisc() result
let workingDir = null;
let freeBytes = null;

// --- formatting -----------------------------------------------------

// 5645 -> "1h 34m"
function humanDuration(seconds) {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

// 5151520768 -> "4.8 GB"
function humanBytes(bytes) {
  if (!bytes && bytes !== 0) return '—';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

// Only the folder's own name — never a raw path in the main flow.
const folderName = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : 'folder');

// --- what would we rip, and how big is it? --------------------------

function titlesToRip() {
  if (!lastScan?.titles?.length) return [];
  return selection.includeExtras ? lastScan.titles : [lastScan.mainFeature];
}

function estimatedBytes() {
  return titlesToRip().reduce((sum, t) => sum + (t?.sizeBytes ?? 0), 0);
}

// --- rendering ------------------------------------------------------

function renderDisc(scan) {
  $('disc-title').textContent = scan.disc?.name || 'Untitled disc';

  const bits = [];
  if (scan.disc?.type) bits.push(scan.disc.type.replace(/ disc$/i, ''));
  if (scan.mainFeature?.durationSeconds) {
    bits.push(humanDuration(scan.mainFeature.durationSeconds));
  }
  const extraCount = scan.extras?.length ?? 0;
  if (extraCount) bits.push(`${extraCount} extra${extraCount === 1 ? '' : 's'}`);
  $('disc-meta').textContent = bits.join('  ·  ');

  updateSpaceCheck();
}

// Inline, non-modal. The rule isn't "does it fit" — it's "will the drive
// still have safe room left afterwards". See src/settings.js.
async function updateSpaceCheck() {
  const needed = estimatedBytes();
  const banner = $('banner-space');

  if (!needed) {
    banner.hidden = true;
    $('btn-rip').disabled = false;
    return;
  }

  const check = await api.checkSpace(needed);
  workingDir = check.workingDir ?? workingDir;
  freeBytes = check.freeBytes ?? freeBytes;

  if (check.ok) {
    banner.hidden = true;
    $('btn-rip').disabled = false;
    return;
  }

  const where = check.onSystemDrive
    ? 'your main drive'
    : `the ${folderName(check.workingDir)} folder`;

  $('banner-space-text').innerHTML =
    `<b>Not enough room on ${where}.</b> This needs about ` +
    `${humanBytes(check.neededBytes)} and would leave only ` +
    `${humanBytes(Math.max(0, check.remainingBytes))} free — ` +
    `too little for ${check.onSystemDrive ? 'Windows' : 'the drive'} to work with. ` +
    `Pick a folder on a drive with more space.`;

  banner.hidden = false;
  $('btn-rip').disabled = true;
}

// --- switches -------------------------------------------------------

function wireSwitch(el, key) {
  el.addEventListener('click', () => {
    selection[key] = !selection[key];
    el.classList.toggle('on', selection[key]);
    el.setAttribute('aria-checked', String(selection[key]));
    // "Include extras" changes how much we're about to write.
    if (key === 'includeExtras') updateSpaceCheck();
  });
}
wireSwitch($('toggle-extras'), 'includeExtras');
wireSwitch($('toggle-subs'), 'includeSubtitles');

// --- scanning -------------------------------------------------------

async function refreshWorkingDir() {
  try {
    const status = await api.getWorkingDirStatus();
    workingDir = status.workingDir;
    freeBytes = status.freeBytes;
  } catch {
    workingDir = null;
    freeBytes = null;
  }
}

async function scan() {
  showState('scanning');
  await refreshWorkingDir();

  try {
    const result = await api.scanDisc(0);
    lastScan = result;

    if (result.available === false) {
      // MakeMKV isn't installed — show the setup banner, disable ripping.
      showState('disc');
      $('disc-title').textContent = 'Ready to rip';
      $('disc-meta').textContent = 'Insert a disc once setup is done';
      $('banner-setup').hidden = false;
      $('banner-space').hidden = true;
      $('btn-rip').disabled = true;
      return;
    }

    $('banner-setup').hidden = true;
    $('btn-rip').disabled = false;

    if (result.error?.code === 'NO_DISC') {
      showState('noDisc');
      return;
    }
    if (result.error) {
      $('error-detail').textContent = result.error.message;
      showState('error');
      return;
    }

    renderDisc(result);
    showState('disc');
  } catch (err) {
    $('error-detail').textContent = String(err.message || err);
    showState('error');
  }
}

// --- ripping --------------------------------------------------------

api.onRipProgress((p) => {
  if (typeof p.percent === 'number') {
    $('rip-bar').style.width = `${p.percent}%`;
    $('rip-percent').textContent = `${p.percent}%`;
  }
  if (p.task) $('rip-task').textContent = p.task;
});

api.onRipError((e) => {
  $('error-detail').textContent = e.message;
  showState('error');
});

async function startRip() {
  const titles = titlesToRip();
  if (!titles.length) return;

  showState('ripping');
  $('rip-title').textContent = `Ripping ${lastScan.disc?.name ?? 'disc'}`;
  $('rip-task').textContent = 'Starting up';
  $('rip-bar').style.width = '0%';
  $('rip-percent').textContent = '0%';

  // 'all' rips every title MakeMKV kept; otherwise just the main feature.
  const titleSpec = selection.includeExtras ? 'all' : String(lastScan.mainFeature.id);

  const result = await api.startRip({
    discIndex: 0,
    discName: lastScan.disc?.name ?? 'Disc',
    titleSpec,
  });

  if (!result.ok) {
    if (result.error.code === 'CANCELLED') {
      showState('disc');
      return;
    }
    $('error-detail').textContent = result.error.message;
    showState('error');
    return;
  }

  const count = result.files.length;
  $('ripped-title').textContent = lastScan.disc?.name ?? 'Disc';
  $('ripped-meta').textContent =
    `${count} file${count === 1 ? '' : 's'} saved to ${folderName(result.destDir)}`;
  showState('ripped');
}

// --- buttons --------------------------------------------------------

$('btn-rescan').addEventListener('click', scan);
$('btn-retry').addEventListener('click', scan);
$('btn-rip').addEventListener('click', startRip);
$('btn-rip-another').addEventListener('click', scan);

$('btn-cancel-rip').addEventListener('click', async () => {
  await api.cancelRip();
  showState('disc');
});

$('btn-install-helper').addEventListener('click', () => {
  api.openMakemkvDownloadPage();
});

// --- advanced options ------------------------------------------------
//
// The brief's escape hatch: collapsed by default, inline (never a popup),
// and the one place a raw path is allowed to be shown.

// Shared by the Advanced panel and the space banner's "Change folder".
async function changeWorkingDir() {
  const result = await api.chooseWorkingDir();
  if (result.canceled) return;
  workingDir = result.workingDir;
  freeBytes = result.freeBytes;
  await renderAdvanced();
  await updateSpaceCheck();
}

async function renderAdvanced() {
  await refreshWorkingDir();
  $('adv-path').textContent = workingDir ?? '—';

  if (freeBytes == null) {
    $('adv-free').textContent = 'Free space unknown';
    $('adv-free').classList.remove('warn');
    return;
  }

  const onSystem = await api
    .checkSpace(0)
    .then((c) => c.onSystemDrive)
    .catch(() => false);

  $('adv-free').textContent =
    `${humanBytes(freeBytes)} free` +
    (onSystem ? ' · this is your main drive, so keep plenty spare' : '');
  $('adv-free').classList.toggle('warn', onSystem);
}

$('btn-advanced').addEventListener('click', async () => {
  const panel = $('advanced-panel');
  const opening = panel.hidden;
  panel.hidden = !opening;
  $('btn-advanced').setAttribute('aria-expanded', String(opening));
  $('btn-advanced').textContent = opening ? 'Hide advanced options' : 'Advanced options';
  if (opening) await renderAdvanced();
});

$('btn-adv-change').addEventListener('click', changeWorkingDir);
$('btn-change-folder').addEventListener('click', changeWorkingDir);
$('btn-adv-reveal').addEventListener('click', () => api.revealWorkingDir());

$('btn-continue-trim').addEventListener('click', () => {
  // Placeholder — the Trim screen is the next chunk of work.
  console.log('Continue to Trim: not built yet');
});

// kick off the first scan on load
scan();

// Rip screen logic (runs in the sandboxed web page).
//
// It can't touch the drive itself — it calls window.discPipeline.*, which
// preload.js wired to the main process. See src/preload.js / src/main.js.

const api = window.discPipeline;

// The screen has a few mutually-exclusive states; show one, hide the rest.
const states = {
  scanning: document.getElementById('state-scanning'),
  noDisc: document.getElementById('state-no-disc'),
  disc: document.getElementById('state-disc'),
  error: document.getElementById('state-error'),
};

function showState(name) {
  for (const [key, el] of Object.entries(states)) {
    el.hidden = key !== name;
  }
}

// --- current selections (the app's tiny bit of state for this screen) ---
const selection = {
  includeExtras: false,
  includeSubtitles: true,
};

let lastScan = null; // the most recent result from api.scanDisc()

// --- rendering the "disc found" card ---------------------------------

// "5645" seconds -> "1h 34m" ; "84" -> "1m"
function humanDuration(seconds) {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

function renderDisc(scan) {
  const feature = scan.mainFeature;
  document.getElementById('disc-title').textContent =
    scan.disc?.name || 'Untitled disc';

  const bits = [];
  if (scan.disc?.type) bits.push(scan.disc.type.replace(/ disc$/i, ''));
  if (feature?.durationSeconds) bits.push(humanDuration(feature.durationSeconds));
  const extraCount = scan.extras?.length ?? 0;
  if (extraCount) bits.push(`${extraCount} extra${extraCount === 1 ? '' : 's'}`);
  document.getElementById('disc-meta').textContent = bits.join('  ·  ');
}

// --- switches -------------------------------------------------------

function wireSwitch(el, key) {
  el.addEventListener('click', () => {
    selection[key] = !selection[key];
    el.classList.toggle('on', selection[key]);
    el.setAttribute('aria-checked', String(selection[key]));
  });
}
wireSwitch(document.getElementById('toggle-extras'), 'includeExtras');
wireSwitch(document.getElementById('toggle-subs'), 'includeSubtitles');

// --- scanning ------------------------------------------------------

async function scan() {
  showState('scanning');
  try {
    const result = await api.scanDisc(0);
    lastScan = result;

    if (result.available === false) {
      // MakeMKV isn't installed. Show the no-disc card underneath, but
      // with the amber setup banner and a disabled Rip button.
      showState('disc');
      document.getElementById('disc-title').textContent = 'Ready to rip';
      document.getElementById('disc-meta').textContent =
        'Insert a disc once setup is done';
      document.getElementById('banner-setup').hidden = false;
      document.getElementById('btn-rip').disabled = true;
      return;
    }

    document.getElementById('banner-setup').hidden = true;
    document.getElementById('btn-rip').disabled = false;

    if (result.error?.code === 'NO_DISC') {
      showState('noDisc');
      return;
    }
    if (result.error) {
      document.getElementById('error-detail').textContent = result.error.message;
      showState('error');
      return;
    }

    renderDisc(result);
    showState('disc');
  } catch (err) {
    document.getElementById('error-detail').textContent = String(err.message || err);
    showState('error');
  }
}

// --- buttons -----------------------------------------------------

document.getElementById('btn-rescan').addEventListener('click', scan);
document.getElementById('btn-retry').addEventListener('click', scan);

document.getElementById('btn-advanced').addEventListener('click', () => {
  // Placeholder — the advanced-options escape hatch comes later.
  console.log('Advanced options: not built yet');
});

document.getElementById('btn-install-helper').addEventListener('click', () => {
  // Placeholder — will open the MakeMKV download page in the next step.
  console.log('Install helper: not wired yet');
});

document.getElementById('btn-rip').addEventListener('click', () => {
  // Placeholder — the actual rip (and moving to the Trim screen) is the
  // next chunk of work. For now just log what we'd rip.
  console.log('Would rip:', {
    disc: lastScan?.disc?.name,
    selection,
    mainFeature: lastScan?.mainFeature?.outputFileName,
    extras: lastScan?.extras?.map((e) => e.outputFileName),
  });
});

// kick off the first scan on load
scan();

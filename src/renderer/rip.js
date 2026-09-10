// Rip screen. Runs in the sandboxed page; talks to the drive only through
// window.discPipeline.* (see src/preload.js / src/main.js).

(function () {
  const api = window.discPipeline;
  const { humanDuration, humanBytes, folderName } = window.Fmt;

  const screen = document.querySelector('.screen[data-screen="rip"]');
  const $ = (id) => document.getElementById(id);
  const sub = (name) => screen.querySelector(`.substate[data-substate="${name}"]`);

  const SUBSTATES = ['scanning', 'no-disc', 'disc', 'ripping', 'ripped', 'error'];
  function showState(name) {
    for (const s of SUBSTATES) sub(s).hidden = s !== name;
  }

  // --- screen state -------------------------------------------------
  const selection = { includeExtras: false, includeSubtitles: true };
  let lastScan = null;
  let discDevice = null; // "F:" etc., for the eject button
  let workingDir = null;
  let freeBytes = null;

  // --- what would we rip, and how big is it? ----------------------
  const titlesToRip = () =>
    !lastScan?.titles?.length
      ? []
      : selection.includeExtras
        ? lastScan.titles
        : [lastScan.mainFeature];

  const estimatedBytes = () =>
    titlesToRip().reduce((sum, t) => sum + (t?.sizeBytes ?? 0), 0);

  // --- rendering -------------------------------------------------
  function renderDisc(scan) {
    $('disc-title').textContent = scan.disc?.name || 'Untitled disc';
    const bits = [];
    if (scan.disc?.type) bits.push(scan.disc.type.replace(/ disc$/i, ''));
    if (scan.mainFeature?.durationSeconds) {
      bits.push(humanDuration(scan.mainFeature.durationSeconds));
    }
    const n = scan.extras?.length ?? 0;
    if (n) bits.push(`${n} extra${n === 1 ? '' : 's'}`);
    $('disc-meta').textContent = bits.join('  ·  ');
    updateSpaceCheck();
  }

  // Inline, non-modal. The rule isn't "does it fit" — it's "will the
  // drive still have safe room left afterwards". See src/settings.js.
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

  // --- switches -------------------------------------------------
  function wireSwitch(el, key) {
    el.addEventListener('click', () => {
      selection[key] = !selection[key];
      el.classList.toggle('on', selection[key]);
      el.setAttribute('aria-checked', String(selection[key]));
      if (key === 'includeExtras') updateSpaceCheck();
    });
  }
  wireSwitch($('toggle-extras'), 'includeExtras');
  wireSwitch($('toggle-subs'), 'includeSubtitles');

  // --- scanning -----------------------------------------------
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
      discDevice = result.drives?.[0]?.device ?? null;

      if (result.available === false) {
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

      if (result.error?.code === 'NO_DISC') return showState('no-disc');
      if (result.error) {
        $('error-detail').textContent = result.error.message;
        return showState('error');
      }

      renderDisc(result);
      showState('disc');
    } catch (err) {
      $('error-detail').textContent = String(err.message || err);
      showState('error');
    }
  }

  // --- ripping -----------------------------------------------
  let ripResult = null; // { files, destDir } from the last successful rip

  api.onRipProgress((p) => {
    const saving = p.phase === 'saving';
    // Bar only appears once the actual write starts (the analyze/decrypt
    // pass has its own scale and would make the bar jump backwards).
    $('rip-progress').hidden = !saving;
    $('rip-percent').hidden = !saving;
    if (saving) {
      $('rip-bar').style.width = `${p.percent}%`;
      $('rip-percent').textContent = `${p.percent}%`;
      $('rip-task').textContent = 'Saving the video…';
    } else {
      $('rip-task').textContent = p.task || 'Preparing to rip…';
    }
  });

  api.onRipError((e) => {
    $('error-detail').textContent = e.message;
    showState('error');
  });

  async function startRip() {
    if (!titlesToRip().length) return;

    showState('ripping');
    $('rip-title').textContent = `Ripping ${lastScan.disc?.name ?? 'disc'}`;
    $('rip-task').textContent = 'Preparing to rip…';
    $('rip-progress').hidden = true;
    $('rip-percent').hidden = true;
    $('rip-bar').style.width = '0%';
    $('rip-percent').textContent = '0%';

    const titleSpec = selection.includeExtras
      ? 'all'
      : String(lastScan.mainFeature.id);

    const result = await api.startRip({
      discIndex: 0,
      discName: lastScan.disc?.name ?? 'Disc',
      titleSpec,
    });

    if (!result.ok) {
      if (result.error.code === 'CANCELLED') return showState('disc');
      $('error-detail').textContent = result.error.message;
      return showState('error');
    }

    ripResult = result;
    const count = result.files.length;
    $('ripped-title').textContent = lastScan.disc?.name ?? 'Disc';
    $('ripped-meta').textContent =
      `${count} file${count === 1 ? '' : 's'} saved to ${folderName(result.destDir)}`;
    showState('ripped');
  }

  // --- Rip -> Trim: every ripped file becomes a source -------------
  // MakeMKV names its outputs after the titles it kept; match each ripped
  // file back to its scanned title (by that name) to recover duration /
  // codec / size. The main feature keeps the disc name; extras are
  // "<disc> — Extra 1", "— Extra 2", ... (rename to taste in Trim).
  function scanVideo(title) {
    if (!title?.video) return null;
    const [w, h] = String(title.video.resolution ?? '').split('x');
    return {
      codec: title.video.codec,
      width: Number(w) || null,
      height: Number(h) || null,
      fps: title.video.fps ?? null,
    };
  }

  function continueToTrim() {
    const discName = lastScan?.disc?.name ?? 'Disc';
    const byOutputName = new Map(
      (lastScan?.titles ?? []).map((t) => [t.outputFileName, t]),
    );
    const mainId = lastScan?.mainFeature?.id;

    const rows = ripResult.files.map((filePath, i) => {
      const base = filePath.split(/[\\/]/).pop();
      const title = byOutputName.get(base) ?? null;
      return { filePath, title, isMain: title ? title.id === mainId : i === 0 };
    });
    if (!rows.some((r) => r.isMain) && rows[0]) rows[0].isMain = true;

    let extraN = 0;
    let firstSourceId = null;
    for (const row of rows) {
      const t = row.title;
      const source = window.Sources.addDiscRip({
        name: row.isMain ? discName : `${discName} — Extra ${++extraN}`,
        filePath: row.filePath,
        durationSeconds: t?.durationSeconds ?? null,
        fps: t?.video?.fps ?? null,
        video: scanVideo(t),
        sizeBytes: t?.sizeBytes ?? null,
        disc: {
          volumeLabel: lastScan?.disc?.volumeLabel ?? null,
          titleId: t?.id ?? null,
        },
      });
      if (row.isMain || !firstSourceId) firstSourceId = source.id;
    }

    window.Router.go('trim');
    window.dispatchEvent(
      new CustomEvent('source:added', { detail: { sourceId: firstSourceId } }),
    );
  }

  // --- eject ---------------------------------------------------
  async function ejectDisc(btn) {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Ejecting…';
    try {
      await api.ejectDisc(discDevice);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
    // The tray's open now — reflect that by rescanning (lands on no-disc).
    scan();
  }

  // --- "I don't have a disc — work with files I already have" ------
  async function addExistingFiles() {
    const picked = await api.pickVideoFiles();
    if (picked.canceled || !picked.filePaths.length) return;

    const added = await window.Sources.addFiles(picked.filePaths);
    if (!added.length) return;

    window.Router.go('trim');
    window.dispatchEvent(
      new CustomEvent('source:added', { detail: { sourceId: added[0].id } }),
    );
  }

  // --- advanced options ---------------------------------------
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

  // --- wiring -----------------------------------------------
  $('btn-rescan').addEventListener('click', scan);
  $('btn-retry').addEventListener('click', scan);
  $('btn-rip').addEventListener('click', startRip);
  $('btn-rip-another').addEventListener('click', scan);
  $('btn-cancel-rip').addEventListener('click', async () => {
    await api.cancelRip();
    showState('disc');
  });
  $('btn-install-helper').addEventListener('click', () =>
    api.openMakemkvDownloadPage(),
  );
  $('btn-advanced').addEventListener('click', async () => {
    const panel = $('advanced-panel');
    const opening = panel.hidden;
    panel.hidden = !opening;
    $('btn-advanced').setAttribute('aria-expanded', String(opening));
    $('btn-advanced').textContent = opening
      ? 'Hide advanced options'
      : 'Advanced options';
    if (opening) await renderAdvanced();
  });
  $('btn-adv-change').addEventListener('click', changeWorkingDir);
  $('btn-change-folder').addEventListener('click', changeWorkingDir);
  $('btn-adv-reveal').addEventListener('click', () => api.revealWorkingDir());
  $('btn-continue-trim').addEventListener('click', continueToTrim);
  $('btn-use-files').addEventListener('click', addExistingFiles);
  $('btn-eject').addEventListener('click', (e) => ejectDisc(e.currentTarget));
  $('btn-eject-2').addEventListener('click', (e) => ejectDisc(e.currentTarget));

  // --- register with the router --------------------------------
  let scannedOnce = false;
  window.Router.register('rip', {
    onShow: () => {
      if (!scannedOnce) {
        scannedOnce = true;
        scan();
      }
    },
  });
})();

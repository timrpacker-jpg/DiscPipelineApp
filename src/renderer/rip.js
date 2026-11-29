// Rip screen. Runs in the sandboxed page; talks to the drive only through
// window.discPipeline.* (see src/preload.js / src/main.js).
//
// The disc view guesses what's on the disc (src/renderer/disc-classify.js):
// a movie, a TV series, or "not sure". The guess drives a grouped title
// list with a tick box and rename field per title, and a Movie / TV series
// / "Show everything" control so the user can overrule it. Only the ticked
// titles get ripped, each to its own file.

(function () {
  const api = window.discPipeline;
  const { humanDuration, humanBytes, folderName } = window.Fmt;
  const { analyzeDisc } = window.DiscClassify;
  const Store = window.Store;

  const screen = document.querySelector('.screen[data-screen="rip"]');
  const $ = (id) => document.getElementById(id);
  const sub = (name) => screen.querySelector(`.substate[data-substate="${name}"]`);

  const SUBSTATES = [
    'checking',
    'no-disc',
    'detected',
    'scanning',
    'disc',
    'ripping',
    'ripped',
    'error',
  ];
  let currentSubstate = null;
  function showState(name) {
    currentSubstate = name;
    for (const s of SUBSTATES) sub(s).hidden = s !== name;
  }

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    })[c]);
  const baseName = (p) =>
    p.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');

  // --- screen state -------------------------------------------------
  const selection = { includeSubtitles: true };
  let lastScan = null;
  let analysis = null; // analyzeDisc(...) for the current mode
  let mode = 'auto'; // 'film' | 'tv' | 'manual' once a disc is loaded
  const picks = new Map(); // titleId -> { checked, name, touchedCheck }
  const expandedGroups = new Set(); // group keys the user has un-collapsed
  let discDevice = null; // "F:" etc., for the eject button
  let workingDir = null;
  let freeBytes = null;

  // --- "Rip and Export" inline panel state ---------------------------
  // Format/quality/destination, chosen up front so rip and export can run
  // back to back with nothing left to click once ripping finishes.
  const exportChoice = { format: 'mkv', quality: 'high', cleanupSources: false };
  let exportPanelOpen = false;
  let exportDir = null;
  let exportFreeBytes = null;

  const titleById = (id) =>
    (lastScan?.titles ?? []).find((t) => t.id === id) ?? null;

  // Ticked titles, in the order they're shown.
  const checkedTitleIds = () =>
    analysis
      ? analysis.groups
          .flatMap((g) => g.titleIds)
          .filter((id) => picks.get(id)?.checked)
      : [];

  // --- rendering the disc view -----------------------------------
  function renderDisc(scan) {
    $('disc-title').textContent = scan.disc?.name || 'Untitled disc';
    const bits = [];
    if (scan.disc?.type) bits.push(scan.disc.type.replace(/ disc$/i, ''));
    const n = scan.titles?.length ?? 0;
    bits.push(`${n} title${n === 1 ? '' : 's'}`);
    $('disc-meta').textContent = bits.join('  ·  ');

    mode = 'auto';
    analysis = analyzeDisc(scan.titles, scan.disc, 'auto');
    mode = analysis.mode;

    expandedGroups.clear();
    picks.clear();
    for (const t of scan.titles ?? []) {
      picks.set(t.id, {
        checked: !!analysis.perTitle[t.id]?.checkedByDefault,
        name: '',
        touchedCheck: false,
      });
    }

    renderModeControl();
    renderTitleList();
    refreshSelection();
  }

  function setMode(next) {
    if (next === mode || !lastScan) return;
    mode = next;
    analysis = analyzeDisc(lastScan.titles, lastScan.disc, mode);
    // Titles the user hasn't touched adopt the new mode's default tick;
    // anything they've toggled by hand stays as they left it. Typed names
    // always stick.
    for (const t of lastScan.titles ?? []) {
      const p = picks.get(t.id);
      if (p && !p.touchedCheck) {
        p.checked = !!analysis.perTitle[t.id]?.checkedByDefault;
      }
    }
    renderModeControl();
    renderTitleList();
    refreshSelection();
  }

  function renderModeControl() {
    for (const btn of $('mode-control').children) {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    }
    $('mode-hint').textContent = modeHint();
  }

  function modeHint() {
    const detected = analysis.shape === 'unclear' ? 'manual' : analysis.shape;
    const guessed = mode === detected;
    const countOf = (key) =>
      analysis.groups.find((g) => g.key === key)?.titleIds.length ?? 0;

    if (mode === 'film') {
      const others = countOf('extras') + countOf('other');
      return guessed
        ? `Looks like a movie — the main feature, plus ${others} other title${others === 1 ? '' : 's'}.`
        : 'Reading this disc as a movie.';
    }
    if (mode === 'tv') {
      const eps = countOf('episodes');
      return guessed
        ? `Looks like a TV disc — ${eps} episode${eps === 1 ? '' : 's'}.`
        : `Reading this disc as a TV series — ${eps} episode${eps === 1 ? '' : 's'}.`;
    }
    return guessed
      ? "Not sure what's on this disc — tick the titles you want to keep."
      : 'Showing every title on the disc.';
  }

  function renderTitleList() {
    const wrap = $('title-list');
    wrap.innerHTML = '';
    for (const group of analysis.groups) {
      const collapsed = group.collapsed && !expandedGroups.has(group.key);

      const g = document.createElement('div');
      g.className = 'title-group';

      const head = document.createElement('div');
      head.className = 'title-group-head';
      head.innerHTML =
        `<span class="title-group-label">${escapeHtml(group.label)}</span>` +
        `<span class="title-group-count">${group.titleIds.length}</span>`;
      if (group.collapsed) {
        const toggle = document.createElement('button');
        toggle.className = 'title-group-toggle';
        toggle.textContent = collapsed ? 'Show' : 'Hide';
        toggle.addEventListener('click', () => {
          if (collapsed) expandedGroups.add(group.key);
          else expandedGroups.delete(group.key);
          renderTitleList();
        });
        head.appendChild(toggle);
      }
      g.appendChild(head);

      if (!collapsed) {
        const rows = document.createElement('div');
        rows.className = 'title-group-rows';
        for (const id of group.titleIds) rows.appendChild(renderTitleRow(id));
        g.appendChild(rows);
      }
      wrap.appendChild(g);
    }
  }

  function renderTitleRow(id) {
    const t = titleById(id);
    const info = analysis.perTitle[id];
    const pick = picks.get(id);

    const row = document.createElement('div');
    row.className = 'title-row' + (pick.checked ? ' checked' : '');

    const box = document.createElement('button');
    box.className = 'title-check' + (pick.checked ? ' on' : '');
    box.type = 'button';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(pick.checked));
    box.setAttribute('aria-label', `Keep ${info.label}`);

    const main = document.createElement('div');
    main.className = 'title-row-main';
    const dur = humanDuration(t?.durationSeconds) || 'unknown length';
    const ch = t?.chapterCount
      ? ` · ${t.chapterCount} chapter${t.chapterCount === 1 ? '' : 's'}`
      : '';
    main.innerHTML =
      `<div class="title-row-top">` +
      `<span class="title-row-label">${escapeHtml(info.label)}</span>` +
      `<span class="title-row-dur">${escapeHtml(dur)}${ch}</span>` +
      `</div>` +
      (info.guess
        ? `<div class="title-row-guess">${escapeHtml(info.guess)}</div>`
        : '');

    const name = document.createElement('input');
    name.className = 'title-row-name';
    name.type = 'text';
    name.value = pick.name;
    name.placeholder = info.suggestedName || 'Name this title';
    name.addEventListener('input', () => {
      pick.name = name.value;
    });
    // don't let clicks/keys in the name field toggle the row
    for (const ev of ['click', 'keydown', 'mousedown']) {
      name.addEventListener(ev, (e) => e.stopPropagation());
    }
    main.appendChild(name);

    const toggle = () => {
      pick.checked = !pick.checked;
      pick.touchedCheck = true;
      row.classList.toggle('checked', pick.checked);
      box.classList.toggle('on', pick.checked);
      box.setAttribute('aria-checked', String(pick.checked));
      refreshSelection();
    };
    box.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle();
    });
    row.addEventListener('click', toggle);

    row.appendChild(box);
    row.appendChild(main);
    return row;
  }

  // rip-button label + space check, without redrawing the list (keeps
  // focus in a rename field the user might be typing in)
  function refreshSelection() {
    const n = checkedTitleIds().length;
    $('btn-rip').textContent = ripLabel(n);
    $('btn-rip-export-start').textContent = ripExportLabel(n);
    updateSpaceCheck();
    renderExportPanel();
  }

  function ripLabel(n) {
    if (n === 0) return 'Rip';
    if (mode === 'tv') return n === 1 ? 'Rip 1 Episode' : `Rip ${n} Episodes`;
    if (mode === 'film' && n === 1) return 'Rip This Movie';
    return n === 1 ? 'Rip 1 Title' : `Rip ${n} Titles`;
  }

  // Same counting logic as ripLabel, just naming the skip-Trim path.
  function ripExportLabel(n) {
    if (n === 0) return 'Rip and Export';
    if (mode === 'tv') return n === 1 ? 'Rip and Export 1 Episode' : `Rip and Export ${n} Episodes`;
    if (mode === 'film' && n === 1) return 'Rip and Export This Movie';
    return n === 1 ? 'Rip and Export 1 Title' : `Rip and Export ${n} Titles`;
  }

  // --- size/time estimates for the export panel -----------------------
  // Same formula Export itself uses (src/renderer/export.js), just fed
  // from scanned titles instead of trimmed clips. Every title here is
  // kept in full (nothing's been cut), so there's no partial-clip ratio
  // to account for -- the whole title's size is what's in play.
  const REENCODE_BPS_720P = { high: 500_000, medium: 250_000, small: 90_000 };
  const PIXELS_720P = 1280 * 720;

  function reencodeTimeFactor(q) {
    return q === 'high' ? 1.4 : q === 'medium' ? 0.7 : 0.5;
  }

  function losslessBytesForTitles(titles) {
    return titles.reduce((sum, t) => sum + (t?.sizeBytes ?? 0), 0);
  }

  function estimateBytesForTitles(quality, titles) {
    if (quality === 'lossless') return losslessBytesForTitles(titles);
    const bps720 = REENCODE_BPS_720P[quality] ?? REENCODE_BPS_720P.medium;
    let bytes = 0;
    for (const t of titles) {
      const v = scanVideo(t);
      const px = (v?.width ?? 1280) * (v?.height ?? 720);
      const scale = quality === 'small' ? 1 : px / PIXELS_720P;
      bytes += bps720 * Math.max(0.15, scale) * (t?.durationSeconds ?? 0);
    }
    return Math.min(bytes, losslessBytesForTitles(titles) * 0.95);
  }

  // --- the export panel itself -----------------------------------
  function renderExportPanel() {
    if (!exportPanelOpen) return;
    const titles = checkedTitleIds().map(titleById).filter(Boolean);

    const losslessLock = exportChoice.quality === 'lossless';
    $('rx-format-note').hidden = !losslessLock;
    for (const btn of $('rx-format-toggle').children) {
      const isMkv = btn.dataset.format === 'mkv';
      btn.disabled = losslessLock && !isMkv;
      btn.classList.toggle(
        'selected',
        losslessLock ? isMkv : btn.dataset.format === exportChoice.format,
      );
    }

    for (const row of $('rx-quality-list').children) {
      const q = row.dataset.quality;
      row.classList.toggle('selected', q === exportChoice.quality);
      row.querySelector('.quality-radio').classList.toggle('selected', q === exportChoice.quality);
      const bytes = estimateBytesForTitles(q, titles);
      row.querySelector('.quality-size').textContent =
        q === 'lossless' ? humanBytes(bytes) : `~${humanBytes(bytes)}`;
    }

    $('rx-dest').textContent = exportDir ? folderName(exportDir) : '—';
    $('rx-toggle-cleanup').classList.toggle('on', exportChoice.cleanupSources);
    $('rx-toggle-cleanup').setAttribute('aria-checked', String(exportChoice.cleanupSources));

    const totalSec = titles.reduce((s, t) => s + (t?.durationSeconds ?? 0), 0);
    const bytes = estimateBytesForTitles(exportChoice.quality, titles);
    const timeGuess =
      exportChoice.quality === 'lossless'
        ? 'a few minutes'
        : `about ${humanDuration(totalSec * reencodeTimeFactor(exportChoice.quality))}`;
    $('rx-est').textContent = titles.length
      ? `${timeGuess[0].toUpperCase()}${timeGuess.slice(1)} · ${humanBytes(bytes)} total (plus ripping time)`
      : '—';

    const spaceBad = exportFreeBytes != null && exportFreeBytes - bytes < 5 * 1024 ** 3;
    $('rx-banner').hidden = !spaceBad;
    if (spaceBad) {
      $('rx-banner-text').innerHTML =
        `<b>Not enough room in ${escapeHtml(folderName(exportDir))}.</b> This needs about ` +
        `${humanBytes(bytes)} and the drive would be left too full. Pick a folder with more space.`;
    }

    $('btn-rip-export-start').disabled = !titles.length || spaceBad || !exportDir;
  }

  async function refreshExportDir() {
    try {
      const s = await api.getExportDirStatus();
      exportDir = s.exportDir;
      exportFreeBytes = s.freeBytes;
    } catch {
      exportDir = null;
      exportFreeBytes = null;
    }
  }

  // Inline, non-modal. The rule isn't "does it fit" — it's "will the
  // drive still have safe room left afterwards". See src/settings.js.
  async function updateSpaceCheck() {
    const chosen = checkedTitleIds();
    const needed = chosen.reduce(
      (sum, id) => sum + (titleById(id)?.sizeBytes ?? 0),
      0,
    );
    const banner = $('banner-space');

    const setRipDisabled = (v) => {
      $('btn-rip').disabled = v;
      $('btn-rip-export-toggle').disabled = v;
    };

    if (chosen.length === 0) {
      banner.hidden = true;
      setRipDisabled(true);
      return;
    }
    if (!needed) {
      banner.hidden = true;
      setRipDisabled(false);
      return;
    }

    const check = await api.checkSpace(needed);
    workingDir = check.workingDir ?? workingDir;
    freeBytes = check.freeBytes ?? freeBytes;

    if (check.ok) {
      banner.hidden = true;
      setRipDisabled(false);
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
    setRipDisabled(true);
  }

  // --- switches -------------------------------------------------
  function wireSwitch(el, key) {
    el.addEventListener('click', () => {
      selection[key] = !selection[key];
      el.classList.toggle('on', selection[key]);
      el.setAttribute('aria-checked', String(selection[key]));
    });
  }
  wireSwitch($('toggle-subs'), 'includeSubtitles');

  $('mode-control').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (btn) setMode(btn.dataset.mode);
  });

  // --- presence check --------------------------------------------
  // A fast, OS-level "is there a disc in the drive" check. This is the
  // ONLY thing that runs automatically — actually reading the disc with
  // MakeMKV (scan(), below) happens only when the user clicks Access Disc.
  async function readPresence() {
    const [presence, makemkvInfo] = await Promise.all([
      api.checkDiscPresence(),
      api.locateMakemkv().catch(() => ({ path: null })),
    ]);
    return { presence, makemkvMissing: !makemkvInfo?.path };
  }

  function applyPresence({ presence, makemkvMissing }) {
    // The check itself failed or timed out (busy drive) — that says nothing
    // about whether a disc is there, so leave the screen as it is. Only the
    // "checking…" spinner needs resolving, so it can't hang forever.
    if (presence.unknown) {
      if (currentSubstate === 'checking') showState('no-disc');
      return;
    }
    if (!presence.hasDisc) {
      $('banner-setup-nodisc').hidden = !makemkvMissing;
      if (currentSubstate !== 'no-disc') showState('no-disc');
      return;
    }
    discDevice = presence.device ?? null;
    $('detected-title').textContent = presence.discName || 'Disc detected';
    $('banner-setup-detected').hidden = !makemkvMissing;
    if (currentSubstate !== 'detected') showState('detected');
  }

  // User-facing: "Check again", first load, etc. — shows a brief spinner.
  async function checkPresence() {
    showState('checking');
    applyPresence(await readPresence());
  }

  // Runs quietly every couple of seconds so inserting or ejecting a disc
  // while the app just sits there is picked up on its own — no click
  // needed. Only does anything while the Rip screen is actually showing
  // the no-disc/detected waiting screens; a no-op (no OS call at all)
  // everywhere else, including mid-scan or mid-rip.
  let pollBusy = false;
  setInterval(async () => {
    if (pollBusy) return;
    if (window.Router.current !== 'rip') return;
    const startedIn = currentSubstate;
    if (startedIn !== 'no-disc' && startedIn !== 'detected') return;
    pollBusy = true;
    try {
      const result = await readPresence();
      // Only act if nothing else moved the screen on while this was in
      // flight (e.g. the user clicked Access Disc) — a stale poll result
      // must never yank the screen back mid-scan.
      if (currentSubstate === startedIn) applyPresence(result);
    } finally {
      pollBusy = false;
    }
  }, 2000);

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
        $('mode-control').hidden = true;
        $('mode-hint').hidden = true;
        $('title-list').innerHTML = '';
        $('banner-setup').hidden = false;
        $('banner-space').hidden = true;
        $('btn-rip').disabled = true;
        $('btn-rip-export-toggle').disabled = true;
        return;
      }

      $('banner-setup').hidden = true;
      $('mode-control').hidden = false;
      $('mode-hint').hidden = false;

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
    const pct = p.overallPercent ?? p.percent ?? 0;
    // The bar appears once the first write starts (the analyze/decrypt pass
    // has its own scale and would make it jump backwards). On a multi-title
    // rip it then stays put through each title's prep gap.
    const show = saving || pct > 0;
    $('rip-progress').hidden = !show;
    $('rip-percent').hidden = !show;
    if (show) {
      $('rip-bar').style.width = `${pct}%`;
      $('rip-percent').textContent = `${pct}%`;
    }
    if (saving) {
      $('rip-task').textContent =
        p.titleTotal > 1
          ? `Saving video ${p.titleIndex + 1} of ${p.titleTotal}…`
          : 'Saving the video…';
    } else {
      $('rip-task').textContent =
        p.titleTotal > 1
          ? `Preparing video ${p.titleIndex + 1} of ${p.titleTotal}…`
          : p.task || 'Preparing to rip…';
    }
  });

  api.onRipError((e) => {
    $('error-detail').textContent = e.message;
    showState('error');
  });

  // andThen: 'trim' (default) shows the "ripped" confirmation screen and
  // waits for "Continue to Trim". 'export' is the one-step "Rip and
  // Export" path: skip that confirmation and go straight to Export the
  // moment the rip finishes, on the full untrimmed clip(s).
  async function startRip(andThen = 'trim') {
    const titleIds = checkedTitleIds();
    if (!titleIds.length) return;

    showState('ripping');
    $('rip-title').textContent = `Ripping ${lastScan.disc?.name ?? 'disc'}`;
    $('rip-task').textContent = 'Preparing to rip…';
    $('rip-progress').hidden = true;
    $('rip-percent').hidden = true;
    $('rip-bar').style.width = '0%';
    $('rip-percent').textContent = '0%';

    // We already know what MakeMKV will name each output (from the scan)
    // — send it along so a re-rip into a folder that already has these
    // files doesn't get silently reported as "0 files" (see makemkv.js).
    const outputFileNames = titleIds.map((id) => titleById(id)?.outputFileName || null);

    // Whatever name is showing for each title right now (typed, or the
    // suggested placeholder) is what the file should be called once it's
    // ripped — not MakeMKV's own naming. See makemkv.js's ripManyTitles.
    const desiredNames = titleIds.map(
      (id) => picks.get(id)?.name?.trim() || analysis?.perTitle[id]?.suggestedName || null,
    );

    const result = await api.startRip({
      discIndex: 0,
      discName: lastScan.disc?.name ?? 'Disc',
      titleIds,
      outputFileNames,
      desiredNames,
    });

    if (!result.ok) {
      if (result.error.code === 'CANCELLED') return showState('disc');
      $('error-detail').textContent = result.error.message;
      return showState('error');
    }

    ripResult = result;

    if (andThen === 'export') {
      continueToExport();
      return;
    }

    const count = result.files.length;
    $('ripped-title').textContent = lastScan.disc?.name ?? 'Disc';
    $('ripped-meta').textContent =
      `${count} file${count === 1 ? '' : 's'} saved to ${folderName(result.destDir)}`;
    showState('ripped');
  }

  // --- every ripped file becomes a source ---------------------------
  // MakeMKV names its outputs after the titles it kept; match each ripped
  // file back to its scanned title (by that name) to recover duration /
  // codec / size and the name the user chose or we suggested. Shared by
  // both the "Continue to Trim" button and the one-step "Rip and Export"
  // path — each source comes with its own full-length, untrimmed clip
  // (see Project.addSource), which is exactly what "no trim" means.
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

  function registerRippedSources() {
    const byOutputName = new Map(
      (lastScan?.titles ?? []).map((t) => [t.outputFileName, t]),
    );
    const per = analysis?.perTitle ?? {};
    const chosenIds = checkedTitleIds();

    const rows = (ripResult?.files ?? []).map((filePath, i) => {
      const base = filePath.split(/[\\/]/).pop();
      const title = byOutputName.get(base) ?? titleById(chosenIds[i]) ?? null;
      return { filePath, title };
    });

    let firstSourceId = null;
    rows.forEach((row, i) => {
      const t = row.title;
      const info = t ? per[t.id] : null;
      const typed = t ? picks.get(t.id)?.name?.trim() : '';
      const name = typed || info?.suggestedName || baseName(row.filePath);

      const source = window.Sources.addDiscRip({
        name,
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
      if (i === 0) firstSourceId = source.id;
    });

    return { firstSourceId, count: rows.length };
  }

  function continueToTrim() {
    const { firstSourceId } = registerRippedSources();
    window.Router.go('trim');
    window.dispatchEvent(
      new CustomEvent('source:added', { detail: { sourceId: firstSourceId } }),
    );
  }

  // One-step "Rip and Export": register the untrimmed sources, then go
  // straight to Export instead of Trim. Ripping more than one title (a
  // batch of TV episodes, say) defaults the output to one file per
  // segment rather than merging them all into one blob -- merging is
  // still one click away on Export/Trim if that's actually wanted.
  function continueToExport() {
    const { firstSourceId, count } = registerRippedSources();
    if (count > 1) Store.project.outputMode = 'per-segment';
    // The settings were already chosen back on the Rip screen's panel —
    // queue them so Export runs immediately instead of showing its own
    // setup form and waiting for another click.
    window.Export.queueAutoRun({ ...exportChoice });
    window.Router.go('export');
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
    // The tray's open now — reflect that with the quick presence check,
    // not a full re-access.
    checkPresence();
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
  $('btn-rescan').addEventListener('click', checkPresence);
  $('btn-retry').addEventListener('click', scan);
  $('btn-rip').addEventListener('click', () => startRip('trim'));
  $('btn-rip-another').addEventListener('click', checkPresence);
  $('btn-rip-export-toggle').addEventListener('click', async () => {
    const panel = $('rip-export-panel');
    const opening = panel.hidden;
    panel.hidden = !opening;
    exportPanelOpen = opening;
    $('btn-rip-export-toggle').setAttribute('aria-expanded', String(opening));
    $('btn-rip-export-toggle').textContent = opening
      ? 'Hide export options'
      : 'Rip and Export';
    if (opening) {
      await refreshExportDir();
      renderExportPanel();
    }
  });
  $('rx-format-toggle').addEventListener('click', (e) => {
    const f = e.target.closest('[data-format]');
    if (f && !f.disabled) {
      exportChoice.format = f.dataset.format;
      renderExportPanel();
    }
  });
  $('rx-quality-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-quality]');
    if (row) {
      exportChoice.quality = row.dataset.quality;
      if (exportChoice.quality === 'lossless') exportChoice.format = 'mkv';
      renderExportPanel();
    }
  });
  $('rx-toggle-cleanup').addEventListener('click', () => {
    exportChoice.cleanupSources = !exportChoice.cleanupSources;
    renderExportPanel();
  });
  $('rx-change-dir').addEventListener('click', async () => {
    const r = await api.chooseExportDir();
    if (r.canceled) return;
    exportDir = r.exportDir;
    exportFreeBytes = r.freeBytes;
    renderExportPanel();
  });
  $('btn-rip-export-start').addEventListener('click', () => startRip('export'));
  $('btn-access-disc').addEventListener('click', scan);
  $('btn-cancel-rip').addEventListener('click', async () => {
    await api.cancelRip();
    showState('disc');
  });
  for (const id of ['btn-install-helper', 'btn-install-helper-nodisc', 'btn-install-helper-detected']) {
    $(id).addEventListener('click', () => api.openMakemkvDownloadPage());
  }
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
  $('btn-reveal-rip').addEventListener('click', () => {
    if (ripResult?.destDir) api.revealRipDestDir(ripResult.destDir);
  });
  $('btn-use-files').addEventListener('click', addExistingFiles);
  $('btn-eject').addEventListener('click', (e) => ejectDisc(e.currentTarget));
  $('btn-eject-2').addEventListener('click', (e) => ejectDisc(e.currentTarget));
  $('btn-eject-detected').addEventListener('click', (e) => ejectDisc(e.currentTarget));

  // --- register with the router --------------------------------
  // The app never touches the drive on its own — checkPresence() is a
  // fast OS-level check, not a MakeMKV read. Accessing the disc itself
  // only happens when the user clicks Access Disc.
  let checkedOnce = false;
  window.Router.register('rip', {
    onShow: () => {
      if (!checkedOnce) {
        checkedOnce = true;
        checkPresence();
      }
    },
  });
})();

// Export screen. Reads the project's ordered clips + outputMode, lets the
// user pick format/quality/destination, and drives the export in the main
// process (src/exporter.js) with progress.

(function () {
  const api = window.discPipeline;
  const { timecode, humanBytes, humanDuration, folderName } = window.Fmt;
  const P = window.Project;
  const Store = window.Store;

  const screen = document.querySelector('.screen[data-screen="export"]');
  const $ = (id) => document.getElementById(id);
  const sub = (name) => screen.querySelector(`.substate[data-substate="${name}"]`);

  const SUBSTATES = ['setup', 'exporting', 'done', 'error'];
  function showState(name) {
    for (const s of SUBSTATES) sub(s).hidden = s !== name;
  }

  // The export itself runs in the main process, independent of whatever
  // screen the renderer happens to be showing — navigating to Trim and
  // back doesn't touch it. `phase` is this screen's memory of what's
  // actually going on, so returning to Export reflects reality (still
  // running, finished, failed) instead of always resetting to a blank
  // setup form as if nothing had happened.
  let phase = 'idle'; // 'idle' | 'exporting' | 'done' | 'error'

  // onClash: what to do when a file with the output's name is already in
  // the folder — 'replace' (old file to the Recycle Bin / Trash) or 'keep'
  // (save as "Name (2)"). Only matters when the screen shows a clash, and
  // the screen always shows it before Export is clicked.
  const choice = { format: 'mkv', quality: 'high', cleanupSources: false, onClash: 'replace' };
  const BIN = /Mac/i.test(navigator.platform) ? 'Trash' : 'Recycle Bin';
  // Set by the Rip screen's "Rip and Export" panel — those settings were
  // already chosen before ripping started, so the next time this screen
  // shows, skip the setup form entirely and just run.
  let pendingAutoRun = null;
  let exportDir = null;
  let freeBytes = null;

  // --- turn the project into export jobs --------------------
  // One job per output file. Merged -> a single job with every clip.
  function buildJobs() {
    const project = Store.project;
    if (!project) return [];
    const ordered = P.orderedClips(project);
    const clipInfo = (clip) => {
      const source = P.sourceById(project, clip.sourceId);
      return {
        name: P.clipDisplayName(project, clip),
        srcPath: source?.filePath,
        sourceId: clip.sourceId,
        startSeconds: clip.startSeconds,
        endSeconds: clip.endSeconds,
        chapterOffsets: P.chapterOffsetsForClip(project, clip.id),
      };
    };

    if (project.outputMode === 'merged') {
      const clips = ordered.map(clipInfo);
      return [{ name: clips[0]?.name ?? 'Export', clips }];
    }
    return ordered.map((clip) => {
      const c = clipInfo(clip);
      return { name: c.name, clips: [c] };
    });
  }

  // The jobs as the main process wants them.
  const jobsForMain = (jobs) =>
    jobs.map((j) => ({
      name: j.name,
      clips: j.clips.map((c) => ({
        srcPath: c.srcPath,
        startSeconds: c.startSeconds,
        endSeconds: c.endSeconds,
        chapterOffsets: c.chapterOffsets,
      })),
    }));

  // --- name clashes ------------------------------------------
  // Asked of the main process (it can see the folder): which outputs would
  // replace a file already there, and what "Keep both" would call them.
  let clashes = []; // outputs that would replace an existing file
  let keepRenames = []; // what "Keep both" would save them as
  let clashSeq = 0;

  async function refreshClashes() {
    const seq = ++clashSeq;
    const jobs = buildJobs();
    let replaceOuts = [];
    let keepOuts = [];
    if (jobs.length && exportDir) {
      const opts = { jobs: jobsForMain(jobs), format: choice.format, quality: choice.quality };
      [replaceOuts, keepOuts] = await Promise.all(
        ['replace', 'keep'].map((onClash) =>
          api
            .checkExportNames({ ...opts, onClash })
            .then((r) => r?.outputs ?? [])
            .catch(() => []),
        ),
      );
    }
    if (seq !== clashSeq) return; // settings changed while we were asking
    renderTracks(replaceOuts);
    clashes = replaceOuts.filter((o) => o.replaces);
    keepRenames = keepOuts.filter((o) => o.renamedFrom);
    renderClash();
  }

  // "Keeps all 3 audio tracks and 2 subtitle tracks", or what can't be kept.
  function renderTracks(outputs) {
    const label = choice.quality === 'lossless' ? 'MKV' : choice.format.toUpperCase();
    const note = window.Estimate.trackNote(
      outputs.map((o) => o.tracks),
      label,
      { merged: Store.project?.outputMode === 'merged' },
    );
    const el = $('export-tracks');
    el.hidden = !note;
    if (!note) return;
    el.textContent = note.text;
    el.classList.toggle('warn', note.warn);
  }

  function renderClash() {
    const box = $('export-clash');
    box.hidden = clashes.length === 0;
    if (!clashes.length) {
      $('btn-export').textContent = 'Export';
      return;
    }
    const one = clashes.length === 1;
    const where = escapeHtml(folderName(exportDir));
    $('export-clash-text').innerHTML = one
      ? `<b>${escapeHtml(clashes[0].fileName)}</b> is already in ${where}.`
      : `<b>${clashes.length} files</b> with these names are already in ${where}: ` +
        clashes.map((c) => escapeHtml(c.fileName)).join(', ') + '.';

    for (const btn of $('export-clash-choice').children) {
      btn.classList.toggle('selected', btn.dataset.clash === choice.onClash);
    }

    if (choice.onClash === 'replace') {
      let text =
        `The old ${one ? 'file goes' : 'files go'} to the ${BIN} once the new ` +
        `${one ? 'one has' : 'ones have'} finished — nothing changes if the export fails.`;
      if (clashes.some((c) => c.isSource)) {
        text +=
          ' This includes the video you’re exporting from: it’s swapped for the new ' +
          'version and removed from Trim.';
      }
      $('export-clash-sub').textContent = text;
      $('btn-export').textContent = 'Export and Replace';
    } else {
      $('export-clash-sub').innerHTML =
        'Saved as ' + keepRenames.map((r) => `<b>${escapeHtml(r.fileName)}</b>`).join(', ') + ' instead.';
      $('btn-export').textContent = 'Export';
    }
  }

  $('export-clash-choice').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-clash]');
    if (!btn) return;
    choice.onClash = btn.dataset.clash;
    renderClash();
  });

  // Lossless can only stream-copy-concat clips whose sources share a codec.
  function losslessMergeConflict(jobs) {
    if (choice.quality !== 'lossless' || Store.project?.outputMode !== 'merged') {
      return null;
    }
    const project = Store.project;
    const codecs = new Set();
    for (const clip of P.orderedClips(project)) {
      const s = P.sourceById(project, clip.sourceId);
      codecs.add(`${s?.video?.codec ?? '?'}@${s?.video?.width ?? '?'}x${s?.video?.height ?? '?'}`);
    }
    return codecs.size > 1
      ? 'These clips are in different formats and can’t be joined without re-encoding. Choose High (or another quality), or switch to One File Per Segment in Trim.'
      : null;
  }

  // --- render the setup form -------------------------------
  function render() {
    const project = Store.project;
    if (!project) return;
    const ordered = P.orderedClips(project);
    const merged = project.outputMode === 'merged';
    const jobs = buildJobs();

    // heading + subtitle
    $('export-heading').textContent = merged
      ? 'Export 1 File'
      : `Export ${ordered.length} File${ordered.length === 1 ? '' : 's'}`;
    const names = [...new Set(jobs.map((j) => j.name))];
    $('export-sub').innerHTML = names.map((n) => `<b>${escapeHtml(n)}</b>`).join(', ');

    // format buttons — lossless forces MKV
    const losslessLock = choice.quality === 'lossless';
    $('format-note').hidden = !losslessLock;
    for (const btn of $('format-toggle').children) {
      const isMkv = btn.dataset.format === 'mkv';
      btn.disabled = losslessLock && !isMkv;
      btn.classList.toggle(
        'selected',
        losslessLock ? isMkv : btn.dataset.format === choice.format,
      );
    }

    // quality rows + size estimates
    const clips = project.clips;
    for (const row of $('quality-list').children) {
      const q = row.dataset.quality;
      row.classList.toggle('selected', q === choice.quality);
      row.querySelector('.quality-radio').classList.toggle('selected', q === choice.quality);
      const bytes = estimateBytes(q, clips);
      row.querySelector('.quality-size').textContent =
        q === 'lossless' ? humanBytes(bytes) : `~${humanBytes(bytes)}`;
    }

    // destination
    $('export-dest').textContent = exportDir ? folderName(exportDir) : '—';

    // estimate line + space check
    const totalSec = clips.reduce((s, c) => s + (c.endSeconds - c.startSeconds), 0);
    const bytes = estimateBytes(choice.quality, clips);
    const timeGuess =
      choice.quality === 'lossless'
        ? 'a few minutes'
        : `about ${humanDuration(totalSec * window.Estimate.timeFactor(choice.quality))}`;
    $('export-est').textContent = `${cap(timeGuess)} · ${humanBytes(bytes)} total`;

    const conflict = losslessMergeConflict(jobs);
    const spaceBad =
      freeBytes != null && freeBytes - bytes < 5 * 1024 ** 3;

    $('banner-export').hidden = !(conflict || spaceBad);
    if (conflict) $('banner-export-text').textContent = conflict;
    else if (spaceBad) {
      $('banner-export-text').innerHTML =
        `<b>Not enough room in ${escapeHtml(folderName(exportDir))}.</b> ` +
        `This needs about ${humanBytes(bytes)} and the drive would be left too full. ` +
        `Pick a folder on a drive with more space.`;
    }

    $('btn-export').disabled = !!conflict || spaceBad || !exportDir;
    refreshClashes();
  }

  // Sizes come from window.Estimate (estimate.js), shared with Batch.
  const itemFor = (s) => ({
    sizeBytes: s?.sizeBytes,
    durationSeconds: s?.durationSeconds,
    width: s?.video?.width,
    height: s?.video?.height,
  });

  function losslessBytes(clips) {
    const bySource = new Map(Store.project.sources.map((s) => [s.id, s]));
    return clips.reduce(
      (sum, c) =>
        sum + window.Estimate.losslessBytes(itemFor(bySource.get(c.sourceId)), c.endSeconds - c.startSeconds),
      0,
    );
  }

  function estimateBytes(quality, clips) {
    if (quality === 'lossless') return losslessBytes(clips);
    const bySource = new Map(Store.project.sources.map((s) => [s.id, s]));
    const bytes = clips.reduce(
      (sum, c) =>
        sum +
        window.Estimate.reencodeBytes(quality, itemFor(bySource.get(c.sourceId)), c.endSeconds - c.startSeconds),
      0,
    );
    // never estimate above lossless
    return Math.min(bytes, losslessBytes(clips) * 0.95);
  }

  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    })[c]);

  // --- wiring ---------------------------------------------
  $('format-toggle').addEventListener('click', (e) => {
    const f = e.target.closest('[data-format]');
    if (f && !f.disabled) {
      choice.format = f.dataset.format;
      render();
    }
  });

  $('quality-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-quality]');
    if (row) {
      choice.quality = row.dataset.quality;
      if (choice.quality === 'lossless') choice.format = 'mkv';
      render();
    }
  });

  async function refreshDir() {
    try {
      const s = await api.getExportDirStatus();
      exportDir = s.exportDir;
      freeBytes = s.freeBytes;
    } catch {
      exportDir = null;
      freeBytes = null;
    }
  }

  $('toggle-cleanup').addEventListener('click', () => {
    choice.cleanupSources = !choice.cleanupSources;
    $('toggle-cleanup').classList.toggle('on', choice.cleanupSources);
    $('toggle-cleanup').setAttribute('aria-checked', String(choice.cleanupSources));
  });

  $('btn-change-export-dir').addEventListener('click', async () => {
    const r = await api.chooseExportDir();
    if (r.canceled) return;
    exportDir = r.exportDir;
    freeBytes = r.freeBytes;
    render();
  });

  // --- run the export ------------------------------------
  api.onExportProgress(({ percent }) => {
    if (percent == null) return;
    $('export-bar').style.width = `${percent}%`;
    $('export-percent').textContent = `${percent}%`;
  });
  // A plain headline, which file it was on, whether the folder was touched,
  // and the raw technical text folded away under "Show details".
  function showError(e) {
    phase = 'error';
    $('export-error-detail').textContent = e?.message || 'Something went wrong.';
    $('export-error-file').hidden = !e?.fileName;
    $('export-error-file').textContent = e?.fileName ? `While making “${e.fileName}”.` : '';
    $('export-error-folder').textContent = e?.folderChanged
      ? 'Some files may already have been saved or replaced — check the folder.'
      : 'Nothing in your export folder was changed.';
    const tech = e?.detail && e.detail !== e.message ? e.detail : '';
    $('export-error-more').hidden = !tech;
    $('export-error-more').open = false;
    $('export-error-tech').textContent = tech;
    showState('error');
  }

  api.onExportError((e) => {
    if (e?.code === 'CANCELLED') return; // Cancel already put the form back
    showError(e);
  });

  // Shared by the setup form's Export button AND the "Rip and Export"
  // auto-run path (queueAutoRun, below) — same run, same jobs, same
  // progress/done/error handling either way.
  //
  // `auto`: the Rip and Export path, where nobody is looking at this screen
  // to confirm a replace — there, a name clash always keeps both.
  let lastRunAuto = false;
  async function runExport({ auto = false } = {}) {
    const jobs = buildJobs();
    if (!jobs.length) return;
    lastRunAuto = auto;

    phase = 'exporting';
    showState('exporting');
    $('export-bar').style.width = '0%';
    $('export-percent').textContent = '0%';
    $('exporting-sub').textContent =
      choice.quality === 'lossless'
        ? 'Copying and joining — this is quick.'
        : 'Re-encoding — this can take a while.';

    const result = await api.startExport({
      jobs: jobsForMain(jobs),
      format: choice.format,
      quality: choice.quality,
      onClash: auto ? 'keep' : choice.onClash,
    });

    if (!result.ok) {
      if (result.error.code === 'CANCELLED') {
        phase = 'idle';
        return showState('setup');
      }
      return showError(result.error);
    }

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const n = result.files.length;
    let doneText = `${plural(n, 'file')} saved to ${folderName(result.destDir)}`;
    const replaced = result.replaced ?? [];
    if (replaced.length) {
      doneText += ` · ${plural(replaced.length, 'old file')} moved to the ${BIN}`;
    }

    // A source whose file was just replaced now points at a different
    // (usually shorter) video, so its cuts no longer match — take it out.
    const removedFromTrim = removeReplacedSources(replaced);
    if (removedFromTrim) {
      doneText += ` · ${plural(removedFromTrim, 'replaced video')} removed from Trim`;
    }

    if (choice.cleanupSources) {
      const removedCount = await cleanupRippedSources(result.files);
      if (removedCount != null) {
        doneText += ` · ${plural(removedCount, 'ripped file')} removed`;
      }
    }

    const lines = [escapeHtml(doneText)];
    for (const k of result.keptBoth ?? []) {
      lines.push(
        k.reason === 'kept both'
          ? `Saved as <b>${escapeHtml(k.savedAs)}</b> — ${escapeHtml(k.wanted)} was already there.`
          : `Saved as <b>${escapeHtml(k.savedAs)}</b> because ${escapeHtml(k.reason)}.`,
      );
    }

    phase = 'done';
    $('done-sub').innerHTML = lines.join('<br>');
    showState('done');
  }
  $('btn-export').addEventListener('click', () => runExport());

  // Windows and macOS file names aren't case-sensitive.
  const samePathKey = (p) => String(p).replace(/\\/g, '/').toLowerCase();

  function removeReplacedSources(replacedPaths) {
    if (!replacedPaths.length) return 0;
    const project = Store.project;
    const gone = new Set(replacedPaths.map(samePathKey));
    let removed = 0;
    for (const source of [...project.sources]) {
      if (source.filePath && gone.has(samePathKey(source.filePath))) {
        P.removeSource(project, source.id);
        removed++;
      }
    }
    if (removed) Store.touch();
    return removed;
  }

  // Deletes the original ripped file for every disc-sourced source in the
  // project (every clip just got exported, per-segment or merged — either
  // way nothing in the current project still needs the raw rip), then
  // drops those sources so Trim doesn't show dead cards pointing at files
  // that no longer exist. Never touches a source added via "Add Video
  // Files" — those are the user's own, not something this app produced.
  // Returns how many were actually removed, or null if none applied.
  // `keepPaths`: what this export just wrote — never deleted, even if one
  // of them now sits where a ripped file used to be (a replace).
  async function cleanupRippedSources(keepPaths = []) {
    const project = Store.project;
    const keep = new Set(keepPaths.map(samePathKey));
    const ripped = project.sources.filter(
      (s) => s.kind === 'disc' && s.filePath && !keep.has(samePathKey(s.filePath)),
    );
    if (!ripped.length) return null;

    const { failed } = await api.deleteFiles(ripped.map((s) => s.filePath));
    const failedPaths = new Set((failed ?? []).map((f) => f.path));

    let removed = 0;
    for (const source of ripped) {
      if (failedPaths.has(source.filePath)) continue;
      P.removeSource(project, source.id);
      removed++;
    }
    Store.touch();
    return removed;
  }

  $('btn-cancel-export').addEventListener('click', async () => {
    await api.cancelExport();
    phase = 'idle';
    showState('setup');
  });
  $('btn-open-folder').addEventListener('click', () => api.revealExportDir());
  $('btn-export-again').addEventListener('click', () => {
    phase = 'idle';
    window.Router.go('trim');
  });
  $('btn-export-try-again').addEventListener('click', () => runExport({ auto: lastRunAuto }));
  $('btn-export-retry').addEventListener('click', async () => {
    phase = 'idle';
    showState('setup');
    await refreshDir();
    render(); // re-checks names: the folder may have changed since
  });

  // --- register -----------------------------------------
  window.Router.register('export', {
    canEnter: () => (Store.project?.clips.length ?? 0) > 0,
    onShow: async () => {
      // An export keeps running in the main process no matter what this
      // screen shows, so coming BACK MID-EXPORT reflects that, not a
      // blank form. But "done"/"error" are one-time confirmations, not a
      // persistent status — onHide below clears those the moment you
      // navigate away, so you don't come back from another round of
      // Trim edits to find last time's "done" screen stuck in the way.
      if (phase !== 'idle') {
        showState(phase);
        return;
      }
      if (pendingAutoRun) {
        Object.assign(choice, pendingAutoRun);
        pendingAutoRun = null;
        runExport({ auto: true });
        return;
      }
      showState('setup');
      await refreshDir();
      render();
    },
    onHide: () => {
      if (phase === 'done' || phase === 'error') phase = 'idle';
    },
  });

  // Called by the Rip screen before navigating here, when the user chose
  // export settings up front via "Rip and Export".
  window.Export = {
    queueAutoRun(settings) {
      pendingAutoRun = settings;
    },
  };
})();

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

  const choice = { format: 'mkv', quality: 'high', cleanupSources: false };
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
        : `about ${humanDuration(totalSec * reencodeTimeFactor(choice.quality))}`;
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
  }

  // rough re-encode speed: multiple of realtime it takes to encode
  function reencodeTimeFactor(q) {
    return q === 'high' ? 1.4 : q === 'medium' ? 0.7 : 0.5;
  }

  // Rough target bitrates (H.264), in bytes/sec, for 720p. Scaled by
  // pixel count for other resolutions. Hence the "~" in the UI.
  const REENCODE_BPS_720P = { high: 500_000, medium: 250_000, small: 90_000 };
  const PIXELS_720P = 1280 * 720;

  function losslessBytes(clips) {
    const bySource = new Map(Store.project.sources.map((s) => [s.id, s]));
    return clips.reduce((sum, c) => {
      const s = bySource.get(c.sourceId);
      if (!s?.sizeBytes || !s?.durationSeconds) return sum;
      return sum + s.sizeBytes * ((c.endSeconds - c.startSeconds) / s.durationSeconds);
    }, 0);
  }

  function estimateBytes(quality, clips) {
    if (quality === 'lossless') return losslessBytes(clips);

    const bySource = new Map(Store.project.sources.map((s) => [s.id, s]));
    const bps720 = REENCODE_BPS_720P[quality] ?? REENCODE_BPS_720P.medium;
    let bytes = 0;
    for (const c of clips) {
      const s = bySource.get(c.sourceId);
      const px = (s?.video?.width ?? 1280) * (s?.video?.height ?? 720);
      const scale = quality === 'small' ? 1 : px / PIXELS_720P; // Small downscales anyway
      bytes += bps720 * Math.max(0.15, scale) * (c.endSeconds - c.startSeconds);
    }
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
  api.onExportError((e) => {
    phase = 'error';
    $('export-error-detail').textContent = e.message;
    showState('error');
  });

  // Shared by the setup form's Export button AND the "Rip and Export"
  // auto-run path (queueAutoRun, below) — same run, same jobs, same
  // progress/done/error handling either way.
  async function runExport() {
    const jobs = buildJobs();
    if (!jobs.length) return;

    phase = 'exporting';
    showState('exporting');
    $('export-bar').style.width = '0%';
    $('export-percent').textContent = '0%';
    $('exporting-sub').textContent =
      choice.quality === 'lossless'
        ? 'Copying and joining — this is quick.'
        : 'Re-encoding — this can take a while.';

    const result = await api.startExport({
      jobs: jobs.map((j) => ({
        name: j.name,
        clips: j.clips.map((c) => ({
          srcPath: c.srcPath,
          startSeconds: c.startSeconds,
          endSeconds: c.endSeconds,
          chapterOffsets: c.chapterOffsets,
        })),
      })),
      format: choice.format,
      quality: choice.quality,
    });

    if (!result.ok) {
      if (result.error.code === 'CANCELLED') {
        phase = 'idle';
        return showState('setup');
      }
      phase = 'error';
      $('export-error-detail').textContent = result.error.message;
      return showState('error');
    }

    const n = result.files.length;
    let doneText = `${n} file${n === 1 ? '' : 's'} saved to ${folderName(result.destDir)}`;

    if (choice.cleanupSources) {
      const removedCount = await cleanupRippedSources();
      if (removedCount != null) {
        doneText += ` · ${removedCount} ripped file${removedCount === 1 ? '' : 's'} removed`;
      }
    }

    phase = 'done';
    $('done-sub').textContent = doneText;
    showState('done');
  }
  $('btn-export').addEventListener('click', runExport);

  // Deletes the original ripped file for every disc-sourced source in the
  // project (every clip just got exported, per-segment or merged — either
  // way nothing in the current project still needs the raw rip), then
  // drops those sources so Trim doesn't show dead cards pointing at files
  // that no longer exist. Never touches a source added via "Add Video
  // Files" — those are the user's own, not something this app produced.
  // Returns how many were actually removed, or null if none applied.
  async function cleanupRippedSources() {
    const project = Store.project;
    const ripped = project.sources.filter((s) => s.kind === 'disc' && s.filePath);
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
  $('btn-export-retry').addEventListener('click', () => {
    phase = 'idle';
    showState('setup');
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
        runExport();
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

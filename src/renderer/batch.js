// Batch Convert (File → Batch Convert…, Ctrl/Cmd+B): pick a pile of videos,
// choose format / quality / where to save once, and let it chug through
// them one at a time. Doesn't touch the Trim project.
//
// The conversion itself runs in the main process ('batch:start' in
// src/main.js), file by file — each one finished and in place before the
// next starts, and a failure never stops the rest.

(function () {
  const api = window.discPipeline;
  const { humanBytes, humanDuration, timecode, folderName } = window.Fmt;
  const E = window.Estimate;
  const $ = (id) => document.getElementById(id);
  const BIN = /Mac/i.test(navigator.platform) ? 'Trash' : 'Recycle Bin';

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const baseName = (p) => String(p).split(/[\\/]/).pop();
  const UNREADABLE = 'Not a video this app can read (or it’s damaged) — it’ll be left out.';

  // files: [{ path, name, sizeBytes, durationSeconds, width, height,
  //           reading, error }]
  let files = [];
  // per-file result while running / after: index -> { state, percent, ... }
  let status = new Map();
  let phase = 'setup'; // 'setup' | 'running' | 'finished'
  let cancelled = false;
  let cameFrom = 'rip';

  const choice = { format: 'mp4', quality: 'medium', destMode: 'beside', onClash: 'replace', trashOriginals: false };
  let batchDir = null;
  let checkRows = []; // from 'batch:check', one per ready file
  let checkSeq = 0;

  const ready = () => files.filter((f) => !f.reading && !f.error && f.durationSeconds);
  const container = () => (choice.quality === 'lossless' ? 'mkv' : choice.format);

  // --- adding files -------------------------------------------
  async function addFiles() {
    const picked = await api.pickVideoFiles();
    if (picked.canceled) return false;
    const known = new Set(files.map((f) => f.path.toLowerCase()));
    const added = picked.filePaths
      .filter((p) => !known.has(p.toLowerCase()))
      .map((p) => ({ path: p, name: baseName(p), reading: true }));
    files.push(...added);
    render();
    // Read each one's length, size and tracks (one at a time — quick).
    for (const f of added) {
      try {
        const probe = await api.probeFile(f.path);
        if (probe.ok && probe.durationSeconds) {
          Object.assign(f, {
            durationSeconds: probe.durationSeconds,
            sizeBytes: probe.sizeBytes,
            width: probe.video?.width,
            height: probe.video?.height,
          });
        } else {
          f.error = UNREADABLE;
          f.errorDetail = probe.error?.message ?? null;
        }
      } catch (err) {
        f.error = UNREADABLE;
        f.errorDetail = err.message;
      }
      f.reading = false;
      render();
    }
    refreshCheck();
    return true;
  }

  // --- the name / track check ----------------------------------
  async function refreshCheck() {
    const seq = ++checkSeq;
    const list = ready();
    let rows = [];
    if (list.length) {
      const res = await api
        .checkBatch({
          files: list.map((f) => ({ path: f.path, durationSeconds: f.durationSeconds })),
          format: choice.format,
          quality: choice.quality,
          destMode: choice.destMode,
          onClash: choice.onClash,
        })
        .catch(() => null);
      rows = res?.rows ?? [];
    }
    if (seq !== checkSeq) return;
    checkRows = rows;
    renderList();
    renderNotes();
  }
  const rowFor = (f) => checkRows.find((r) => r.path === f.path);

  // --- rendering ------------------------------------------------
  function estimateFor(f) {
    const item = { sizeBytes: f.sizeBytes, durationSeconds: f.durationSeconds, width: f.width, height: f.height };
    if (choice.quality === 'lossless') return E.losslessBytes(item, f.durationSeconds);
    const bytes = E.reencodeBytes(choice.quality, item, f.durationSeconds);
    return f.sizeBytes ? Math.min(bytes, f.sizeBytes * 0.95) : bytes;
  }

  function renderList() {
    const list = $('batch-list');
    list.innerHTML = '';
    files.forEach((f, index) => {
      const row = document.createElement('div');
      const st = status.get(index);
      const state = f.error ? 'unreadable' : f.reading ? 'reading' : st?.state ?? (phase === 'setup' ? 'ready' : 'waiting');
      row.className = 'batch-row';
      row.dataset.state = state;

      const info = document.createElement('div');
      info.className = 'batch-info';
      const name = document.createElement('div');
      name.className = 'batch-name';
      name.textContent = f.name;
      name.title = f.path;
      const meta = document.createElement('div');
      meta.className = 'batch-meta';
      info.append(name, meta);

      const right = document.createElement('div');
      right.className = 'batch-status';

      if (state === 'reading') {
        meta.textContent = 'Reading…';
      } else if (state === 'unreadable') {
        meta.textContent = f.error;
        if (f.errorDetail) meta.title = f.errorDetail;
      } else {
        const out = rowFor(f);
        const bits = [`${humanBytes(f.sizeBytes ?? 0)} · ${timecode(f.durationSeconds)}`];
        if (phase === 'setup') {
          bits.push(`→ ~${humanBytes(estimateFor(f))}`);
          if (out?.fileName && out.fileName !== f.name) bits.push(`as ${out.fileName}`);
          if (out?.replaces) bits.push(out.isSource ? 'replaces the original' : 'replaces a file there');
        }
        if (st?.state === 'done') {
          bits.length = 0;
          bits.push(`${humanBytes(f.sizeBytes ?? 0)} → ${humanBytes(st.outBytes ?? 0)}`);
          for (const k of st.keptBoth ?? []) bits.push(`saved as ${k.savedAs}`);
          if (st.originalTrashed) bits.push(`original in the ${BIN}`);
          if (st.originalNote) bits.push(st.originalNote);
        }
        meta.textContent = bits.join(' · ');
      }

      if (phase === 'setup') {
        const remove = document.createElement('button');
        remove.className = 'batch-remove';
        remove.title = 'Remove from the list';
        remove.textContent = '×';
        remove.addEventListener('click', () => {
          files.splice(index, 1);
          render();
          refreshCheck();
        });
        right.append(remove);
      } else if (st?.state === 'working') {
        right.textContent = `${st.percent ?? 0}%`;
      } else if (st?.state === 'done') {
        right.textContent = '✓';
      } else if (st?.state === 'failed') {
        right.textContent = '✕';
      } else if (st?.state === 'skipped' || st?.state === 'cancelled') {
        right.textContent = 'Stopped';
      } else if (state === 'waiting') {
        right.textContent = 'Waiting';
      }
      row.append(info, right);

      // A failure: the plain reason, and the raw text folded away.
      if (st?.state === 'failed') {
        const why = document.createElement('div');
        why.className = 'batch-error';
        why.textContent = st.message;
        row.append(why);
        if (st.detail && st.detail !== st.message) {
          const det = document.createElement('details');
          det.className = 'error-details batch-error-details';
          det.innerHTML = '<summary>Show details</summary><pre></pre>';
          det.querySelector('pre').textContent = st.detail;
          row.append(det);
        }
      }
      list.append(row);
    });
    list.hidden = files.length === 0;
  }

  function renderNotes() {
    // tracks
    const label = container().toUpperCase();
    const note = E.trackNote(checkRows.map((r) => r.tracks), label);
    const tracksEl = $('batch-tracks');
    tracksEl.hidden = !note || phase !== 'setup';
    if (note) {
      tracksEl.textContent = note.text;
      tracksEl.classList.toggle('warn', note.warn);
    }

    // name clashes
    const clashing = checkRows.filter((r) => r.replaces);
    const box = $('batch-clash');
    box.hidden = !clashing.length || phase !== 'setup';
    $('batch-start').textContent = startLabel(clashing.length);
    if (!clashing.length) return;
    const originals = clashing.filter((r) => r.isSource).length;
    $('batch-clash-text').innerHTML =
      clashing.length === 1
        ? `<b>${escapeHtml(clashing[0].fileName)}</b> is already there.`
        : `<b>${clashing.length} of these names</b> are already taken where they’d be saved.`;
    for (const btn of $('batch-clash-choice').children) {
      btn.classList.toggle('selected', btn.dataset.clash === choice.onClash);
    }
    $('batch-clash-sub').textContent =
      choice.onClash === 'replace'
        ? `Each old file goes to the ${BIN} once its new version has finished.` +
          (originals
            ? ` ${originals === clashing.length ? 'These are' : `${originals} of them are`} the ` +
              'originals themselves — so they’re converted in place.'
            : '')
        : 'The new files are saved as “Name (2)” instead.';
  }

  function startLabel(clashCount) {
    const n = ready().length;
    const verb = clashCount && choice.onClash === 'replace' ? 'Convert and Replace' : 'Convert';
    return n ? `${verb} ${E.plural(n, 'File')}` : 'Convert';
  }

  function renderSettings() {
    const losslessLock = choice.quality === 'lossless';
    $('batch-format-note').hidden = !losslessLock;
    for (const btn of $('batch-format-toggle').children) {
      const isMkv = btn.dataset.format === 'mkv';
      btn.disabled = losslessLock && !isMkv;
      btn.classList.toggle('selected', losslessLock ? isMkv : btn.dataset.format === choice.format);
    }
    const list = ready();
    for (const row of $('batch-quality-list').children) {
      const q = row.dataset.quality;
      row.classList.toggle('selected', q === choice.quality);
      row.querySelector('.quality-radio').classList.toggle('selected', q === choice.quality);
      const bytes = list.reduce((sum, f) => {
        const item = { sizeBytes: f.sizeBytes, durationSeconds: f.durationSeconds, width: f.width, height: f.height };
        return sum + (q === 'lossless' ? E.losslessBytes(item, f.durationSeconds) : Math.min(E.reencodeBytes(q, item, f.durationSeconds), (f.sizeBytes || Infinity) * 0.95));
      }, 0);
      row.querySelector('.quality-size').textContent = list.length ? (q === 'lossless' ? humanBytes(bytes) : `~${humanBytes(bytes)}`) : '—';
    }
    for (const btn of $('batch-dest-toggle').children) {
      btn.classList.toggle('selected', btn.dataset.dest === choice.destMode);
    }
    $('batch-folder-row').hidden = choice.destMode !== 'folder';
    $('batch-folder').textContent = batchDir ? folderName(batchDir) : '—';
    $('toggle-batch-trash').classList.toggle('on', choice.trashOriginals);
    $('toggle-batch-trash').setAttribute('aria-checked', String(choice.trashOriginals));

    const before = list.reduce((s, f) => s + (f.sizeBytes || 0), 0);
    const after = list.reduce((s, f) => s + estimateFor(f), 0);
    const seconds = list.reduce((s, f) => s + f.durationSeconds, 0);
    $('batch-est').textContent = list.length
      ? `${E.plural(list.length, 'file')} · ${humanBytes(before)} → ~${humanBytes(after)} · ` +
        (choice.quality === 'lossless' ? 'a few minutes each' : `about ${humanDuration(seconds * E.timeFactor(choice.quality))}`)
      : 'Add some videos to convert.';
    $('batch-start').disabled = !list.length || files.some((f) => f.reading);
  }

  function renderSummary() {
    const results = [...status.values()];
    const done = results.filter((r) => r.state === 'done');
    const failed = results.filter((r) => r.state === 'failed').length;
    const stopped = results.filter((r) => r.state === 'skipped' || r.state === 'cancelled').length;
    const before = done.reduce((s, r) => s + (files[r.index]?.sizeBytes || 0), 0);
    const after = done.reduce((s, r) => s + (r.outBytes || 0), 0);
    const parts = [`${E.plural(done.length, 'file')} converted`];
    if (failed) parts.push(`${failed} failed`);
    if (stopped) parts.push(`${stopped} not started`);
    if (done.length && before > after) parts.push(`${humanBytes(before - after)} smaller`);
    const trashed = done.filter((r) => r.originalTrashed).length;
    if (trashed) parts.push(`${E.plural(trashed, 'original')} in the ${BIN}`);
    $('batch-heading').textContent = cancelled ? 'Batch Stopped' : failed ? 'Batch Finished' : 'Batch Complete';
    $('batch-summary').textContent = parts.join(' · ');
    $('batch-open').hidden = !done.length;
  }

  function renderProgress() {
    const total = files.reduce((s, f) => s + (f.durationSeconds || 0), 0) || 1;
    let doneSec = 0;
    let n = 0;
    files.forEach((f, i) => {
      const st = status.get(i);
      if (!st) return;
      if (st.state === 'working') {
        doneSec += (f.durationSeconds || 0) * ((st.percent || 0) / 100);
        n = i + 1;
      } else if (st.state !== 'waiting') {
        doneSec += f.durationSeconds || 0;
      }
    });
    const pct = Math.min(100, Math.round((doneSec / total) * 100));
    $('batch-bar').style.width = `${pct}%`;
    $('batch-progress-text').textContent = n
      ? `Converting ${n} of ${files.length} · ${pct}% overall`
      : `${pct}% overall`;
  }

  function render() {
    $('batch-settings').hidden = phase !== 'setup';
    $('batch-list-actions').hidden = phase !== 'setup';
    $('batch-running').hidden = phase !== 'running';
    $('batch-finished').hidden = phase !== 'finished';
    $('batch-back').hidden = phase !== 'setup';
    if (phase === 'setup') {
      $('batch-heading').textContent = 'Batch Convert';
      $('batch-trash-label').textContent = `Move the originals to the ${BIN} afterwards`;
      renderSettings();
    }
    if (phase === 'running') {
      $('batch-heading').textContent = 'Converting…';
      renderProgress();
    }
    if (phase === 'finished') renderSummary();
    renderList();
    renderNotes();
  }

  // --- wiring --------------------------------------------------
  $('batch-add').addEventListener('click', addFiles);
  $('batch-clear').addEventListener('click', () => {
    files = [];
    checkRows = [];
    render();
  });
  $('batch-format-toggle').addEventListener('click', (e) => {
    const b = e.target.closest('[data-format]');
    if (!b || b.disabled) return;
    choice.format = b.dataset.format;
    render();
    refreshCheck();
  });
  $('batch-quality-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-quality]');
    if (!row) return;
    choice.quality = row.dataset.quality;
    render();
    refreshCheck();
  });
  $('batch-dest-toggle').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dest]');
    if (!b) return;
    choice.destMode = b.dataset.dest;
    render();
    refreshCheck();
  });
  $('btn-change-batch-folder').addEventListener('click', async () => {
    const r = await api.chooseBatchFolder();
    if (r.canceled) return;
    batchDir = r.batchDir;
    render();
    refreshCheck();
  });
  $('batch-clash-choice').addEventListener('click', (e) => {
    const b = e.target.closest('[data-clash]');
    if (!b) return;
    choice.onClash = b.dataset.clash;
    renderNotes();
    refreshCheck(); // "keep both" changes the names shown in the list
  });
  $('toggle-batch-trash').addEventListener('click', () => {
    choice.trashOriginals = !choice.trashOriginals;
    renderSettings();
  });
  $('batch-back').addEventListener('click', () => window.Router.go(cameFrom));

  // --- running -----------------------------------------------
  $('batch-start').addEventListener('click', async () => {
    const list = ready();
    if (!list.length) return;
    files = list; // drop unreadable ones: nothing to convert
    status = new Map(files.map((_, i) => [i, { index: i, state: 'waiting' }]));
    cancelled = false;
    phase = 'running';
    render();
    const result = await api.startBatch({
      files: files.map((f) => ({ path: f.path, durationSeconds: f.durationSeconds })),
      format: choice.format,
      quality: choice.quality,
      destMode: choice.destMode,
      onClash: choice.onClash,
      trashOriginals: choice.trashOriginals,
    });
    if (!result.ok) {
      // Busy with a normal export: back to the form, with the reason.
      phase = 'setup';
      status = new Map();
      render();
      $('batch-est').textContent = result.error?.message || 'Couldn’t start.';
      return;
    }
    for (const r of result.results) status.set(r.index, r);
    cancelled = result.cancelled;
    phase = 'finished';
    render();
  });

  api.onBatchProgress((p) => {
    if (phase !== 'running') return;
    status.set(p.index, { ...status.get(p.index), ...p });
    renderProgress();
    renderList();
  });

  $('batch-cancel').addEventListener('click', async () => {
    $('batch-cancel').disabled = true;
    $('batch-progress-text').textContent = 'Stopping…';
    await api.cancelBatch();
    $('batch-cancel').disabled = false;
  });

  $('batch-open').addEventListener('click', () => {
    const first = [...status.values()].find((r) => r.state === 'done' && r.files?.length);
    if (first) api.revealBatchFile(first.files[0]);
  });
  $('batch-done').addEventListener('click', () => {
    files = [];
    status = new Map();
    checkRows = [];
    phase = 'setup';
    render();
    window.Router.go(cameFrom);
  });

  // --- getting here --------------------------------------------
  // File → Batch Convert… (Ctrl/Cmd+B). With an empty list it goes straight
  // to picking files; a running or finished batch just comes back into view.
  async function open() {
    if (window.Router.current !== 'batch') cameFrom = window.Router.current || 'rip';
    if (phase === 'setup' && files.length === 0) {
      const picked = await addFiles();
      if (!picked) return;
    }
    window.Router.go('batch');
  }
  api.onMenuBatch(open);

  window.Router.register('batch', {
    onShow: async () => {
      if (!batchDir) {
        try {
          batchDir = (await api.getBatchFolder()).batchDir;
        } catch {
          /* shown as — */
        }
      }
      render();
      if (phase === 'setup') refreshCheck();
    },
  });

  window.Batch = { open };
})();

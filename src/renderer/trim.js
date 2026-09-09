// Trim screen. Sources sidebar, video preview on the proxy, and the
// LosslessCut-style segment timeline: kept segments solid, discarded
// hatched, the selected segment carrying red bracket handles, a green
// playhead, plus Split / Delete and the output track.
//
// One selection (project.selectedClipId) drives everything: the sidebar,
// the timeline, the output track and which source is in the preview all
// read from it. Neither panel is "in charge" — they're views of one list.

(function () {
  const api = window.discPipeline;
  const { timecode } = window.Fmt;
  const P = window.Project;
  const Store = window.Store;
  const Sources = window.Sources;

  const $ = (id) => document.getElementById(id);
  const video = $('preview-video');
  const prep = $('preview-prep');
  const caption = $('preview-caption');
  const timelineEl = $('timeline');

  let activeSourceId = null; // source currently in the preview
  let videoDuration = 0; // known once metadata loads
  let playheadSeconds = 0; // the timeline's own position (drives Split)
  let scrubbing = false; // true while dragging the playhead
  let trimming = false; // true while dragging a red trim handle

  // Sequence playback: playing the assembled output straight through,
  // crossing clip boundaries (seamlessly when the next clip is from the
  // same source — the "removed a word, does the cut land" case).
  let playingSequence = false;
  let boundaryTimer = null;
  let advancing = false;

  // What the ◄ ► nudge popover and the keyboard arrows act on: the last
  // thing clicked. { kind: 'playhead' } or { kind: 'handle', clipId, edge }.
  let nudgeTarget = null;
  const nudgePopover = $('nudge-popover');

  // --- empty vs populated -------------------------------------
  function updateShell() {
    const hasSources = (Store.project?.sources.length ?? 0) > 0;
    $('trim-empty').hidden = hasSources;
    $('trim-workspace').hidden = !hasSources;
  }

  // --- selection ---------------------------------------------
  const selectedClip = () =>
    P.clipById(Store.project, Store.project?.selectedClipId);

  function selectClip(clipId) {
    const project = Store.project;
    if (!project) return;
    if (playingSequence) stopSequence();
    project.selectedClipId = clipId;

    const clip = P.clipById(project, clipId);
    if (clip && clip.sourceId !== activeSourceId) {
      loadSource(clip.sourceId, { keepSelection: true });
    }
    Store.touch();
  }

  // --- source -> preview -------------------------------------
  function loadSource(sourceId, { keepSelection = false } = {}) {
    const source = P.sourceById(Store.project, sourceId);
    if (!source) return;
    activeSourceId = sourceId;
    playheadSeconds = 0;
    nudgeTarget = null;
    nudgePopover.hidden = true;
    $('scrub-title').textContent = source.name;

    if (!keepSelection) {
      const first = P.clipsForSource(Store.project, sourceId)[0];
      Store.project.selectedClipId = first?.id ?? null;
    }

    const url = Sources.mediaUrlFor(source);
    if (url) showVideo(url);
    else if (source.proxyError || source.probeError) {
      showPrepError(source.proxyError || source.probeError);
    } else {
      showPrep();
      Sources.ensureProxy(source);
    }
    renderAll();
  }

  function showVideo(url) {
    prep.hidden = true;
    video.hidden = false;
    caption.hidden = false;
    if (video.src !== url) {
      video.src = url;
      video.load();
    }
  }
  function showPrep() {
    video.hidden = true;
    caption.hidden = true;
    prep.hidden = false;
    $('prep-bar').style.width = '0%';
    $('prep-text').textContent = 'Preparing preview…';
    $('prep-sub').textContent =
      'Making a smooth-scrubbing copy. This runs once per source.';
  }
  function showPrepError(message) {
    video.hidden = true;
    caption.hidden = true;
    prep.hidden = false;
    $('prep-bar').style.width = '0%';
    $('prep-text').textContent = "Couldn't prepare this preview";
    $('prep-sub').textContent = message;
  }

  api.onProxyProgress(({ sourceId, percent }) => {
    if (sourceId !== activeSourceId || percent == null) return;
    $('prep-bar').style.width = `${percent}%`;
    $('prep-text').textContent = `Preparing preview… ${percent}%`;
  });

  // --- the source's own duration ----------------------------
  function sourceDuration() {
    const source = P.sourceById(Store.project, activeSourceId);
    return source?.durationSeconds || videoDuration || 0;
  }

  // --- rendering: sidebar ----------------------------------
  function renderSources() {
    const project = Store.project;
    const list = $('sources-list');
    list.innerHTML = '';
    if (!project) return;

    for (const source of project.sources) {
      const clips = P.clipsForSource(project, source.id);
      const selectedHere = clips.some((c) => c.id === project.selectedClipId);

      const card = document.createElement('div');
      card.className = 'source-card';
      card.classList.toggle('active', selectedHere || source.id === activeSourceId);

      let status;
      if (source.probeError) status = "Couldn't read file";
      else if (source.proxyError) status = 'Preview failed';
      else if (source.proxyPath || source.playableInChromium) {
        const kept = clips.reduce((s, c) => s + P.clipDuration(c), 0);
        status = clips.length ? `${timecode(kept)} kept` : 'nothing kept';
      } else if (Sources.isProxying(source.id)) status = 'Preparing…';
      else status = 'Queued';

      card.innerHTML = `
        <div class="source-thumb"></div>
        <div class="source-info">
          <div class="source-name">${escapeHtml(source.name)}</div>
          <div class="source-meta">${status}</div>
        </div>
        <button class="source-del" title="Remove this source" aria-label="Remove source">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>`;
      card.addEventListener('click', () => {
        if (source.id === activeSourceId) {
          const first = P.clipsForSource(project, source.id)[0];
          if (first) selectClip(first.id);
        } else {
          loadSource(source.id);
        }
      });
      card.querySelector('.source-del').addEventListener('click', (e) => {
        e.stopPropagation();
        removeSource(source.id);
      });
      list.appendChild(card);
    }
  }

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    })[c]);

  // --- rendering: timeline --------------------------------
  //
  // Per-clip view (like an NLE source monitor): the strip shows ONLY the
  // selected clip — solid, with red handles — sitting in its real position
  // within the source's full duration. Everything else in that source
  // (trimmed-off head/tail, and any sibling clips from a Split) is drawn
  // as hatched "not part of this clip" context. Siblings are not shown as
  // their own bands — they live in the output track.
  //
  // renderTimeline() does a full rebuild, only on structural changes.
  // updatePlayhead() just nudges the playhead and runs every frame.

  let playheadEl = null;

  function renderTimeline() {
    const project = Store.project;
    timelineEl.innerHTML = '';
    playheadEl = null;
    const dur = sourceDuration();
    const clip = selectedClip();
    if (!project || !activeSourceId || !dur) return;

    const pctOf = (s) => `${(s / dur) * 100}%`;

    if (clip) {
      if (clip.startSeconds > 0) addSeg('context', 0, clip.startSeconds);
      addSeg('kept selected', clip.startSeconds, clip.endSeconds, clip);
      if (clip.endSeconds < dur) addSeg('context', clip.endSeconds, dur);
    } else {
      // source with no clips left (everything deleted)
      addSeg('context', 0, dur);
    }

    playheadEl = document.createElement('div');
    playheadEl.className = 'playhead';
    timelineEl.appendChild(playheadEl);
    updatePlayhead();
    positionNudgePopover();

    function addSeg(cls, from, to, clipForHandles) {
      const seg = document.createElement('div');
      seg.className = `seg ${cls}`;
      seg.style.left = pctOf(from);
      seg.style.width = pctOf(to - from);
      if (clipForHandles) {
        seg.dataset.clipId = clipForHandles.id;
        for (const edge of ['start', 'end']) {
          const h = document.createElement('div');
          h.className = `trim-handle ${edge === 'start' ? 'left' : 'right'}`;
          h.dataset.edge = edge;
          seg.appendChild(h);
        }
      }
      timelineEl.appendChild(seg);
    }
  }

  // The playhead is the timeline's OWN state — not read back from the
  // <video>. Clicking always moves it; we ask the video to follow, but the
  // playhead doesn't wait on (or depend on) the video succeeding.
  function updatePlayhead() {
    if (!playheadEl) return;
    const dur = sourceDuration();
    if (!dur) return;
    playheadEl.style.left = `${Math.max(0, Math.min(100, (playheadSeconds / dur) * 100))}%`;
    // NOT the popover — that only moves on deliberate actions, never on
    // every playback frame (that was the jank).
  }

  // --- frame nudging -------------------------------------
  const frameSeconds = () => {
    const src = P.sourceById(Store.project, activeSourceId);
    return 1 / (src?.fps || 25);
  };

  function setNudgeTarget(target) {
    nudgeTarget = target;
    nudgePopover.classList.toggle('for-playhead', target?.kind === 'playhead');
    positionNudgePopover();
  }

  // Place the popover above whatever it targets. It lives in .timeline-wrap
  // (outside the timeline's overflow:hidden), so it can sit above the row.
  // Hidden while the video is playing — you nudge when paused.
  function positionNudgePopover() {
    const dur = sourceDuration();
    if (!nudgeTarget || !dur || !activeSourceId || !video.paused) {
      nudgePopover.hidden = true;
      return;
    }
    let seconds;
    if (nudgeTarget.kind === 'playhead') {
      seconds = playheadSeconds;
    } else {
      const clip = P.clipById(Store.project, nudgeTarget.clipId);
      if (!clip) {
        nudgePopover.hidden = true;
        return;
      }
      seconds = nudgeTarget.edge === 'start' ? clip.startSeconds : clip.endSeconds;
    }
    nudgePopover.hidden = false; // un-hide first so offsetWidth is real
    // Keep the whole popover on screen: clamp by its own half-width.
    const halfPct =
      ((nudgePopover.offsetWidth / 2 + 4) / (timelineEl.clientWidth || 1)) * 100;
    const raw = (seconds / dur) * 100;
    nudgePopover.style.left = `${Math.max(halfPct, Math.min(100 - halfPct, raw))}%`;
  }

  function nudge(frames) {
    if (!nudgeTarget) return;
    video.pause();
    const delta = frames * frameSeconds();

    if (nudgeTarget.kind === 'playhead') {
      seekTo(playheadSeconds + delta);
      return;
    }
    const clip = P.clipById(Store.project, nudgeTarget.clipId);
    if (!clip) return;
    const from = nudgeTarget.edge === 'start' ? clip.startSeconds : clip.endSeconds;
    P.moveHandle(Store.project, nudgeTarget.clipId, nudgeTarget.edge, from + delta);
    const moved = P.clipById(Store.project, nudgeTarget.clipId);
    trimming = true; // don't let the resulting seek drag the playhead
    previewFrame(nudgeTarget.edge === 'start' ? moved.startSeconds : moved.endSeconds);
    setTimeout(() => {
      trimming = false;
    }, 100);
    Store.touch();
    positionNudgePopover();
  }

  nudgePopover.addEventListener('click', (e) => {
    const dir = e.target.closest('[data-dir]')?.dataset.dir;
    if (dir) nudge(Number(dir));
  });

  // keyboard ← / → nudge the last-clicked target, frame by frame
  window.addEventListener('keydown', (e) => {
    if (window.Router.current !== 'trim' || !nudgeTarget) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nudge(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      nudge(1);
    }
  });

  // --- one mousedown handler for the whole timeline ---------
  function pointerSeconds(clientX) {
    const rect = timelineEl.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return frac * sourceDuration();
  }

  // Move the video to `seconds` without disturbing anything else. Used for
  // the trim-handle live preview.
  function previewFrame(seconds) {
    if (Number.isFinite(video.duration) && video.duration > 0) {
      try {
        video.currentTime = Math.max(0, Math.min(video.duration, seconds));
      } catch {
        /* not seekable yet */
      }
    }
  }

  // Move the playhead (the user's mark) AND take the video with it.
  function seekTo(seconds) {
    const dur = sourceDuration();
    playheadSeconds = Math.max(0, Math.min(dur || seconds, seconds));
    previewFrame(playheadSeconds);
    updatePlayhead();
    updateSequencePlayhead();
    updateCaption();
    positionNudgePopover(); // follows the playhead when it's the target
  }

  // --- sequence scrubber (assembled output) ------------------
  function sequenceSeconds() {
    const clip = selectedClip();
    if (!clip) return 0;
    const within = Math.max(
      0,
      Math.min(P.clipDuration(clip), playheadSeconds - clip.startSeconds),
    );
    return P.sequenceStartOf(Store.project, clip.id) + within;
  }

  function renderSequenceBar() {
    const bar = $('sequence-bar');
    bar.innerHTML = '';
    const project = Store.project;
    const total = project ? P.totalDuration(project) : 0;
    bar.hidden = !total;
    if (!total) return;

    let acc = 0;
    for (const clip of P.orderedClips(project)) {
      const d = P.clipDuration(clip);
      const seg = document.createElement('div');
      seg.className =
        'seq-seg' + (clip.id === project.selectedClipId ? ' current' : '');
      seg.style.left = `${(acc / total) * 100}%`;
      seg.style.width = `${(d / total) * 100}%`;
      bar.appendChild(seg);
      acc += d;
    }
    const ph = document.createElement('div');
    ph.className = 'seq-playhead';
    ph.id = 'seq-playhead';
    bar.appendChild(ph);
    updateSequencePlayhead();
  }

  function updateSequencePlayhead() {
    const ph = $('seq-playhead');
    if (!ph) return;
    const total = P.totalDuration(Store.project);
    if (!total) return;
    ph.style.left = `${Math.max(0, Math.min(100, (sequenceSeconds() / total) * 100))}%`;
  }

  // Jump the preview to a point in the assembled output.
  function gotoSequenceTime(seconds, { play = false } = {}) {
    const hit = P.clipAtSequenceTime(Store.project, seconds);
    if (!hit) return;
    const target = hit.clip.startSeconds + hit.offsetSeconds;

    if (hit.clip.sourceId !== activeSourceId) {
      loadSource(hit.clip.sourceId, { keepSelection: true });
    }
    Store.project.selectedClipId = hit.clip.id;
    playheadSeconds = target;
    previewFrame(target);
    renderAll();

    if (play) startSequenceFromHere();
  }

  function startSequenceFromHere() {
    const clip = selectedClip();
    if (!clip) return;
    playheadSeconds = Math.max(
      clip.startSeconds,
      Math.min(clip.endSeconds, playheadSeconds),
    );
    previewFrame(playheadSeconds);
    playingSequence = true;
    video.play();
    scheduleBoundary();
  }

  function stopSequence() {
    playingSequence = false;
    clearTimeout(boundaryTimer);
    boundaryTimer = null;
    if (!video.paused) video.pause();
  }

  // Fire `advance()` right when the current clip hits its out-point.
  // Timer-driven for precision, with a timeupdate backstop below.
  function scheduleBoundary() {
    clearTimeout(boundaryTimer);
    if (!playingSequence) return;
    const clip = selectedClip();
    if (!clip) return;
    const rate = video.playbackRate || 1;
    const remainingMs = ((clip.endSeconds - video.currentTime) / rate) * 1000;
    boundaryTimer = setTimeout(
      () => {
        if (video.currentTime < clip.endSeconds - 0.03) {
          scheduleBoundary(); // woke early — wait out the rest
        } else {
          advance();
        }
      },
      Math.max(0, remainingMs),
    );
  }

  function advance() {
    if (advancing || !playingSequence) return;
    advancing = true;

    const ordered = P.orderedClips(Store.project);
    const idx = ordered.findIndex((c) => c.id === Store.project.selectedClipId);
    const next = ordered[idx + 1];

    if (!next) {
      stopSequence();
      advancing = false;
      return;
    }

    Store.project.selectedClipId = next.id;

    if (next.sourceId === activeSourceId) {
      // same proxy — a tiny seek, effectively seamless
      playheadSeconds = next.startSeconds;
      video.currentTime = next.startSeconds;
      renderAll();
      advancing = false;
      scheduleBoundary();
    } else {
      // different source — swap the proxy, resume when it's ready
      activeSourceId = next.sourceId;
      playheadSeconds = next.startSeconds;
      const src = P.sourceById(Store.project, next.sourceId);
      const url = Sources.mediaUrlFor(src);
      const onReady = () => {
        video.removeEventListener('canplay', onReady);
        video.currentTime = next.startSeconds;
        video.play();
        renderAll();
        advancing = false;
        scheduleBoundary();
      };
      video.addEventListener('canplay', onReady);
      if (url && video.src !== url) {
        video.src = url;
        video.load();
      } else {
        onReady();
      }
    }
  }

  function drag(onMove, onUp) {
    const move = (ev) => onMove(ev);
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      onUp?.();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  timelineEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const handle = e.target.closest('.trim-handle');
    const seg = e.target.closest('.seg.kept');

    if (handle && seg) {
      // drag a trim bracket. The preview shows the frame at the edge
      // you're dragging, but the green playhead — your own mark — stays
      // put, and the preview returns to it when you let go.
      const clipId = seg.dataset.clipId;
      const edge = handle.dataset.edge;
      stopSequence();
      selectClip(clipId);
      setNudgeTarget({ kind: 'handle', clipId, edge });
      trimming = true;
      drag(
        (ev) => {
          P.moveHandle(Store.project, clipId, edge, pointerSeconds(ev.clientX));
          const clip = P.clipById(Store.project, clipId);
          if (clip) previewFrame(edge === 'start' ? clip.startSeconds : clip.endSeconds);
          Store.touch(); // structural — full re-render
        },
        () => {
          trimming = false;
          previewFrame(playheadSeconds); // snap the preview back to the mark
        },
      );
      return;
    }

    // anywhere else on the strip: scrub the playhead
    stopSequence();
    setNudgeTarget({ kind: 'playhead' });
    scrubbing = true;
    seekTo(pointerSeconds(e.clientX));
    drag(
      (ev) => seekTo(pointerSeconds(ev.clientX)),
      () => {
        scrubbing = false;
      },
    );
  });

  // --- tools ---------------------------------------------
  $('tool-split').addEventListener('click', () => {
    const clip = selectedClip();
    if (!clip) return;
    const tail = P.splitClip(Store.project, clip.id, playheadSeconds);
    if (tail) {
      Store.project.selectedClipId = tail.id;
      Store.touch();
    }
  });

  // Remove a clip. A source always keeps >= 1 clip, so binning a source's
  // last clip removes the whole source instead.
  function removeClip(clipId) {
    if (!clipId) return;
    const clip = P.clipById(Store.project, clipId);
    if (!clip) return;

    if (P.clipsForSourceCount(Store.project, clip.sourceId) <= 1) {
      removeSource(clip.sourceId);
      return;
    }

    const wasSelected = Store.project.selectedClipId === clipId;
    const nextId = P.deleteClip(Store.project, clipId);
    if (wasSelected) Store.project.selectedClipId = nextId;
    Store.touch();
  }

  // Remove a source and all its clips. Loads a neighbouring source into
  // the preview, or drops to the empty state if nothing's left.
  function removeSource(sourceId) {
    const nextClipId = P.removeSource(Store.project, sourceId);

    if (activeSourceId === sourceId) activeSourceId = null;
    Store.project.selectedClipId = nextClipId;

    if (nextClipId) {
      const nextClip = P.clipById(Store.project, nextClipId);
      loadSource(nextClip.sourceId, { keepSelection: true });
    } else {
      activeSourceId = null;
      video.removeAttribute('src');
      video.load();
    }
    updateShell();
    Store.touch();
  }

  $('tool-delete').addEventListener('click', () => removeClip(selectedClip()?.id));

  // --- rendering: output track ---------------------------
  function renderOutput() {
    const project = Store.project;
    const track = $('output-track');
    track.innerHTML = '';
    if (!project) return;

    const ordered = P.orderedClips(project);
    ordered.forEach((clip, i) => {
      const source = P.sourceById(project, clip.sourceId);
      const full =
        Math.abs(P.clipDuration(clip) - (source?.durationSeconds ?? 0)) < 0.5;

      const chip = document.createElement('div');
      chip.className = 'chip';
      chip.classList.toggle('selected', clip.id === project.selectedClipId);
      chip.innerHTML = `
        <span class="chip-dot"></span>
        <span class="chip-text">
          <span class="chip-name">${escapeHtml(source?.name ?? '—')}</span>
          <span class="chip-dur">${timecode(P.clipDuration(clip))} ${full ? '(full)' : '(trimmed)'}</span>
        </span>
        <button class="chip-del" title="Remove this from the output" aria-label="Remove clip">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
        </button>`;
      chip.addEventListener('click', () => selectClip(clip.id));
      chip.querySelector('.chip-del').addEventListener('click', (e) => {
        e.stopPropagation(); // don't also select the chip
        removeClip(clip.id);
      });
      track.appendChild(chip);

      if (i < ordered.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'chip-arrow';
        arrow.textContent = '→';
        track.appendChild(arrow);
      }
    });

    // summary line reflects the merge/split toggle
    const total = P.totalDuration(project);
    const n = ordered.length;
    $('output-summary').textContent =
      project.outputMode === 'per-segment'
        ? `${n} file${n === 1 ? '' : 's'} · ${timecode(total)} total`
        : `1 merged file · ${timecode(total)}`;

    for (const btn of $('output-toggle').children) {
      btn.classList.toggle('selected', btn.dataset.mode === project.outputMode);
    }
    $('btn-continue-export').disabled = n === 0;
  }

  $('output-toggle').addEventListener('click', (e) => {
    const mode = e.target.closest('[data-mode]')?.dataset.mode;
    if (mode && Store.project) {
      Store.project.outputMode = mode;
      Store.touch();
    }
  });

  // --- preview transport --------------------------------
  video.addEventListener('loadedmetadata', () => {
    videoDuration = video.duration || 0;
    playheadSeconds = video.currentTime || 0;
    renderTimeline();
    updateCaption();
  });
  video.addEventListener('timeupdate', () => {
    // The playhead follows real PLAYBACK only. A programmatic seek (frame
    // preview while trimming, snap-back, etc.) fires timeupdate too while
    // paused — those must never move the playhead.
    if (video.paused || scrubbing || trimming) return;

    // Backstop for the boundary timer: if playback has run past the
    // current clip's out-point, cut to the next clip now.
    if (playingSequence && !advancing) {
      const clip = selectedClip();
      if (clip && video.currentTime >= clip.endSeconds - 0.02) {
        advance();
        return;
      }
    }

    playheadSeconds = video.currentTime;
    updatePlayhead();
    updateSequencePlayhead();
    updateCaption();
  });
  video.addEventListener('play', () => {
    $('btn-play').textContent = 'Pause';
    nudgePopover.hidden = true; // no nudging mid-playback
  });
  video.addEventListener('pause', () => {
    $('btn-play').textContent = 'Play';
    positionNudgePopover(); // bring it back at the current target
  });
  video.addEventListener('error', () =>
    showPrepError('The preview file could not be played.'),
  );
  // Play = play the assembled output from the playhead, through every clip.
  $('btn-play').addEventListener('click', () => {
    if (playingSequence || !video.paused) {
      stopSequence();
    } else {
      startSequenceFromHere();
    }
  });

  function updateCaption() {
    // Only the in-preview overlay shows the running time now.
    const d = sourceDuration();
    caption.textContent = `${timecode(playheadSeconds)} / ${timecode(d)}`;
  }

  // --- adding sources from here -------------------------
  async function addFilesFromPicker() {
    const picked = await api.pickVideoFiles();
    if (picked.canceled || !picked.filePaths.length) return;
    const added = await Sources.addFiles(picked.filePaths);
    updateShell();
    if (added.length && !activeSourceId) loadSource(added[0].id);
    else renderAll();
  }

  // --- one place to redraw everything ------------------
  function renderAll() {
    updateShell();
    renderSources();
    renderTimeline();
    renderOutput();
    renderSequenceBar();
  }

  // seek by clicking the sequence bar
  $('sequence-bar').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const bar = $('sequence-bar');
    const total = P.totalDuration(Store.project);
    if (!total) return;
    stopSequence();
    const scrub = (clientX) => {
      const rect = bar.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      gotoSequenceTime(frac * total);
    };
    scrub(e.clientX);
    drag((ev) => scrub(ev.clientX));
  });

  // --- events ------------------------------------------
  window.addEventListener('source:added', (e) => {
    const source = P.sourceById(Store.project, e.detail.sourceId);
    if (source) loadSource(source.id);
  });

  Store.subscribe(() => {
    if (window.Router.current !== 'trim') return;
    renderAll();
    const source = P.sourceById(Store.project, activeSourceId);
    if (source && video.hidden) {
      const url = Sources.mediaUrlFor(source);
      if (url) showVideo(url);
    }
  });

  // --- buttons ----------------------------------------
  $('btn-rip-another-2').addEventListener('click', () => window.Router.go('rip'));
  $('btn-add-files').addEventListener('click', addFilesFromPicker);
  $('btn-empty-add').addEventListener('click', addFilesFromPicker);
  $('btn-empty-rip').addEventListener('click', () => window.Router.go('rip'));
  $('btn-continue-export').addEventListener('click', () => window.Router.go('export'));

  // --- register --------------------------------------
  window.Router.register('trim', {
    canEnter: () => true,
    onShow: () => {
      renderAll();
      if (!activeSourceId && Store.project?.sources.length) {
        loadSource(Store.project.sources[0].id);
      }
    },
  });
})();

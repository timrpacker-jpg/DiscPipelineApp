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

  // The time window the timeline strip is currently showing: the whole
  // source for a lone, unsplit clip (so its own trimmed edges still show,
  // draggable back out); exactly the clip's own span once it has siblings
  // — see renderTimeline() for why that second case shows no margin at
  // all rather than trying to frame it against anything wider.
  let viewRange = { from: 0, to: 0 };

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
    nudgeTarget = null;
    nudgePopover.hidden = true;
    $('scrub-title').textContent = source.name;

    if (!keepSelection) {
      const first = P.clipsForSource(Store.project, sourceId)[0];
      Store.project.selectedClipId = first?.id ?? null;
    }
    // Start of whichever clip ends up selected — not source-time 0, which
    // can sit outside that clip's view once it's cropped to its own
    // reclaimable range (e.g. keepSelection jumping straight to a clip
    // that isn't its source's first).
    const active = P.clipById(Store.project, Store.project.selectedClipId);
    playheadSeconds = active?.startSeconds ?? 0;

    const url = Sources.mediaUrlFor(source);
    if (url) showVideo(url);
    else if (source.proxyError || source.probeError) {
      showPrepError(source.proxyError || source.probeError);
    } else {
      showPrep();
      Sources.ensureProxy(source);
      Sources.prioritiseProxy(source.id); // user's looking at this one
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

      const editing = source.id === renamingSourceId;
      const nameHtml = editing
        ? `<input class="source-name-input" value="${escapeHtml(source.name)}" spellcheck="false" />`
        : `<div class="source-name">${escapeHtml(source.name)}</div>`;

      card.innerHTML = `
        <div class="source-thumb"></div>
        <div class="source-info">
          ${nameHtml}
          <div class="source-meta">${status}</div>
        </div>
        <button class="source-del" title="Remove this source" aria-label="Remove source">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>`;
      card.addEventListener('click', () => {
        if (editing) return;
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
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          { label: 'Rename', run: () => startRename(source.id) },
          { label: 'Remove source', run: () => removeSource(source.id) },
        ]);
      });

      list.appendChild(card);

      if (editing) {
        const input = card.querySelector('.source-name-input');
        wireRenameInput(input, source.id);
        // focus after this render settles
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      }
    }
  }

  // --- renaming a source ------------------------------------
  let renamingSourceId = null;

  function startRename(sourceId) {
    renamingSourceId = sourceId;
    renderSources();
  }

  // --- renaming a clip's export name (doesn't touch its source) -----
  let renamingClipId = null;

  function startRenameClip(clipId) {
    renamingClipId = clipId;
    renderOutput();
  }

  function wireRenameInput(input, sourceId) {
    wireRenameInputGeneric(input, {
      clear: () => { renamingSourceId = null; },
      save: (value) => P.renameSource(Store.project, sourceId, value),
    });
  }

  // Shared by source-card renaming and output-chip renaming: same
  // Enter/Escape/blur behavior, just what gets saved (and cleared)
  // differs.
  function wireRenameInputGeneric(input, { clear, save }) {
    let done = false;
    const finish = (doSave) => {
      if (done) return;
      done = true;
      clear();
      if (doSave) save(input.value);
      Store.touch(); // re-renders sidebar + output chips
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // don't trip the timeline's arrow-key nudge
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  // --- lightweight context menu ----------------------------
  let contextMenuEl = null;

  function showContextMenu(x, y, items) {
    dismissContextMenu();
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        dismissContextMenu();
        item.run();
      });
      menu.appendChild(btn);
    }
    document.body.appendChild(menu);
    contextMenuEl = menu;

    // keep it on screen
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;

    setTimeout(() => {
      window.addEventListener('mousedown', onMenuOutsideClick);
      window.addEventListener('keydown', onMenuKey);
    }, 0);
  }

  function onMenuOutsideClick(e) {
    if (contextMenuEl && !contextMenuEl.contains(e.target)) dismissContextMenu();
  }
  function onMenuKey(e) {
    if (e.key === 'Escape') dismissContextMenu();
  }
  function dismissContextMenu() {
    if (contextMenuEl) {
      contextMenuEl.remove();
      contextMenuEl = null;
      window.removeEventListener('mousedown', onMenuOutsideClick);
      window.removeEventListener('keydown', onMenuKey);
    }
  }

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    })[c]);

  // --- rendering: timeline --------------------------------
  //
  // Per-clip view (like an NLE source monitor): the strip shows ONLY the
  // selected clip — solid, with red handles. No margin, no hatching, by
  // default: a freshly-selected clip is just its own span, full stop,
  // regardless of whether it has siblings or how much room it could
  // reclaim — that context is either irrelevant (nothing to reclaim) or
  // actively misleading (an orphaned gap's size has nothing to do with
  // the clip you're looking at; it just happens to be sitting next to it).
  //
  // Hatching is instead a live, transient thing: the moment you actually
  // drag (or nudge) THIS clip's own handle, its trimmed-off edge shows up
  // hatched — useful feedback for the adjustment you're mid-way through.
  // The moment you select a different clip and come back, that's
  // forgotten; you get the same clean, no-hatching view as any other
  // fresh selection. See adjustedClipId below.
  //
  // renderTimeline() does a full rebuild, only on structural changes.
  // updatePlayhead() just nudges the playhead and runs every frame.

  let playheadEl = null;
  let lastSelectedClipId = null; // to notice a fresh selection, below
  let adjustedClipId = null; // set while/after dragging THIS clip's own handle

  function renderTimeline() {
    const project = Store.project;
    timelineEl.innerHTML = '';
    const jumpsEl = $('chapter-jumps');
    jumpsEl.innerHTML = '';
    playheadEl = null;
    if (!project || !activeSourceId) return;
    const dur = sourceDuration();
    const clip = selectedClip();
    if (!dur) return;

    // A fresh selection (including clicking back onto a clip you'd
    // previously adjusted) forgets any earlier handle-drag — no residual
    // hatching carried over from last time.
    if ((clip?.id ?? null) !== lastSelectedClipId) adjustedClipId = null;
    lastSelectedClipId = clip?.id ?? null;

    const showTrimContext = !!clip && adjustedClipId === clip.id;
    viewRange = clip
      ? showTrimContext
        ? P.reclaimableRange(project, clip.id) ?? { from: 0, to: dur }
        : { from: clip.startSeconds, to: clip.endSeconds }
      : { from: 0, to: dur };
    const { from: viewFrom, to: viewTo } = viewRange;
    const pctOf = (s) => `${((s - viewFrom) / (viewTo - viewFrom)) * 100}%`;

    if (clip) {
      if (clip.startSeconds > viewFrom) addSeg('context', viewFrom, clip.startSeconds);
      addSeg('kept selected', clip.startSeconds, clip.endSeconds, clip);
      if (clip.endSeconds < viewTo) addSeg('context', clip.endSeconds, viewTo);
    } else {
      // source with no clips left (everything deleted)
      addSeg('context', 0, dur);
    }

    // Chapter marks — the source's own chapters, but only the ones inside
    // the current view: one sitting in a sibling's territory isn't
    // reachable from here, so it's not shown here either (see above).
    const source = P.sourceById(project, activeSourceId);
    for (const ch of source?.chapters ?? []) {
      if (ch.timeSeconds < viewFrom || ch.timeSeconds > viewTo) continue;
      const mark = document.createElement('div');
      mark.className = `chapter-mark ${ch.kind}`;
      mark.style.left = pctOf(ch.timeSeconds);
      if (ch.kind === 'user') {
        mark.title = 'Right-click to remove this chapter mark';
        mark.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          P.removeChapter(project, activeSourceId, ch.id);
          Store.touch();
        });
      } else {
        mark.title = 'A chapter mark from the disc';
      }
      timelineEl.appendChild(mark);

      // The clickable triangle underneath — jumps the playhead here.
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = `chapter-jump ${ch.kind}`;
      jump.style.left = pctOf(ch.timeSeconds);
      // In the clip's own time (0:00 = its start), like the preview
      // caption. A chapter outside the clip — only visible while you're
      // mid-trim and the hatched context is showing — has no such time.
      const rel = clip ? ch.timeSeconds - clip.startSeconds : ch.timeSeconds;
      jump.title =
        clip && (rel < 0 || rel > P.clipDuration(clip))
          ? 'Jump to this chapter (outside this clip)'
          : `Jump to ${timecode(rel)}`;
      jump.addEventListener('click', (e) => {
        e.stopPropagation();
        stopSequence();
        setNudgeTarget({ kind: 'playhead' });
        seekTo(ch.timeSeconds);
      });
      jumpsEl.appendChild(jump);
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
      seg.style.width = `${((to - from) / (viewTo - viewFrom)) * 100}%`;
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
    const { from, to } = viewRange;
    if (to <= from) return;
    const pct = ((playheadSeconds - from) / (to - from)) * 100;
    playheadEl.style.left = `${Math.max(0, Math.min(100, pct))}%`;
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
    const { from, to } = viewRange;
    if (!nudgeTarget || to <= from || !activeSourceId || !video.paused) {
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
    const raw = ((seconds - from) / (to - from)) * 100;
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
    const edgeVal = (c) =>
      nudgeTarget.edge === 'start' ? c.startSeconds : c.endSeconds;
    const from = edgeVal(clip);
    P.moveHandle(Store.project, nudgeTarget.clipId, nudgeTarget.edge, from + delta);
    const moved = P.clipById(Store.project, nudgeTarget.clipId);

    if (Math.abs(edgeVal(moved) - from) < 1e-6) {
      flashHandle(nudgeTarget.edge); // clamped — nothing happened, show why
      return;
    }

    trimming = true; // don't let the resulting seek drag the playhead
    adjustedClipId = nudgeTarget.clipId; // show this clip's trimmed-off edge
    previewFrame(edgeVal(moved));
    setTimeout(() => {
      trimming = false;
    }, 100);
    Store.touch();
    positionNudgePopover();
  }

  // Brief pulse when a handle can't move any further (against a sibling
  // clip or the source's edge).
  function flashHandle(edge) {
    const el = timelineEl.querySelector(
      `.trim-handle.${edge === 'start' ? 'left' : 'right'}`,
    );
    if (!el) return;
    el.classList.remove('blocked');
    void el.offsetWidth; // restart the animation
    el.classList.add('blocked');
    setTimeout(() => el.classList.remove('blocked'), 400);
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
    const { from, to } = viewRange;
    return from + frac * (to - from);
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

  // Move the playhead (the user's mark) AND take the video with it. Held
  // to the current view's range — a sibling clip's territory isn't
  // somewhere this clip's playhead should be able to wander into.
  function seekTo(seconds) {
    const { from, to } = viewRange;
    playheadSeconds = to > from ? Math.max(from, Math.min(to, seconds)) : seconds;
    previewFrame(playheadSeconds);
    updatePlayhead();
    updateOutputPlayhead();
    updateCaption();
    positionNudgePopover(); // follows the playhead when it's the target
  }

  // The green playhead lives ON the output track now, running through the
  // chips. It sits inside the current clip's chip at the proportional
  // position, and jumps to the next chip when playback crosses a boundary.
  function updateOutputPlayhead() {
    const ph = $('output-playhead');
    const clip = selectedClip();
    if (!ph) return;
    if (!clip) {
      ph.hidden = true;
      return;
    }
    const chipEl = $('output-track').querySelector(
      `.chip[data-clip-id="${clip.id}"]`,
    );
    if (!chipEl) {
      ph.hidden = true;
      return;
    }
    const d = P.clipDuration(clip) || 1;
    const frac = Math.max(
      0,
      Math.min(1, (playheadSeconds - clip.startSeconds) / d),
    );
    ph.hidden = false;
    ph.style.left = `${chipEl.offsetLeft + frac * chipEl.offsetWidth}px`;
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
      adjustedClipId = clipId; // show this clip's trimmed-off edge while we work on it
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

  // Drop a user chapter mark at the playhead's current position in the
  // source (not the clip — chapters live on the source, like the official
  // ones, so they survive a later re-trim the same way).
  $('tool-add-chapter').addEventListener('click', () => {
    if (!activeSourceId) return;
    P.addUserChapter(Store.project, activeSourceId, playheadSeconds);
    Store.touch();
  });

  // Per-clip: this segment contributes no chapter marks to the export,
  // even if its source has some in range.
  $('tool-ignore-chapters').addEventListener('click', () => {
    const clip = selectedClip();
    if (!clip) return;
    P.toggleIgnoreChapters(Store.project, clip.id);
    Store.touch();
  });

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

      const editing = clip.id === renamingClipId;
      const nameHtml = editing
        ? `<input class="chip-name-input" value="${escapeHtml(P.clipDisplayName(project, clip))}" spellcheck="false" />`
        : `<span class="chip-name">${escapeHtml(P.clipDisplayName(project, clip))}</span>`;

      const chip = document.createElement('div');
      chip.className = 'chip';
      chip.dataset.clipId = clip.id;
      chip.classList.toggle('selected', clip.id === project.selectedClipId);
      chip.innerHTML = `
        <span class="chip-dot"></span>
        <span class="chip-text">
          ${nameHtml}
          <span class="chip-dur">${timecode(P.clipDuration(clip))} ${full ? '(full)' : '(trimmed)'}</span>
        </span>
        <button class="chip-del" title="Remove this from the output" aria-label="Remove clip">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
        </button>`;
      chip.querySelector('.chip-del').addEventListener('click', (e) => {
        e.stopPropagation();
        removeClip(clip.id);
      });
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          { label: 'Rename', run: () => startRenameClip(clip.id) },
        ]);
      });
      track.appendChild(chip);

      if (editing) {
        const input = chip.querySelector('.chip-name-input');
        wireRenameInputGeneric(input, {
          clear: () => { renamingClipId = null; },
          save: (value) => P.renameClip(Store.project, clip.id, value),
        });
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      }

      if (i < ordered.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'chip-arrow';
        arrow.textContent = '→';
        track.appendChild(arrow);
      }
    });

    // Chapter marks on the assembled output — official + user marks from
    // every clip that isn't flagged "ignore chapters", positioned at their
    // real spot in the final sequence.
    for (const mark of P.outputChapterMarks(project)) {
      const at = P.clipAtSequenceTime(project, mark.seconds);
      const chipEl = at && track.querySelector(`.chip[data-clip-id="${at.clip.id}"]`);
      if (!chipEl) continue;
      const d = P.clipDuration(at.clip) || 1;
      const frac = Math.max(0, Math.min(1, at.offsetSeconds / d));
      const el = document.createElement('div');
      el.className = `chapter-mark output ${mark.kind}`;
      el.style.left = `${chipEl.offsetLeft + frac * chipEl.offsetWidth}px`;
      track.appendChild(el);
    }

    const ph = document.createElement('div');
    ph.className = 'output-playhead';
    ph.id = 'output-playhead';
    track.appendChild(ph);
    updateOutputPlayhead();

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
    // The playhead was already placed when this source was chosen — the
    // spot you clicked on a clip's chip, or the selected clip's start.
    // Carry the freshly loaded video to it; don't throw it away and reset
    // to the file's 0:00, which left the two green playheads disagreeing
    // whenever a click switched to a clip from a different source.
    previewFrame(playheadSeconds);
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
    updateOutputPlayhead();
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
    // Each clip reads as its own little video: 0:00 at its start, running
    // to its own length — not its position in the source file, and not its
    // position in the assembled output. Cut a 44-minute clip in half and
    // both halves read 0:00 / 22:00. Clamped so a handle drag that parks
    // the preview frame outside the clip doesn't show a negative or
    // overshooting time.
    const clip = selectedClip();
    if (!clip) {
      caption.textContent = `${timecode(0)} / ${timecode(sourceDuration())}`;
      return;
    }
    const dur = P.clipDuration(clip);
    const within = Math.max(0, Math.min(dur, playheadSeconds - clip.startSeconds));
    caption.textContent = `${timecode(within)} / ${timecode(dur)}`;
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
    // Self-heal if the active source got removed out from under this
    // screen — e.g. Export's "delete ripped files after export" cleanup
    // runs while Trim isn't even the visible screen. Fall back to another
    // source if one's left, or the empty state if not, rather than
    // showing a preview for a source that no longer exists.
    if (activeSourceId && !P.sourceById(Store.project, activeSourceId)) {
      const fallback = Store.project?.sources[0];
      if (fallback) {
        loadSource(fallback.id);
        return; // loadSource() re-renders once it's set up
      }
      activeSourceId = null;
      video.removeAttribute('src');
      video.load();
    }

    updateShell();
    renderSources();
    renderTimeline();
    renderOutput();
    updateCaption(); // a split / selection / trim changes the clip it describes
    const active = P.sourceById(Store.project, activeSourceId);
    if (active) $('scrub-title').textContent = active.name;

    const clip = selectedClip();
    $('tool-add-chapter').disabled = !activeSourceId;
    $('tool-ignore-chapters').disabled = !clip;
    $('tool-ignore-chapters').classList.toggle('active', !!clip?.ignoreChapters);
  }

  // A chip in the output track does double duty: a plain click jumps the
  // playhead to that point in the sequence; click-and-drag reorders it.
  // The two are told apart by movement — nothing happens until the mouse
  // has actually moved a few pixels, so a normal click is unaffected.
  let chipDrag = null; // { clipId, chipEl, dropIndex } while a drag is live

  function clickChip(chipEl, clip, clientX) {
    const rect = chipEl.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));

    if (clip.id !== Store.project.selectedClipId) {
      if (clip.sourceId !== activeSourceId) {
        loadSource(clip.sourceId, { keepSelection: true });
      }
      Store.project.selectedClipId = clip.id;
    }
    playheadSeconds = clip.startSeconds + frac * P.clipDuration(clip);
    previewFrame(playheadSeconds);
    nudgeTarget = null;
    nudgePopover.hidden = true;
    renderAll();
    updateCaption();
  }

  // Where would this chip land if dropped at clientX? Counted among the
  // OTHER chips (the one being dragged is excluded), which is exactly
  // what reorderClip expects. Also (re)draws the insertion-line indicator.
  function updateChipDrop(clientX) {
    const track = $('output-track');
    const trackRect = track.getBoundingClientRect();
    const others = [...track.querySelectorAll('.chip')].filter((el) => el !== chipDrag.chipEl);

    let index = others.length;
    let lineX = others.length
      ? others[others.length - 1].getBoundingClientRect().right - trackRect.left
      : 0;
    for (let i = 0; i < others.length; i++) {
      const r = others[i].getBoundingClientRect();
      if (clientX <= r.left + r.width / 2) {
        index = i;
        lineX = r.left - trackRect.left;
        break;
      }
    }
    chipDrag.dropIndex = index;

    let line = track.querySelector('.chip-drop-line');
    if (!line) {
      line = document.createElement('div');
      line.className = 'chip-drop-line';
      track.appendChild(line);
    }
    line.style.left = `${lineX}px`;
  }

  $('output-track').addEventListener('mousedown', (e) => {
    if (e.target.closest('.chip-del') || e.target.closest('.chip-name-input')) return; // each handles its own click
    const chipEl = e.target.closest('.chip');
    if (!chipEl) return;
    e.preventDefault();

    const clip = P.clipById(Store.project, chipEl.dataset.clipId);
    if (!clip) return;
    stopSequence();

    const startX = e.clientX;
    const startY = e.clientY;
    chipDrag = { clipId: clip.id, chipEl, dropIndex: null };
    let dragging = false;

    const move = (ev) => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) return;
        dragging = true;
        chipEl.classList.add('dragging');
      }
      updateChipDrop(ev.clientX);
    };

    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);

      if (dragging) {
        chipEl.classList.remove('dragging');
        $('output-track').querySelector('.chip-drop-line')?.remove();
        if (chipDrag.dropIndex != null) {
          P.reorderClip(Store.project, chipDrag.clipId, chipDrag.dropIndex);
          Store.touch();
        }
      } else {
        clickChip(chipEl, clip, startX);
      }
      chipDrag = null;
    };

    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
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

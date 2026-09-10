// The project model — the single shape that carries work across all three
// screens (Rip -> Trim -> Export).
//
// This runs in the sandboxed renderer (no `require`), so it exposes itself
// as `window.Project`. The project object is a plain data structure; the
// live copy and change notifications live in store.js.
//
// THE IDEA
// --------
// Two entities, and only two:
//
//   Source  a whole video file on disk. One ripped disc title, or one file
//           the user dragged in from their PC. Immutable once created.
//
//   Clip    a KEPT range [startSeconds, endSeconds] inside one source,
//           plus its position in the output order.
//
// Discarded ranges are never stored. They're simply the gaps between clips
// within a source. That falls out nicely:
//
//   - ripping a source creates exactly one clip spanning the whole thing
//     (which is why a freshly ripped disc reads "2:18:32 (full)")
//   - splitting replaces one clip with two adjacent ones
//   - deleting a segment removes a clip; the gap becomes discarded
//   - dragging a trim handle just moves one clip's start or end
//
// WHY THIS SHAPE
// --------------
// The brief is explicit that the Trim screen's left sidebar and its bottom
// output track are "two different VIEWS of the same underlying set of
// clips ... Neither panel is in charge." That only works if there is one
// list of clips underneath:
//
//   sidebar      = clips grouped by their source
//   output track = clips sorted by `order`
//   selection    = one clipId, so highlighting is automatic in both
//
// And the Export screen needs nothing new: `outputMode` decides whether
// the ordered clips become one merged file or one file each.

(function () {
  const newId = () => globalThis.crypto.randomUUID();

  function createProject(name = 'Untitled Project') {
    return {
      version: 1,
      id: newId(),
      name,
      createdAt: new Date().toISOString(),
      sources: [],
      clips: [],
      outputMode: 'merged', // 'merged' | 'per-segment'
      selectedClipId: null,
    };
  }

  /**
   * Register a ripped or imported file, and give it its initial full-length
   * clip. Returns { source, clip }.
   */
  function addSource(project, { name, kind, filePath, durationSeconds, fps, disc, proxyPath }) {
    const source = {
      id: newId(),
      name,
      kind, // 'disc' | 'file'
      filePath,
      proxyPath: proxyPath ?? null, // playable preview; filled in async
      durationSeconds,
      fps: fps ?? null,
      disc: disc ?? null, // provenance for disc rips (volume label, title id)
      addedAt: new Date().toISOString(),
    };
    project.sources.push(source);

    const clip = {
      id: newId(),
      sourceId: source.id,
      startSeconds: 0,
      endSeconds: durationSeconds,
      order: project.clips.length,
    };
    project.clips.push(clip);

    return { source, clip };
  }

  const sourceById = (project, id) =>
    project.sources.find((s) => s.id === id) ?? null;
  const clipById = (project, id) => project.clips.find((c) => c.id === id) ?? null;

  const clipsForSource = (project, sourceId) =>
    project.clips
      .filter((c) => c.sourceId === sourceId)
      .sort((a, b) => a.startSeconds - b.startSeconds);

  /** Clips in output order. */
  const orderedClips = (project) =>
    [...project.clips].sort((a, b) => a.order - b.order);

  const clipDuration = (clip) => Math.max(0, clip.endSeconds - clip.startSeconds);
  const totalDuration = (project) =>
    project.clips.reduce((sum, c) => sum + clipDuration(c), 0);

  // --- sequence time -------------------------------------
  // The output is every ordered clip's kept range, concatenated. These map
  // between "position in the final video" and "(which clip, offset in it)".

  /** Seconds into the final video where `clipId` begins. */
  function sequenceStartOf(project, clipId) {
    let acc = 0;
    for (const c of orderedClips(project)) {
      if (c.id === clipId) return acc;
      acc += clipDuration(c);
    }
    return acc;
  }

  /** Which clip is playing at sequence-time `seconds`, and how far into it. */
  function clipAtSequenceTime(project, seconds) {
    const ordered = orderedClips(project);
    if (!ordered.length) return null;
    let acc = 0;
    for (let i = 0; i < ordered.length; i++) {
      const d = clipDuration(ordered[i]);
      if (seconds < acc + d || i === ordered.length - 1) {
        return {
          clip: ordered[i],
          offsetSeconds: Math.max(0, Math.min(d, seconds - acc)),
        };
      }
      acc += d;
    }
    return null;
  }

  /** Renumber `order` to 0..n-1 with no gaps, preserving current sequence. */
  function normalizeOrder(project) {
    orderedClips(project).forEach((c, i) => {
      c.order = i;
    });
    return project;
  }

  // Smallest clip we allow, so handles can't cross or collapse to nothing.
  const MIN_CLIP_SECONDS = 0.25;

  /**
   * Split `clip` at `atSeconds` (an absolute position in its source). The
   * original clip keeps [start, at]; a new clip takes [at, end] and slots
   * in right after it in the output order. Returns the new clip, or null
   * if `atSeconds` isn't strictly inside the clip.
   */
  function splitClip(project, clipId, atSeconds) {
    const clip = clipById(project, clipId);
    if (!clip) return null;
    if (
      atSeconds <= clip.startSeconds + MIN_CLIP_SECONDS ||
      atSeconds >= clip.endSeconds - MIN_CLIP_SECONDS
    ) {
      return null;
    }

    const tail = {
      id: newId(),
      sourceId: clip.sourceId,
      startSeconds: atSeconds,
      endSeconds: clip.endSeconds,
      order: clip.order + 0.5, // normalizeOrder turns this into a real slot
    };
    clip.endSeconds = atSeconds;
    project.clips.push(tail);
    normalizeOrder(project);
    return tail;
  }

  /** Remove a clip. Returns the id of a sensible next selection, or null. */
  function deleteClip(project, clipId) {
    const idx = project.clips.findIndex((c) => c.id === clipId);
    if (idx === -1) return null;

    const ordered = orderedClips(project);
    const orderedIdx = ordered.findIndex((c) => c.id === clipId);
    project.clips.splice(idx, 1);
    normalizeOrder(project);

    const remaining = orderedClips(project);
    if (!remaining.length) return null;
    return (remaining[orderedIdx] ?? remaining[remaining.length - 1]).id;
  }

  /**
   * Remove a source and every clip that came from it. Returns the id of a
   * sensible next clip selection, or null if the project is now empty.
   * A source always has >= 1 clip, so "remove the last clip of a source"
   * routes here.
   */
  function removeSource(project, sourceId) {
    const ordered = orderedClips(project);
    const firstIdx = ordered.findIndex((c) => c.sourceId === sourceId);

    project.sources = project.sources.filter((s) => s.id !== sourceId);
    project.clips = project.clips.filter((c) => c.sourceId !== sourceId);
    normalizeOrder(project);

    const remaining = orderedClips(project);
    if (!remaining.length) return null;
    const at = firstIdx === -1 ? 0 : Math.min(firstIdx, remaining.length - 1);
    return remaining[at].id;
  }

  const clipsForSourceCount = (project, sourceId) =>
    project.clips.filter((c) => c.sourceId === sourceId).length;

  /** Rename a source. Its clips and output chips read from source.name,
      so they all update. A blank name is ignored. */
  function renameSource(project, sourceId, name) {
    const source = sourceById(project, sourceId);
    const clean = String(name ?? '').trim();
    if (source && clean) source.name = clean;
    return source;
  }

  /**
   * Move a clip's start or end handle to `seconds`, clamped so it stays
   * inside its source and doesn't cross the source's other clips or
   * collapse below MIN_CLIP_SECONDS.
   */
  function moveHandle(project, clipId, edge, seconds) {
    const clip = clipById(project, clipId);
    if (!clip) return;
    const source = sourceById(project, clip.sourceId);
    const maxDur = source?.durationSeconds ?? clip.endSeconds;

    const siblings = clipsForSource(project, clip.sourceId).filter(
      (c) => c.id !== clipId,
    );
    const prevEnd = Math.max(
      0,
      ...siblings.filter((c) => c.endSeconds <= clip.startSeconds).map((c) => c.endSeconds),
    );
    const nextStart = Math.min(
      maxDur,
      ...siblings
        .filter((c) => c.startSeconds >= clip.endSeconds)
        .map((c) => c.startSeconds),
    );

    if (edge === 'start') {
      clip.startSeconds = clamp(
        seconds,
        prevEnd,
        clip.endSeconds - MIN_CLIP_SECONDS,
      );
    } else {
      clip.endSeconds = clamp(
        seconds,
        clip.startSeconds + MIN_CLIP_SECONDS,
        nextStart,
      );
    }
  }

  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  window.Project = {
    createProject,
    addSource,
    sourceById,
    clipById,
    clipsForSource,
    orderedClips,
    clipDuration,
    totalDuration,
    normalizeOrder,
    splitClip,
    deleteClip,
    removeSource,
    renameSource,
    clipsForSourceCount,
    moveHandle,
    sequenceStartOf,
    clipAtSequenceTime,
    MIN_CLIP_SECONDS,
  };
})();

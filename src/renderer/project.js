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

  /** Renumber `order` to 0..n-1 with no gaps, preserving current sequence. */
  function normalizeOrder(project) {
    orderedClips(project).forEach((c, i) => {
      c.order = i;
    });
    return project;
  }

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
  };
})();

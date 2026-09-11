// Adding sources to the project — the shared path used by both the Rip
// screen ("Add Video Files" on the no-disc state) and the Trim sidebar
// ("+ Add Video Files from PC"), plus the disc-rip handoff.
//
// A source needs a playable preview. Two ways to get one:
//   - the original is already Chromium-playable (a normal MP4): stream it
//     directly via media://file/<id>, no transcode
//   - it isn't (MPEG-2/AC3 disc rip, MKV remux, ...): build a 360p proxy
//     and play media://proxy/<key>
//
// Exposed as window.Sources.

(function () {
  const api = window.discPipeline;
  const P = window.Project;
  const Store = window.Store;

  const proxying = new Set(); // sourceIds with a proxy job in flight

  // Turn one file path into a project source. Probes it, registers it for
  // direct playback if possible, and returns the created source.
  async function addFilePath(filePath) {
    const project = Store.ensureProject();
    const probe = await api.probeFile(filePath);

    const name = baseName(filePath);
    const durationSeconds = probe.ok ? probe.durationSeconds : null;
    const fps = probe.ok ? probe.video?.fps ?? null : null;

    const { source } = P.addSource(project, {
      name,
      kind: 'file',
      filePath,
      durationSeconds,
      fps,
    });

    source.playableInChromium = probe.ok ? !!probe.playableInChromium : false;
    source.probeError = probe.ok ? null : probe.error?.message ?? 'Could not read file';
    source.video = probe.ok ? probe.video ?? null : null; // for the export merge check
    source.sizeBytes = probe.ok ? probe.sizeBytes ?? null : null;

    if (probe.ok && probe.chapters?.length) {
      P.setOfficialChapters(project, source.id, probe.chapters.map((c) => c.startSeconds));
    }

    if (source.playableInChromium) {
      const { id } = await api.registerMediaFile(filePath);
      source.directMediaId = id;
    }

    return source;
  }

  // Add many files at once (trilogy assembly, etc.). Returns the sources.
  async function addFiles(filePaths) {
    const sources = [];
    for (const p of filePaths) {
      sources.push(await addFilePath(p));
    }
    Store.touch();
    // Kick proxy jobs for the ones that need it.
    for (const s of sources) if (!s.playableInChromium) ensureProxy(s);
    return sources;
  }

  // The disc-rip handoff: the ripped file becomes a source, proxy follows.
  function addDiscRip({ name, filePath, durationSeconds, fps, disc, video, sizeBytes }) {
    const project = Store.ensureProject();
    const { source } = P.addSource(project, {
      name,
      kind: 'disc',
      filePath,
      durationSeconds,
      fps,
      disc,
    });
    source.playableInChromium = false; // disc rips never are
    source.video = video ?? null;
    source.sizeBytes = sizeBytes ?? null;
    Store.touch();
    ensureProxy(source);
    loadOfficialChapters(source);
    return source;
  }

  // MakeMKV's disc scan only tells us HOW MANY chapters a title has, not
  // where they fall — that's only readable off the ripped file itself, so
  // it happens here, once, in the background (same pattern as the proxy).
  async function loadOfficialChapters(source) {
    try {
      const probe = await api.probeFile(source.filePath);
      if (probe.ok && probe.chapters?.length) {
        P.setOfficialChapters(
          Store.project,
          source.id,
          probe.chapters.map((c) => c.startSeconds),
        );
        Store.touch();
      }
    } catch {
      /* no chapter data — not fatal, the disc just won't show any marks */
    }
  }

  // One proxy transcode at a time — several disc titles ripped at once
  // would otherwise fight over the CPU. The source being previewed jumps
  // the queue (see prioritiseProxy).
  let proxyChain = Promise.resolve();
  const proxyQueue = []; // sourceIds waiting

  // Build the preview proxy for a source if it doesn't have one yet.
  function ensureProxy(source) {
    if (
      source.proxyPath ||
      source.playableInChromium ||
      proxying.has(source.id) ||
      proxyQueue.includes(source.id)
    ) {
      return;
    }
    proxyQueue.push(source.id);
    Store.touch();
    proxyChain = proxyChain.then(() => runNextProxy());
  }

  // Move a source to the front of the proxy queue (called when the user
  // selects a source whose preview isn't ready yet).
  function prioritiseProxy(sourceId) {
    const i = proxyQueue.indexOf(sourceId);
    if (i > 0) {
      proxyQueue.splice(i, 1);
      proxyQueue.unshift(sourceId);
    }
  }

  async function runNextProxy() {
    const sourceId = proxyQueue.shift();
    if (!sourceId) return;
    const source = window.Project.sourceById(Store.project, sourceId);
    if (!source || source.proxyPath) return;

    proxying.add(source.id);
    Store.touch();

    try {
      const result = await api.generateProxy({
        sourceId: source.id,
        srcPath: source.filePath,
        durationSeconds: source.durationSeconds,
      });
      if (result.ok) {
        source.proxyPath = result.proxyPath;
        if (result.durationSeconds && !source.durationSeconds) {
          source.durationSeconds = result.durationSeconds;
        }
      } else {
        source.proxyError = result.error?.message ?? 'Preview failed';
      }
    } catch (err) {
      source.proxyError = err.message;
    } finally {
      proxying.delete(source.id);
      Store.touch();
    }
  }

  // What <video src> should point at for this source, or null if the
  // preview isn't ready yet.
  function mediaUrlFor(source) {
    if (source.playableInChromium && source.directMediaId) {
      return `media://file/${encodeURIComponent(source.directMediaId)}`;
    }
    if (source.proxyPath) {
      const name = source.proxyPath.split(/[\\/]/).pop();
      return `media://proxy/${encodeURIComponent(name)}`;
    }
    return null;
  }

  const isProxying = (sourceId) =>
    proxying.has(sourceId) || proxyQueue.includes(sourceId);

  const baseName = (p) =>
    p
      .split(/[\\/]/)
      .pop()
      .replace(/\.[^.]+$/, '');

  window.Sources = {
    addFiles,
    addDiscRip,
    ensureProxy,
    prioritiseProxy,
    mediaUrlFor,
    isProxying,
  };
})();

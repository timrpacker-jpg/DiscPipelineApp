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
    return source;
  }

  // Build the preview proxy for a source if it doesn't have one yet.
  async function ensureProxy(source) {
    if (source.proxyPath || source.playableInChromium || proxying.has(source.id)) {
      return;
    }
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

  const isProxying = (sourceId) => proxying.has(sourceId);

  const baseName = (p) =>
    p
      .split(/[\\/]/)
      .pop()
      .replace(/\.[^.]+$/, '');

  window.Sources = {
    addFiles,
    addDiscRip,
    ensureProxy,
    mediaUrlFor,
    isProxying,
  };
})();

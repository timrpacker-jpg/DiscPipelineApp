// Trim screen. This chunk: sources sidebar, a working video preview that
// plays the proxy (or the original when it's already playable), a basic
// seek bar, and the "preparing preview" state while ffmpeg builds a proxy.
// The LosslessCut-style segment timeline with drag handles is next.

(function () {
  const api = window.discPipeline;
  const { timecode } = window.Fmt;
  const P = window.Project;
  const Store = window.Store;
  const Sources = window.Sources;

  const screen = document.querySelector('.screen[data-screen="trim"]');
  const $ = (id) => document.getElementById(id);

  const video = $('preview-video');
  const prep = $('preview-prep');
  const caption = $('preview-caption');
  const seek = $('seek');

  let activeSourceId = null;

  // --- empty vs populated ------------------------------------
  // Trim is always reachable from the stepper. With nothing added it's
  // just an "add media" prompt; the full workspace appears once a source
  // exists.
  function updateShell() {
    const hasSources = (Store.project?.sources.length ?? 0) > 0;
    $('trim-empty').hidden = hasSources;
    $('trim-workspace').hidden = !hasSources;
    $('btn-continue-export').disabled =
      (Store.project?.clips.length ?? 0) === 0;
  }

  // --- sources sidebar ------------------------------------------
  function renderSources() {
    const project = Store.project;
    const list = $('sources-list');
    list.innerHTML = '';
    if (!project) return;

    for (const source of project.sources) {
      const card = document.createElement('button');
      card.className = 'source-card';
      card.classList.toggle('active', source.id === activeSourceId);

      let status;
      if (source.probeError) status = "Couldn't read file";
      else if (source.proxyError) status = 'Preview failed';
      else if (source.proxyPath || source.playableInChromium) {
        status = source.durationSeconds ? timecode(source.durationSeconds) : 'Ready';
      } else if (Sources.isProxying(source.id)) status = 'Preparing…';
      else status = 'Queued';

      card.innerHTML = `
        <div class="source-thumb"></div>
        <div class="source-info">
          <div class="source-name">${escapeHtml(source.name)}</div>
          <div class="source-meta">${status}</div>
        </div>`;
      card.addEventListener('click', () => loadSource(source.id));
      list.appendChild(card);
    }
  }

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
    })[c]);

  // --- loading a source into the preview ----------------------
  function loadSource(sourceId) {
    const source = P.sourceById(Store.project, sourceId);
    if (!source) return;
    activeSourceId = sourceId;
    $('scrub-title').textContent = source.name;

    const url = Sources.mediaUrlFor(source);
    if (url) {
      showVideo(url);
    } else if (source.proxyError || source.probeError) {
      showPrepError(source.proxyError || source.probeError);
    } else {
      showPrep();
      Sources.ensureProxy(source); // no-op if already running
    }
    renderSources();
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

  // --- preview transport ------------------------------------
  video.addEventListener('loadedmetadata', updateCaption);
  video.addEventListener('timeupdate', () => {
    if (!seek.matches(':active') && video.duration) {
      seek.value = String(Math.round((video.currentTime / video.duration) * 1000));
    }
    updateCaption();
  });
  video.addEventListener('play', () => ($('btn-play').textContent = 'Pause'));
  video.addEventListener('pause', () => ($('btn-play').textContent = 'Play'));
  video.addEventListener('error', () => {
    showPrepError('The preview file could not be played.');
  });

  seek.addEventListener('input', () => {
    if (video.duration) {
      video.currentTime = (Number(seek.value) / 1000) * video.duration;
      updateCaption();
    }
  });
  $('btn-play').addEventListener('click', () => {
    if (video.paused) video.play();
    else video.pause();
  });

  function updateCaption() {
    const d = video.duration || 0;
    caption.textContent = `${timecode(video.currentTime)} / ${timecode(d)}`;
    $('scrub-time').textContent = timecode(video.currentTime);
  }

  // --- adding more sources from here ---------------------------
  async function addFilesFromPicker() {
    const picked = await api.pickVideoFiles();
    if (picked.canceled || !picked.filePaths.length) return;
    const added = await Sources.addFiles(picked.filePaths);
    updateShell();
    renderSources();
    if (added.length && !activeSourceId) loadSource(added[0].id);
  }

  // --- react to sources being added elsewhere -----------------
  window.addEventListener('source:added', (e) => {
    const source = P.sourceById(Store.project, e.detail.sourceId);
    if (source) loadSource(source.id);
  });

  Store.subscribe(() => {
    if (window.Router.current !== 'trim') return;
    updateShell();
    renderSources();
    // if the active source's preview just became ready, swap it in
    const source = P.sourceById(Store.project, activeSourceId);
    if (source && video.hidden) {
      const url = Sources.mediaUrlFor(source);
      if (url) showVideo(url);
    }
  });

  // --- buttons --------------------------------------------
  $('btn-rip-another-2').addEventListener('click', () => window.Router.go('rip'));
  $('btn-add-files').addEventListener('click', addFilesFromPicker);
  $('btn-empty-add').addEventListener('click', addFilesFromPicker);
  $('btn-empty-rip').addEventListener('click', () => window.Router.go('rip'));
  $('btn-continue-export').addEventListener('click', () => window.Router.go('export'));

  // --- register --------------------------------------------
  window.Router.register('trim', {
    canEnter: () => true, // always reachable; shows an "add media" prompt when empty
    onShow: () => {
      updateShell();
      renderSources();
      if (!activeSourceId && Store.project?.sources.length) {
        loadSource(Store.project.sources[0].id);
      }
    },
  });
})();

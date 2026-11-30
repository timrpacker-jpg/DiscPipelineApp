// The "v0.0.2 · Check for updates · Show log" control in the top-right
// corner. One button that walks through the whole update: check -> "Update
// to vX" -> downloading -> "Restart to update". Nothing happens without a
// click, and the update button only appears where in-app updating works
// (see src/updater.js). The version and "Show log" appear everywhere.

(function () {
  const api = window.discPipeline;
  const Store = window.Store;
  const $ = (id) => document.getElementById(id);
  const chip = $('update-chip');
  const btn = $('update-btn');

  let status = { state: 'idle' };
  let settleTimer = null;

  // The app keeps no saved project: cuts and clips live only in memory, so
  // restarting into a new version starts empty. Say so on the button rather
  // than surprising anyone.
  const projectHasWork = () => (Store.project?.clips.length ?? 0) > 0;

  function render() {
    btn.className = 'update-btn';
    btn.disabled = false;
    switch (status.state) {
      case 'checking':
        btn.textContent = 'Checking…';
        btn.disabled = true;
        break;
      case 'none':
        btn.textContent = 'You’re up to date';
        btn.disabled = true;
        break;
      case 'available':
        btn.textContent = `Update to v${status.version}`;
        btn.classList.add('primary');
        break;
      case 'downloading':
        btn.textContent = `Downloading v${status.version}… ${status.percent ?? 0}%`;
        btn.disabled = true;
        break;
      case 'downloaded':
        btn.textContent = projectHasWork()
          ? 'Restart to update (clears your current cuts)'
          : 'Restart to update';
        btn.classList.add('primary');
        break;
      case 'busy':
        btn.textContent = 'Finish the rip or export first';
        btn.classList.add('problem');
        btn.disabled = true;
        break;
      case 'error':
        btn.textContent = status.message || 'Couldn’t check for updates.';
        btn.classList.add('problem');
        btn.disabled = true;
        break;
      default:
        btn.textContent = 'Check for updates';
    }
  }

  // "Up to date", errors and the busy note are brief notices, not states to
  // sit in — drift back to the plain "Check for updates" (or, for busy, back
  // to the pending restart).
  function settleSoon(next) {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      status = next;
      render();
    }, 4000);
  }

  // The check made once as the app opens is quiet: it never flashes
  // "Checking…", never announces "up to date", and never complains about
  // being offline. You only hear about it if there IS an update.
  let quiet = false;

  function setStatus(next) {
    if (quiet) {
      if (next.state === 'checking') return;
      quiet = false; // the quiet check has its answer
      if (next.state === 'none' || next.state === 'error') return;
    }
    status = next;
    render();
    if (next.state === 'none' || next.state === 'error') settleSoon({ state: 'idle' });
  }

  btn.addEventListener('click', async () => {
    // Clicking while the quiet launch check is still running: you asked, so
    // from here on show what's happening.
    if (quiet) {
      quiet = false;
      if (status.state === 'idle') setStatus({ state: 'checking' });
    }
    switch (status.state) {
      case 'available':
        await api.downloadUpdate();
        break;
      case 'downloaded': {
        const res = await api.installUpdate();
        if (res?.busy) {
          const pending = status;
          setStatus({ state: 'busy' });
          settleSoon(pending);
        }
        break;
      }
      default:
        await api.checkForUpdates();
    }
  });

  api.onUpdateStatus(setStatus);

  // "Show log" is there everywhere (Mac included): it opens the app's log
  // file, the first thing to look at when something silently doesn't work.
  const logBtn = $('show-log-btn');
  logBtn.addEventListener('click', async () => {
    const res = await api.showLog().catch((err) => ({ ok: false, error: err.message }));
    if (res?.ok) return;
    logBtn.textContent = 'Couldn’t open the log';
    logBtn.title = res?.error || '';
    setTimeout(() => {
      logBtn.textContent = 'Show log';
    }, 4000);
  });

  api.getUpdateInfo().then((info) => {
    $('update-version').textContent = `v${info.version}`;
    chip.hidden = false;
    if (!info?.supported) return; // running from source, or not Windows
    btn.hidden = false;
    if (info.state && info.state !== 'idle') status = info;
    render();

    // Look for a new version once, a few seconds after the app opens, so
    // "Update to vX" can appear on its own. It only finds out — nothing is
    // downloaded or installed until you click.
    if (status.state === 'idle') {
      setTimeout(() => {
        if (status.state !== 'idle') return;
        quiet = true;
        api.checkForUpdates().finally(() => {
          quiet = false;
        });
      }, 3000);
    }
  });
})();

// Shared formatting helpers, used by every screen. Exposed as window.Fmt.

(function () {
  // 5645 -> "1h 34m" ; 84 -> "1m" ; 40 -> "40s"
  function humanDuration(seconds) {
    if (!seconds && seconds !== 0) return '';
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    if (h && m) return `${h}h ${m}m`;
    if (h) return `${h}h`;
    if (m) return `${m}m`;
    return `${s}s`;
  }

  // 5645.2 -> "1:34:05" ; 84 -> "1:24" (clock style, for scrubbers)
  function timecode(seconds) {
    if (!seconds && seconds !== 0) return '0:00';
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  // 5151520768 -> "4.8 GB" ; 552840 -> "540 KB"
  function humanBytes(bytes) {
    if (!bytes && bytes !== 0) return '—';
    const gb = bytes / 1024 ** 3;
    if (gb >= 1) return `${gb.toFixed(1)} GB`;
    const mb = bytes / 1024 ** 2;
    if (mb >= 1) return `${Math.round(mb)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
  }

  // Only the folder's own name — never a raw path in the main flow.
  const folderName = (p) =>
    p ? p.split(/[\\/]/).filter(Boolean).pop() : 'folder';

  window.Fmt = { humanDuration, timecode, humanBytes, folderName };
})();

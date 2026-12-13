// Rough output-size estimates and the "which tracks are kept" note, shared
// by the Export and Batch screens so they always agree.

(function () {
  // Rough target bitrates (H.264), in bytes/sec, for 720p. Scaled by pixel
  // count for other resolutions. Hence the "~" in the UI.
  const REENCODE_BPS_720P = { high: 500_000, medium: 250_000, small: 90_000 };
  const PIXELS_720P = 1280 * 720;

  // item: { sizeBytes, durationSeconds, width, height } — what's known about
  // the source video. seconds: how much of it is being exported.
  function losslessBytes(item, seconds) {
    if (!item?.sizeBytes || !item?.durationSeconds) return 0;
    return item.sizeBytes * (seconds / item.durationSeconds);
  }

  function reencodeBytes(quality, item, seconds) {
    const bps720 = REENCODE_BPS_720P[quality] ?? REENCODE_BPS_720P.medium;
    const px = (item?.width ?? 1280) * (item?.height ?? 720);
    const scale = quality === 'small' ? 1 : px / PIXELS_720P; // Small downscales anyway
    return bps720 * Math.max(0.15, scale) * seconds;
  }

  // rough re-encode speed: multiple of realtime it takes to encode
  const timeFactor = (q) => (q === 'high' ? 1.4 : q === 'medium' ? 0.7 : 0.5);

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const sum = (list, get) => list.reduce((s, x) => s + (get(x) || 0), 0);

  // The tracks line under FORMAT. `tracksList`: the `tracks` of each output
  // from a name/track check ({ audio, subtitles, dropped }). Returns
  // { warn, text } or null when there's nothing worth saying (one audio
  // track, no subtitles, nothing lost).
  function trackNote(tracksList, formatLabel, { merged = false } = {}) {
    const list = tracksList.filter(Boolean);
    if (!list.length) return null;
    const pictures = sum(list, (t) => t.dropped?.pictureSubtitles);
    const lostAudio = sum(list, (t) => t.dropped?.audio);
    const lostSubs = sum(list, (t) => t.dropped?.subtitles);

    const parts = [];
    if (pictures) {
      parts.push(
        `${plural(pictures, 'subtitle track')} ${pictures === 1 ? 'is a picture' : 'are pictures'} ` +
          `(disc subtitles), which ${formatLabel} can’t hold — choose MKV to keep ` +
          `${pictures === 1 ? 'it' : 'them'}.`,
      );
    }
    if (lostAudio || lostSubs) {
      const what = [lostAudio && plural(lostAudio, 'audio track'), lostSubs && plural(lostSubs, 'subtitle track')]
        .filter(Boolean)
        .join(' and ');
      parts.push(
        merged
          ? `These videos don’t all have the same tracks, so ${what} can’t be joined into one ` +
              'file. Choose One File Per Segment in Trim to keep them all.'
          : `${what} can’t be saved in ${formatLabel}.`,
      );
    }
    if (parts.length) return { warn: true, text: parts.join(' ') };

    const audio = Math.max(...list.map((t) => t.audio));
    const subs = Math.max(...list.map((t) => t.subtitles));
    if (audio <= 1 && subs === 0) return null;
    const kept = [audio > 1 && (audio === 2 ? 'both audio tracks' : `all ${audio} audio tracks`), subs > 0 && plural(subs, 'subtitle track')]
      .filter(Boolean)
      .join(' and ');
    return { warn: false, text: `Keeps ${kept}.` };
  }

  window.Estimate = { losslessBytes, reencodeBytes, timeFactor, trackNote, plural };
})();

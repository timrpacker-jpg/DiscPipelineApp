// Which audio and subtitle tracks go into an exported file.
//
// The rule is "keep everything": every audio track (re-encoded to AAC with
// its own channel layout, so 5.1 stays 5.1), every subtitle track, and the
// file's attachments (e.g. subtitle fonts) where the container can hold
// them. Only two things can force a track out, and the Export / Batch
// screens say so before you start rather than dropping it quietly:
//
//   - Picture subtitles (DVD and Blu-ray subtitles are images) can't go
//     into MP4 or MOV — only MKV holds them.
//   - A merged export joins clips from different videos into one file, and
//     the pieces must all have the same tracks. A track that isn't in every
//     piece (or, for Full Lossless, isn't the same format in each) can't be
//     carried. One File Per Segment keeps them all.

// Subtitle formats that are pictures, not text.
const PICTURE_SUBS = new Set([
  'hdmv_pgs_subtitle',
  'pgssub',
  'dvd_subtitle',
  'dvdsub',
  'dvb_subtitle',
  'dvbsub',
  'xsub',
]);
// Text subtitle formats ffmpeg can turn into MP4/MOV's own (mov_text).
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);

const isPictureSub = (codec) => PICTURE_SUBS.has(codec);

/**
 * probes      one ffprobe result per piece of the output (ffmpeg.probeFile
 *             shape: { audio: [{ codec, channels }], subtitles: [{ codec }] })
 * container   'mkv' | 'mp4' | 'mov'
 * copy        true for Full Lossless (streams copied, not re-encoded)
 *
 * Returns { audio: [{ index, channels }], subtitles: [{ index, codec }],
 *           attachments, dropped: { audio, subtitles, pictureSubtitles } }
 * where `index` is the track's position among that type in the source.
 */
function planTracks(probes, { container, copy }) {
  const list = probes.length ? probes : [{ audio: [], subtitles: [] }];
  const audio = [];
  const subtitles = [];
  const dropped = { audio: 0, subtitles: 0, pictureSubtitles: 0 };

  const maxAudio = Math.max(...list.map((p) => p.audio?.length ?? 0));
  for (let i = 0; i < maxAudio; i++) {
    const tracks = list.map((p) => p.audio?.[i]);
    const inEvery = tracks.every(Boolean);
    const sameFormat = new Set(tracks.map((t) => t?.codec)).size === 1;
    if (inEvery && (!copy || sameFormat)) {
      audio.push({ index: i, channels: Math.max(...tracks.map((t) => t.channels || 2)) });
    } else {
      dropped.audio++;
    }
  }

  const maxSubs = Math.max(...list.map((p) => p.subtitles?.length ?? 0));
  for (let i = 0; i < maxSubs; i++) {
    const tracks = list.map((p) => p.subtitles?.[i]);
    const codec = tracks[0]?.codec;
    if (!tracks.every(Boolean) || new Set(tracks.map((t) => t?.codec)).size !== 1) {
      dropped.subtitles++;
    } else if (container !== 'mkv' && isPictureSub(codec)) {
      dropped.pictureSubtitles++;
    } else if (container !== 'mkv' && !TEXT_SUBS.has(codec)) {
      dropped.subtitles++; // some other format MP4/MOV can't hold
    } else {
      subtitles.push({ index: i, codec });
    }
  }

  // Attachments (fonts for styled subtitles, cover art) only fit in MKV,
  // and only travel with a single piece — joining pieces can't merge them.
  const attachments = container === 'mkv' && list.length === 1;

  return { audio, subtitles, attachments, dropped };
}

// AAC bitrate for a re-encoded track: stereo as before (192k), more for
// surround so 5.1 / 7.1 don't come out thin.
function aacBitrate(channels) {
  if (channels <= 2) return '192k';
  if (channels <= 6) return '384k';
  return '512k';
}

module.exports = { planTracks, aacBitrate, isPictureSub };

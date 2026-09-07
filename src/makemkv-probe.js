// Milestone 1 (do this BEFORE any UI work): prove that we can call
// `makemkvcon` from Node and get back a usable list of disc titles.
//
// STATUS: proven working against a real DVD (THE_SUPER_MARIO_GALAXY_MOVIE,
// MakeMKV v1.18.4, 2026-09-07). The field-code mapping below is no longer
// guessed — it's read off that real run. A sample of that raw output is
// saved at fixtures/makemkv-info-dvd-sample.txt.
//
// Run against a real disc:   npm run probe:makemkv
//   (needs MakeMKV installed and a disc in the drive; on Windows set
//    MAKEMKVCON_PATH to makemkvcon64.exe if it isn't on PATH)
//
// Run against the saved sample (no disc, instant):
//   node src/makemkv-probe.js --fixture fixtures/makemkv-info-dvd-sample.txt
//
//
// How MakeMKV robot mode (-r) works
// --------------------------------
// Instead of its normal UI text, `makemkvcon -r` prints one record per line:
//
//   MSG:code,flags,count,"message",...        progress / status / warnings
//   DRV:index,visible,?,flags,"drive","disc","F:"   one optical drive
//   TCOUNT:n                                  number of titles kept
//   CINFO:code,param,"value"                  one disc-level attribute
//   TINFO:title,code,param,"value"            one title-level attribute
//   SINFO:title,stream,code,param,"value"     one stream-level attribute
//
// The `code` numbers are an enum ("apInfo") shared with the MakeMKV SDK.
// Only the handful we actually need are mapped below; everything else is
// still captured raw under `.raw` so nothing is silently lost.

const { spawn } = require('node:child_process');
const fs = require('node:fs');

// Adjust if MakeMKV isn't on PATH. Typical Windows install location:
// "C:\\Program Files (x86)\\MakeMKV\\makemkvcon64.exe"
const MAKEMKVCON = process.env.MAKEMKVCON_PATH || 'makemkvcon';

// --- field codes, read off the real run -------------------------------

// CINFO / TINFO share this code space for the attributes we care about.
const INFO = {
  TYPE: 1, // e.g. "DVD disc"
  NAME: 2, // volume label, e.g. "THE_SUPER_MARIO_GALAXY_MOVIE"
  CHAPTER_COUNT: 8,
  DURATION: 9, // "H:MM:SS"
  SIZE_HUMAN: 10, // "4.7 GB"
  SIZE_BYTES: 11, // "5151520768"
  SOURCE_TITLE_ID: 24, // the DVD's own title number (matches "Title #11 was added")
  SEGMENT_COUNT: 25,
  SEGMENT_MAP: 26, // "1-21,22"
  OUTPUT_FILENAME: 27, // "B1_t00.mkv"
  SOURCE_FILE_ID: 49, // "B1"
};

// SINFO codes.
const STREAM = {
  TYPE: 1, // "Video" | "Audio" | "Subtitles"
  LAYOUT: 2, // "Stereo" | "Surround 5.1"
  LANG_CODE: 3, // "eng"
  LANG_NAME: 4, // "English"
  CODEC_ID: 5, // "V_MPEG2" | "A_AC3" | "S_VOBSUB"
  CODEC_SHORT: 6, // "DD"
  CODEC_LONG: 7, // "Dolby Digital"
  BITRATE: 13, // "384 Kb/s"
  CHANNELS: 14, // "6"
  RESOLUTION: 19, // "720x576"
  ASPECT: 20, // "16:9"
  FPS: 21, // "25"
};

// --- robot-mode line parsing -----------------------------------------

// Splits a robot-mode line body into fields, respecting the quoting
// MakeMKV uses (only the trailing free-text fields are quoted, and it
// escapes embedded quotes as \").
function splitRobotFields(body) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '\\' && body[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseRobotOutput(raw) {
  const disc = { raw: {} };
  const messages = [];
  const drives = [];
  const titlesById = new Map();
  let titleCount = 0;

  const titleFor = (id) => {
    if (!titlesById.has(id)) {
      titlesById.set(id, { id: Number(id), raw: {}, streamsById: new Map() });
    }
    return titlesById.get(id);
  };
  const streamFor = (title, sid) => {
    if (!title.streamsById.has(sid)) {
      title.streamsById.set(sid, { id: Number(sid), raw: {} });
    }
    return title.streamsById.get(sid);
  };

  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const tag = line.slice(0, colon);
    const fields = splitRobotFields(line.slice(colon + 1));

    if (tag === 'TCOUNT') {
      titleCount = Number(fields[0]) || 0;
    } else if (tag === 'MSG') {
      messages.push({ code: Number(fields[0]), text: fields[3] ?? '' });
    } else if (tag === 'DRV') {
      const [index, visible, , flags, driveName, discName, device] = fields;
      // a real drive has a non-empty device path (e.g. "F:")
      if (device) {
        drives.push({
          index: Number(index),
          visible: Number(visible),
          flags: Number(flags),
          driveName,
          discName,
          device,
        });
      }
    } else if (tag === 'CINFO') {
      const [code, , value] = fields;
      disc.raw[code] = value;
    } else if (tag === 'TINFO') {
      const [id, code, , value] = fields;
      titleFor(id).raw[code] = value;
    } else if (tag === 'SINFO') {
      const [id, sid, code, , value] = fields;
      streamFor(titleFor(id), sid).raw[code] = value;
    }
  }

  // shape the disc
  disc.type = disc.raw[INFO.TYPE] ?? null;
  disc.volumeLabel = disc.raw[INFO.NAME] ?? null;
  disc.name = disc.volumeLabel ? prettifyLabel(disc.volumeLabel) : null;

  // shape the titles
  const titles = [...titlesById.values()]
    .sort((a, b) => a.id - b.id)
    .map((t) => {
      const streams = [...t.streamsById.values()].sort((a, b) => a.id - b.id);
      const pick = (type) =>
        streams
          .filter((s) => (s.raw[STREAM.TYPE] ?? '').toLowerCase() === type)
          .map((s) => ({
            langCode: s.raw[STREAM.LANG_CODE] ?? null,
            langName: s.raw[STREAM.LANG_NAME] ?? null,
            codec: s.raw[STREAM.CODEC_LONG] ?? s.raw[STREAM.CODEC_ID] ?? null,
            channels: s.raw[STREAM.CHANNELS] ? Number(s.raw[STREAM.CHANNELS]) : null,
            layout: s.raw[STREAM.LAYOUT] ?? null,
            bitrate: s.raw[STREAM.BITRATE] ?? null,
          }));

      const video = streams.find(
        (s) => (s.raw[STREAM.TYPE] ?? '').toLowerCase() === 'video',
      );

      return {
        id: t.id,
        sourceTitleId: t.raw[INFO.SOURCE_TITLE_ID]
          ? Number(t.raw[INFO.SOURCE_TITLE_ID])
          : null,
        outputFileName: t.raw[INFO.OUTPUT_FILENAME] ?? null,
        durationText: t.raw[INFO.DURATION] ?? null,
        durationSeconds: hmsToSeconds(t.raw[INFO.DURATION]),
        sizeText: t.raw[INFO.SIZE_HUMAN] ?? null,
        sizeBytes: t.raw[INFO.SIZE_BYTES] ? Number(t.raw[INFO.SIZE_BYTES]) : null,
        chapterCount: t.raw[INFO.CHAPTER_COUNT]
          ? Number(t.raw[INFO.CHAPTER_COUNT])
          : null,
        video: video
          ? {
              codec: video.raw[STREAM.CODEC_LONG] ?? video.raw[STREAM.CODEC_ID] ?? null,
              resolution: video.raw[STREAM.RESOLUTION] ?? null,
              aspect: video.raw[STREAM.ASPECT] ?? null,
              fps: video.raw[STREAM.FPS] ? Number(video.raw[STREAM.FPS]) : null,
              bitrate: video.raw[STREAM.BITRATE] ?? null,
            }
          : null,
        audio: pick('audio'),
        subtitles: pick('subtitles'),
      };
    });

  // main feature = longest title; everything else is an "extra"
  let mainFeature = null;
  for (const t of titles) {
    if (!mainFeature || (t.durationSeconds ?? 0) > (mainFeature.durationSeconds ?? 0)) {
      mainFeature = t;
    }
  }
  const extras = titles.filter((t) => t !== mainFeature);

  return { disc, drives, messages, titleCount, titles, mainFeature, extras };
}

// "THE_SUPER_MARIO_GALAXY_MOVIE" -> "The Super Mario Galaxy Movie"
function prettifyLabel(label) {
  return label
    .replace(/[._]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// "1:34:05" -> 5645
function hmsToSeconds(hms) {
  if (!hms) return null;
  const parts = hms.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

// --- running makemkvcon ---------------------------------------------

function runMakeMkvInfo(discIndex = 0) {
  return new Promise((resolve, reject) => {
    const args = ['-r', '--cache=1', 'info', `disc:${discIndex}`];
    const child = spawn(MAKEMKVCON, args);

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('error', reject); // ENOENT here => makemkvcon not on PATH
    child.on('close', (code) => {
      if (code !== 0 && stdout.length === 0) {
        reject(new Error(`makemkvcon exited with code ${code}\n${stderr}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

// --- report --------------------------------------------------------

function printSummary(parsed) {
  const { disc, titleCount, mainFeature, extras } = parsed;

  console.log('\n=== disc ===');
  console.log(`  name:         ${disc.name ?? '(unknown)'}`);
  console.log(`  volume label: ${disc.volumeLabel ?? '(none)'}`);
  console.log(`  type:         ${disc.type ?? '(unknown)'}`);
  console.log(`  titles kept:  ${titleCount}`);

  const line = (t, tag) => {
    const langs = [...new Set(t.audio.map((a) => a.langName).filter(Boolean))];
    const subs = [...new Set(t.subtitles.map((s) => s.langName).filter(Boolean))];
    console.log(
      `  [${tag}] ${t.durationText}  ${String(t.sizeText).padStart(9)}  ` +
        `${t.chapterCount} ch  ${t.video?.resolution ?? '?'}  ` +
        `audio: ${langs.join('/') || '-'}  subs: ${subs.join('/') || '-'}`,
    );
  };

  console.log('\n=== main feature ===');
  if (mainFeature) line(mainFeature, 'main');

  console.log('\n=== extras ===');
  if (extras.length === 0) console.log('  (none)');
  for (const t of extras) line(t, 'xtra');
}

async function main() {
  const fixtureFlag = process.argv.indexOf('--fixture');
  let raw;

  if (fixtureFlag !== -1) {
    const path = process.argv[fixtureFlag + 1];
    console.log(`Reading fixture: ${path}`);
    raw = fs.readFileSync(path, 'utf8');
  } else {
    console.log(`Calling: ${MAKEMKVCON} -r --cache=1 info disc:0`);
    console.log('(a real disc scan takes 1-3 minutes)\n');
    raw = await runMakeMkvInfo(0);
  }

  const parsed = parseRobotOutput(raw);

  if (parsed.drives.length) {
    console.log('=== drives ===');
    for (const d of parsed.drives) {
      console.log(`  ${d.device}  ${d.driveName}  disc: ${d.discName || '(empty)'}`);
    }
  }

  const failed = parsed.messages.find((m) => /failed to open disc/i.test(m.text));
  if (failed && parsed.titleCount === 0) {
    console.log(`\n${failed.text} — is there a readable disc in the drive?`);
    process.exitCode = 1;
    return;
  }

  printSummary(parsed);

  console.log('\n=== full parsed JSON ===\n');
  console.log(JSON.stringify(parsed.titles, null, 2));
}

module.exports = { parseRobotOutput, splitRobotFields, hmsToSeconds, prettifyLabel };

if (require.main === module) {
  main().catch((err) => {
    console.error('\nProbe failed:', err.message);
    console.error(
      "\nIf this says the command was not found, MakeMKV isn't installed " +
        'or isn\'t on PATH — set MAKEMKVCON_PATH to the full exe path.',
    );
    process.exitCode = 1;
  });
}

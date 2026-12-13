// Real exports with the bundled ffmpeg, in a throwaway temp folder:
//
//   node src/exporter.test.js
//
// Checks name clashes (replace / keep both), exporting a file back over
// itself, and that a failed or cancelled export leaves the folder exactly
// as it was. "Recycle Bin" here is a stand-in folder — nothing real is
// touched.

'use strict';

const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const exporter = require('./exporter');
const ffmpeg = require('./ffmpeg');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err.stack || err.message);
    process.exitCode = 1;
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-pipeline-export-test-'));
const dest = path.join(root, 'Exports');
const bin = path.join(root, 'Bin');
const tmpRoot = path.join(root, 'tmp');
fs.mkdirSync(dest);
fs.mkdirSync(bin);

// A 4-second test video.
const source = path.join(root, 'source.mp4');
execFileSync(ffmpeg.ffmpegPath(), [
  '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest',
  source,
]);

const trashed = [];
const fakeTrash = async (p) => {
  const to = path.join(bin, `${trashed.length}-${path.basename(p)}`);
  fs.renameSync(p, to);
  trashed.push(p);
};

const job = (name, srcPath = source, end = 2) => ({
  name,
  clips: [{ srcPath, startSeconds: 0, endSeconds: end }],
});
const run = (jobs, opts = {}) =>
  exporter.runExport({ jobs, format: 'mp4', quality: 'small', destDir: dest, tmpRoot, trash: fakeTrash, ...opts });
const listing = () => fs.readdirSync(dest).sort();
const leftovers = () => fs.readdirSync(dest).filter((f) => f.includes('.exporting-'));

(async () => {
  await test('plain export: final name, no temp file left', async () => {
    const r = await run([job('Clip')]);
    assert.deepStrictEqual(listing(), ['Clip.mp4']);
    assert.deepStrictEqual(r.replaced, []);
    assert.deepStrictEqual(r.keptBoth, []);
  });

  await test('preview sees the clash, and what Keep both would call it', async () => {
    const rep = await exporter.previewOutputs({ jobs: [job('Clip')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
    assert.strictEqual(rep[0].fileName, 'Clip.mp4');
    assert.strictEqual(rep[0].replaces, true);
    assert.strictEqual(rep[0].isSource, false);
    const keep = await exporter.previewOutputs({ jobs: [job('Clip')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'keep' });
    assert.strictEqual(keep[0].fileName, 'Clip (2).mp4');
    assert.strictEqual(keep[0].renamedFrom, 'Clip.mp4');
  });

  await test('replace: old file goes to the bin, new one takes the name', async () => {
    fs.writeFileSync(path.join(dest, 'Clip.mp4'), 'old contents');
    const r = await run([job('Clip')], { onClash: 'replace' });
    assert.deepStrictEqual(listing(), ['Clip.mp4']);
    assert.notStrictEqual(fs.readFileSync(path.join(dest, 'Clip.mp4'), 'utf8').slice(0, 12), 'old contents');
    assert.deepStrictEqual(r.replaced, [path.join(dest, 'Clip.mp4')]);
    assert.strictEqual(fs.readFileSync(path.join(bin, '0-Clip.mp4'), 'utf8'), 'old contents');
  });

  await test('keep both: saved as "Clip (2)", original untouched', async () => {
    const before = fs.statSync(path.join(dest, 'Clip.mp4')).size;
    const r = await run([job('Clip')], { onClash: 'keep' });
    assert.deepStrictEqual(listing(), ['Clip (2).mp4', 'Clip.mp4']);
    assert.strictEqual(fs.statSync(path.join(dest, 'Clip.mp4')).size, before);
    assert.deepStrictEqual(r.keptBoth, [{ wanted: 'Clip.mp4', savedAs: 'Clip (2).mp4', reason: 'kept both' }]);
    fs.rmSync(path.join(dest, 'Clip (2).mp4'));
  });

  await test('export a file back over itself (convert and save smaller)', async () => {
    const own = path.join(dest, 'Own.mp4');
    fs.copyFileSync(source, own);
    const [plan] = await exporter.previewOutputs({ jobs: [job('Own', own)], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
    assert.strictEqual(plan.isSource, true);
    const r = await run([job('Own', own, 3)], { onClash: 'replace' });
    assert.deepStrictEqual(r.replaced, [own]);
    assert.ok(fs.existsSync(own));
    assert.deepStrictEqual(leftovers(), []);
    fs.rmSync(own);
  });

  await test('failure (missing source): plain message, folder untouched', async () => {
    const before = listing();
    await assert.rejects(run([job('Broken', path.join(root, 'nope.mp4'))]), (err) => {
      assert.strictEqual(err.fileName, 'Broken.mp4');
      assert.ok(!err.folderChanged);
      const { message, detail } = exporter.describeError(err);
      assert.match(message, /missing/);
      assert.ok(detail.length > 0);
      return true;
    });
    assert.deepStrictEqual(listing(), before);
  });

  await test('failure on the 2nd of 2 outputs: the 1st is not left behind either', async () => {
    const before = listing();
    await assert.rejects(run([job('First'), job('Second', path.join(root, 'nope.mp4'))]));
    assert.deepStrictEqual(listing(), before);
  });

  await test('cancel: no temp file, nothing replaced', async () => {
    const before = listing();
    const trashedBefore = trashed.length;
    const p = run([job('Clip', source, 4)], { quality: 'high' });
    setTimeout(() => p.cancel(), 150);
    await assert.rejects(p, (err) => err.code === 'CANCELLED');
    assert.deepStrictEqual(listing(), before);
    assert.strictEqual(trashed.length, trashedBefore);
  });

  await test('old file can’t be moved aside: new one kept as "(2)", nothing lost', async () => {
    const r = await run([job('Clip')], {
      onClash: 'replace',
      trash: async () => {
        throw new Error('file is open in another program');
      },
    });
    assert.deepStrictEqual(listing(), ['Clip (2).mp4', 'Clip.mp4']);
    assert.strictEqual(r.keptBoth[0].savedAs, 'Clip (2).mp4');
    assert.match(r.keptBoth[0].reason, /open in another program/);
  });

  await test('two outputs with the same name in one export never collide', async () => {
    const plans = await exporter.previewOutputs({ jobs: [job('Same'), job('Same')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
    assert.deepStrictEqual(plans.map((p) => p.fileName), ['Same.mp4', 'Same (2).mp4']);
  });

  // --- tracks -------------------------------------------------
  // A source with stereo + 5.1 audio and two subtitle tracks (SRT and ASS).
  // (ffmpeg can't draw picture subtitles from text, so the picture-subtitle
  // rule is covered in tracks.test.js instead.)
  const srt = path.join(root, 'subs.srt');
  fs.writeFileSync(srt, '1\n00:00:00,500 --> 00:00:03,000\nHello\n');
  const multi = path.join(root, 'multi.mkv');
  execFileSync(ffmpeg.ffmpegPath(), [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=4',
    '-i', srt, '-i', srt,
    '-map', '0', '-map', '1', '-map', '2', '-map', '3', '-map', '4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac:a:0', '2', '-ac:a:1', '6',
    '-c:s:0', 'srt', '-c:s:1', 'ass',
    multi,
  ]);
  const streamsOf = async (file) => {
    const p = await ffmpeg.probeFile(file);
    return {
      audioChannels: p.audio.map((a) => a.channels),
      subtitles: p.subtitles.map((x) => x.codec),
    };
  };
  const tdest = path.join(root, 'Tracks');
  fs.mkdirSync(tdest);
  const runT = (jobs, opts) =>
    exporter.runExport({ jobs, destDir: tdest, tmpRoot, trash: fakeTrash, ...opts });

  await test('MP4 re-encode keeps both audio tracks (5.1 stays 5.1) and both subtitles', async () => {
    const r = await runT([job('mp4', multi, 3)], { format: 'mp4', quality: 'small' });
    assert.deepStrictEqual(await streamsOf(r.files[0]), { audioChannels: [2, 6], subtitles: ['mov_text', 'mov_text'] });
  });

  await test('preview reports the tracks an export will keep', async () => {
    const [o] = await exporter.previewOutputs({ jobs: [job('x', multi)], format: 'mp4', quality: 'small', destDir: tdest });
    assert.deepStrictEqual(o.tracks, { audio: 2, subtitles: 2, dropped: { audio: 0, subtitles: 0, pictureSubtitles: 0 } });
  });

  await test('MKV re-encode keeps every audio and subtitle track', async () => {
    const r = await runT([job('mkv', multi, 3)], { format: 'mkv', quality: 'small' });
    assert.deepStrictEqual(await streamsOf(r.files[0]), { audioChannels: [2, 6], subtitles: ['subrip', 'ass'] });
  });

  await test('Full Lossless keeps every track', async () => {
    const r = await runT([job('lossless', multi, 3)], { format: 'mkv', quality: 'lossless' });
    assert.deepStrictEqual(await streamsOf(r.files[0]), { audioChannels: [2, 6], subtitles: ['subrip', 'ass'] });
  });

  await test('merged clips keep every track through the join', async () => {
    const merged = {
      name: 'merged',
      clips: [
        { srcPath: multi, startSeconds: 0, endSeconds: 1.5 },
        { srcPath: multi, startSeconds: 2, endSeconds: 3.5 },
      ],
    };
    const r = await runT([merged], { format: 'mkv', quality: 'small' });
    assert.deepStrictEqual(await streamsOf(r.files[0]), { audioChannels: [2, 6], subtitles: ['subrip', 'ass'] });
  });

  await test('whole-file conversion keeps the source’s own chapters', async () => {
    const chaptered = path.join(root, 'chaptered.mkv');
    const meta = path.join(root, 'meta.txt');
    fs.writeFileSync(meta, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=2000\nEND=4000\ntitle=Two\n');
    execFileSync(ffmpeg.ffmpegPath(), ['-v', 'error', '-y', '-i', source, '-i', meta, '-map', '0', '-map_chapters', '1', '-c', 'copy', chaptered]);
    const whole = { name: 'whole', keepSourceChapters: true, clips: [{ srcPath: chaptered, startSeconds: 0, endSeconds: 4 }] };
    const r = await runT([whole], { format: 'mp4', quality: 'small' });
    const p = await ffmpeg.probeFile(r.files[0]);
    assert.strictEqual(p.chapters.length, 2);
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
})();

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

  await test('preview sees the clash, and what Keep both would call it', () => {
    const rep = exporter.previewOutputs({ jobs: [job('Clip')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
    assert.strictEqual(rep[0].fileName, 'Clip.mp4');
    assert.strictEqual(rep[0].replaces, true);
    assert.strictEqual(rep[0].isSource, false);
    const keep = exporter.previewOutputs({ jobs: [job('Clip')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'keep' });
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
    const [plan] = exporter.previewOutputs({ jobs: [job('Own', own)], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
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

  await test('two outputs with the same name in one export never collide', () => {
    const plans = exporter.previewOutputs({ jobs: [job('Same'), job('Same')], format: 'mp4', quality: 'small', destDir: dest, onClash: 'replace' });
    assert.deepStrictEqual(plans.map((p) => p.fileName), ['Same.mp4', 'Same (2).mp4']);
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
})();

// Plain-node checks for which tracks an export keeps:
//
//   node src/tracks.test.js

'use strict';

const assert = require('node:assert');
const { planTracks, aacBitrate } = require('./tracks');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err.message);
    process.exitCode = 1;
  }
}

const disc = {
  audio: [
    { codec: 'truehd', channels: 8 },
    { codec: 'ac3', channels: 6 },
    { codec: 'ac3', channels: 2 },
  ],
  subtitles: [{ codec: 'hdmv_pgs_subtitle' }, { codec: 'hdmv_pgs_subtitle' }],
};
const download = {
  audio: [{ codec: 'aac', channels: 2 }],
  subtitles: [{ codec: 'subrip' }],
};

test('MKV keeps every audio and subtitle track, surround stays surround', () => {
  const plan = planTracks([disc], { container: 'mkv', copy: false });
  assert.deepStrictEqual(plan.audio, [
    { index: 0, channels: 8 },
    { index: 1, channels: 6 },
    { index: 2, channels: 2 },
  ]);
  assert.strictEqual(plan.subtitles.length, 2);
  assert.strictEqual(plan.attachments, true);
  assert.deepStrictEqual(plan.dropped, { audio: 0, subtitles: 0, pictureSubtitles: 0 });
});

test('MP4: all audio kept, picture subtitles reported, not silently lost', () => {
  const plan = planTracks([disc], { container: 'mp4', copy: false });
  assert.strictEqual(plan.audio.length, 3);
  assert.strictEqual(plan.subtitles.length, 0);
  assert.strictEqual(plan.dropped.pictureSubtitles, 2);
  assert.strictEqual(plan.attachments, false);
});

test('MP4 keeps text subtitles', () => {
  const plan = planTracks([download], { container: 'mp4', copy: false });
  assert.deepStrictEqual(plan.subtitles, [{ index: 0, codec: 'subrip' }]);
});

test('merging different videos keeps only the tracks they share', () => {
  const plan = planTracks([disc, download], { container: 'mkv', copy: false });
  assert.deepStrictEqual(plan.audio, [{ index: 0, channels: 8 }]);
  assert.strictEqual(plan.dropped.audio, 2);
  assert.strictEqual(plan.subtitles.length, 0); // PGS vs SRT: not the same track
  assert.strictEqual(plan.dropped.subtitles, 2);
  assert.strictEqual(plan.attachments, false);
});

test('Full Lossless merge: a track must be the same format in every piece', () => {
  const other = { audio: [{ codec: 'dts', channels: 6 }, { codec: 'ac3', channels: 6 }], subtitles: [] };
  const plan = planTracks([disc, other], { container: 'mkv', copy: true });
  assert.deepStrictEqual(plan.audio.map((a) => a.index), [1]);
});

test('no audio, no subtitles: nothing to keep, nothing dropped', () => {
  const plan = planTracks([{ audio: [], subtitles: [] }], { container: 'mp4', copy: false });
  assert.deepStrictEqual(plan.audio, []);
  assert.deepStrictEqual(plan.dropped, { audio: 0, subtitles: 0, pictureSubtitles: 0 });
});

test('surround gets a bigger AAC budget than stereo', () => {
  assert.strictEqual(aacBitrate(2), '192k');
  assert.strictEqual(aacBitrate(6), '384k');
  assert.strictEqual(aacBitrate(8), '512k');
});

console.log(`\n${passed} passed`);

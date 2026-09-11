// Plain-node checks for the disc-shape classifier. No test framework:
//
//   node src/disc-classify.test.js
//
// Exits non-zero on the first failed assertion.

'use strict';

const assert = require('node:assert');
const { analyzeDisc } = require('./renderer/disc-classify');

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

// Build a title the way parseRobotOutput would hand it over.
let nextId = 0;
function title(minutes, opts = {}) {
  const seconds = Math.round(minutes * 60);
  const id = opts.id ?? nextId++;
  return {
    id,
    sourceTitleId: opts.sourceTitleId ?? id + 1,
    outputFileName: opts.outputFileName ?? `t${String(id).padStart(2, '0')}.mkv`,
    durationSeconds: seconds,
    chapterCount: opts.chapters ?? 12,
    sizeBytes: opts.sizeBytes ?? seconds * 5_000_000,
    name: opts.name ?? null,
    video: opts.video ?? { codec: 'MPEG-2', resolution: '720x576', fps: 25 },
    audio: opts.audio ?? [{ langCode: 'eng', langName: 'English' }],
    subtitles: [],
  };
}
function reset() {
  nextId = 0;
}

const groupIds = (r, key) =>
  r.groups.find((g) => g.key === key)?.titleIds ?? [];

// --- film: one dominant title ----------------------------------------
test('film disc: longest title is the feature, rest are extras', () => {
  reset();
  const titles = [
    title(94, { chapters: 21 }), // feature
    title(14), // featurette
    title(10),
    title(5),
    title(3),
    title(2.5),
    title(21, { chapters: 5 }), // making-of
  ];
  const disc = { name: 'The Wrong Man' };
  const r = analyzeDisc(titles, disc, 'auto');

  assert.strictEqual(r.shape, 'film');
  assert.strictEqual(r.mode, 'film');
  assert.deepStrictEqual(groupIds(r, 'feature'), [0]);
  assert.strictEqual(r.perTitle[0].checkedByDefault, true);
  assert.strictEqual(r.perTitle[0].suggestedName, 'The Wrong Man');
  assert.strictEqual(r.perTitle[1].checkedByDefault, false);
  assert.ok(groupIds(r, 'extras').length >= 4);
});

// --- tv: cluster of similar-length titles, no dominant one -----------
test('tv disc: six ~44m episodes classify as a show, in disc order', () => {
  reset();
  const titles = [
    title(43, { sourceTitleId: 1 }),
    title(45, { sourceTitleId: 2 }),
    title(44, { sourceTitleId: 3 }),
    title(42, { sourceTitleId: 4 }),
    title(46, { sourceTitleId: 5 }),
    title(43.5, { sourceTitleId: 6 }),
    title(3, { sourceTitleId: 7 }), // a trailer
  ];
  const r = analyzeDisc(titles, { name: 'Some Show' }, 'auto');

  assert.strictEqual(r.shape, 'tv');
  const eps = groupIds(r, 'episodes');
  assert.strictEqual(eps.length, 6);
  // disc order preserved
  assert.deepStrictEqual(eps, [0, 1, 2, 3, 4, 5]);
  assert.strictEqual(r.perTitle[0].suggestedName, 'Some Show — Episode 1');
  assert.strictEqual(r.perTitle[5].suggestedName, 'Some Show — Episode 6');
  assert.strictEqual(r.perTitle[0].guess, 'Episode 1 of 6');
  eps.forEach((id) => assert.strictEqual(r.perTitle[id].checkedByDefault, true));
});

// Real disc, found live: a Studio 60 season-1 DVD side with only two
// episodes on it (MakeMKV surfaced exactly 2 titles, nothing else).
test('tv disc: two episodes and nothing else on the whole disc still reads as tv', () => {
  reset();
  const titles = [
    title(45.68, { sourceTitleId: 8, chapters: 6 }),
    title(42.9, { sourceTitleId: 9, chapters: 6 }),
  ];
  const r = analyzeDisc(titles, { name: 'Studio 60 Season1 D1' }, 'auto');

  assert.strictEqual(r.shape, 'tv');
  assert.deepStrictEqual(groupIds(r, 'episodes'), [0, 1]);
  assert.strictEqual(r.perTitle[0].suggestedName, 'Studio 60 Season1 D1 — Episode 1');
  assert.strictEqual(r.perTitle[1].checkedByDefault, true);
});

test('two similar-length titles alongside other stuff do not auto-count as tv', () => {
  reset();
  // Same two durations as above, but this time they're not the whole
  // disc — a real feature-length title and a short extra sit alongside
  // them, so the "it's obviously the only two things here" exception
  // must not fire.
  const titles = [
    title(45.68, { chapters: 6 }),
    title(42.9, { chapters: 6 }),
    title(95, { chapters: 20 }),
    title(3),
  ];
  const r = analyzeDisc(titles, { name: 'Mixed Disc' }, 'auto');
  assert.notStrictEqual(r.shape, 'tv');
});

// Real disc, found live: an old, cheaply-authored Pokemon DVD encoded at
// constant bitrate. 11 real ~20:20 episodes plus a "Play All" title —
// but because CBR means file size tracks duration, not content, several
// of the genuinely-different episodes land within ~1% of each other's
// size. That used to be enough to (wrongly) flag most of them as
// duplicates of each other before they ever got a chance to form an
// episode cluster.
test('CBR-encoded episodes of near-identical size are not mistaken for duplicates', () => {
  reset();
  const episodeSizes = [
    671066112, 663433216, 663529472, 665124864, 664168448,
    670257152, 662564864, 671737856, 670019584, 672587776, 663001088,
  ];
  const episodeDurations = [1221, 1221, 1220, 1220, 1220, 1220, 1219, 1220, 1220, 1220, 1220];
  const episodeChapters = [4, 3, 3, 4, 3, 3, 4, 3, 3, 4, 4];
  const titles = episodeSizes.map((sizeBytes, i) => ({
    id: i,
    sourceTitleId: i + 2,
    outputFileName: `t${i}.mkv`,
    durationSeconds: episodeDurations[i],
    chapterCount: episodeChapters[i],
    sizeBytes,
    name: null,
    video: { codec: 'MPEG-2', resolution: '720x480', fps: 25 },
    audio: [{ langCode: 'eng', langName: 'English' }],
    subtitles: [],
  }));
  titles.push({
    id: 11,
    sourceTitleId: 16,
    outputFileName: 't11.mkv',
    durationSeconds: 13519, // ~ the 11 episodes end to end
    chapterCount: 30,
    sizeBytes: 7389833216,
    name: null,
    video: { codec: 'MPEG-2', resolution: '720x480', fps: 25 },
    audio: [{ langCode: 'eng', langName: 'English' }],
    subtitles: [],
  });

  const r = analyzeDisc(titles, { name: 'Pokemon Orange Islands Disc 1' }, 'auto');

  assert.strictEqual(r.shape, 'tv');
  assert.strictEqual(groupIds(r, 'episodes').length, 11);
  assert.strictEqual(groupIds(r, 'other').length, 1); // just the Play All
  assert.match(r.perTitle[groupIds(r, 'other')[0]].guess, /Play All/i);
});

// A title name that's just the disc label stamped on every title tells
// you nothing about which episode is which — worse than no name at all.
test('a title name repeated across titles falls back to "Title N"', () => {
  reset();
  const titles = [
    title(45.68, { chapters: 6, name: 'STUDIO 60 DISC 1' }),
    title(42.9, { chapters: 6, name: 'STUDIO 60 DISC 1' }),
  ];
  const r = analyzeDisc(titles, { name: 'Studio 60 Season1 D1' }, 'auto');
  assert.strictEqual(r.perTitle[0].label, `Title ${titles[0].sourceTitleId}`);
  assert.strictEqual(r.perTitle[1].label, `Title ${titles[1].sourceTitleId}`);
});

test('tv disc: a Play All title is detected and left unticked', () => {
  reset();
  const titles = [
    title(22, { sourceTitleId: 1 }),
    title(23, { sourceTitleId: 2 }),
    title(22.5, { sourceTitleId: 3 }),
    title(21, { sourceTitleId: 4 }),
    title(88, { sourceTitleId: 5, chapters: 4 }), // play all (~4 x 22)
  ];
  const r = analyzeDisc(titles, { name: 'Cartoon' }, 'auto');

  assert.strictEqual(r.shape, 'tv');
  assert.strictEqual(groupIds(r, 'episodes').length, 4);
  const other = groupIds(r, 'other');
  assert.strictEqual(other.length, 1);
  assert.strictEqual(r.perTitle[other[0]].checkedByDefault, false);
  assert.match(r.perTitle[other[0]].guess, /Play All/i);
});

// --- unclear: no pattern -> manual list ------------------------------
test('unclear disc: three mid-length titles, no dominant -> manual', () => {
  reset();
  const titles = [
    title(35),
    title(38),
    title(52),
    title(4),
  ];
  const r = analyzeDisc(titles, { name: 'Shorts Collection' }, 'auto');

  assert.strictEqual(r.shape, 'unclear');
  assert.strictEqual(r.mode, 'manual');
  assert.strictEqual(r.groups.length, 1);
  assert.strictEqual(groupIds(r, 'all').length, 4);
  // only the single longest is pre-ticked
  const checked = Object.entries(r.perTitle).filter(([, v]) => v.checkedByDefault);
  assert.strictEqual(checked.length, 1);
  assert.strictEqual(checked[0][0], '2'); // the 52-minute one
});

// --- badly authored: junk duplicates -------------------------------
test('badly authored disc: exact-duplicate playlists are set aside', () => {
  reset();
  const titles = [
    title(101, { id: 0, sourceTitleId: 1, chapters: 18, sizeBytes: 8_000_000_000 }),
    title(101, { id: 1, sourceTitleId: 2, chapters: 18, sizeBytes: 8_010_000_000 }), // dup
    title(101, { id: 2, sourceTitleId: 3, chapters: 18, sizeBytes: 8_005_000_000 }), // dup
    title(6, { id: 3, sourceTitleId: 4 }),
  ];
  const r = analyzeDisc(titles, { name: null }, 'auto');

  assert.strictEqual(r.shape, 'film');
  assert.deepStrictEqual(groupIds(r, 'feature'), [0]);
  const other = groupIds(r, 'other');
  assert.ok(other.includes(1) && other.includes(2));
  assert.match(r.perTitle[1].guess, /duplicate/i);
});

// --- forced modes overrule the guess -------------------------------
test('forcing tv on a film-shaped disc lists every real title as an episode', () => {
  reset();
  const titles = [
    title(94, { sourceTitleId: 1, chapters: 21 }),
    title(44, { sourceTitleId: 2 }),
    title(43, { sourceTitleId: 3 }),
    title(2, { sourceTitleId: 4 }), // filler
  ];
  const r = analyzeDisc(titles, { name: 'Thing' }, 'tv');

  assert.strictEqual(r.mode, 'tv');
  const eps = groupIds(r, 'episodes');
  assert.ok(eps.length >= 2);
  assert.strictEqual(r.perTitle[eps[0]].suggestedName, 'Thing — Episode 1');
});

test('forcing manual always yields one flat list of everything', () => {
  reset();
  const titles = [title(94), title(44), title(43), title(2)];
  const r = analyzeDisc(titles, { name: 'Thing' }, 'manual');
  assert.strictEqual(r.mode, 'manual');
  assert.strictEqual(groupIds(r, 'all').length, 4);
});

// --- episodes-in-one-file hint ------------------------------------
test('film disc: one long title with evenly spaced chapters gets the split hint', () => {
  reset();
  const titles = [
    title(180, { chapters: 6 }), // 6 x 30m
    title(3),
  ];
  const r = analyzeDisc(titles, { name: 'Mini Series' }, 'auto');
  assert.strictEqual(r.shape, 'film');
  assert.match(r.perTitle[0].guess, /episodes in one file/i);
});

console.log(`\n${passed} passed`);

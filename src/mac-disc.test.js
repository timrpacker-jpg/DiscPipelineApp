// Plain-node checks for the Mac disc-output parsers:
//
//   node src/mac-disc.test.js
//
// The sample text is the documented shape of `drutil status` and
// `diskutil info`, not yet captured from Tim's own Mac.

'use strict';

const assert = require('node:assert');
const { parseDrutilStatus, parseDiskutilVolumeName } = require('./mac-disc');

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

const WITH_DISC = ` Vendor   Product           Rev
 HL-DT-ST BD-RE  WH16NS40   1.02

           Type: BD-ROM               Name: /dev/disk4
       Sessions: 1                  Tracks: 1
   Overwritable:   00:00:00         blocks:        0 /   0.00MB /   0.00MiB
     Space Free:   00:00:00         blocks:        0 /   0.00MB /   0.00MiB
     Space Used: 1059:41:05         blocks:  4769330 /   9.77GB /   9.10GiB
    Writability:
`;

const EMPTY_DRIVE = ` Vendor   Product           Rev
 HL-DT-ST DVDRW  GX40N      RQ00

           Type: No Media Inserted
`;

test('drutil: disc present -> device, not the device as a title', () => {
  assert.deepStrictEqual(parseDrutilStatus(WITH_DISC), {
    hasDrive: true,
    hasDisc: true,
    mediaType: 'BD-ROM',
    device: '/dev/disk4',
  });
});

test('drutil: DVD with Type at end of line', () => {
  const r = parseDrutilStatus(' Vendor   Product\n PIONEER  DVD-RW\n\n   Type: DVD-ROM\n');
  assert.strictEqual(r.hasDisc, true);
  assert.strictEqual(r.mediaType, 'DVD-ROM');
  assert.strictEqual(r.device, null);
});

test('drutil: empty drive -> no disc', () => {
  assert.deepStrictEqual(parseDrutilStatus(EMPTY_DRIVE), {
    hasDrive: true,
    hasDisc: false,
    mediaType: null,
    device: null,
  });
});

test('drutil: no drive attached -> no drive, no disc', () => {
  const r = parseDrutilStatus('');
  assert.strictEqual(r.hasDrive, false);
  assert.strictEqual(r.hasDisc, false);
});

test('diskutil: volume name', () => {
  const out = `   Device Identifier:         disk4
   Device Node:               /dev/disk4
   Whole:                     Yes

   Volume Name:               POKEMON_MOVIE
   Mounted:                   Yes
`;
  assert.strictEqual(parseDiskutilVolumeName(out), 'POKEMON_MOVIE');
});

test('diskutil: no file system -> null', () => {
  const out = '   Volume Name:               Not applicable (no file system)\n';
  assert.strictEqual(parseDiskutilVolumeName(out), null);
});

test('diskutil: blank name -> null', () => {
  assert.strictEqual(parseDiskutilVolumeName('   Volume Name:\n   Mounted: No\n'), null);
});

console.log(`\n${passed} passed`);

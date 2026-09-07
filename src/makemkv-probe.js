// Command-line probe for the MakeMKV integration.
//
// This proved Milestone 1 (calling makemkvcon from Node and parsing a real
// disc). The actual logic now lives in src/makemkv.js so the app can share
// it; this file is just a thin CLI wrapper for eyeballing the result.
//
// Against a real disc:   npm run probe:makemkv
//   (needs MakeMKV installed and a disc in the drive; set MAKEMKVCON_PATH
//    if makemkvcon isn't on PATH and isn't in a standard install location)
//
// Against the saved sample (no disc, instant):
//   node src/makemkv-probe.js --fixture fixtures/makemkv-info-dvd-sample.txt

const fs = require('node:fs');
const { scanDisc, parseRobotOutput, findMakemkvcon } = require('./makemkv');

function printSummary(parsed) {
  const { disc, titleCount, mainFeature, extras } = parsed;

  console.log('\n=== disc ===');
  console.log(`  name:         ${disc?.name ?? '(unknown)'}`);
  console.log(`  volume label: ${disc?.volumeLabel ?? '(none)'}`);
  console.log(`  type:         ${disc?.type ?? '(unknown)'}`);
  console.log(`  titles kept:  ${titleCount ?? 0}`);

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
  if (!extras || extras.length === 0) console.log('  (none)');
  for (const t of extras ?? []) line(t, 'xtra');
}

async function main() {
  const fixtureFlag = process.argv.indexOf('--fixture');

  let result;
  if (fixtureFlag !== -1) {
    const path = process.argv[fixtureFlag + 1];
    console.log(`Reading fixture: ${path}`);
    result = { available: true, ...parseRobotOutput(fs.readFileSync(path, 'utf8')) };
  } else {
    console.log(`makemkvcon: ${findMakemkvcon() ?? '(not found — will try PATH)'}`);
    console.log('Scanning disc 0 (a real disc scan takes 1-3 minutes)...\n');
    result = await scanDisc(0, { allowPathLookup: true });
  }

  if (result.drives?.length) {
    console.log('=== drives ===');
    for (const d of result.drives) {
      console.log(`  ${d.device}  ${d.driveName}  disc: ${d.discName || '(empty)'}`);
    }
  }

  if (result.available === false) {
    console.log(`\nMakeMKV not available: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.error) {
    console.log(`\n${result.error.message}`);
    process.exitCode = 1;
    return;
  }

  printSummary(result);

  console.log('\n=== full parsed JSON (titles) ===\n');
  console.log(JSON.stringify(result.titles, null, 2));
}

main().catch((err) => {
  console.error('\nProbe failed:', err.message);
  process.exitCode = 1;
});

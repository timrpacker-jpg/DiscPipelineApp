// Milestone 1 (do this BEFORE any UI work): prove that we can call
// `makemkvcon` from Node and get back a usable list of disc titles.
//
// Run with: npm run probe:makemkv   (with a disc in the drive, MakeMKV installed)
//
// MakeMKV ships a "robot mode" (-r flag) specifically for automation like
// this: it prints machine-readable lines instead of its normal UI text.
// The two line types we care about here:
//   TCOUNT:<n>                     -> total number of titles found
//   TINFO:<titleId>,<code>,<n>,"<value>"  -> one attribute of one title
//
// Each title has many TINFO lines (one per attribute code). Commonly-cited
// codes include Name, Chapter Count, Duration and Disk Size, but the exact
// code numbers can vary by MakeMKV version and aren't something to hardcode
// blind. This script deliberately does NOT guess at codes — it captures
// every TINFO line per title into an object keyed by its raw code number
// and prints it, so the first real run (with an actual disc) shows you
// exactly which codes carry name/duration/size/chapters. Once you've seen
// real output, pin down the codes you need and simplify the mapping below.
//
// Docs: MakeMKV forum "Console app" thread has the authoritative code list
// if you want to confirm ahead of time instead of reading it off a real run.

const { spawn } = require('node:child_process');

// Adjust if MakeMKV isn't on PATH. Typical Windows install location:
// "C:\\Program Files (x86)\\MakeMKV\\makemkvcon64.exe"
const MAKEMKVCON = process.env.MAKEMKVCON_PATH || 'makemkvcon';

/**
 * Runs `makemkvcon -r info disc:0` and resolves with the raw stdout text.
 * disc:0 = first detected optical drive. If you have multiple drives,
 * `makemkvcon -r info` (no disc:N) lists them all as DRV: lines first.
 */
function runMakeMkvInfo(discIndex = 0) {
  return new Promise((resolve, reject) => {
    const args = ['-r', '--cache=1', 'info', `disc:${discIndex}`];
    const child = spawn(MAKEMKVCON, args);

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    child.on('error', (err) => {
      // ENOENT here almost always means makemkvcon isn't on PATH yet —
      // that's the real-world trigger for the app's "one-time setup
      // needed" banner described in the brief.
      reject(err);
    });

    child.on('close', (code) => {
      if (code !== 0 && stdout.length === 0) {
        reject(new Error(`makemkvcon exited with code ${code}\n${stderr}`));
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * Parses robot-mode output into { titleCount, titles: [{ id, fields }] }
 * where `fields` is { [code: string]: { param: string, value: string } }
 * — deliberately raw/unmapped for now, see comment at top of file.
 */
function parseRobotOutput(raw) {
  const lines = raw.split(/\r?\n/);
  let titleCount = 0;
  const titlesById = new Map();

  for (const line of lines) {
    if (line.startsWith('TCOUNT:')) {
      titleCount = Number(line.slice('TCOUNT:'.length).trim());
      continue;
    }

    if (line.startsWith('TINFO:')) {
      // TINFO:id,code,param,"value"
      const body = line.slice('TINFO:'.length);
      const firstComma = body.indexOf(',');
      const secondComma = body.indexOf(',', firstComma + 1);
      const thirdComma = body.indexOf(',', secondComma + 1);
      if (firstComma === -1 || secondComma === -1 || thirdComma === -1) continue;

      const id = body.slice(0, firstComma);
      const code = body.slice(firstComma + 1, secondComma);
      const param = body.slice(secondComma + 1, thirdComma);
      const value = body.slice(thirdComma + 1).replace(/^"|"$/g, '');

      if (!titlesById.has(id)) titlesById.set(id, { id, fields: {} });
      titlesById.get(id).fields[code] = { param, value };
    }
  }

  return { titleCount, titles: Array.from(titlesById.values()) };
}

async function main() {
  console.log(`Calling: ${MAKEMKVCON} -r --cache=1 info disc:0`);
  const raw = await runMakeMkvInfo(0);

  console.log('\n--- raw output ---\n');
  console.log(raw);

  const parsed = parseRobotOutput(raw);
  console.log('\n--- parsed ---\n');
  console.log(`Title count reported: ${parsed.titleCount}`);
  console.log(JSON.stringify(parsed.titles, null, 2));
}

main().catch((err) => {
  console.error('\nProbe failed:', err.message);
  console.error(
    '\nIf this says the command was not found, MakeMKV either isn\'t ' +
    'installed or isn\'t on PATH — set MAKEMKVCON_PATH to the full exe ' +
    'path and try again.'
  );
  process.exitCode = 1;
});

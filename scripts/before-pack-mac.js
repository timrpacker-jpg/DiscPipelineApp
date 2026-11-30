// electron-builder "beforePack" hook: give the Apple Silicon Mac build a
// genuine Apple Silicon ffprobe.
//
// The ffprobe-static package's "darwin/arm64" ffprobe is really an Intel
// (x86_64) program. A Mac with Rosetta (Apple's Intel translator) runs it
// anyway, which hid the problem on GitHub's test Mac, but a Mac without
// Rosetta refuses it with "Unknown system error -86" — the app couldn't
// read any video. So before packing, swap in the arm64 ffprobe published
// alongside the ffmpeg we already use (ffmpeg-static's b6.1.1 release),
// checked against a fixed SHA-256 so a changed download can't slip in.
//
// The Intel (x64) copy in ffprobe-static is genuinely Intel, so an Intel
// Mac build keeps it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const URL =
  'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffprobe-darwin-arm64';
const SHA256 = 'bb2db6f5d8cef919da12fbf592119a987202a8c060a886f3cab091f9cab90b64';

// Mach-O header: magic 0xfeedfacf, then the CPU type (arm64 = 0x0100000c).
function isArm64MachO(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    return head.readUInt32LE(0) === 0xfeedfacf && head.readUInt32LE(4) === 0x0100000c;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = async function beforePack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (context.arch !== 3) return; // electron-builder's Arch.arm64

  const target = path.join(
    context.packager.projectDir,
    'node_modules', 'ffprobe-static', 'bin', 'darwin', 'arm64', 'ffprobe',
  );
  if (fs.existsSync(target) && isArm64MachO(target)) return; // already swapped

  console.log(`  fetching Apple Silicon ffprobe from ${URL}`);
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`ffprobe download failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== SHA256) throw new Error(`ffprobe download checksum mismatch: ${got}`);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  if (!isArm64MachO(target)) throw new Error('Downloaded ffprobe is not Apple Silicon');
  console.log('  ffprobe for Apple Silicon in place');
};

// electron-builder "afterSign" hook.
//
// We don't have a paid Apple Developer ID certificate, so electron-builder's
// normal codesigning step finds no identity and skips signing entirely. On
// Apple Silicon, macOS requires every executable to carry AT LEAST a basic
// ("ad-hoc") signature just to run at all -- a totally unsigned app
// downloaded from the internet is treated as high-risk and can be deleted
// outright as suspected malware, with no prompt.
//
// Ad-hoc signing (codesign ... --sign -) is free and needs no Apple account.
// It doesn't make Gatekeeper fully trust the app (that still needs a paid
// certificate + notarization), but it stops the automatic delete: the worst
// case becomes a one-time "Open Anyway" in System Settings -> Privacy &
// Security (see the README).
//
// The bundled ffmpeg and ffprobe need signing on their own. They sit loose
// in Contents/Resources/app.asar.unpacked, where `codesign --deep` doesn't
// look for programs, and an unsigned Apple Silicon program is killed the
// moment it starts ("Killed: 9") -- the app would open, then fail on the
// first video it reads. So: sign those first, then the app around them,
// then check the whole thing. Any failure stops the build.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function codesign(args) {
  execFileSync('codesign', args, { stdio: 'inherit' });
}

module.exports = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const modules = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules');

  const ffmpeg = path.join(modules, 'ffmpeg-static', 'ffmpeg');
  const ffprobeDir = path.join(modules, 'ffprobe-static', 'bin', 'darwin');
  const ffprobes = fs.existsSync(ffprobeDir)
    ? fs
        .readdirSync(ffprobeDir) // one per processor type: arm64, x64
        .map((arch) => path.join(ffprobeDir, arch, 'ffprobe'))
        .filter((p) => fs.existsSync(p))
    : [];

  if (!fs.existsSync(ffmpeg)) throw new Error(`Bundled ffmpeg missing: ${ffmpeg}`);
  if (ffprobes.length === 0) throw new Error(`Bundled ffprobe missing under ${ffprobeDir}`);

  for (const bin of [ffmpeg, ...ffprobes]) {
    console.log(`  ad-hoc signing ${path.relative(appPath, bin)}`);
    codesign(['--force', '--sign', '-', bin]);
  }

  codesign(['--force', '--deep', '--sign', '-', appPath]);
  codesign(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  for (const bin of [ffmpeg, ...ffprobes]) codesign(['--verify', '--verbose=2', bin]);

  // The programs this build will actually run must be built for its
  // processor. Asked of the file itself (lipo), never guessed from a folder
  // name: ffprobe-static's "arm64" folder once held an Intel program, which
  // a Mac without Rosetta refuses with "Unknown system error -86".
  const arch = { 1: 'x86_64', 3: 'arm64' }[context.arch];
  if (arch) {
    const ffprobe = path.join(ffprobeDir, arch === 'arm64' ? 'arm64' : 'x64', 'ffprobe');
    for (const bin of [ffmpeg, ffprobe]) {
      const archs = execFileSync('lipo', ['-archs', bin]).toString().trim();
      console.log(`  ${path.basename(bin)}: ${archs}`);
      if (!archs.split(/\s+/).includes(arch)) {
        throw new Error(`${bin} is built for ${archs}, but this build is ${arch}`);
      }
    }
  }
};

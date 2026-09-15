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
// case becomes an "unidentified developer" prompt the user can click through
// (right-click -> Open), not a silent removal.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

module.exports = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath]);
};

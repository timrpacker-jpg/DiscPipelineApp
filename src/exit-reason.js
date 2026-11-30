// Turns "a helper program stopped" into words. Without this, a program the
// system killed outright reported "exited with code null" — true, but no
// help. On Apple Silicon that's exactly what happens to a bundled program
// macOS won't run (an unsigned binary is killed on launch, "Killed: 9").

function exitMessage(program, code, signal, detail = '') {
  let head;
  if (signal) {
    head = `${program} was stopped by the system (${signal})`;
    if (process.platform === 'darwin' && signal === 'SIGKILL') {
      head += ' — on a Mac this usually means macOS refused to run it because it isn’t signed properly';
    }
    head += '.';
  } else {
    head = `${program} exited with code ${code}.`;
  }
  const extra = String(detail || '').trim();
  return extra ? `${head}\n${extra}` : head;
}

// A program that couldn't even start. Node reports some of these with a
// bare number: -86 is macOS's "bad CPU type", an Intel program on an Apple
// Silicon Mac without Rosetta, which Node shows as "Unknown system error -86".
function startMessage(program, err) {
  if (err?.errno === -86 || /system error -86/.test(String(err?.message))) {
    return (
      `${program} is built for Intel Macs and this Mac can’t run it ` +
      '(Apple Silicon without Rosetta). The app needs a build with an Apple Silicon copy.'
    );
  }
  if (err?.code === 'ENOENT') return `${program} wasn’t found.`;
  if (err?.code === 'EACCES') return `${program} isn’t allowed to run (permissions).`;
  return `${program} couldn’t start: ${err?.message ?? err}`;
}

module.exports = { exitMessage, startMessage };

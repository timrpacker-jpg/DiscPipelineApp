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

module.exports = { exitMessage };

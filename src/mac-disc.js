// Reading the Mac's own tools for "is there a disc in the drive, and what's
// it called". Plain text in, plain facts out, so it can be tested without a
// Mac (see mac-disc.test.js).
//
// NOT YET CHECKED ON A REAL MAC. The sample output in the tests is how
// `drutil status` and `diskutil info` are documented to look; if the log
// shows something different, fix the parsing here.

// `drutil status` prints the drive, then the media. With a disc in:
//
//    Vendor   Product           Rev
//    HL-DT-ST BD-RE  WH16NS40   1.02
//
//              Type: BD-ROM               Name: /dev/disk4
//          Sessions: 1                  Tracks: 1
//    ...
//
// With the drive empty: "Type: No Media Inserted". With no drive attached,
// no "Type:" line at all. Note that "Name:" is the disc's DEVICE
// (/dev/disk4), not its title — the title comes from diskutil, below.
function parseDrutilStatus(stdout) {
  const text = String(stdout || '');
  const type = /Type:\s*(.+?)(?:\s{2,}|\s*$)/m.exec(text)?.[1]?.trim() || null;
  const device = /Name:\s*(\/dev\/\S+)/.exec(text)?.[1] || null;
  const hasDrive = type != null || /Vendor\s+Product/i.test(text);
  const hasDisc = !!type && !/no media/i.test(type);
  return { hasDrive, hasDisc, mediaType: hasDisc ? type : null, device: hasDisc ? device : null };
}

// `diskutil info /dev/disk4` includes "   Volume Name:   POKEMON_MOVIE".
// A disc with no readable file system says "Not applicable (no file system)".
function parseDiskutilVolumeName(stdout) {
  const name = /^\s*Volume Name:[ \t]*(.*)$/m.exec(String(stdout || ''))?.[1]?.trim();
  if (!name || /^not applicable/i.test(name)) return null;
  return name;
}

module.exports = { parseDrutilStatus, parseDiskutilVolumeName };

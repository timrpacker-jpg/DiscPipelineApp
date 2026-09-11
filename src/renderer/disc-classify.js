// Guessing the "shape" of a disc from its scan data alone — no ripping.
//
// A disc scan (src/makemkv.js) gives us, per title: a duration, a chapter
// count, a size, and the audio/video track list. That's enough to make a
// decent guess at what we're looking at:
//
//   film     one title clearly longer than the rest — the main feature,
//            everything else is extras
//   tv       a run of similar-length titles and no single dominant one —
//            the episodes of a show
//   unclear  neither pattern fits — hand the user the whole title list and
//            let them pick
//
// The guess is only a starting point. The Rip screen shows a Movie / TV /
// "Show everything" control so the user can overrule it, and every title
// has a tick box and a rename field. `analyzeDisc(titles, disc, mode)` is
// called on every render with the current mode ('auto' on first load, then
// whatever the control says) and returns the grouped, annotated list the
// screen draws.
//
// Pure and dependency-free on purpose — see src/disc-classify.test.js.
// Loads both as a renderer script (window.DiscClassify) and under Node
// (module.exports), so the same file backs the UI and the tests.

'use strict';

const MIN = 60;
const HOUR = 3600;

const FEATURE_MIN = 60 * MIN; // a "feature" runs at least an hour
const FEATURE_DOMINANCE = 1.5; // ...and this much longer than the next title
const EPISODE_MIN = 14 * MIN; // an episode sits roughly in this band
const EPISODE_MAX = 82 * MIN;
const CLUSTER_SPREAD = 1.3; // longest / shortest within an episode cluster
const SHORT_MAX = 25 * MIN; // trailers and featurettes live below this
const TINY_MAX = 110; // below this it's a menu loop / logo sting / filler

const dur = (t) => t.durationSeconds || 0;
const titleNumber = (t) => t.sourceTitleId ?? t.id + 1;
const byId = (titles, id) => titles.find((t) => t.id === id) ?? null;

// The disc rarely names its titles; when it doesn't, fall back to the same
// "Title 3" label MakeMKV's own window shows. Some authoring tools stamp
// every title with the disc's own name (so two different episodes both
// come back "STUDIO 60 DISC 1") — that's just as useless as no name, so
// treat a name shared by more than one title, or identical to the volume
// label, the same as having none.
function labelFor(t, ctx) {
  const raw = String(t.name ?? '').trim();
  const sameAsVolume =
    ctx?.disc?.volumeLabel &&
    raw.toUpperCase() === String(ctx.disc.volumeLabel).trim().toUpperCase();
  const looksReal =
    raw &&
    !sameAsVolume &&
    !ctx?.repeatedNameIds?.has(t.id) &&
    !/^title[_\s]?\d+$/i.test(raw) &&
    !/\.(mkv|mpls|m2ts|vob|ifo)$/i.test(raw);
  return looksReal ? raw : `Title ${titleNumber(t)}`;
}

// ids of titles whose `name` is shared with at least one other title.
function findRepeatedNames(titles) {
  const counts = new Map();
  for (const t of titles) {
    const raw = String(t.name ?? '').trim();
    if (raw) counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  const repeated = new Set();
  for (const t of titles) {
    const raw = String(t.name ?? '').trim();
    if (raw && counts.get(raw) > 1) repeated.add(t.id);
  }
  return repeated;
}

// Two titles that run to the exact same second, take almost exactly the
// same space and carry the same chapter count are almost certainly the
// same content reached two ways — the classic Blu-ray "playlist
// obfuscation" junk. Keep the one with the lower title number, flag the
// rest.
//
// This has to be strict. Episodes of a show are frequently encoded at a
// constant bitrate for a fixed runtime, so on a title-length basis alone
// several *genuinely different* episodes can land within a percent of
// each other's file size — that's normal, not duplication. Call the
// caller's attention to that: it's why this only ever runs on titles that
// didn't already sort into a recognised episode cluster (see
// analyzeDisc) — the one place near-identical siblings are expected.
function findDuplicates(titles) {
  const dup = new Set();
  const sorted = [...titles].sort((a, b) => dur(a) - dur(b));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      if (dur(b) !== dur(a)) break; // sorted — nothing further can match
      const sizeClose =
        a.sizeBytes && b.sizeBytes
          ? Math.abs(a.sizeBytes - b.sizeBytes) /
              Math.max(a.sizeBytes, b.sizeBytes) <=
            0.005
          : true;
      if (sizeClose && (a.chapterCount ?? 0) === (b.chapterCount ?? 0)) {
        dup.add((titleNumber(a) <= titleNumber(b) ? b : a).id);
      }
    }
  }
  return dup;
}

// The largest set of episode-length titles that are all within CLUSTER_SPREAD
// of each other. 3+ is a show; fewer is just a couple of long extras — with
// one exception: plenty of TV DVDs put only two episodes on a disc side, and
// if that pair is the *entire* disc (nothing else to weigh it against) and
// both are comfortably under an hour, there's nothing else it could be.
function findEpisodeCluster(pool) {
  const cand = pool
    .filter((t) => dur(t) >= EPISODE_MIN && dur(t) <= EPISODE_MAX)
    .sort((a, b) => dur(a) - dur(b));
  let best = [];
  for (let i = 0; i < cand.length; i++) {
    let j = i;
    while (j < cand.length && dur(cand[j]) <= dur(cand[i]) * CLUSTER_SPREAD) j++;
    if (j - i > best.length) best = cand.slice(i, j);
  }
  const wholeDiscPair =
    best.length === 2 &&
    pool.length === 2 &&
    Math.max(...best.map(dur)) <= 60 * MIN;
  return best.length >= 3 || wholeDiscPair
    ? best.slice().sort((a, b) => titleNumber(a) - titleNumber(b))
    : null;
}

// A "Play All" title plays every episode back to back — either far longer
// than any single episode, or about as long as all of them added up.
function findPlayAll(pool, episodes) {
  if (!episodes) return null;
  const maxEp = Math.max(...episodes.map(dur));
  const sumEp = episodes.reduce((s, t) => s + dur(t), 0);
  const hits = pool.filter(
    (t) =>
      !episodes.includes(t) &&
      (dur(t) >= maxEp * 1.8 || Math.abs(dur(t) - sumEp) / sumEp <= 0.12),
  );
  return hits.sort((a, b) => dur(b) - dur(a))[0] ?? null;
}

// The one (or two) titles that look like a main feature.
function findFeatures(pool) {
  const byDur = [...pool].sort((a, b) => dur(b) - dur(a));
  const top = byDur[0];
  if (!top || dur(top) < FEATURE_MIN) return null;
  const next = byDur[1];
  if (!next || dur(next) < FEATURE_MIN) return [top];
  if (dur(top) >= dur(next) * FEATURE_DOMINANCE) return [top];
  return [top, next]; // two comparably long titles: double feature / cuts
}

// A title that has a handful of evenly-long chapters can be a whole run of
// episodes authored as a single file, with chapters at the episode breaks.
function looksLikeEpisodesInOneFile(t) {
  if (!t.chapterCount || t.chapterCount < 3 || t.chapterCount > 12) return false;
  const avg = dur(t) / t.chapterCount;
  return avg >= 18 * MIN && avg <= 55 * MIN;
}

function looseGuess(t, ctx) {
  if (ctx.dupIds.has(t.id)) return 'Looks like a duplicate of another title';
  if (dur(t) <= TINY_MAX) return 'Menu or filler';
  if (ctx.playAll === t) return 'Could be a “Play All” of every episode';
  if (ctx.episodes && ctx.episodes.includes(t)) return 'Could be an episode';
  if (looksLikeEpisodesInOneFile(t)) {
    return `Could be ${t.chapterCount} episodes in one file`;
  }
  if (ctx.features && ctx.features.includes(t)) return 'Could be the main feature';
  if (dur(t) >= FEATURE_MIN) return 'Could be the feature or an alternate cut';
  if (dur(t) < 4 * MIN) return 'Trailer or promo';
  if (dur(t) <= SHORT_MAX) return 'Featurette or extra';
  return 'A longer extra, or a second feature';
}

// --- builders: one per effective mode ----------------------------------
// Each returns { shape, mode, groups, perTitle }.
//   groups   [{ key, label, collapsed?, titleIds: [] }]  in display order
//   perTitle { [id]: { label, guess, suggestedName, checkedByDefault } }

function numberSuggestions(perTitle, ids, pattern) {
  ids.forEach((id, i) => {
    perTitle[id].suggestedName = pattern(i + 1);
  });
}

function buildFilm(ctx) {
  const { titles, pool, dupIds } = ctx;
  const discName = ctx.disc?.name || 'Feature';
  const byDur = [...pool].sort((a, b) => dur(b) - dur(a));
  const feature = byDur[0] ?? null;
  const second =
    ctx.features && ctx.features.length > 1 ? ctx.features[1] : null;
  const featureLen = feature ? dur(feature) : 0;

  const perTitle = {};
  const featureIds = [];
  const extraIds = [];
  const otherIds = [];

  for (const t of titles) {
    const label = labelFor(t, ctx);
    if (t === feature || t === second) {
      const tag = second ? (t === feature ? ' (1 of 2)' : ' (2 of 2)') : '';
      let guess = `Longest title — probably the main feature${tag}`;
      if (!second && looksLikeEpisodesInOneFile(t)) {
        guess = `Could be ${t.chapterCount} episodes in one file — you can split them in Trim`;
      }
      perTitle[t.id] = {
        label,
        guess,
        suggestedName: `${discName}${tag}`,
        checkedByDefault: true,
      };
      featureIds.push(t.id);
    } else if (dupIds.has(t.id) || dur(t) <= TINY_MAX) {
      perTitle[t.id] = {
        label,
        guess: dupIds.has(t.id)
          ? 'Looks like a duplicate — probably skip'
          : 'Menu or filler — probably skip',
        suggestedName: `${discName} — Extra`,
        checkedByDefault: false,
      };
      otherIds.push(t.id);
    } else {
      const near =
        featureLen && Math.abs(dur(t) - featureLen) / featureLen <= 0.08;
      const guess = near
        ? 'Same length as the feature — alternate version or commentary?'
        : dur(t) < 4 * MIN
          ? 'Trailer or promo'
          : 'Featurette or extra';
      perTitle[t.id] = {
        label,
        guess,
        suggestedName: `${discName} — Extra`,
        checkedByDefault: false,
      };
      extraIds.push(t.id);
    }
  }

  extraIds.sort((a, b) => dur(byId(titles, b)) - dur(byId(titles, a)));
  otherIds.sort((a, b) => dur(byId(titles, b)) - dur(byId(titles, a)));
  numberSuggestions(perTitle, extraIds, (n) => `${discName} — Extra ${n}`);
  numberSuggestions(perTitle, otherIds, (n) => `${discName} — Extra ${n}`);

  const groups = [
    { key: 'feature', label: second ? 'Features' : 'Feature', titleIds: featureIds },
    { key: 'extras', label: 'Extras', titleIds: extraIds },
    { key: 'other', label: 'Other', collapsed: true, titleIds: otherIds },
  ].filter((g) => g.titleIds.length);

  return { shape: ctx.shape, mode: 'film', groups, perTitle };
}

function buildTv(ctx) {
  const { titles, pool, dupIds } = ctx;
  const showName = ctx.disc?.name || null;

  // Detected cluster if we have one; otherwise (the user forced TV on a
  // disc we didn't read as a show) every plausibly-episode-sized title,
  // minus a Play All only if the detector actually found one. We don't
  // guess a Play All here — hiding a title the user explicitly asked to
  // see would be worse than showing one extra row to untick.
  const playAll = ctx.playAll;
  let episodes = ctx.episodes;
  if (!episodes) {
    episodes = pool.filter(
      (t) => t !== playAll && dur(t) >= 5 * MIN && dur(t) <= 3 * HOUR,
    );
  }
  episodes = [...episodes].sort((a, b) => titleNumber(a) - titleNumber(b));

  const perTitle = {};
  const episodeIds = [];
  const extraIds = [];
  const otherIds = [];

  for (const t of titles) {
    const label = labelFor(t, ctx);
    if (episodes.includes(t)) {
      perTitle[t.id] = {
        label,
        guess: '',
        suggestedName: '',
        checkedByDefault: true,
      };
      episodeIds.push(t.id);
    } else if (t === playAll) {
      perTitle[t.id] = {
        label,
        guess: 'Play All — the episodes back to back, so usually skip',
        suggestedName: showName ? `${showName} — Play All` : 'Play All',
        checkedByDefault: false,
      };
      otherIds.push(t.id);
    } else if (dupIds.has(t.id) || dur(t) <= TINY_MAX) {
      perTitle[t.id] = {
        label,
        guess: dupIds.has(t.id)
          ? 'Looks like a duplicate — probably skip'
          : 'Menu or filler — probably skip',
        suggestedName: 'Extra',
        checkedByDefault: false,
      };
      otherIds.push(t.id);
    } else {
      perTitle[t.id] = {
        label,
        guess: dur(t) < 4 * MIN ? 'Trailer or promo' : 'Featurette or extra',
        suggestedName: 'Extra',
        checkedByDefault: false,
      };
      extraIds.push(t.id);
    }
  }

  episodeIds.sort((a, b) => titleNumber(byId(titles, a)) - titleNumber(byId(titles, b)));
  numberSuggestions(perTitle, episodeIds, (n) =>
    showName ? `${showName} — Episode ${n}` : `Episode ${n}`,
  );
  episodeIds.forEach((id, i) => {
    perTitle[id].guess = `Episode ${i + 1} of ${episodeIds.length}`;
  });
  extraIds.sort((a, b) => dur(byId(titles, b)) - dur(byId(titles, a)));
  numberSuggestions(perTitle, extraIds, (n) =>
    showName ? `${showName} — Extra ${n}` : `Extra ${n}`,
  );

  const groups = [
    { key: 'episodes', label: 'Episodes', titleIds: episodeIds },
    { key: 'extras', label: 'Extras', titleIds: extraIds },
    { key: 'other', label: 'Other', collapsed: true, titleIds: otherIds },
  ].filter((g) => g.titleIds.length);

  return { shape: ctx.shape, mode: 'tv', groups, perTitle };
}

function buildManual(ctx) {
  const { titles } = ctx;
  const discName = ctx.disc?.name || 'Title';
  const ordered = [...titles].sort((a, b) => dur(b) - dur(a));
  const longest = ordered.find((t) => !ctx.dupIds.has(t.id)) ?? ordered[0];

  const perTitle = {};
  for (const t of titles) {
    perTitle[t.id] = {
      label: labelFor(t, ctx),
      guess: looseGuess(t, ctx),
      suggestedName: t === longest ? discName : '',
      checkedByDefault: t === longest,
    };
  }

  return {
    shape: ctx.shape,
    mode: 'manual',
    groups: [
      { key: 'all', label: 'Every title on the disc', titleIds: ordered.map((t) => t.id) },
    ],
    perTitle,
  };
}

/**
 * @param titles  the `titles` array from makemkv.parseRobotOutput
 * @param disc    the `disc` object ({ name, type, volumeLabel })
 * @param mode    'auto' | 'film' | 'tv' | 'manual'
 * @returns { shape, mode, groups, perTitle }
 *          shape is always the *detected* shape; mode is what was drawn
 *          (equal to shape for 'auto', unless shape was 'unclear' → 'manual')
 */
function analyzeDisc(titles, disc, mode = 'auto') {
  const valid = (titles ?? []).filter((t) => dur(t) > 0);

  // Cluster episodes first, on the full un-deduplicated list — see the
  // comment on findDuplicates for why order matters here. Only titles
  // that *aren't* part of a recognised episode run (or the Play All) are
  // ever candidates for "this is a duplicate of that".
  const episodes = findEpisodeCluster(valid);
  const playAll = findPlayAll(valid, episodes);
  const claimed = new Set(
    [...(episodes ?? []), playAll].filter(Boolean).map((t) => t.id),
  );
  const dupIds = findDuplicates(valid.filter((t) => !claimed.has(t.id)));
  const pool = valid.filter((t) => !dupIds.has(t.id));

  const features = findFeatures(pool.filter((t) => t !== playAll));

  const featureOutsideCluster =
    features && (!episodes || !episodes.includes(features[0]));
  let shape;
  if (episodes && !featureOutsideCluster) shape = 'tv';
  else if (features) shape = 'film';
  else shape = 'unclear';

  const repeatedNameIds = findRepeatedNames(valid);
  const ctx = {
    titles: valid,
    pool,
    dupIds,
    episodes,
    playAll,
    features,
    disc,
    shape,
    repeatedNameIds,
  };

  const effective =
    mode === 'auto' ? (shape === 'unclear' ? 'manual' : shape) : mode;
  if (effective === 'film') return buildFilm(ctx);
  if (effective === 'tv') return buildTv(ctx);
  return buildManual(ctx);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { analyzeDisc };
}
if (typeof window !== 'undefined') {
  window.DiscClassify = { analyzeDisc };
}

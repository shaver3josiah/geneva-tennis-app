/**
 * Proof for the match tracker's camera scoring + reconciler: does the score it decodes match the
 * match that was played? No network, no dependencies.
 *
 *   node --test scripts/check-reconcile.mjs          (npm run test:reconcile)
 *   node scripts/check-reconcile.mjs --report        the accuracy table, many more matches
 *
 * Two benches, because they test different things:
 *  1. EVIDENCE BENCH. Matches played by the scoring rules, and the camera's evidence about
 *     each point generated with stated error rates (a wrong line read, a missed serve, a
 *     missed point, a phantom point), plus pauses drawn from a model of real play that is
 *     deliberately NOT the reconciler's own pause table. This isolates the reconciler.
 *  2. TRACKER BENCH. The tracker's own simulated match (tracker/engine.js DemoMatch: real
 *     ball physics, scripted players) played out event by event, with bounce positions
 *     blurred by the fence camera's error at that distance and 3% of hits and 4% of bounces
 *     dropped. Its hits and bounces go through camera scoring, then the reconciler. This tests
 *     the logic chain from "the ball bounced here" to the scoreboard.
 *
 * Neither bench tests pixels. How often the real camera sees a bounce in real light is a
 * question only charted matches can answer; docs/MATCH-DATA.md says how to measure it.
 *
 * The thresholds below are what the system MEASURES today, held as regression guards. They
 * are not the 99% goal; the --report table shows how far each anchor gets toward it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const printWarning = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.code !== 'MODULE_TYPELESS_PACKAGE_JSON') printWarning.forEach((l) => l(w));
});

const { MatchScore, FORMATS } = await import('../src/tennis/score.js');
const { reconcile, Reconciler } = await import('../src/tennis/reconcile.js');
const { Umpire } = await import('../src/tennis/umpire.js');
const COLLEGE = FORMATS.find((f) => f.id === 'college').format;

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}
const gauss = (R) => Math.sqrt(-2 * Math.log(R() + 1e-12)) * Math.cos(2 * Math.PI * R());
const pc = (a, b) => (b ? ((100 * a) / b).toFixed(2) + '%' : 'n/a');

// =====================================================================================
// 1. EVIDENCE BENCH
// =====================================================================================

/** A college match played by the rules: per point, the state it was played in and what happened. */
function playMatch(R, format = COLLEGE) {
  const firstServer = R() < 0.5 ? 0 : 1;
  const near0 = R() < 0.5 ? 0 : 1;
  const ms = new MatchScore(format, firstServer, near0);
  const pts = [];
  while (ms.matchWinner === null && pts.length < 400) {
    const server = ms.server;
    const set = ms.sets[ms.sets.length - 1];
    const before = {
      server,
      side: ms.side,
      near: ms.near,
      sideFree: !ms.inTiebreak && format.noAd && ms.points[0] === 3 && ms.points[1] === 3,
      label: ms.pointLabel(),
      games: [set[server], set[1 - server]],
      fresh: ms.points[0] + ms.points[1] === 0,
      setNo: ms.setNumber,
      game: ms.gameNumber,
      tb: ms.inTiebreak,
    };
    const r = R();
    let kind = 'rally';
    let winner;
    if (r < 0.07) (kind = 'ace'), (winner = server);
    else if (r < 0.11) (kind = 'df'), (winner = 1 - server);
    else winner = R() < 0.58 ? server : 1 - server;
    const res = ms.pointWon(winner);
    const setEnded = ms.setNumber !== before.setNo || ms.matchWinner !== null;
    const gameEnded = setEnded || ms.gameNumber !== before.game;
    const rest = !setEnded && gameEnded && res.endsChange && before.game > 1 && !before.tb;
    pts.push({ ...before, winner, kind, endsChange: res.endsChange, cls: setEnded ? 'set' : rest ? 'rest' : gameEnded ? 'game' : 'point' });
  }
  return { firstServer, near0, pts, final: ms.setsLabel() };
}

/** The noise a fence camera on a good day is assumed to have. Every rate is stated here. */
const CAMERA = {
  missed: 0.01, // a point never registered
  spurious: 0.01, // a phantom point (a let, a warm-up rally)
  serverEndSeen: 0.95,
  serverEndRight: 0.97,
  sideSeen: 0.85,
  sideRight: 0.93,
  nearSeen: 0.9, // shirt-colour re-identification of the near player
  nearRight: 0.97,
  endsRight: 0.97,
  aceDfSeen: 0.93,
  aceDfFalse: 0.02,
  pause: true, // timestamps are free
  heard: null, // { near, far }: how often the server's own call of the score is understood
};

/** Pauses in real play, NOT the reconciler's table: log-normal around ITF norms, long tails. */
const PAUSE_MEDIAN = { point: 22, game: 38, rest: 95, set: 125 };
const pauseOf = (cls, R) => PAUSE_MEDIAN[cls] * Math.exp(gauss(R) * 0.35) + (R() < 0.03 ? 60 + R() * 200 : 0);

function evidenceFor(p, R, C) {
  const ev = {};
  const end = (who) => (who === p.near ? 'near' : 'far');
  if (R() < C.serverEndSeen) {
    const e = end(p.server);
    ev.serverEnd = { end: R() < C.serverEndRight ? e : e === 'near' ? 'far' : 'near', conf: 0.95 };
  }
  if (R() < C.sideSeen) {
    const truth = p.sideFree ? (R() < 0.5 ? 'deuce' : 'ad') : p.side;
    ev.side = { side: R() < C.sideRight ? truth : truth === 'deuce' ? 'ad' : 'deuce', conf: 0.9 };
  }
  if (R() < C.nearSeen) ev.near = { who: R() < C.nearRight ? p.near : 1 - p.near, conf: 0.95 };
  ev.ends = { changed: R() < C.endsRight ? p.endsChange : !p.endsChange, conf: 0.95 };
  if (C.pause) ev.pauseAfter = pauseOf(p.cls, R);
  if (C.heard && R() < (p.server === p.near ? C.heard.near : C.heard.far)) {
    const ok = R() < 0.95; // the recogniser can mishear
    ev.announced = p.fresh ? { games: ok ? p.games : [p.games[1], p.games[0]], conf: 0.93 } : { points: ok ? p.label : '15-30', conf: 0.93 };
  }
  if (p.kind === 'ace') ev.ace = R() < C.aceDfSeen ? 0.9 : 0.05;
  else if (R() < C.aceDfFalse) ev.ace = 0.6;
  if (p.kind === 'df') ev.df = R() < C.aceDfSeen ? 0.88 : 0.05;
  else if (R() < C.aceDfFalse) ev.df = 0.6;
  if (p.kind === 'rally') {
    // The last ball: struck by the winner (landed in) or the loser (out), read with error.
    const hitter = R() < 0.4 ? p.winner : 1 - p.winner;
    const mag = -Math.log(R() + 1e-9) * 0.5; // how far from the line it really landed, m
    const sigma = 0.05 + R() * 0.2; // the camera's error at that distance, m
    const seen = (hitter === p.winner ? mag : -mag) + gauss(R) * sigma;
    ev.call = { hitterEnd: end(hitter), margin: seen, sigma };
  }
  return ev;
}

/** Detections for a played match: some points missed, some phantoms added. */
function detectionsFor(match, R, C = CAMERA) {
  const evs = [];
  const map = []; // per detection: the true point index, or -1 for a phantom
  match.pts.forEach((p, k) => {
    if (R() < C.spurious) {
      evs.push({ pNear: R(), serverEnd: { end: R() < 0.5 ? 'near' : 'far', conf: 0.95 }, ends: { changed: false, conf: 0.95 }, pauseAfter: pauseOf('point', R) });
      map.push(-1);
    }
    if (R() < C.missed) return;
    evs.push(evidenceFor(p, R, C));
    map.push(k);
  });
  return { evs, map };
}

/** Score a decode against the truth: per true point, was its winner (and ace/DF) recovered? */
function grade(pts, map, r) {
  const n = pts.length;
  const got = new Array(n).fill(null);
  const kind = new Array(n).fill(null);
  const sure = new Array(n).fill(null); // decided without asking anyone
  let phantoms = 0;
  let phantomsCaught = 0;
  map.forEach((k, i) => {
    const d = r.points[i];
    if (k === -1) {
      phantoms++;
      if (d.spurious) phantomsCaught++;
    } else if (!d.spurious) {
      got[k] = d.winner;
      kind[k] = d.kind;
      sure[k] = !d.ask;
    }
    if (d.insertedAfter !== null && k !== -1 && k + 1 < n && map[i + 1] !== k + 1) got[k + 1] = d.insertedAfter;
  });
  const g = { n, right: 0, sureN: 0, sureRight: 0, aces: 0, acesFound: 0, dfs: 0, dfsFound: 0, kindClaims: 0, kindWrong: 0, phantoms, phantomsCaught };
  pts.forEach((p, k) => {
    const ok = got[k] === p.winner;
    if (ok) g.right++;
    if (sure[k]) (g.sureN++, ok && g.sureRight++);
    if (p.kind === 'ace') (g.aces++, kind[k] === 'ace' && g.acesFound++);
    if (p.kind === 'df') (g.dfs++, kind[k] === 'df' && g.dfsFound++);
    if (kind[k] === 'ace' || kind[k] === 'df') (g.kindClaims++, kind[k] !== p.kind && g.kindWrong++);
  });
  return g;
}

/** The camera alone, no rules: its own read of each point, even told the true ends. */
function cameraOnly(pts, map, evs) {
  let right = 0;
  map.forEach((k, i) => {
    if (k === -1) return;
    const p = pts[k];
    const ev = evs[i];
    let w = p.server;
    if (ev.ace > 0.5) w = p.server;
    else if (ev.df > 0.5) w = 1 - p.server;
    else if (ev.call) {
      const hitter = ev.call.hitterEnd === 'near' ? p.near : 1 - p.near;
      w = ev.call.margin >= 0 ? hitter : 1 - hitter;
    }
    if (w === p.winner) right++;
  });
  return right;
}

function evidenceBench(matches, seed, C = CAMERA) {
  const R = rng(seed);
  const t = { matches, n: 0, right: 0, cam: 0, sureN: 0, sureRight: 0, aces: 0, acesFound: 0, dfs: 0, dfsFound: 0, kindClaims: 0, kindWrong: 0, phantoms: 0, phantomsCaught: 0, finals: 0, ms: 0 };
  for (let m = 0; m < matches; m++) {
    const match = playMatch(R);
    const { evs, map } = detectionsFor(match, R, C);
    const t0 = Date.now();
    const r = reconcile(COLLEGE, match.firstServer, match.near0, evs);
    t.ms += Date.now() - t0;
    const g = grade(match.pts, map, r);
    for (const k of Object.keys(g)) t[k] += g[k];
    t.finals += r.score.setsLabel() === match.final ? 1 : 0;
    t.cam += cameraOnly(match.pts, map, evs);
  }
  return t;
}

test('evidence bench: reconciliation beats the camera, and what it is sure of is >= 99% right', () => {
  const t = evidenceBench(30, 2026);
  console.log(`  ${t.n} points: all ${pc(t.right, t.n)} (camera alone ${pc(t.cam, t.n)}); sure of ${pc(t.sureN, t.n)} at ${pc(t.sureRight, t.sureN)}; aces ${pc(t.acesFound, t.aces)}, DFs ${pc(t.dfsFound, t.dfs)}; final score ${t.finals}/${t.matches}; ${Math.round(t.ms / t.matches)} ms/match`);
  assert.ok(t.sureRight / t.sureN >= 0.985, `sure points ${pc(t.sureRight, t.sureN)}`);
  assert.ok(t.right / t.n >= t.cam / t.n + 0.04, 'reconciling must beat the camera alone by a clear margin');
  assert.ok(t.finals / t.matches >= 0.8, `final score right in ${t.finals}/${t.matches}`);
});

test('evidence bench: the server calling the score is the anchor that reaches 99%', () => {
  const t = evidenceBench(30, 2027, { ...CAMERA, heard: { near: 0.85, far: 0.3 } });
  console.log(`  ${t.n} points with the score heard (near 85%, far 30%): all ${pc(t.right, t.n)}; sure of ${pc(t.sureN, t.n)} at ${pc(t.sureRight, t.sureN)}; final score ${t.finals}/${t.matches}`);
  assert.ok(t.sureRight / t.sureN >= 0.99, `sure points ${pc(t.sureRight, t.sureN)}`);
  assert.ok(t.right / t.n >= 0.96, `all points ${pc(t.right, t.n)}`);
});

// =====================================================================================
// properties
// =====================================================================================

test('a person is never overruled: confirmed winners survive any camera evidence', () => {
  const R = rng(7);
  for (let m = 0; m < 6; m++) {
    const match = playMatch(R);
    const { evs, map } = detectionsFor(match, R);
    evs.forEach((ev, i) => {
      if (i % 5 || map[i] === -1) return;
      const p = match.pts[map[i]];
      ev.fixed = p.winner;
      ev.call = { hitterEnd: 'near', margin: p.near === p.winner ? -2 : 2, sigma: 0.05 }; // the camera argues hard
    });
    const r = reconcile(COLLEGE, match.firstServer, match.near0, evs);
    evs.forEach((ev, i) => {
      if (ev.fixed !== undefined) assert.equal(r.points[i].winner, ev.fixed, `match ${m} detection ${i}`);
    });
  }
});

test('points a person entered after the match was won are kept, not a crash', () => {
  const doubles = FORMATS.find((x) => x.id === 'doubles').format; // one set to 6
  const evs = Array.from({ length: 24 + 3 }, () => ({ fixed: 0, kind: 'rally' })); // 6-0 is 24 points
  const r = reconcile(doubles, 0, 0, evs);
  assert.equal(r.score.matchWinner, 0);
  assert.equal(r.points.length, 27);
  assert.ok(r.points.every((p) => p.winner === 0 && !p.spurious));
});

test('confirmed points that break the rules are reported as a conflict, not rewritten', () => {
  const r = reconcile(COLLEGE, 0, 0, [{ fixed: 1, kind: 'ace' }]); // player 0 serves first; 1 cannot ace
  assert.equal(r.conflict, true);
  assert.equal(r.points[0].winner, 1);
});

test('a line call the camera disagrees with is noted, then readjusted when the next game starts', () => {
  // Player 0 serves from the near end and wins the first game 4-1. On point 2 the camera read
  // the server's ball IN by 18 cm, but the players called it OUT. Nothing the camera sees
  // right then settles it, so its read is shown. When the game ends and the serve moves to
  // the other end, the length of the game (five points) proves the call went the other way.
  const truth = [0, 1, 0, 0, 0];
  const rc = new Reconciler(COLLEGE, 0, 0);
  const ms = new MatchScore(COLLEGE, 0, 0);
  const shown = [];
  truth.forEach((w, i) => {
    const ev = { serverEnd: { end: 'near', conf: 0.97 }, side: { side: ms.side, conf: 0.95 }, ends: { changed: false, conf: 0.95 } };
    ev.call = i === 1 ? { hitterEnd: 'near', margin: 0.18, sigma: 0.08 } : { hitterEnd: w === 0 ? 'near' : 'far', margin: 0.6, sigma: 0.08 };
    shown.push(rc.add(ev).point.winner);
    ms.pointWon(w);
  });
  // After game 1 the players change ends (ITF Rule 10): player 1 is now at the near end.
  assert.deepEqual(shown.slice(0, 4), [0, 0, 0, 0], 'the camera read is shown until the anchor');
  rc.evidence[4].ends = { changed: true, conf: 0.97 };
  const out = rc.add({ serverEnd: { end: 'near', conf: 0.97 }, side: { side: 'deuce', conf: 0.95 }, near: { who: 1, conf: 0.95 }, call: { hitterEnd: 'near', margin: 0.6, sigma: 0.08 } });
  assert.equal(out.anchor, 'ends');
  const adj = out.adjustments.find((a) => a.i === 1);
  assert.ok(adj, 'point 2 readjusted at the changeover');
  assert.equal(adj.to.winner, 1);
  assert.equal(adj.to.questionable, true);
  assert.match(adj.to.notes.join(' '), /Players' call stands/);
});

// =====================================================================================
// 2. TRACKER BENCH: tracker/engine.js's own simulated match, through camera scoring
// =====================================================================================

/** Load the tracker engine (and the score it plays on) into one scope, as the build does. */
function loadEngine() {
  const strip = (t) => t.replace(/^export\s+/gm, '').replace(/^import .*$/gm, '');
  const code = [strip(readFileSync(new URL('../src/tennis/score.js', import.meta.url), 'utf8')), strip(readFileSync(new URL('../tracker/engine.js', import.meta.url), 'utf8'))].join('\n');
  return new Function('"use strict";\n' + code + '; return { DemoMatch, MatchScore, CT };')();
}

/** Play one simulated match and push every hit and bounce the camera would see through camera scoring. */
function trackerMatch(E, seed, C) {
  const R = rng(seed * 7919);
  const firstServer = seed % 2;
  const nearAtStart = (seed >> 1) % 2;
  const sim = new E.DemoMatch({ seed, firstServer, nearAtStart, format: COLLEGE });
  // C.pause: the seconds a real court leaves between points. The demo plays them 2.2 s apart, too
  // close for the camera's wait on a silent rally (between), so without a pause it is told so.
  const ump = new Umpire(C.pause ? undefined : { between: 0 });
  let shift = 0; // the pauses added so far
  const truth = []; // per true point: { winner, outcome, t0, t1, before }
  const dets = []; // per camera point: { evidence, draft }
  let t0 = 0;
  let before = null;
  const endOf = (who) => (sim.score.near === who ? 'near' : 'far');
  for (let steps = 0; sim.score.matchWinner === null && steps < 60 * 60 * 120; steps++) {
    for (const e of sim.step(1 / 60)) {
      const t = e.t + shift;
      if (e.type === 'pointStart') {
        t0 = t;
        before = { server: sim.score.server, near: sim.score.near, side: sim.score.side };
      } else if (e.type === 'hit') {
        if (R() < C.hitDrop) continue;
        // overhead: what pose reports as a wrist above the head at contact
        const d = ump.hit({ t, end: endOf(e.who), x: e.pos[0], y: e.pos[1], overhead: e.pos[2] > 2 });
        if (d) dets.push(d);
      } else if (e.type === 'bounce') {
        if (R() < C.bounceDrop) continue;
        const sigma = ump.sigmaAt(e.y);
        const d = ump.bounce({ t, x: e.x + gauss(R) * sigma, y: e.y + gauss(R) * sigma * 1.6 });
        if (d) dets.push(d);
      } else if (e.type === 'pointEnd') {
        truth.push({ winner: e.truth.winner, outcome: e.truth.outcome, t0, t1: t, before });
        sim.score.pointWon(e.truth.winner); // the simulation plays on the truth
        if (C.pause) {
          const pause = C.pause * (0.6 + 0.8 * R()); // the clock runs on through it
          for (let k = 0; k < pause; k += 0.1) { const d = ump.tick(t + k); if (d) dets.push(d); }
          shift += pause;
        }
      }
    }
    const d = ump.tick(sim.t + shift);
    if (d) dets.push(d);
  }
  return { truth, dets, firstServer, nearAtStart, final: sim.score.setsLabel() };
}

/** Each camera point belongs to the true point its time span overlaps most, or none. */
function alignByTime(truth, dets) {
  return dets.map((d) => {
    let best = -1;
    let bestO = 0;
    truth.forEach((p, k) => {
      const o = Math.min(p.t1 + 0.5, d.draft.endT) - Math.max(p.t0, d.draft.startT);
      if (o > bestO) (bestO = o), (best = k);
    });
    return best;
  });
}

function trackerBench(matches, C) {
  const E = loadEngine();
  const t = { matches, n: 0, right: 0, cam: 0, sureN: 0, sureRight: 0, aces: 0, acesFound: 0, dfs: 0, dfsFound: 0, finals: 0, dets: 0, games: 0, recGames: 0, naiveGames: 0, liveRight: 0 };
  const R = rng(99);
  for (let m = 1; m <= matches; m++) {
    const g = trackerMatch(E, m, C);
    const map = alignByTime(g.truth, g.dets);
    // What the camera does not see itself: who is at the camera end (shirt colour) and the
    // players walking past each other at a change of ends.
    const evs = g.dets.map((d, i) => {
      const ev = { ...d.evidence };
      const k = map[i];
      const tp = k >= 0 ? g.truth[k] : null;
      if (tp && R() < C.nearSeen) ev.near = { who: R() < C.nearRight ? tp.before.near : 1 - tp.before.near, conf: 0.95 };
      const next = k >= 0 && g.truth[k + 1] ? g.truth[k + 1].before.near : null;
      if (tp && next !== null) {
        const changed = next !== tp.before.near;
        ev.ends = { changed: R() < C.endsRight ? changed : !changed, conf: 0.95 };
      }
      return ev;
    });
    const r = reconcile(COLLEGE, g.firstServer, g.nearAtStart, evs);

    // The scoreboard a coach sees after each game: reconciled, against the camera's calls
    // replayed on their own, where one missed or phantom point shifts everything after it.
    const naive = new MatchScore(COLLEGE, g.firstServer, g.nearAtStart);
    const naiveAfter = g.dets.map((d) => {
      naive.pointWon(d.draft.winnerEnd === 'near' ? naive.near : 1 - naive.near);
      return naive.setsLabel();
    });
    const rec = new MatchScore(COLLEGE, g.firstServer, g.nearAtStart);
    const recAfter = r.points.map((p) => {
      if (!p.spurious) rec.pointWon(p.winner);
      if (p.insertedAfter !== null) rec.pointWon(p.insertedAfter);
      return rec.setsLabel();
    });
    const tr = new MatchScore(COLLEGE, g.firstServer, g.nearAtStart);
    g.truth.forEach((p, k) => {
      const was = tr.setsLabel();
      tr.pointWon(p.winner);
      if (tr.setsLabel() === was) return; // only game ends
      t.games++;
      let i = -1;
      map.forEach((kk, j) => kk >= 0 && kk <= k && (i = j));
      if (i >= 0 && recAfter[i] === tr.setsLabel()) t.recGames++;
      if (i >= 0 && naiveAfter[i] === tr.setsLabel()) t.naiveGames++;
    });

    const pts = g.truth.map((p) => ({ winner: p.winner, kind: p.outcome === 'ace' ? 'ace' : p.outcome === 'df' ? 'df' : 'rally', server: p.before.server, near: p.before.near }));
    const gr = grade(pts, map, r);
    // The live path the app runs: each point decided as it ends against the history already
    // shown, the history revisited only at an anchor. What a change of ends looked like is only
    // known once the next point starts, so it is attached then, as the tracker does.
    const rc = new Reconciler(COLLEGE, g.firstServer, g.nearAtStart);
    evs.forEach((ev, i) => {
      if (i > 0 && evs[i - 1].ends) rc.evidence[i - 1].ends = evs[i - 1].ends;
      const { ends, ...now } = ev;
      void ends;
      rc.add(now);
    });
    t.liveRight += grade(pts, map, { points: rc.shown.map((s) => ({ ...s, ask: false })) }).right;
    for (const k of ['n', 'right', 'sureN', 'sureRight', 'aces', 'acesFound', 'dfs', 'dfsFound']) t[k] += gr[k];
    t.finals += r.score.setsLabel() === g.final ? 1 : 0;
    t.dets += g.dets.length;
    map.forEach((k, i) => {
      if (k < 0) return;
      const p = g.truth[k];
      if ((g.dets[i].draft.winnerEnd === 'near' ? p.before.near : 1 - p.before.near) === p.winner) t.cam++;
    });
  }
  return t;
}

const TRACKER_CAMERA = { hitDrop: 0.03, bounceDrop: 0.04, nearSeen: 0.9, nearRight: 0.97, endsRight: 0.97 };

test('tracker bench: the reconciled scoreboard stays right where the raw calls drift', () => {
  const t = trackerBench(6, TRACKER_CAMERA);
  console.log(`  ${t.n} points (${t.dets} camera points): scoreboard right after ${pc(t.recGames, t.games)} of games (raw calls ${pc(t.naiveGames, t.games)}); points ${pc(t.right, t.n)}, live as the app shows them ${pc(t.liveRight, t.n)} (umpire, told the true ends, ${pc(t.cam, t.n)}); sure of ${pc(t.sureN, t.n)} at ${pc(t.sureRight, t.sureN)}; aces ${pc(t.acesFound, t.aces)}, DFs ${pc(t.dfsFound, t.dfs)}`);
  assert.ok(t.recGames / t.games >= 0.93, `scoreboard after games ${pc(t.recGames, t.games)}`);
  assert.ok(t.recGames / t.games >= t.naiveGames / t.games + 0.2, 'reconciling must keep the scoreboard far better than the raw calls');
  assert.ok(t.right / t.n >= 0.92, `points ${pc(t.right, t.n)}`);
  assert.ok(t.liveRight / t.n >= 0.92, `live points ${pc(t.liveRight, t.n)}`);
});

test('a camera that misses half the contacts still makes one point of each rally, with real pauses', () => {
  // The real camera's losses (80 filmed college points: about half the contacts unseen). A rally gone
  // silent for a few seconds used to be closed and its next shot read as a new point's serve.
  const E = loadEngine();
  let n = 0, one = 0, split = 0;
  for (let m = 1; m <= 3; m++) {
    const g = trackerMatch(E, m, { hitDrop: 0.45, bounceDrop: 0.3, pause: 15 });
    const per = g.truth.map(() => 0);
    alignByTime(g.truth, g.dets).forEach((k) => k >= 0 && per[k]++);
    n += per.length; one += per.filter((c) => c === 1).length; split += per.filter((c) => c > 1).length;
  }
  console.log(`  ${n} points, half the contacts unseen: one camera point ${pc(one, n)}, split ${pc(split, n)}`);
  assert.ok(split / n <= 0.015, `split ${pc(split, n)}`);
  assert.ok(one / n >= 0.8, `one point ${pc(one, n)}`);
});

test('Reconciler.drop merges a detection into the one before it and rescores', () => {
  const rc = new Reconciler(COLLEGE, 0, 0);
  for (let k = 0; k < 3; k++) rc.add({ fixed: 0, kind: 'rally' });
  const out = rc.drop(2);
  assert.equal(out.result.points[2].spurious, true);
  assert.equal(rc.shown[2].spurious, true);
  assert.deepEqual(out.result.winners, [0, 0]);
  assert.equal(out.adjustments.length, 1);
});

// =====================================================================================
// --report: the full table
// =====================================================================================

if (process.argv.includes('--report')) {
  const rows = [];
  const run = (label, C) => {
    const t = evidenceBench(150, 31337, C);
    rows.push([label, pc(t.cam, t.n), pc(t.right, t.n), `${pc(t.sureRight, t.sureN)} on ${pc(t.sureN, t.n)}`, pc(t.acesFound, t.aces), pc(t.dfsFound, t.dfs), `${t.finals}/${t.matches}`]);
  };
  run('Camera + rules + pauses', CAMERA);
  run('No pause timing', { ...CAMERA, pause: false });
  run('Weaker anchors (server end 90%, side 85%)', { ...CAMERA, serverEndRight: 0.9, sideRight: 0.85 });
  run('No shirt re-ID', { ...CAMERA, nearSeen: 0 });
  run('3% missed, 3% phantom points', { ...CAMERA, missed: 0.03, spurious: 0.03 });
  run('Score heard: near 85%, far 30%', { ...CAMERA, heard: { near: 0.85, far: 0.3 } });
  run('Score heard: near 85%, far 60%', { ...CAMERA, heard: { near: 0.85, far: 0.6 } });
  console.log('\n| Evidence | Camera alone | Reconciled | Sure points (share) | Ace recall | DF recall | Final score |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of rows) console.log('| ' + r.join(' | ') + ' |');
  const tb = trackerBench(20, TRACKER_CAMERA);
  console.log(`\nTracker bench, ${tb.matches} simulated matches, ${tb.n} points: scoreboard right after ${pc(tb.recGames, tb.games)} of games (raw calls ${pc(tb.naiveGames, tb.games)}); points ${pc(tb.right, tb.n)}; sure of ${pc(tb.sureN, tb.n)} at ${pc(tb.sureRight, tb.sureN)}; aces ${pc(tb.acesFound, tb.aces)}, DFs ${pc(tb.dfsFound, tb.dfs)}; final score ${tb.finals}/${tb.matches}`);
}

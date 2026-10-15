/**
 * Geneva Tennis: score reconciliation. Contract: src/tennis/index.d.ts.
 *
 * The camera's line reads are evidence, not rulings. College players call their own lines
 * and the match goes the way they call it; this module works out the score the players are
 * actually playing, from everything a fence camera can see, and never argues with them.
 *
 * WHAT IT STANDS ON
 *  - The rules of tennis are a finite-state machine (score.js), so the score is the hidden
 *    state of a hidden Markov model and a match is a path through it. Decoding a noisy
 *    event stream through the scoring rules is Kolonias, Christmas & Kittler, "Tracking the
 *    evolution of a tennis match using hidden Markov models" (SSPR 2004), done for one
 *    camera on a fence instead of a broadcast feed.
 *  - Viterbi (1967) for the single most likely history, which is the score shown, and the
 *    forward-backward algorithm (Rabiner 1989) for each point's posterior, which is how sure
 *    that history is and which points a person should look at.
 *  - The anchors are the players' own conduct, which the rules make observable: who serves
 *    (changes every game), which half they serve from (deuce or ad, so the parity of points
 *    in the game), and when they change ends (after odd games, every 6 tiebreak points).
 *    Any single wrong winner inside a game changes the game's length or its server
 *    sequence, so the anchors expose it even when the camera was sure.
 *  - Points the camera missed and "points" it invented (a let, a warm-up ball) are the
 *    insertion and deletion edges of a profile HMM (Durbin et al. 1998), each with a small
 *    prior, so one dropped point cannot shift every point after it.
 *
 * WHAT IT WILL NOT DO
 *  - Overrule a person. A point a charter confirmed or entered is a hard constraint. If the
 *    confirmed points cannot all be true under the rules, it relaxes them only to report the
 *    conflict, never to change them.
 *  - Claim more than it saw. Every output carries its posterior; `ask` marks the points
 *    worth a tap.
 *
 * Private helpers carry the `_rc_` prefix: the tracker build concatenates src/tennis/*.js.
 */
import { MatchScore } from './score.js';

/** Tuning, all of it in one place. Each value is a probability with a stated meaning. */
export const RECONCILE_DEFAULTS = {
  /** A detection that was not a point: a let, a warm-up ball, a ball from the next court. */
  pSpurious: 0.01,
  /** A point the camera did not register at all. */
  pMissed: 0.01,
  /** How far a line read is trusted: it is mixed with a coin flip at this weight, so the
   *  players' call can always go the other way, and a closer ball still counts for less. */
  cameraTrust: 0.97,
  /** A line read at least this sure, decoded the other way, is a call worth noting. */
  questionable: 0.93,
  /** A decoded winner less likely than this is worth a charter's tap. */
  askBelow: 0.9,
  /** States whose likelihood falls this far (natural log) below the best are dropped. */
  prune: 12,
};

/**
 * How long players stand between one point and the next depends on what just happened
 * (ITF Rule 29: 25 s between points, 90 s at a changeover, 120 s at a set break; no rest
 * after the first game of a set). Rows: what the transition was; columns: the pause, in
 * the buckets <35 s, 35-70 s, 70-105 s, >105 s. Soft on purpose: college coaching happens
 * on changeovers and a toilet break is a long pause after nothing at all.
 */
const _rc_PAUSE = {
  point: [0.82, 0.13, 0.03, 0.02],
  game: [0.45, 0.42, 0.09, 0.04],
  rest: [0.06, 0.16, 0.55, 0.23],
  set: [0.04, 0.08, 0.3, 0.58],
};
function _rc_bucket(sec) {
  return sec < 35 ? 0 : sec < 70 ? 1 : sec < 105 ? 2 : 3;
}

const _rc_LOG_HALF = Math.log(0.5);
/**
 * A shown call is kept unless evidence moves it. Re-decoding at a changeover can find two
 * points whose evidence is symmetric (either could be the one the players called the other
 * way); without a preference the tie went to whichever the search met first, and a call
 * that had been right was flipped at 50%. This small weight breaks ties toward what was shown.
 */
const _rc_KEEP = Math.log(1.25);

function _rc_clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function _rc_lse(a, b) {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  const m = a > b ? a : b;
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
export function normalCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** The camera's line read as a probability the ball was in. margin > 0 is inside the line. */
function _rc_pIn(call) {
  return normalCdf(call.margin / Math.max(call.sigma, 1e-3));
}

/** The player the camera means by an end, in the score state `s`. */
function _rc_who(end, s) {
  return end === 'near' ? s.near : 1 - s.near;
}

/** Who struck the ball the camera read, as a player index in state `s`. */
function _rc_hitter(call, s) {
  return call.hitterEnd ? _rc_who(call.hitterEnd, s) : call.hitter;
}

/**
 * Probability player 0 won the rally, from the evidence alone, before any rule is applied.
 * The camera reports ends (the near player won), so the score state decides who that is.
 */
function _rc_p0(ev, s, o) {
  let p = 0.5;
  if (typeof ev.p0 === 'number') p = ev.p0;
  else if (typeof ev.pNear === 'number') p = s.near === 0 ? ev.pNear : 1 - ev.pNear;
  else if (ev.call) {
    const pIn = _rc_pIn(ev.call);
    p = _rc_hitter(ev.call, s) === 0 ? pIn : 1 - pIn;
  }
  // A mixture, not a clamp: with probability cameraTrust the camera's model of the ball holds,
  // otherwise the point went some other way (the players' call, a ball the camera mislaid).
  // A clamp flattened "in by 18 cm" and "in by 60 cm" to the same number, so when the rules
  // proved one call went the other way the decoder could not tell which.
  return o.cameraTrust * p + (1 - o.cameraTrust) * 0.5;
}

/** log P(observation | state) for a 0/1 observation reported with confidence `conf`. */
function _rc_obs(match, conf) {
  const c = _rc_clamp(conf, 0.5, 0.999);
  return Math.log(match ? c : 1 - c);
}

/** At a no-ad deciding point the receiver picks the side, so where the server stands says nothing. */
function _rc_sideFree(s) {
  const p = s.points;
  return !s.inTiebreak && s.format.noAd && p[0] === 3 && p[1] === 3;
}

/**
 * The same readings when the detection was not a point (an overhead, a let, a stray ball): the
 * stance and the end it shows have nothing to do with the score, so each one matches it by
 * chance, one time in two. Without this a spurious detection paid nothing for readings a real
 * point pays for, and a run of serves alternating deuce and ad exactly, as only a real game can,
 * was cheaper to delete than to keep.
 */
function _rc_preChance(ev, s) {
  const n = (ev.server ? 1 : 0) + (ev.serverEnd ? 1 : 0) + (ev.side && !_rc_sideFree(s) ? 1 : 0) + (ev.near ? 1 : 0) + (ev.announced ? 1 : 0);
  return n * _rc_LOG_HALF;
}

/** What the camera saw BEFORE the point, scored against the state it was played in. */
function _rc_pre(ev, s) {
  let l = 0;
  if (ev.server) l += _rc_obs(s.server === ev.server.who, ev.server.conf);
  if (ev.serverEnd) l += _rc_obs(s.server === _rc_who(ev.serverEnd.end, s), ev.serverEnd.conf);
  if (ev.side && !_rc_sideFree(s)) l += _rc_obs(s.side === ev.side.side, ev.side.conf);
  if (ev.near) l += _rc_obs(s.near === ev.near.who, ev.near.conf);
  // The server's own call of the score before the point (ITA: the set score before the first
  // point of a game, the point score before every other one). Server first, as spoken.
  if (ev.announced) {
    const a = ev.announced;
    const set = s.sets[s.sets.length - 1];
    const fresh = s.points[0] + s.points[1] === 0;
    const said = a.games ? fresh && set[s.server] === a.games[0] && set[1 - s.server] === a.games[1] : s.pointLabel() === a.points;
    l += _rc_obs(said, a.conf);
  }
  return l;
}

/**
 * What the camera (or a person) saw AFTER the point, scored against the move from `s` to `t`:
 * a change of ends, the length of the pause before the next point, a confirmed score.
 */
function _rc_post(ev, s, t) {
  let l = 0;
  if (ev.ends) l += _rc_obs((s.near !== t.near) === ev.ends.changed, ev.ends.conf);
  if (typeof ev.pauseAfter === 'number') {
    const setEnded = t.setNumber !== s.setNumber || t.matchWinner !== null;
    const gameEnded = setEnded || t.gameNumber !== s.gameNumber || t.inTiebreak !== s.inTiebreak;
    // a rest is due after odd games, except the first game of a set and inside a tiebreak
    const rest = !setEnded && gameEnded && s.near !== t.near && s.gameNumber > 1 && !s.inTiebreak;
    const row = setEnded ? _rc_PAUSE.set : rest ? _rc_PAUSE.rest : gameEnded ? _rc_PAUSE.game : _rc_PAUSE.point;
    l += Math.log(row[_rc_bucket(ev.pauseAfter)]);
  }
  if (ev.after) l += _rc_obs(t.setsLabel() === ev.after.sets, ev.after.conf);
  return l;
}

/**
 * The ways point `ev` can have gone when `server` served, with their log likelihoods.
 * kind is 'ace', 'df' or 'rally' (everything else). An ace is the server's point and a
 * double fault the receiver's by definition, which is where the kinds constrain the winner.
 */
function _rc_outcomes(ev, s, o, hard) {
  const server = s.server;
  const out = [];
  const fixed = ev.fixed === 0 || ev.fixed === 1 ? ev.fixed : null;
  if (fixed !== null && ev.kind) {
    const ok = ev.kind === 'ace' ? fixed === server : ev.kind === 'df' ? fixed !== server : true;
    out.push({ w: fixed, kind: ev.kind, lw: ok ? 0 : hard ? -Infinity : Math.log(1e-6) });
    return out;
  }
  const pAce = _rc_clamp(ev.ace || 0, 0, 0.98);
  const pDf = _rc_clamp(ev.df || 0, 0, 0.98 - pAce);
  const pRally = Math.max(1 - pAce - pDf, 1e-6);
  const p0 = _rc_p0(ev, s, o);
  if (pAce > 0) out.push({ w: server, kind: 'ace', lw: Math.log(pAce) });
  if (pDf > 0) out.push({ w: 1 - server, kind: 'df', lw: Math.log(pDf) });
  out.push({ w: 0, kind: 'rally', lw: Math.log(pRally * p0) });
  out.push({ w: 1, kind: 'rally', lw: Math.log(pRally * (1 - p0)) });
  if (fixed !== null) {
    const soft = Math.log(1e-6);
    for (const x of out) if (x.w !== fixed) x.lw = hard ? -Infinity : x.lw + soft;
  } else if (ev.keep === 0 || ev.keep === 1) {
    for (const x of out) if (x.w === ev.keep) x.lw += _rc_KEEP;
  }
  return out;
}

/** Every way detection `ev` can move the score from `s`. */
function _rc_edges(s, ev, o, hard) {
  const edges = [];
  const human = ev.fixed === 0 || ev.fixed === 1;
  // Not a point at all. A person never confirms a point that was not one.
  const pSpur = typeof ev.pSpurious === 'number' ? ev.pSpurious : o.pSpurious;
  if (!human) edges.push({ to: s, lw: Math.log(pSpur) + _rc_preChance(ev, s) + _rc_post(ev, s, s), lab: { spur: true } });
  if (s.matchWinner !== null) {
    // A person's entry after the match was won (a resent log, a format changed after play) still
    // has to land somewhere: it is kept as entered and changes nothing. Without this edge the
    // search had nowhere to go and the page failed to load the match.
    if (human) edges.push({ to: s, lw: Math.log(1e-6), lab: { w: ev.fixed, kind: ev.kind || 'rally' } });
    return edges;
  }
  const pre = _rc_pre(ev, s) + Math.log(1 - (human ? 0 : pSpur));
  const keep = Math.log(1 - o.pMissed);
  const miss = Math.log(o.pMissed) + _rc_LOG_HALF;
  for (const x of _rc_outcomes(ev, s, o, hard)) {
    if (x.lw === -Infinity) continue;
    const a = s.clone();
    a.pointWon(x.w);
    edges.push({ to: a, lw: pre + x.lw + keep + _rc_post(ev, s, a), lab: { w: x.w, kind: x.kind } });
    if (a.matchWinner !== null) continue;
    // A point the camera never saw, played between this detection and the next one.
    for (const y of [0, 1]) {
      const b = a.clone();
      b.pointWon(y);
      edges.push({
        to: b,
        lw: pre + x.lw + miss + _rc_post(ev, s, b),
        lab: { w: x.w, kind: x.kind, ins: y },
      });
    }
  }
  return edges;
}

/** Forward pass (sum and max at once), pruned. Returns null when no path survives. */
function _rc_forward(format, firstServer, nearAtStart, evidence, o, hard) {
  const s0 = new MatchScore(format, firstServer, nearAtStart);
  const root = { s: s0, a: 0, v: 0, b: -Infinity, bp: null, dead: false };
  const layers = [[root]];
  const edgeLayers = [];
  let cur = [root];
  for (let i = 0; i < evidence.length; i++) {
    const byKey = new Map();
    const es = [];
    for (const node of cur) {
      for (const e of _rc_edges(node.s, evidence[i], o, hard)) {
        if (e.lw === -Infinity) continue;
        const k = e.to.key();
        let n = byKey.get(k);
        if (!n) byKey.set(k, (n = { s: e.to, a: -Infinity, v: -Infinity, b: -Infinity, bp: null, dead: false }));
        n.a = _rc_lse(n.a, node.a + e.lw);
        if (node.v + e.lw > n.v) {
          n.v = node.v + e.lw;
          n.bp = { from: node, lab: e.lab };
        }
        es.push({ from: node, to: n, lw: e.lw, lab: e.lab });
      }
    }
    let next = [...byKey.values()];
    if (!next.length) return null;
    let amax = -Infinity;
    let vmax = -Infinity;
    for (const n of next) {
      if (n.a > amax) amax = n.a;
      if (n.v > vmax) vmax = n.v;
    }
    // ponytail: a fixed log-likelihood gap is the whole pruning policy. A state 1e-10 behind
    // the best is not coming back; if a real match ever proves otherwise, widen o.prune.
    next = next.filter((n) => {
      n.dead = n.a < amax - o.prune && n.v < vmax - o.prune;
      return !n.dead;
    });
    layers.push(next);
    edgeLayers.push(es);
    cur = next;
  }
  return { root, layers, edgeLayers };
}

/**
 * Decode the most likely match from per-detection evidence.
 *
 * Returns, for each detection in order: whether it was a real point, who won it, what kind
 * of point it was, how sure that is, whether a missed point followed it, and the notes a
 * coach should see. `winners` is the decoded list of real points, in play order.
 */
export function reconcile(format, firstServer, nearAtStart, evidence, options) {
  const o = { ...RECONCILE_DEFAULTS, ...(options || {}) };
  let conflict = false;
  let f = _rc_forward(format, firstServer, nearAtStart, evidence, o, true);
  if (!f) {
    // The confirmed points cannot all be true under the rules (a mis-tap, a wrong format).
    // Decode with them as near-certain instead of certain, and say so.
    conflict = true;
    f = _rc_forward(format, firstServer, nearAtStart, evidence, o, false);
  }
  const { root, layers, edgeLayers } = f;
  const last = layers[layers.length - 1];

  // Backward pass for the posteriors.
  for (const n of last) n.b = 0;
  for (let i = edgeLayers.length - 1; i >= 0; i--) {
    for (const e of edgeLayers[i]) {
      if (e.to.dead || e.to.b === -Infinity) continue;
      e.from.b = _rc_lse(e.from.b, e.lw + e.to.b);
    }
  }
  let logZ = -Infinity;
  for (const n of last) logZ = _rc_lse(logZ, n.a);

  // Viterbi path.
  let best = last[0];
  for (const n of last) if (n.v > best.v) best = n;
  const path = new Array(evidence.length);
  const before = new Array(evidence.length); // the score each detection was played in
  for (let n = best, i = evidence.length - 1; i >= 0; i--) {
    path[i] = n.bp.lab;
    before[i] = n.bp.from.s;
    n = n.bp.from;
  }

  const points = [];
  const winners = [];
  for (let i = 0; i < evidence.length; i++) {
    const lab = path[i];
    const ev = evidence[i];
    let pSpur = 0;
    const pWin = [0, 0];
    let pIns = 0;
    for (const e of edgeLayers[i]) {
      if (e.to.dead || e.to.b === -Infinity) continue;
      const p = Math.exp(e.from.a + e.lw + e.to.b - logZ);
      if (e.lab.spur) pSpur += p;
      else {
        pWin[e.lab.w] += p;
        if (e.lab.ins !== undefined) pIns += p;
      }
    }
    const human = ev.fixed === 0 || ev.fixed === 1;
    const conf = lab.spur ? pSpur : pWin[lab.w];
    const notes = [];
    let questionable = false;
    let close = false;
    if (ev.call && !lab.spur) {
      const pIn = _rc_pIn(ev.call);
      const hitter = _rc_hitter(ev.call, before[i]);
      const camWinner = pIn >= 0.5 ? hitter : 1 - hitter;
      const camSure = Math.max(pIn, 1 - pIn);
      const cm = Math.round(Math.abs(ev.call.margin) * 100);
      if (camWinner !== lab.w && camSure >= o.questionable) {
        questionable = true;
        notes.push(`Players' call stands. The camera read this ball ${pIn >= 0.5 ? 'in' : 'out'} by about ${cm} cm.`);
      } else if (camSure < 0.84) {
        close = true;
        notes.push(`Too close for the camera to call (within ${cm} cm).`);
      }
    }
    if (lab.spur) notes.push('Not counted: this did not play out as a point (a let, or a ball from warm-up).');
    if (lab.ins !== undefined) notes.push('The camera missed a point after this one; it was added to keep the score right.');
    points.push({
      i,
      server: before[i].server,
      near: before[i].near,
      spurious: !!lab.spur,
      winner: lab.spur ? null : lab.w,
      kind: lab.spur ? null : lab.kind,
      insertedAfter: lab.ins === undefined ? null : lab.ins,
      conf: human ? 1 : conf,
      pWin0: human ? (ev.fixed === 0 ? 1 : 0) : pWin[0] / Math.max(pWin[0] + pWin[1], 1e-12),
      pSpurious: pSpur,
      pMissedAfter: pIns,
      questionable,
      close,
      ask: !human && conf < o.askBelow,
      notes,
    });
    if (!lab.spur) winners.push(lab.w);
    if (lab.ins !== undefined) winners.push(lab.ins);
  }
  void root;
  return {
    points,
    winners,
    score: MatchScore.replay(format, firstServer, winners, nearAtStart),
    logLikelihood: best.v,
    conflict,
  };
}

/**
 * The live wrapper the tracker uses. Each new point is decided at once against the history
 * already shown; the history itself is only revisited at an anchor, a moment the players'
 * own conduct pins the score down: a new server stepping up (a game ended) or the players
 * changing ends. That is when a noted call gets resolved and the score readjusted, so the
 * scoreboard does not flicker on every ambiguous ball.
 */
export class Reconciler {
  constructor(format, firstServer, nearAtStart, options) {
    this.format = format;
    this.firstServer = firstServer;
    this.nearAtStart = nearAtStart;
    this.options = options || {};
    this.evidence = [];
    /** What has been shown, per detection: { spurious, winner, kind, insertedAfter }. */
    this.shown = [];
  }

  /** Evidence with every shown, unanchored decision pinned, so only the newest point is free. */
  _pinned() {
    return this.evidence.map((ev, i) => {
      const sh = this.shown[i];
      if (!sh || ev.fixed === 0 || ev.fixed === 1) return ev;
      if (sh.spurious) return { ...ev, p0: undefined, call: undefined, ace: 0, df: 0, _spur: true };
      return ev;
    });
  }

  /**
   * Is this detection the first point of a new game, as far as the camera can tell? The
   * players changed ends, or the serve now comes from the other end without them having
   * changed (the other player serving), or a person, or the pause before it was a
   * changeover's. These are the moments the score is pinned by conduct, not by line reads.
   */
  _anchor(i) {
    const ev = this.evidence[i];
    const prev = this.evidence[i - 1];
    if (!prev) return null;
    const sure = (x) => x && x.conf >= 0.8;
    if (sure(prev.ends) && prev.ends.changed) return 'ends';
    if (sure(prev.server) && sure(ev.server) && prev.server.who !== ev.server.who) return 'server';
    if (sure(prev.serverEnd) && sure(ev.serverEnd) && prev.serverEnd.end !== ev.serverEnd.end && !(prev.ends && prev.ends.changed)) return 'server';
    if (typeof prev.pauseAfter === 'number' && prev.pauseAfter >= 60) return 'pause';
    return null;
  }

  /**
   * Add the next detection. Returns the decision for it, and, when this detection is an
   * anchor, every earlier decision the anchor overturned.
   */
  add(ev) {
    this.evidence.push(ev);
    const i = this.evidence.length - 1;
    const anchor = this._anchor(i);
    // Decide the newest point against the shown history: the shown winners are pinned as if
    // a person had confirmed them, unless this is an anchor, when nothing is pinned.
    const evs = anchor
      ? this.evidence.map((e, j) => {
          const sh = this.shown[j];
          return sh && !sh.spurious && j !== i ? { ...e, keep: sh.winner } : e;
        })
      : this.evidence.map((e, j) => {
          const sh = this.shown[j];
          if (j === i || !sh || sh.spurious || e.fixed === 0 || e.fixed === 1) return e;
          return { ...e, fixed: sh.winner, kind: sh.kind };
        });
    const r = reconcile(this.format, this.firstServer, this.nearAtStart, evs, this.options);
    const adjustments = [];
    if (anchor) {
      for (let j = 0; j < i; j++) {
        const was = this.shown[j];
        const now = r.points[j];
        if (was.spurious !== now.spurious || was.winner !== now.winner || was.insertedAfter !== now.insertedAfter) {
          adjustments.push({ i: j, from: was, to: now, anchor });
        }
      }
      this.shown = r.points.map((p) => ({ spurious: p.spurious, winner: p.winner, kind: p.kind, insertedAfter: p.insertedAfter }));
    } else {
      const p = r.points[i];
      this.shown[i] = { spurious: p.spurious, winner: p.winner, kind: p.kind, insertedAfter: p.insertedAfter };
    }
    return { point: r.points[i], adjustments, anchor, result: r };
  }

  /** Forget the newest detection (an undo). */
  pop() {
    this.evidence.pop();
    this.shown.pop();
  }

  /** A person corrected detection `i`. Their word is final and applies at once. */
  fix(i, winner, kind) {
    return this._redo(i, { fixed: winner, kind: kind || this.evidence[i].kind });
  }

  /** A person says detection `i` was not a point of its own (it belonged to the one before). */
  drop(i) {
    return this._redo(i, { fixed: undefined, pSpurious: 1 });
  }

  _redo(i, patch) {
    this.evidence[i] = { ...this.evidence[i], ...patch };
    const r = reconcile(this.format, this.firstServer, this.nearAtStart, this.evidence, this.options);
    const adjustments = [];
    for (let j = 0; j < this.evidence.length; j++) {
      const was = this.shown[j];
      const now = r.points[j];
      if (was && (was.spurious !== now.spurious || was.winner !== now.winner || was.insertedAfter !== now.insertedAfter)) {
        adjustments.push({ i: j, from: was, to: now, anchor: 'person' });
      }
    }
    this.shown = r.points.map((p) => ({ spurious: p.spurious, winner: p.winner, kind: p.kind, insertedAfter: p.insertedAfter }));
    return { adjustments, result: r };
  }
}

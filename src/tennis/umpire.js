/**
 * Geneva Tennis: camera scoring. Contract: src/tennis/index.d.ts.
 *
 * Turns the camera's hits and bounces into points: where a point starts and ends, who
 * served and from which half, whether each serve was in, and which way the last ball went.
 * It decides nothing about the score. Everything it reports is EVIDENCE with a confidence,
 * for reconcile.js, which works out the score the players are actually playing.
 *
 * It sees ends, not people. The camera can tell the near-end player from the far-end one
 * with certainty and cannot tell Jordan from Eli; who is at which end is the score's
 * business (MatchScore.near), checked independently by shirt colour (PlayerReId below).
 *
 * The rules it applies are the Rules of Tennis (ITF Rules 2, 6-8, 12, 14, 24) as written,
 * and the uncertainty it reports is the line-calling lesson of Hawk-Eye (Owens, Harris &
 * Stennett, IV 2003): a bounce is a position with an error, and a call is the probability
 * that the error does not carry it across the line. The far baseline is ~27 m from a
 * 0.5x lens, so that error is real and is said out loud rather than rounded away.
 *
 * Coordinates are the court frame engine.js uses: metres, x across (0 on the centre mark),
 * y along, 0 at the camera-end baseline and 23.77 at the far one.
 *
 * Private helpers carry the `_um_` prefix: the tracker build concatenates src/tennis/*.js.
 */

const _um_L = 23.77;
const _um_S = 4.115;
const _um_NET = 11.885;
const _um_SVC = 6.4;

/** Timing, from the rules and from how college tennis is actually played. */
export const UMPIRE_DEFAULTS = {
  /** A served ball reaches its bounce well inside this (a 70 mph second serve takes ~1 s). */
  serveFlight: 1.6,
  /** From the toss (the trophy seen) to the contact: 0.6-1.3 s on the college match video. */
  serveContact: 0.8,
  /** A contact from the server's end this soon after the toss is the serve. */
  serveReach: 1.8,
  /**
   * How long after a bounce before calling the ball unreturned. Not "time to the receiver's
   * contact" (~0.5 s) but time for a reply to come back down on the other side (up to ~2.5 s
   * for a lob), because the contact is the thing most often missed and the reply's bounce is
   * what proves it happened. Closing sooner turned missed returns into phantom aces.
   */
  returnWindow: 2.6,
  /** A struck ball that has not bounced or been struck again by now went into the net or away. */
  flightWindow: 3.0,
  /** Nothing for this long after the last event: the point is over. */
  quiet: 3.5,
  /**
   * A point that went silent is only over once nothing has been seen for this long, and no point
   * starts sooner than this after the last one's ball while play goes on. The camera misses about
   * half the contacts: inside 80 filmed college points it saw nothing for over 2.6 s 57 times (up to
   * 9 s), and each gap closed the point and opened a new one mid-rally. A real next point is 10-25 s
   * away; 8 s merged points of a 10 s pause on the bench, 6 s did not. The demo (2.2 s pauses) sets 0.
   */
  between: 6,
  /** A second serve comes within this of the first fault, or the point was missed. */
  secondServeWait: 25,
  /** Distance behind the baseline that counts as standing to serve. */
  serveStance: 1.2,
  /** A contact read as a serve stands no further than this (m) inside the baseline (the feet's error),
   *  and within serveWide (m) of the centre line (the singles sideline is 4.1 m out). */
  serveIn: 0.3,
  /** A reply this late past its window is still play (a missed contact's ball landing); any later
   *  is held for rally rhythm (Umpire._hold). On the 80 college clips 1.5 cut 11 real rallies short, 2.5 cut 4;
   *  on the bench (knock-backs in half the pauses) it was 80.4% winners right against 79.2% without holding. */
  lateReply: 2.5,
  serveWide: 3,
  /** A point starts only after this long with no ball in play (ITF Rule 29 allows 25 s). */
  lull: 2.0,
  /** A point begun by a serve the camera could not tell from an overhead (see serve()) was no point:
   *  41 of 56 such calls on the three test videos, against ground truth (servetruth.py). Swept 14 Oct 2026
   *  (tracker-test/umpgrid.mjs): 0.73 to 0.65 took point errors 29 to 26 with the held-out window unchanged
   *  (9); 0.55 and below lose 3 held-out points. */
  contestedSpurious: 0.65,
  /** Bounce position error: sigma0 + perMetre x distance from the camera (m). */
  sigma0: 0.03,
  perMetre: 0.008,
  /** Where the camera stands, behind the near baseline (m). */
  cameraBack: 3.2,
  /** A serve's "bounce" this far (m) outside its box is not the serve's: a ball read after the return. */
  serveWild: 3,
  /** A rally bounce this sure to be out, on the near half, ends the point at once. Not on the far
   *  half: from a fence a deep far ball lands behind the net tape, and the far player's own contact
   *  1-3 m behind his baseline reads as a bounce there (indoor video: 4 of 12 far "outs" were right). */
  outSure: 0.95,
  /** ...but said only this long (s) after the bounce: a contact from that end within it means the
   *  "bounce" was the player striking the ball low behind his baseline, and play goes on (indoor
   *  video: 3 of 3 near "outs" 0.2-2.9 m behind the baseline were the far player's points; at 535.8 s
   *  the near contact came 0.15 s after the "bounce" and the rally ran three more shots). 0: at once. */
  outGrace: 0.4,
  /** How late (s) the page's contacts reach the camera behind its ticks: the flight reader names a
   *  contact only once the ball has turned (0.4 s on the indoor video, up to 1.3 s for a far one). */
  outLag: 1.0,
  /** A "bounce" further than this (m) behind either baseline, or outside a doubles sideline, is a
   *  misread, a ball in the air projected to the floor (indoor video: 20 and 26 m past the far
   *  baseline, 10 m behind the near one, 7.3 m wide). A winner's second bounce, which says it was not
   *  got back, lands up to the back fence or curtain (6-8 m on a college court): it stays. Sideways
   *  the next court starts ~3.7 m (12 ft) past the doubles sideline, and a dual match plays all of
   *  them at once: a bounce beyond that gap is the neighbours' ball. */
  roomBack: 8,
  roomWide: 3.6,
  /** Half the width of the court a rally ball must land in (m): the singles sideline, or 5.485 for
   *  doubles (the alleys are in). The serve box is the same in both. */
  courtHalf: _um_S,
  /** Set by the page while the score allows a no-ad deciding point (both players on 30 or more):
   *  there the receiver chooses the half, so a serve from the same half as the last one may be the
   *  next point. 1 = on. */
  halfFree: 0,
  /** ...and then a same-half serve is the second serve only this soon (s) after the first. The
   *  labelled college video: a second serve 2.0 s after its fault, the next point 9.6-25 s after the
   *  last one's serve (one 4.7 s). ponytail: a fixed gap; a quick unseen point still merges. */
  secondServeGap: 8,
  /** A ball that hits the net drops within this (m) of it. Down on the hitter's own side any deeper,
   *  the other player hit it back unseen. */
  netDrop: 3,
  /** A far bounce read behind the far baseline: its error widened this much (see outSure). */
  farDeep: 2.5,
  /** Who won when the camera saw the serve and nothing after it (no bounce, no return): the server,
   *  this often. On the indoor college video 7 of 10 such points; on the tour first-serve points
   *  are won ~70% and second-serve ~50%. */
  serverQuiet: 0.65,
  /** A struck ball never seen to land was the hitter's loss this often: into the net, or out of the
   *  picture (indoor video: the far player's, 3 of 3; the simulation bench, 97%). */
  noBounceLoss: 0.75,
  /** ...except the near player's, where the far court is hidden (farHidden): his deep ball came down
   *  behind the net tape, and not seen and not sent back it was mostly a winner (indoor video: 6 of 7). */
  noBounceLossHidden: 0.35,
  /** From this far down the court (m) the floor is hidden behind the net tape or seen only through
   *  the mesh: the camera's own geometry, set by the page once calibrated, as where the sightline
   *  over the tape meets the floor less 1.5 m. 22.2 on the indoor video (2.3 m up, 6.3 m back: the
   *  sightline lands at 23.7). Infinity sees it all (the simulation's camera). */
  farHidden: Infinity,
  /** A ball seen landing in and not seen sent back really ended the rally this often; otherwise the
   *  camera missed the return and the point went on unseen. A line read is the camera's best work;
   *  "not got back" is only as good as its view of contacts (about half of them on the indoor video,
   *  where these calls were right 7 times in 10). The reconciler weighs the point by it. */
  rallyEnded: 0.7,
};

/** The end of the court a y position is on. */
function _um_endOf(y) {
  return y < _um_NET ? 'near' : 'far';
}

/** Signed distance (m) inside the box [x0,x1]x[y0,y1]; negative is outside. */
function _um_inside(x, y, x0, x1, y0, y1) {
  return Math.min(x - x0, x1 - x, y - y0, y1 - y);
}

/** Which half the server stands on. The deuce court is the server's own right. */
export function serveSide(serverEnd, x) {
  const right = serverEnd === 'near' ? x > 0 : x < 0;
  return right ? 'deuce' : 'ad';
}

/** The service box diagonal from the server, as [x0, x1, y0, y1]. */
function _um_serviceBox(serverEnd, side) {
  const near = serverEnd === 'near';
  const y0 = near ? _um_NET : _um_NET - _um_SVC;
  const y1 = near ? _um_NET + _um_SVC : _um_NET;
  // Near server, deuce court (+x) serves across to the far box at x < 0, and so on.
  const neg = near ? side === 'deuce' : side === 'ad';
  return neg ? [-_um_S, 0, y0, y1] : [0, _um_S, y0, y1];
}

/** The court (half-width `half`, singles by default) on the far side of the net from the hitter, as [x0, x1, y0, y1]. */
function _um_rallyBox(hitterEnd, half = _um_S) {
  return hitterEnd === 'near' ? [-half, half, _um_NET, _um_L] : [-half, half, 0, _um_NET];
}

/** Margin (m, + inside) of a bounce against the service box diagonal from the server. */
export function serviceMargin(serverEnd, side, x, y) {
  const [x0, x1, y0, y1] = _um_serviceBox(serverEnd, side);
  return _um_inside(x, y, x0, x1, y0, y1);
}

/** Margin (m, + inside) of a rally bounce against the singles court on the far side of the net from the hitter. */
export function rallyMargin(hitterEnd, x, y) {
  const [x0, x1, y0, y1] = _um_rallyBox(hitterEnd);
  return _um_inside(x, y, x0, x1, y0, y1);
}

/**
 * A bounce's call against a box: the margin to the line that decides it, and that margin's error.
 * sigma is one number (m), or the tracker's [across, along]: a sideline is read on the first, a
 * baseline or service line on the second. From a fence the along error is several times the
 * across one (2.7 px a metre at the far baseline of the indoor video), and dividing a margin by
 * the pair as one number made every call NaN in the live app.
 */
function _um_call(x, y, [x0, x1, y0, y1], sigma) {
  const mx = Math.min(x - x0, x1 - x), my = Math.min(y - y0, y1 - y);
  const [sx, sy] = Array.isArray(sigma) ? sigma : [sigma, sigma];
  return mx / sx < my / sy ? { margin: mx, sigma: sx } : { margin: my, sigma: sy };
}

function _um_phi(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * The point-by-point state machine. Feed it hits, bounces and the clock; it hands back a
 * finished point whenever one ends.
 *
 *   hit({ t, end, x, y })     a racket contact; end is 'near' or 'far', x/y where the hitter stood
 *   bounce({ t, x, y, sigma }) a bounce on the court, in court metres; sigma (m) its error, if known
 *   tick(t)                   time passing with nothing seen
 *
 * Each returns null, or { evidence, draft } for a point that just ended.
 */
export class Umpire {
  constructor(options) {
    this.o = { ...UMPIRE_DEFAULTS, ...(options || {}) };
    this._new();
  }

  _new() {
    this.p = null; // the point in play, or null between points
    this.lastSeen = -Infinity; // the last hit or bounce of any kind
    this.playOn = null; // the last ball of a point that ended, while play goes on after it with no real pause
    this.pending = null; // a serve the body showed whose contact has not come yet
  }

  /**
   * A serve seen from the body (tracker/vision.js ServeWatch): { t (the toss), end, x, y }. The
   * surest sign that a point, or its second serve, is starting, and from which half: at the far
   * end the ball is often missed, and a first serve's fault with it. The contact from that end
   * seen within serveReach is this serve, whatever its stance or the lull. With none seen, the
   * serve goes on record at the toss + serveContact all the same, as soon as anything later (its
   * bounce, the return, the clock) shows the contact was missed. Returns a point this proves over
   * (a rally that never ended on camera), or null.
   */
  serve(s) {
    // a serve seen before this one whose contact never came (a fault into the net, a second serve 2 s later): on record first
    const before = this.pending ? this._served({ t: Math.min(this.pending.t + this.o.serveContact, s.t - 0.1), inferred: true }) : null;
    const p = this.p;
    // While play may still be going on (a rally open, or the last point's play not yet paused for
    // `between`), the camera cannot tell a serve from an overhead: tested against ground truth
    // (tracker-test/servetruth.py, 13 Oct 2026) on six facts it has (gaps since contacts and bounces
    // on either half, the feet of both players, where the next bounce lands), none separates them.
    // So it does not guess: the serve is taken and the point marked contested, carrying the measured
    // chance that it was no point at all (contestedSpurious), and reconcile.js decides it by the
    // rules of the score (who serves, from which half, when ends change, how long the pause was).
    const contested = p ? s.t - p.lastT < this.o.between && (p.phase === 'rally' || s.end !== p.serverEnd) : this._playingOn(s.t, false);
    s = { ...s, contested };
    if (!p) this.playOn = null;
    const out = p && p.phase === 'rally' && s.t - p.lastT > 1 ? this._ended(s.t, 'quiet') : null;
    this.pending = s;
    return before || out;
  }

  /**
   * After a point ends, is its play still going on at t? A rally the camera lost for longer than
   * the camera waits goes on being played: contacts and bounces inside the lines with no real pause
   * between them (`between` s). Until that pause comes, nothing starts a new point. inPlay: t is a
   * contact or a bounce inside the lines (not a server bouncing the ball), which carries the play on.
   */
  _playingOn(t, inPlay) {
    if (this.playOn === null) return false;
    if (t - this.playOn >= this.o.between) return (this.playOn = null), false;
    if (inPlay) this.playOn = t;
    return true;
  }

  /** The body's serve, on record at contact h (seen, or inferred), from where the server stood. */
  _served(h) {
    const s = this.pending;
    this.pending = null;
    h = { t: h.t, end: s.end, x: s.x, y: s.y, inferred: !!h.inferred };
    this.lastSeen = h.t;
    this.posing = true; // the bodies are being read: from now on a second serve is one they show
    const side = serveSide(h.end, h.x), sure = Math.abs(h.x) > 0.25;
    let p = this.p;
    // An open point that began on a guess (a ball read as a serve, no trophy) and never became a rally
    // was not a point: the serve the body shows starts the real one. On the college video every such
    // guess made while the bodies were read was a stray ball (3 of 3), one with a "fault" seen landing.
    if (p && !p.posed && p.phase !== 'rally') p = this.p = null;
    // The same server, from the SAME half, before the point ended: the second serve (the first was a
    // fault, seen or not). From the other half it is the next point: the rally before it ended unseen.
    // At a no-ad deciding point the receiver chooses the half (ITA H.6), so the same half proves
    // nothing there: only a serve soon after the first is its second serve.
    const sameHalf = (p?.side === side || !sure) && !(this.o.halfFree && p && h.t - p.lastHit.t > this.o.secondServeGap);
    if (p && p.serverEnd === h.end && p.serveNo === 1 && (p.phase === 'betweenServes' || p.phase === 'serve') && sameHalf) {
      if (p.phase === 'serve') { p.faults.push(null); p.serve1In = false; }
      p.phase = 'serve';
      p.serveNo = 2;
      p.lastHit = { ...h, kind: 'serve' };
      p.lastBounce = null;
      p.shots.push({ end: h.end, kind: 'serve', t: h.t, x: h.x, y: h.y });
      p.lastT = h.t;
      return null;
    }
    // a point still open is over: a second serve never seen landing was a double fault, anything else went quiet
    const out = !p ? null : p.serverEnd === h.end && p.serveNo === 2 && p.phase === 'serve' && p.side === side ? this._fault(null, h.t) : this._ended(h.t, 'quiet');
    if (s.contested) this.playOn = null;
    this._start(h);
    this.p.contested = !!s.contested;
    this.p.sideConf = sure ? 0.96 : 0.6;
    this.p.posed = true;
    return out;
  }

  /** A pending serve whose contact is now past (something later was seen at t): on record, inferred. */
  _servedBy(t) {
    const s = this.pending;
    return s && t > s.t + 0.5 ? this._served({ t: Math.min(s.t + this.o.serveContact, t - 0.3), inferred: true }) : null;
  }

  /**
   * Could this contact be a serve? From behind a baseline, struck overhead (when pose can
   * say; a baseline groundstroke from a metre behind the line is not), and for the first
   * serve of a point, after a lull: rallies do not pause, points do.
   */
  _serveLike(h, first) {
    // Behind the line (serveIn: the stance's own error), and near the centre mark: a far forehand struck
    // high from 0.4 m inside the baseline passed as a serve when 1.2 m inside counted (clip 9).
    const behind = h.end === 'near' ? h.y < this.o.serveIn : h.y > _um_L - this.o.serveIn;
    return behind && Math.abs(h.x) < this.o.serveWide && h.overhead !== false && (!first || h.t - this.lastSeen >= this.o.lull);
  }

  /** A struck ball came down on the far side of the net from where the last one did, with no
   *  contact seen in between: the receiver did hit it back. Credit the hit and carry on. */
  _inferReturn(b) {
    const p = this.p;
    const receiverEnd = p.lastHit.end === 'near' ? 'far' : 'near';
    if (p.phase === 'serve') {
      if (p.serveNo === 1 && p.serve1In === null) p.serve1In = true;
      p.phase = 'rally';
    }
    p.lastHit = { t: b.t, end: receiverEnd, x: b.x, y: receiverEnd === 'near' ? 0 : _um_L, kind: 'ground', inferred: true };
    p.lastBounce = null;
    p.shots.push({ end: receiverEnd, kind: 'ground', t: b.t, inferred: true });
  }

  sigmaAt(y) {
    return this.o.sigma0 + this.o.perMetre * (y + this.o.cameraBack);
  }

  _start(h) {
    this.p = {
      serverEnd: h.end,
      serverX: h.x,
      side: serveSide(h.end, h.x),
      serveNo: 1,
      serve1In: null,
      faults: [], // margin of each fault, or null for one that never landed (the net)
      phase: 'serve', // serve | betweenServes | rally
      lastHit: { ...h, kind: 'serve' },
      lastBounce: null, // the last bounce after the last hit
      shots: [{ end: h.end, kind: 'serve', t: h.t, x: h.x, y: h.y }],
      startT: h.t,
      lastT: h.t,
    };
  }

  /** While a first serve's fault waits for the second serve, the shadow point sees play too. */
  _shadow(h, isHit) {
    const p = this.p;
    if (!p || !p.alt) return;
    if (p.phase !== 'betweenServes') { p.alt = null; return; }   // the second serve came, or play resumed
    if (p.altDone) return;
    const r = isHit ? p.alt._hit(h) : p.alt._bounce(h);
    if (r) p.altDone = r;
  }

  /** The point as it stands, ended now: what the shadow saw by the time the second serve did not come. */
  _close() {
    const p = this.p;
    if (!p) return null;
    const how = p.lastBounce && !p.lastBounce.seed ? 'unreturned' : p.shots.some((s) => s.kind === 'ground') ? 'noBounce' : 'quiet';
    return this._ended(p.lastT, how);
  }

  hit(h) {
    this._shadow(h, true);
    const s = this.pending;
    if (s && h.end === s.end && h.t <= s.t + 0.2) return null;   // the toss itself, read as a contact
    if (s && h.end === s.end && h.t < s.t + this.o.serveReach) return this._served(h);
    const missed = this._servedBy(h.t);
    const held = this._hold(h, true);
    return held ? held.r || missed : this._hit(h) || missed;
  }

  /**
   * A point whose window ran out (its ball unreturned, or never landed) is waiting out its silence.
   * What comes now is held, not played: a ball knocked back to the server within `between` read as
   * play going on and could flip the winner. The point resumes only on rally rhythm: contacts from
   * both ends, or a contact, its bounce over the net, and another contact. Returns false, or { r }:
   * held, with r the point the resumed play ended, if it did.
   */
  _hold(e, isHit) {
    const p = this.p;
    if (!p || p.phase === 'betweenServes') return false;
    if (!p.held) {
      if (e.t - p.lastT <= (p.lastBounce ? this.o.returnWindow : this.o.flightWindow) + this.o.lateReply) return false;
      p.held = [];
    }
    p.held.push({ e, isHit });
    const hits = p.held.filter((x) => x.isHit).map((x) => x.e);
    const rhythm = hits.some((a) => hits.some((b) => b.end !== a.end))
      || p.held.some((x, i) => x.isHit && p.held.some((y, j) => j > i && !y.isHit && _um_endOf(y.e.y) !== x.e.end && p.held.some((z, k) => k > j && z.isHit)));
    if (!rhythm) return { r: null };
    const held = p.held;
    p.held = null;
    return { r: this._replay(held) };
  }

  _replay(held) {
    let r = null;
    for (const x of held || []) r = (x.isHit ? this._hit(x.e) : this._bounce(x.e)) || r;
    return r;
  }

  /** A sure out waiting out outGrace: returns the point it ends, or null (none pending, or still waiting). */
  _outOver(t) {
    const p = this.p;
    if (!p || p.outAt == null || t <= p.outAt + this.o.outGrace + this.o.outLag) return null;
    return this._ended(p.outAt, 'unreturned');
  }

  _hit(h) {
    if (this.p && this.p.outAt != null) {
      const p = this.p;
      if (h.end === _um_endOf(p.lastBounce.y) && h.t - p.outAt <= this.o.outGrace) { p.outAt = null; p.lastBounce = null; }   // it was this contact
      else { const r = this._ended(p.outAt, 'unreturned'); return this._hit(h) || r; }
    }
    const p = this.p;
    const first = !p;
    const serveLike = this._serveLike(h, first);
    if (!p) {
      // A point starts with a serve: an overhead contact from behind a baseline, after a lull.
      // Any other contact between points is a ball knocked back, or the camera's noise: it
      // does not postpone that lull (one stray far contact kept rejecting the next serve).
      if (this._playingOn(h.t, true) || !serveLike) return null;
      this.lastSeen = h.t;
      this._start(h);
      return null;
    }
    this.lastSeen = h.t;
    if (p.phase === 'betweenServes') {
      if (h.end !== p.serverEnd) {
        // Receivers knock faults back all the time, so a return proves nothing when the fault
        // was SEEN landing out. When it was only inferred (no bounce seen at all), it does:
        // the serve was in and its bounce was missed.
        if (p.faults[p.faults.length - 1] !== null) return null;
        p.faults.pop();
        if (p.serveNo === 1) p.serve1In = true;
        p.phase = 'rally';
        p.lastHit = { ...h, kind: 'ground' };
        p.lastBounce = null;
        p.shots.push({ end: h.end, kind: 'ground', t: h.t, x: h.x, y: h.y });
        p.lastT = h.t;
        return null;
      }
      if (serveLike && !this.posing) {
        p.phase = 'serve';
        p.serveNo = 2;
        p.lastHit = { ...h, kind: 'serve' };
        p.lastBounce = null;
        p.shots.push({ end: h.end, kind: 'serve', t: h.t, x: h.x, y: h.y });
        p.lastT = h.t;
        return null;
      }
      // The server striking from well inside the court: nobody serves or knocks a ball back
      // from there, so the rally went on. When the fault was only assumed (no landing seen),
      // the serve was in and returned; the camera missed both. Credit the return, carry on.
      // While the bodies are read, a second serve is one they show: any contact from the server's end
      // after a fault that was only assumed means the same (on the college match, two rallies read as
      // double faults this way).
      const inside = h.end === 'near' ? h.y > this.o.serveStance + 1 : h.y < _um_L - this.o.serveStance - 1;
      if ((inside || this.posing) && p.faults[p.faults.length - 1] === null) {
        p.faults.pop();
        if (p.serveNo === 1) p.serve1In = true;
        p.phase = 'serve';
        this._inferReturn({ t: p.lastHit.t + this.o.serveFlight, x: 0 });
        // falls through: this contact is the next rally hit, from the other end than that return
      } else return null; // a ball knocked back to the server, not a serve
    }
    if (h.end === p.lastHit.end) {
      // The same end twice: a serve re-hit after a missed fault, or a bounce we did not see.
      // Treat a second contact from the server's stance as the next serve.
      if (p.phase === 'serve' && serveLike && !this.posing && h.t - p.lastHit.t > this.o.serveFlight) {
        p.faults.push(null);
        if (p.serveNo === 1) {
          p.serve1In = false;
          p.serveNo = 2;
          p.lastHit = { ...h, kind: 'serve' };
          p.lastBounce = null;
          p.shots.push({ end: h.end, kind: 'serve', t: h.t, x: h.x, y: h.y });
          p.lastT = h.t;
          return null;
        }
      }
      // Its ball was SEEN landing on the other side, and now this end strikes again: the other
      // end returned it, unseen (a ball does not come back on its own; the far player's contact
      // is the one the camera misses most). Credit that return and read this as a rally hit.
      if (p.lastBounce && _um_endOf(p.lastBounce.y) !== h.end && h.t - p.lastBounce.t > 0.5) this._inferReturn(p.lastBounce);
      else return null;
    }
    // The other end struck it: the serve was returned, or the rally goes on.
    if (p.phase === 'serve') {
      if (p.serveNo === 1 && p.serve1In === null) p.serve1In = true;
      p.phase = 'rally';
    }
    p.lastHit = { ...h, kind: 'ground' };
    p.lastBounce = null;
    p.shots.push({ end: h.end, kind: 'ground', t: h.t, x: h.x, y: h.y });
    p.lastT = h.t;
    return null;
  }

  bounce(b) {
    this._shadow(b, false);
    const missed = this._servedBy(b.t);
    const held = this._hold(b, false);
    return held ? held.r || missed : this._bounce(b) || missed;
  }

  _bounce(b) {
    if (this.p && this.p.outAt != null) { const r = this._ended(this.p.outAt, 'unreturned'); return this._bounce(b) || r; }   // the out ball landing again
    if (b.y < -this.o.roomBack || b.y > _um_L + this.o.roomBack || Math.abs(b.x) > _um_S + 1.37 + this.o.roomWide) return null;
    const p = this.p;
    const lull = b.t - this.lastSeen >= this.o.lull && !(p || this._playingOn(b.t, Math.abs(b.x) <= _um_S + 1.37 && b.y >= 0 && b.y <= _um_L));
    this.lastSeen = b.t;
    if (!p && lull) {
      // The serve contact was missed but its bounce was not: a ball landing in a service box
      // after a lull is a serve, from the other end, and the box says which half it came from.
      const end = _um_endOf(b.y) === 'near' ? 'far' : 'near';
      for (const side of ['deuce', 'ad']) {
        if (serviceMargin(end, side, b.x, b.y) > -0.3) {
          const x = (side === 'deuce') === (end === 'near') ? 0.75 : -0.75;
          this._start({ t: b.t - 0.6, end, x, y: end === 'near' ? 0 : _um_L, inferred: true });
          this.p.sideConf = 0.8;
          // Between points players knock balls back to the server, and one can land in a box.
          // A point started this way may not be a point at all; the reconciler weighs that.
          this.p.inferredStart = true;
          break;
        }
      }
    }
    const q = this.p;
    if (!q || q.phase === 'betweenServes') return null;
    let sigma = b.sigma ?? this.sigmaAt(b.y); // the tracker's own error for this bounce, when it has one
    if (b.y > _um_L) sigma = Array.isArray(sigma) ? [sigma[0], sigma[1] * this.o.farDeep] : sigma * this.o.farDeep;
    q.lastT = b.t;
    if (q.lastBounce && _um_endOf(b.y) !== _um_endOf(q.lastBounce.y)) this._inferReturn(b);
    else if (q.phase === 'rally' && !q.lastBounce && _um_endOf(b.y) === q.lastHit.end && Math.abs(b.y - _um_NET) > this.o.netDrop) this._inferReturn(b);
    return this._bounceIn(q, b, sigma);
  }

  _bounceIn(p, b, sigma) {
    if (p.phase === 'serve') {
      if (p.lastBounce) return this._ended(b.t, 'unreturned'); // second bounce: ace
      if (_um_endOf(b.y) === p.serverEnd) {
        // Landed on the server's own side: into the net. A fault.
        return this._fault(null, b.t);
      }
      const { margin, sigma: s } = _um_call(b.x, b.y, _um_serviceBox(p.serverEnd, p.side), sigma);
      if (margin < -this.o.serveWild) return null;
      if (margin < 0 && _um_phi(margin / s) < 0.5) return this._fault({ margin, sigma: s }, b.t, b);
      p.lastBounce = { ...b, margin, sigma: s, serve: true };
      if (p.serveNo === 1) p.serve1In = true;
      return null;
    }
    // Rally.
    if (p.lastBounce) {
      // A second bounce before any reply: the ball was not got back.
      return this._ended(b.t, 'unreturned');
    }
    if (_um_endOf(b.y) === p.lastHit.end) {
      // The ball came down on the hitter's own side: it did not clear the net.
      p.lastBounce = { ...b, margin: -1, sigma: Array.isArray(sigma) ? sigma[1] : sigma, net: true };
      return this._ended(b.t, 'net');
    }
    const { margin, sigma: s } = _um_call(b.x, b.y, _um_rallyBox(p.lastHit.end, this.o.courtHalf), sigma);
    p.lastBounce = { ...b, margin, sigma: s };
    // Out beyond doubt: the point is over now, and a ball knocked back after it cannot turn it.
    if (margin < 0 && b.y < _um_NET && 1 - _um_phi(margin / s) >= this.o.outSure) {
      if (!(this.o.outGrace > 0)) return this._ended(b.t, 'unreturned');
      p.outAt = b.t;   // over unless that end strikes the ball within outGrace (_outOver)
    }
    return null;
  }

  tick(t) {
    if (this.pending && t > this.pending.t + this.o.serveReach) return this._served({ t: this.pending.t + this.o.serveContact, inferred: true });
    const p = this.p;
    if (!p) return null;
    const since = t - p.lastT;
    if (p.phase === 'betweenServes') {
      if (since > this.o.secondServeWait) return this._ended(t, 'lost'); // the second serve was missed
      return null;
    }
    if (p.phase === 'serve' && !p.lastBounce && since > this.o.serveFlight) return this._fault(null, t);
    const out = this._outOver(t);
    if (out) return out;
    // over when the window ran out, but said so only once the point has stayed silent long enough;
    // what was held meanwhile (no rally rhythm) then happened between points
    const over = (w, how) => {
      if (since <= Math.max(w, this.o.between)) return null;
      const held = p.held, r = this._ended(p.lastT + w, how);
      this._replay(held); // ponytail: a point these alone start and end is dropped; one held event never does
      return r;
    };
    if (p.lastBounce && since > this.o.returnWindow) return over(this.o.returnWindow, 'unreturned');
    if (!p.lastBounce && since > this.o.flightWindow) return over(this.o.flightWindow, 'noBounce');
    if (since > this.o.quiet) return over(this.o.quiet, 'quiet');
    return null;
  }

  _fault(m, t, b) {
    const p = this.p;
    p.faults.push(m);
    if (p.serveNo === 1) {
      p.serve1In = false;
      p.phase = 'betweenServes';
      p.lastBounce = null;
      p.lastT = t;
      // The camera's fault is not the players': they call their own lines, and a serve the camera
      // read long or never saw land may have been in and played. Until the second serve comes, a
      // shadow of the point, as if the serve were in, follows everything after it; if none comes,
      // that is the point that was played (_ended). Not for a serve into the net, which is plain.
      if (!b || _um_endOf(b.y) !== p.serverEnd) {
        const alt = new Umpire(this.o), h = p.lastHit;
        alt._start({ t: h.t, end: h.end, x: h.x, y: h.y });
        Object.assign(alt.p, { phase: 'rally', serve1In: true, side: p.side, sideConf: p.sideConf, posed: p.posed, startT: p.startT, inferredStart: p.inferredStart, lastBounce: b ? { ...b, margin: 0, sigma: m.sigma, serve: true, seed: true } : null });
        p.alt = alt;
      }
      return null;
    }
    return this._ended(t, 'df');
  }

  /**
   * The point is over. Report what the camera saw, as probabilities.
   * how: 'df' | 'unreturned' (bounced and not struck back) | 'net' | 'noBounce' | 'quiet' | 'lost'
   */
  _ended(t, how) {
    const p = this.p;
    if (p.alt && p.phase === 'betweenServes') {
      // No second serve came: the first was in after all, and the shadow followed the point played.
      const a = p.alt, r = p.altDone || a._close();
      this.p = null;
      this.playOn = Math.max(p.lastT, r.draft.endT);
      return r;
    }
    this.p = null;
    this.playOn = p.lastT;
    const server = p.serverEnd;
    const ev = {
      serverEnd: { end: server, conf: 0.95 },
      // Within a quarter metre of the centre mark the half is a guess.
      side: { side: p.side, conf: p.sideConf || (Math.abs(p.serverX) > 0.25 ? 0.92 : 0.6) },
    };
    if (p.inferredStart) ev.pSpurious = 0.25;
    if (p.contested) ev.pSpurious = this.o.contestedSpurious;
    const lb = p.lastBounce;
    const hitterEnd = p.lastHit.end;
    const rallyShots = p.shots.filter((s) => s.kind === 'ground').length;
    let outcome;
    let endedByEnd;
    let winnerEnd;
    if (how === 'lost') {
      // A first-serve fault, then nothing seen for the length of a point: the camera has no
      // idea who won it, and says so (no rally evidence at all).
      outcome = 'unseen';
      endedByEnd = server;
      winnerEnd = null;
    } else if (how === 'df') {
      // How sure the second serve was out: a net is plain, a long or wide serve has a margin.
      const f = p.faults[p.faults.length - 1];
      const pOut = f ? 1 - _um_phi(f.margin / f.sigma) : 0.9;
      // Measured on the tracker bench: 90% of called double faults were. A missed bounce or a
      // missed return can make an in serve look like a fault.
      ev.df = Math.min(0.88, pOut);
      ev.pNear = server === 'near' ? 0.1 : 0.9;
      outcome = 'df';
      endedByEnd = server;
      winnerEnd = server === 'near' ? 'far' : 'near';
    } else if (p.phase === 'serve' && rallyShots === 0 && lb && lb.serve) {
      // In, and never struck back: an ace by the definition the charter uses.
      const pIn = _um_phi(lb.margin / lb.sigma);
      ev.ace = Math.min(0.95, pIn * 0.95);
      ev.call = { hitterEnd: server, margin: lb.margin, sigma: lb.sigma };
      outcome = 'ace';
      endedByEnd = server;
      winnerEnd = server;
    } else if (lb && !lb.net && !lb.seed) {
      // The last ball bounced: in, and not got back (a winner) or out (an error).
      ev.call = { hitterEnd, margin: lb.margin, sigma: lb.sigma };
      const pIn = _um_phi(lb.margin / lb.sigma);
      outcome = pIn >= 0.5 ? 'winner' : 'ue';
      if (pIn >= 0.5) { const pH = this.o.rallyEnded * pIn + (1 - this.o.rallyEnded) * 0.5; ev.pNear = hitterEnd === 'near' ? pH : 1 - pH; }
      endedByEnd = hitterEnd;
      winnerEnd = pIn >= 0.5 ? hitterEnd : hitterEnd === 'near' ? 'far' : 'near';
      if (how === 'quiet') ev.call.sigma *= 2; // play stopped without the ball being seen to die
    } else if (lb && lb.net) {
      ev.pNear = hitterEnd === 'near' ? 0.2 : 0.8; // measured 75% (few samples): a bounce can be misassigned
      outcome = 'ue';
      endedByEnd = hitterEnd;
      winnerEnd = hitterEnd === 'near' ? 'far' : 'near';
    } else if (rallyShots === 0) {
      // The serve, and nothing after it the camera could use: no bounce, no return. An ace, a return
      // in the net, or a whole rally it missed. Said for what it is (unseen), with the server's odds.
      const q = this.o.serverQuiet;
      ev.pNear = server === 'near' ? q : 1 - q;
      outcome = 'unseen';
      endedByEnd = server;
      winnerEnd = server;
    } else {
      // Struck and never seen to land: into the net, or long and out of view behind the camera.
      // Both are the hitter's loss, unless his ball came down where the camera cannot see the floor.
      const q = hitterEnd === 'near' && this.o.farHidden < _um_L ? this.o.noBounceLossHidden : this.o.noBounceLoss, lost = q >= 0.5;
      ev.pNear = hitterEnd === 'near' ? 1 - q : q;
      outcome = lost ? 'ue' : 'winner';
      endedByEnd = hitterEnd;
      winnerEnd = lost === (hitterEnd === 'near') ? 'far' : 'near';
    }
    const draft = {
      serverEnd: server,
      side: p.side,
      serve1In: p.serveNo === 1 ? p.serve1In !== false : false,
      serveNo: p.serveNo,
      outcome,
      winnerEnd,
      endedByEnd,
      rally: outcome === 'df' ? 0 : 1 + rallyShots,
      how,
      startT: p.startT,
      endT: t,
      serveT: p.shots.filter((s) => s.kind === 'serve').pop().t, // the last serve's contact, for Hindsight
      bounce: lb ? { x: lb.x, y: lb.y, margin: lb.margin, sigma: lb.sigma } : null,
    };
    return { evidence: ev, draft };
  }
}

/**
 * Hindsight, after camera scoring. The camera decides as the ball goes, one event at a time, and an
 * event it takes at face value (a stray "bounce", a missed contact) can turn the whole point. Once
 * a point is closed its whole event list is known, so it is read again: every hit and bounce since
 * the last serve is either part of one legal point (serve, its bounce in the diagonal box, then
 * hit and bounce alternating ends; ITF Rules 12-14, 24) or clutter, and the reading that explains
 * the events best (Viterbi over shot index x bounce seen, with each event's sigma and each kind's
 * detection rate as costs) gives the winner. A point the camera closed, followed by a "serve" too
 * soon after its last ball for a real next point (ITF Rule 29; points are 10-25 s apart), is read
 * as one point with the next.
 *
 * Offline for now: it hands each point back when the NEXT one closes (or at flush()), since only
 * then can it tell whether the two merge.
 */
export const HINDSIGHT_DEFAULTS = {
  /** How often the camera sees a contact, by end (the far one is missed about half the time). */
  seenHit: { near: 0.7, far: 0.5 },
  /** ...and a bounce. */
  seenBounce: 0.65,
  /** The cost of calling an event clutter (a knock-back, the next court, a misread). */
  clutter: 0.12,
  /** A ball struck before it bounced. */
  volley: 0.15,
  /** A ball read out and played on anyway: the players' call, or the camera's error. */
  playedOut: 0.2,
  /**
   * A "serve" this soon (s) after the last ball the reading kept of the point before is play going
   * on (an overhead read as a serve). 2-5 s all help on the bench; 6 swallows real serves, since the
   * server's own pre-serve bounces and knock-backs are read as the point before's last balls.
   */
  mergeGap: 4,
  /** Re-decide only `merge` (0) or also the winner (1). */
  rewin: 1,
};

function _um_lse(a, b) {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  const m = a > b ? a : b;
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

/**
 * The most likely legal reading of one point's events. evs: hits { t, end, y } and bounces
 * { t, x, y, sigma } after the serve at serveT, in time order. Returns { pNear, last } (the time
 * of the last event the reading kept).
 */
function _um_decode(evs, serverEnd, side, serveT, u, h) {
  const o = u.o, L = Math.log, other = (e) => (e === 'near' ? 'far' : 'near');
  const hitter = (k) => (k % 2 ? other(serverEnd) : serverEnd);
  const missB = L(h.volley + (1 - h.volley) * (1 - h.seenBounce));
  const missH = (k) => L(1 - h.seenHit[hitter(k)]);
  const played = (pIn) => L((1 - h.playedOut) * pIn + h.playedOut);
  // leaving shot k for a later one: its bounce kept (it was in, it was played) or missed
  const leave = (s) => (s.b ? played(s.pIn) : missB);
  const pInAt = (k, b) => {
    let sg = b.sigma ?? u.sigmaAt(b.y);
    if (b.y > _um_L) sg = Array.isArray(sg) ? [sg[0], sg[1] * o.farDeep] : sg * o.farDeep;
    const box = k === 0 ? _um_serviceBox(serverEnd, side) : _um_rallyBox(hitter(k), o.courtHalf);
    const { margin, sigma } = _um_call(b.x, b.y, box, sg);
    return _um_phi(margin / sigma);
  };
  let S = new Map([['0,0,0', { k: 0, b: 0, net: 0, pIn: 0, hitT: serveT, lastT: serveT, lw: 0, last: serveT }]]);
  const put = (M, s) => {
    const key = `${s.k},${s.b},${s.net}`, q = M.get(key);
    if (!q || s.lw > q.lw) M.set(key, s);
  };
  for (const e of evs) {
    const M = new Map(), isHit = !!e.end;
    for (const s of S.values()) {
      put(M, { ...s, lw: s.lw + L(h.clutter) });
      if (s.net || s.b === 2) continue; // the point is over: anything more is between points
      if (isHit) {
        if (e.y < -o.roomBack || e.y > _um_L + o.roomBack) continue;
        for (let k = s.k + 1; k <= s.k + 3; k++) {
          if (hitter(k) !== e.end) continue;
          const steps = k - s.k, dt = e.t - s.hitT;
          if (dt < 0.6 * steps || dt > 3.5 * steps) continue;
          let lw = s.lw + leave(s) + L(h.seenHit[e.end]);
          for (let j = s.k + 1; j < k; j++) lw += missH(j) + missB;
          put(M, { k, b: 0, net: 0, pIn: 0, hitT: e.t, lastT: e.t, lw, last: e.t });
        }
        continue;
      }
      if (e.y < -o.roomBack || e.y > _um_L + o.roomBack || Math.abs(e.x) > _um_S + 1.37 + o.roomWide) continue;
      // the second bounce of the ball in play: not got back
      if (s.b === 1 && _um_endOf(e.y) === _um_endOf(s.lastY) && e.t - s.lastT > 0.25 && e.t - s.lastT < 2.5)
        put(M, { ...s, b: 2, lw: s.lw + L(h.seenBounce), lastT: e.t, last: e.t });
      for (let k = s.k; k <= s.k + 2; k++) {
        if (k === s.k && s.b) continue;
        const steps = k - s.k, dt = e.t - s.hitT;
        if (dt < 0.25 + 0.6 * steps || dt > 2.5 + 3.5 * steps) continue;
        let lw = s.lw + L(h.seenBounce);
        if (k > s.k) lw += leave(s) + missH(k);
        for (let j = s.k + 1; j < k; j++) lw += missH(j) + missB;
        const hitT = k === s.k ? s.hitT : e.t - 0.8;
        if (_um_endOf(e.y) !== hitter(k)) put(M, { k, b: 1, net: 0, pIn: pInAt(k, e), hitT, lastT: e.t, lastY: e.y, lw, last: e.t });
        else if (k > 0 && Math.abs(e.y - _um_NET) <= o.netDrop) put(M, { k, b: 0, net: 1, pIn: 0, hitT, lastT: e.t, lw: lw + L(0.3), last: e.t }); // into the net
      }
    }
    S = M;
  }
  // how it ended, from each reading: P(the last hitter won)
  let near = -Infinity, all = -Infinity, best = null;
  for (const s of S.values()) {
    const by = hitter(s.k);
    let pH, lw = s.lw;
    if (s.net) pH = 0.2;
    else if (s.b === 2) pH = 0.95 * s.pIn + 0.05 * (1 - s.pIn);
    else if (s.b === 1) pH = o.rallyEnded * s.pIn + (1 - o.rallyEnded) * 0.5;
    else {
      lw += L(1 - h.seenBounce);
      pH = s.k === 0 ? o.serverQuiet : 1 - (by === 'near' && o.farHidden < _um_L ? o.noBounceLossHidden : o.noBounceLoss);
    }
    const pN = by === 'near' ? pH : 1 - pH;
    near = _um_lse(near, lw + L(Math.max(pN, 1e-9)));
    all = _um_lse(all, lw);
    if (!best || lw > best.lw) best = s;
  }
  return { pNear: Math.exp(near - all), last: best.last };
}

export class Hindsight {
  constructor(umpire, options) {
    this.u = umpire;
    this.h = { ...HINDSIGHT_DEFAULTS, ...(options || {}) };
    this.evs = []; // hits and bounces, recent
    this.held = null; // the last closed point, until the next one says whether they merge
  }

  get o() {
    return this.u.o;
  }

  serve(s) {
    return this._took(this.u.serve(s));
  }

  hit(e) {
    this.evs.push(e);
    return this._took(this.u.hit(e));
  }

  bounce(e) {
    this.evs.push(e);
    return this._took(this.u.bounce(e));
  }

  tick(t) {
    return this._took(this.u.tick(t));
  }

  /** The point still held, at the end of the recording. */
  flush() {
    const r = this.held;
    this.held = null;
    return r;
  }

  _took(r) {
    if (!r) return null;
    const d = r.draft;
    r = this._reread(r, d.serveT, d.serverEnd, d.side);
    const prev = this.held;
    if (prev && this.h.mergeGap > 0 && d.serveT - prev.last < this.h.mergeGap && !(d.how === 'df' || d.how === 'lost')) {
      // one point: the first one's serve, read through to the end of the second
      this.held = this._reread({ evidence: { ...prev.evidence }, draft: { ...prev.draft, endT: d.endT, how: d.how } }, prev.draft.serveT, prev.draft.serverEnd, prev.draft.side, true);
      return null;
    }
    this.held = r;
    return prev;
  }

  _reread(r, serveT, serverEnd, side, merged) {
    const d = r.draft;
    this.evs = this.evs.filter((e) => e.t > d.endT - 120);
    const evs = this.evs.filter((e) => e.t > serveT + 0.2 && e.t <= d.endT + 0.01);
    const { pNear, last } = _um_decode(evs, serverEnd, side, serveT, this.u, this.h);
    r = { ...r, last };
    if (d.how === 'df' || d.how === 'lost' || !(this.h.rewin || merged)) return r;
    r.evidence = { ...r.evidence, pNear };
    r.draft = { ...d, winnerEnd: pNear >= 0.5 ? 'near' : 'far', hindsight: true };
    return r;
  }
}

/**
 * Who is at the camera end, from the colour of the near player's shirt (colour indexing,
 * Swain & Ballard 1991). College singles is one team's colours against another's, which is
 * exactly the case where a mean torso colour separates two people reliably.
 *
 * It learns each player's colour from points whose ends are not in doubt, and answers with a
 * confidence from how much nearer one learned colour is than the other.
 */
export class PlayerReId {
  constructor() {
    this.sig = [null, null];
    this.n = [0, 0];
  }

  /** Teach it: `who` was at the near end and their torso averaged `rgb`. */
  learn(who, rgb) {
    const k = Math.min(this.n[who], 30);
    const s = this.sig[who];
    this.sig[who] = s ? s.map((c, i) => (c * k + rgb[i]) / (k + 1)) : rgb.slice();
    this.n[who] += 1;
  }

  ready() {
    return this.n[0] >= 3 && this.n[1] >= 3;
  }

  /** { who, conf } for the near player, or null until both players have been seen. */
  classify(rgb) {
    if (!this.ready()) return null;
    const d = this.sig.map((s) => Math.hypot(s[0] - rgb[0], s[1] - rgb[1], s[2] - rgb[2]));
    const sep = Math.hypot(...this.sig[0].map((c, i) => c - this.sig[1][i]));
    if (sep < 25) return null; // the two shirts are too alike to tell apart
    const who = d[0] <= d[1] ? 0 : 1;
    // Logistic in the difference of distances, scaled by how far apart the two shirts are.
    const z = ((d[1 - who] - d[who]) / sep) * 6;
    return { who, conf: Math.min(0.99, 1 / (1 + Math.exp(-z))) };
  }
}

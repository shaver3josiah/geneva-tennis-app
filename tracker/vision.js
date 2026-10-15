/* tracker/vision.js — seeing the ball and the two bodies.
 *
 * BALL. A three-frame difference (the ball is where THIS frame differs from BOTH of the two
 * before it, which erases the ghost of where it just was) gated by an optic-yellow colour
 * score, then connected components, then a constant-acceleration track in image space.
 * It is the classical cousin of TrackNet's three-frame input, small enough for a phone.
 *
 * BODIES. Two MediaPipe Pose Landmarker instances. One reads the full frame for the NEAR
 * player; the other reads an up-scaled crop of the far half for the FAR player, who is
 * only ~5% of the frame height through a 0.5x lens. Separate detectors, separate
 * identities: the foreground and background players can never be swapped by the model.
 */

import { CT, clamp } from './engine.js';
import { FlightTracker } from './flight.js';
import { ballScore } from './ballnet.js';

// ------------------------------------------------------------------------------- ball
export class BallDetector {
  constructor() { this.prev1 = null; this.prev2 = null; this.w = 0; this.h = 0; this.lab = null; this.list = null; this.n = 0; this.ring = []; this.ri = 0; }
  reset() { this.prev1 = this.prev2 = null; }
  /**
   * img: ImageData at detection size. roi: [x0,y0,x1,y1] in detection px. exclude: boxes
   * (bodies) to ignore. Returns candidates in detection px.
   */
  detect(img, roi, exclude = [], opts = {}) {
    const { width: w, height: h, data } = img;
    if (w !== this.w || h !== this.h) { this.w = w; this.h = h; this.prev1 = this.prev2 = null; this.lab = new Int32Array(w * h); this.list = new Int32Array(w * h); this.n = 0; this.ring = [0, 1, 2].map(() => new Uint8Array(w * h)); }
    const [x0, y0, x1, y1] = roi.map(Math.round), xa = Math.max(1, x0), xb = Math.min(w - 1, x1), ya = Math.max(1, y0), yb = Math.min(h - 1, y1);
    // three grey buffers in rotation, filled only where the search runs: no per-frame allocation
    const gray = this.ring[this.ri]; this.ri = (this.ri + 1) % 3;
    let sum = 0;
    for (let i = ya * w, j = i * 4, e = yb * w; i < e; i++, j += 4) sum += gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    const p1 = this.prev1, p2 = this.prev2, key = ya * 1e5 + yb, same = key === this.key;
    // opts.profile: the column and row brightness sums of the searched rows, for Drift
    if (opts.profile) {
      const col = (this.col = this.col?.length === w ? this.col.fill(0) : new Float64Array(w)), row = (this.row = new Float64Array(yb - ya));
      for (let y = ya; y < yb; y++) { let s = 0; for (let x = 0, i = y * w; x < w; x++, i++) { s += gray[i]; col[x] += gray[i]; } row[y - ya] = s; }
      this.pkey = key * 1e4 + w;
    }
    // A phone re-exposes all the time (a cloud, a white shirt filling the frame): the whole picture
    // steps by a few percent and everything bright or yellow "moves". A step over 2% is undone by
    // scaling the earlier frames to this one's mean (fixed point, /1024); below that it is a body
    // crossing the frame, and correcting for it only shifted marginal pixels on the test video.
    // ponytail: one gain a frame; per-row gains would cancel light-flicker bands too, but a near
    // player filling a row would skew that row's
    const gain = (s) => { const r = same && s > 0 ? sum / s : 1; return Math.abs(r - 1) > 0.02 ? Math.round(1024 * clamp(r, 0.8, 1.25)) : 1024; }, q1 = gain(this.s1), q2 = gain(this.s2);
    this.prev2 = this.prev1; this.prev1 = gray; this.s2 = same ? this.s1 : 0; this.s1 = sum; this.key = key;
    // for near(): the rows filled, how many frames in a row filled them, and the gains used
    this.ya = ya; this.yb = yb; this.run = same ? (this.run || 0) + 1 : 0; this.q1 = q1; this.q2 = q2;
    if (!p1 || !p2) return [];
    const thr = opts.diff ?? 22, thr2 = thr * 2.6, yelMin = opts.yellow ?? 38, useColor = opts.color !== false;
    // last frame's labels go first, pixel by pixel: clearing the whole frame cost more than the search
    const lab = this.lab, list = this.list;
    for (let k = 0; k < this.n; k++) lab[list[k]] = 0;
    // the moving pixels, in raster order: here in THIS frame and in neither of the two before
    let n = 0;
    for (let y = ya; y < yb; y++) {
      for (let i = y * w + xa, e = y * w + xb; i < e; i++) {
        const g = gray[i], a = (p1[i] * q1) >> 10, d1 = g > a ? g - a : a - g;
        if (d1 < thr) continue;
        const b = (p2[i] * q2) >> 10, d2 = g > b ? g - b : b - g;
        if (d2 < thr) continue;
        if (useColor && (d1 < d2 ? d1 : d2) < thr2) {
          const j = i * 4, r = data[j], gg = data[j + 1], b = data[j + 2];
          // optic yellow: green high, red close behind, blue low (strong motion passes regardless)
          if ((gg + r) / 2 - b < yelMin || gg < r * 0.72 || gg < 90) continue;
        }
        list[n++] = i;
      }
    }
    this.n = n;
    if (n > (w * h) / 6) return [];   // the whole picture moved (the phone was knocked): no ball in that
    // connected components over those pixels only (4-neighbour, union-find on list positions)
    const parent = new Int32Array(n + 1);
    const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    for (let k = 0; k < n; k++) {
      const i = list[k], a = lab[i - 1], b = lab[i - w];
      if (!a && !b) { lab[i] = k + 1; parent[k + 1] = k + 1; }
      else if (a && b) { const ra = find(a), rb = find(b); lab[i] = ra < rb ? ra : rb; if (ra !== rb) parent[ra > rb ? ra : rb] = ra < rb ? ra : rb; }
      else lab[i] = a || b;
    }
    const blobs = new Map();
    for (let k = 0; k < n; k++) {
      const i = list[k], r = find(lab[i]), x = i % w, y = (i - x) / w;
      let B = blobs.get(r); if (!B) { B = { n: 0, sx: 0, sy: 0, x0: x, x1: x, y0: y, y1: y, yel: -999, wht: 0 }; blobs.set(r, B); }
      B.n++; B.sx += x; B.sy += y; if (x < B.x0) B.x0 = x; if (x > B.x1) B.x1 = x; if (y < B.y0) B.y0 = y; if (y > B.y1) B.y1 = y;
      const j = i * 4, rr = data[j], gg = data[j + 1], bb = data[j + 2];
      if (gg >= rr * 0.72 && gg >= 90 && (gg + rr) / 2 - bb > B.yel) B.yel = (gg + rr) / 2 - bb;
      const mn = rr < gg ? (rr < bb ? rr : bb) : (gg < bb ? gg : bb); if (mn > B.wht) B.wht = mn;
    }
    const out = [], maxA = opts.maxArea ?? 400;
    for (const B of blobs.values()) {
      if (B.n < (opts.minArea ?? 1) || B.n > maxA) continue;
      // up to 10:1, not 7: indoors (1/60 s exposures) a near ball crossing the court is a streak
      // ~8x as long as it is wide, and the streak is still the ball (BlurBall, CVPRW 2026)
      const bw = B.x1 - B.x0 + 1, bh = B.y1 - B.y0 + 1, asp = Math.max(bw, bh) / Math.min(bw, bh);
      if (asp > 10) continue;
      const u = B.sx / B.n, v = B.sy / B.n;
      let inside = false;
      for (const e of exclude) if (u > e[0] && u < e[2] && v > e[1] && v < e[3]) { inside = true; break; }
      // opts.keep { u, v, r }: where the flight says the ball is, a player's mask does not hide a yellow blob
      // and a small blob as yellow as a ball in full light is not the body (a ball just off the bounce,
      // before the flight has a prediction for it); a yellow racket's head is 150-280 px at half size
      if (inside && !(opts.keep && B.yel >= BALL_YELLOW && Math.hypot(u - opts.keep.u, v - opts.keep.v) < opts.keep.r) && !(opts.strong && B.yel >= 120 && B.n <= 60 && asp <= 4)) continue;
      out.push({ u, v, area: B.n, w: bw, h: bh, col: B.yel >= BALL_YELLOW || (B.wht >= BALL_WHITE && darkRing(img, u, v, Math.max(bw, bh) / 2 + 3)) });
    }
    return out.sort((a, b) => b.area - a.area).slice(0, 12);
  }
  /**
   * The same search again, inside roi only, at a lower threshold (thr) and a looser yellow (yel):
   * where the flight says the ball must be, a fainter difference is still the ball. A far ball a
   * pixel or two across often moves only 10-15 grey levels; the whole frame at that threshold is
   * noise, a 40 px window round the prediction is not. Reads the buffers detect() just filled.
   * On the college match at 30 fps this found 2 more of 34 events and no more false ones.
   */
  near(img, roi, exclude, thr, yel) {
    const w = this.w, cur = this.prev1, p1 = this.prev2, p2 = this.ring[this.ri], d = img.data, q1 = this.q1, q2 = this.q2;
    if (!p1 || this.run < 2) return [];   // the rows of both earlier frames must be this frame's rows
    const xa = Math.max(1, Math.round(roi[0])), xb = Math.min(w - 1, Math.round(roi[2])), ya = Math.max(this.ya, Math.round(roi[1])), yb = Math.min(this.yb, Math.round(roi[3]));
    const on = new Set(), out = [];
    for (let y = ya; y < yb; y++) for (let i = y * w + xa, e = y * w + xb; i < e; i++) {
      const g = cur[i], a = (p1[i] * q1) >> 10, b = (p2[i] * q2) >> 10, d1 = g > a ? g - a : a - g, d2 = g > b ? g - b : b - g;
      if (d1 < thr || d2 < thr) continue;
      if ((d1 < d2 ? d1 : d2) < thr * 2.6) { const j = i * 4, r = d[j], gg = d[j + 1], bb = d[j + 2]; if ((gg + r) / 2 - bb < yel || gg < r * 0.72 || gg < 80) continue; }
      on.add(i);
    }
    const seen = new Set();
    for (const i0 of on) {
      if (seen.has(i0)) continue;
      const st = [i0]; seen.add(i0); let n = 0, sx = 0, sy = 0;
      while (st.length) { const i = st.pop(), x = i % w; n++; sx += x; sy += (i - x) / w; for (const j of [i - 1, i + 1, i - w, i + w]) if (on.has(j) && !seen.has(j)) { seen.add(j); st.push(j); } }
      const u = sx / n, v = sy / n;
      if (n > 60 || exclude.some((e) => u > e[0] && u < e[2] && v > e[1] && v < e[3])) continue;
      out.push({ u, v, area: n, w: 1, h: 1 });
    }
    return out;
  }
}
const LOOK_DIFF = 9, LOOK_YELLOW = 30;   // near(): half the frame-wide threshold, a looser yellow
// What a ball looks like, blob by blob: optic yellow, or, small and far against a dark curtain, a dot
// blown out to white with dark all round it (indoors the far ball reads (250,250,250), not yellow).
// People rarely look like either: on the indoor video 0% of the official's, the umpires' and the far
// player's sampled blobs were yellow, against 66% of the ball's (tracker-test/indoor).
const BALL_YELLOW = 38, BALL_WHITE = 225, RING_DARK = 90;
function darkRing(img, u, v, r) {
  const { width: w, height: h, data } = img, m = [];
  for (let a = 0; a < 12; a++) {
    const x = Math.round(u + r * Math.cos(a * Math.PI / 6)), y = Math.round(v + r * Math.sin(a * Math.PI / 6));
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const j = (y * w + x) * 4; m.push(Math.min(data[j], data[j + 1], data[j + 2]));
  }
  m.sort((a, b) => a - b); return m.length >= 6 && m[m.length >> 1] < RING_DARK;
}

const BALL_BOX = 0.45;  // m: a ball blob (with motion blur) fits in this at its distance
const CEILING = 4;      // m over the far baseline: the top of where the ball can be
/**
 * Where the ball can be, in detection px (k = detection px per frame px). Umpire chairs, the
 * next court and the stands all move too, and the tracker rewards whatever moves; they are all
 * at the far end, where a ball sits close to the ground in the image. So above the far baseline
 * line: under a 4 m ceiling over that baseline, and between side lines 2.5 m outside the far
 * corners that open out to 8 m by the net line, or with a ground point under 9 m outside the
 * doubles sidelines (a sideline ball 2 m up over the net lands its ray ~12 m wide; a seated
 * umpire's lands ~26 m wide). Below that line: the court's width plus 2 m at ground level, or
 * above the horizon, which keeps the benches out and low balls in. The toss is the one high near
 * ball left out: the caller keeps a column over each player. Blobs bigger than a ball at their
 * distance (a body, a leg) go as well. ponytail: lines and a size cap, not a 3-D volume
 */
export function playArea(cam, k) {
  const P = (p) => cam.project(p).slice(0, 2).map((v) => v * k), mN = CT.D + 8, mF = CT.D + 2.5;
  // CEILING m over the far baseline is ~3 m over the net: lobs pass, the stands and a
  // scoreboard do not. A knob: raise it if lobs drop out, lower it if the crowd gets tracked.
  const top = P([0, CT.L + 3, CEILING])[1], vFar = P([0, CT.L, 0])[1];
  const L = [P([-mN, CT.NET, 0]), P([-mF, CT.L + 3, 0])], R = [P([mN, CT.NET, 0]), P([mF, CT.L + 3, 0])];
  // above the far corners the lines would cross at the horizon: hold the far width instead
  const uAt = ([a, b], v) => a[0] + ((b[0] - a[0]) * (Math.max(v, b[1]) - a[1])) / (b[1] - a[1] || 1e-9);
  const ok = (c) => {
    const { u, v } = c, g = cam.atHeight(u / k, v / k, 0);
    // near half: on the court's width at ground level (a seated coach on the bench 2.5 m
    // outside the sideline lands his ray 10 m+ wide), or above the horizon (a toss, a lob)
    const nearOk = !g || Math.abs(g[0]) <= CT.D + 2;
    const farOk = (v >= top && u >= uAt(L, v) && u <= uAt(R, v)) || (g && Math.abs(g[0]) <= CT.D + 9);
    if (!(v >= vFar ? nearOk : farOk)) return false;
    const s = cam.scaleAt([0, Math.min(CT.L + 5, Math.max(-3, g ? g[1] : CT.L)), 0]) * k;
    return c.area <= (BALL_BOX * s) ** 2;
  };
  // vHigh: the row of 2.5 m over the far run-off, a head over a far player standing back there
  return { cam, ok, top, vFar: vFar / k, vNet: P([0, CT.NET, 0])[1] / k, vHigh: P([0, CT.L + 3, 2.5])[1] / k };   // frame px: the far baseline's row, the net foot's
}

const BAND_PX = 200000;  // band pixels a frame: ~1.6 ms on a phone, about what the half-size copy costs
/**
 * The far half of the court and the air over it, in frame px: where the ball is 1-3 camera pixels
 * across and the half-size copy halves or thirds it into nothing. The detector reads this band at
 * the camera's own resolution. native: camera px per frame px (1.5 for a 1080p stream into the
 * 1280 frame). Returns { x0, y0, w, h, s } (band px = s x frame px), or null where the band would
 * gain nothing over the half-size copy (k: its px per frame px).
 * ponytail: one rectangle; a ball wide of the far court near the net is read at half size
 */
export function farBand(cam, W, H, native, k = 0.5) {
  const q = [];
  for (const x of [-CT.D - 4, CT.D + 4]) for (const y of [CT.NET - 1, CT.L + 3]) for (const z of [0, CEILING]) q.push(cam.project([x, y, z]));
  if (q.some((p) => p[2] <= 0.5)) return null;
  const x0 = clamp(Math.min(...q.map((p) => p[0])), 0, W), x1 = clamp(Math.max(...q.map((p) => p[0])), 0, W);
  const y0 = clamp(Math.min(...q.map((p) => p[1])), 0, H), y1 = clamp(Math.max(...q.map((p) => p[1])), 0, H);
  const s = Math.min(native, Math.sqrt(BAND_PX / Math.max(1, (x1 - x0) * (y1 - y0))));
  if (!(s >= 1.4 * k) || x1 - x0 < 8 || y1 - y0 < 8) return null;
  // on whole camera pixels, so the band copy is the camera's own pixels, not a blend of them
  const a = Math.floor(x0 * native) / native, b = Math.floor(y0 * native) / native;
  return { x0: a, y0: b, w: Math.round((x1 - a) * s), h: Math.round((y1 - b) * s), s };
}

/**
 * How far the picture has moved since the court was locked. A phone held in a hand wanders 10-50
 * px in seconds (the compilation's USC clips, filmed handheld), one on a fence sways in the wind,
 * sags in the heat or gets knocked, and every call after that is against lines that are not there.
 * Read from the slopes of the frame's column and row brightness profiles, matched against those of
 * the first frame (integral projections: the cheapest global-motion estimate there is, two sums a
 * pixel and a few thousand comparisons a frame). A camera on a tripod reads 0.0 throughout. jump:
 * this frame's own move, a knock.
 * ponytail: one shift for the whole picture, taken as a pan and tilt (Camera.turned); a roll or a
 * zoom is left to the re-lock on the painted lines
 */
const DRIFT_MAX = 32;   // detection px (64 frame px): followed this far from the lock; past it the court is lost
// A profile with nothing in it to match (a plain floor, a blank test frame) reads its moving dots as
// the picture moving: that axis is not followed. Real courts: mean slope 0.007-0.026 a pixel (the
// compilation, the indoor and college videos); a blank grey frame with a ball, 0.00003.
const DRIFT_TEXTURE = 0.002;
class Drift {
  constructor() { this.ref = null; this.d = [0, 0]; this.jump = 0; this.lost = false; }
  /** This frame's profiles (BallDetector with opts.profile): the shift [du, dv] since the first, detection px, or null when lost. */
  push(col, row, key) {
    const a = [slopes(col), slopes(row)];
    if (this.ref?.key !== key) { this.ref = { key, a, flat: a.map((s) => s.reduce((m, v) => m + Math.abs(v), 0) / s.length < DRIFT_TEXTURE) }; this.d = [0, 0]; this.jump = 0; this.lost = false; return this.d; }
    const d = [0, 1].map((i) => (this.ref.flat[i] ? 0 : shiftOf(a[i], this.ref.a[i], this.d[i])));
    this.lost = d.includes(null);
    if (this.lost) return null;
    this.jump = Math.hypot(d[0] - this.d[0], d[1] - this.d[1]); this.d = d;
    return d;
  }
}
/** A profile's slopes over its mean: the same for a frame re-exposed brighter or darker. */
function slopes(a) { let m = 0; for (const v of a) m += v; m = a.length / (m || 1); const s = new Float32Array(a.length - 1); for (let i = 0; i < s.length; i++) s[i] = (a[i + 1] - a[i]) * m; return s; }
/** d (sub-px) with a[i] ~ b[i - d]: searched round c, then everywhere when it runs off that; null with no best inside DRIFT_MAX. */
function shiftOf(a, b, c) {
  const cost = (s) => { let e = 0; const i0 = Math.max(0, s), i1 = Math.min(a.length, b.length + s); for (let i = i0; i < i1; i++) e += Math.abs(a[i] - b[i - s]); return e / Math.max(1, i1 - i0); };
  const best = (lo, hi) => { let k = lo, ck = cost(lo); for (let s = lo + 1; s <= hi; s++) { const cs = cost(s); if (cs < ck) { ck = cs; k = s; } } return k; };
  const c0 = Math.round(c);
  let k = best(c0 - 2, c0 + 2);
  if (Math.abs(k - c0) === 2) k = best(-DRIFT_MAX, DRIFT_MAX);
  if (Math.abs(k) >= DRIFT_MAX) return null;
  const l = cost(k - 1), m = cost(k), r = cost(k + 1), den = l - 2 * m + r;
  return k + (den > 0 ? (l - r) / (2 * den) : 0);
}

const COLOUR_N = 12, COLOUR_SHARE = 0.3;   // the recent samples weighed, and the share that must look like a ball
/** Constant-acceleration tracks in image space; the longest consistent one is the ball. */
export class BallTracker {
  constructor() { this.tracks = []; this.nextId = 1; this.best = null; this.history = []; }
  reset() { this.tracks = []; this.best = null; this.history = []; }
  /**
   * scale: a number (the 60 px gate times it), or (u, v, fresh) => the gate in px at that spot;
   * fresh is a track too young to predict from, which needs a gate as wide as a serve's hop.
   * hint: { u, v, r } where the ball's flight says it must be now; the track there is the ball.
   * nearRow: the image row of the net's foot (frame px); below it, a fast track needs no ball colour.
   */
  update(t, cands, scale = 1, hint = null, nearRow = Infinity) {
    const gatePx = typeof scale === 'function' ? scale : (u, v, fresh) => 60 * scale * (fresh ? 1.8 : 1);
    const dtick = t - (this.lastT ?? t) || 1 / 30; this.lastT = t;
    for (const T of this.tracks) {
      const dt = t - T.t, p = T.pts;
      let pu = T.u + T.vu * dt, pv = T.v + T.vv * dt + 0.5 * T.av * dt * dt;
      let best = null, bd = gatePx(T.u, T.v, p.length < 3) * (1 + T.miss * 0.6);
      for (const c of cands) { if (c.used) continue; const d = Math.hypot(c.u - pu, c.v - pv); if (d < bd) { bd = d; best = c; } }
      if (best) {
        best.used = true;
        const nvu = (best.u - T.u) / dt, nvv = (best.v - T.v) / dt;
        T.av = p.length >= 2 ? 0.6 * T.av + 0.4 * ((nvv - T.vv) / dt) : 0;
        T.vu = p.length >= 1 ? 0.5 * T.vu + 0.5 * nvu : nvu; T.vv = p.length >= 1 ? 0.5 * T.vv + 0.5 * nvv : nvv;
        T.u = best.u; T.v = best.v; T.t = t; T.miss = 0; T.hits++;
        p.push({ t, u: best.u, v: best.v, area: best.area, col: best.col });
        if (p.length > 90) p.shift();
      } else { T.miss++; }
    }
    this.tracks = this.tracks.filter((T) => T.miss < 6);
    for (const c of cands) if (!c.used && this.tracks.length < 24) this.tracks.push({ id: this.nextId++, u: c.u, v: c.v, vu: 0, vv: 0, av: 0, t, miss: 0, hits: 1, pts: [{ t, u: c.u, v: c.v, area: c.area, col: c.col }] });
    // the ball: a track that MOVES (players' noise blobs jitter in place) and has lived
    let best = null, bs = 0;
    const sp = (T) => Math.hypot(T.vu, T.vv);
    for (const T of this.tracks) {
      const dh = hint && T.miss === 0 ? Math.hypot(T.u - hint.u, T.v - hint.v) : Infinity;
      if ((T.hits < 3 && !(dh < hint?.r)) || T.miss > 2) continue;
      // A track whose blobs have not looked like a ball is a person (an umpire, an official, a player
      // the pose lost): on the indoor video 94% of ball tracks had ball colour in 30% of their recent
      // samples or more, the official's 11%. Exempt: where the flight says the ball is, and a track at
      // ball speed (10 m/s) below the net's foot, a ball just off the near racket, a washed-out streak
      // before the flight can vouch for it (nobody walks there at 10 m/s).
      const fast = 4 * sp(T) * dtick >= gatePx(T.u, T.v, false) && T.v > nearRow;
      if (!(dh < hint?.r) && !fast) { let n = 0, y = 0; for (let i = Math.max(0, T.pts.length - COLOUR_N); i < T.pts.length; i++) if (T.pts[i].col != null) { n++; if (T.pts[i].col) y++; } if (n >= 3 && y < COLOUR_SHARE * n) continue; }
      // hits capped: a slow walker seen for seconds must not outscore a ball seen for 3 frames
      // speed relative to the gate (40 m/s a tick at that spot), saturating at 10 m/s: a ball
      // scores full at either end of the court; walking feet and a swinging arm (~1.5 m/s) do not
      let s = Math.min(T.hits, 10) * Math.min(1, (4 * sp(T) * dtick) / gatePx(T.u, T.v, false)) * (T.id === this.best?.id ? 1.5 : 1);
      if (dh < hint?.r) s += 100 / (1 + dh);   // where the flight says the ball is: nothing outscores it
      if (s > bs) { bs = s; best = T; }
    }
    this.best = best;
    // a: the blob's area (half-size px): the flight reader reads the ball's growth or shrinking from it
    const pt = best && best.miss === 0 ? { t, u: best.u, v: best.v, a: best.pts[best.pts.length - 1].area } : null;
    if (pt) { this.history.push(pt); if (this.history.length > 600) this.history.shift(); }
    return pt;
  }
  /** Samples of the ball between two times. */
  between(t0, t1) { return this.history.filter((p) => p.t >= t0 && p.t <= t1); }
}

const BALL_MIN = +(globalThis.GT_BALL_MIN ?? 0.2);   // the classifier's keep threshold (0: off). 0.2 kept 96% of hand-labelled balls, 15% of the rest; on the test videos 0.1-0.3 all found ~1.5 more of 34 hits and bounces with ~1 fewer false
const RACKET_PAD = 0.3;  // ball mask around each player, as a fraction of body height
// Learned clutter. A spot that keeps making blobs that are not the ball (a flag, a scoreboard, a
// walkway past the court) is ignored until it goes quiet. Nothing to draw: each frame, every
// candidate that is not the ball and not within a player's reach (the pose masks own the players)
// adds one to its cell, and the counts halve every CLUTTER_HALF seconds. A real ball crosses a cell
// in a frame or two and IS the ball then; where the flight expects the ball, nothing is dropped.
// ponytail: fixed spots only; a person walking about keeps moving into fresh cells, and between
// points the flight reader already refuses to make shots of them. Calibration knobs, these.
const CLUTTER_CELL = 8;   // detection px a cell (16 frame px)
const CLUTTER_HALF = 8;   // s: how long a spot's record lasts (half-life)
const CLUTTER_MAX = 6;    // blobs, decayed, that make a spot clutter
// A player's reach is a racket's length round each wrist, at that player's distance: not the body's
// box padded by body heights. From a low mount (2.3 m, 6 m back, indoors) the near player stands
// 250-300 px tall, and half a body height either side and a whole one above covered the far court,
// both umpires' chairs and the official at the net post: none of them was ever learned as clutter,
// and 39% of what the tracker called the ball there was those people (tracker-test/indoor).
const HAND_REACH = 1.2;   // m round a wrist: the racket (0.7) and the wrist's travel between poses
/**
 * One frame of ball work, the same for the live camera, a loaded video and the test harness:
 * blobs from the pixels, the image tracker (steered by where the flight says the ball must be),
 * then the flight reader, which turns the samples into hits and bounces with probabilities.
 */
export class BallPipeline {
  constructor() { this.det = new BallDetector(); this.detB = new BallDetector(); this.trk = new BallTracker(); this.fl = null; this.ghost = { near: null, far: null }; this.play = null; this.lastT = null; this.clutter = null; }
  reset() { this.det.reset(); this.detB.reset(); this.trk.reset(); this.fl?.reset(); this.lastT = null; this.feet = null; }
  /**
   * t: seconds. img: ImageData at detection size (k = detection px per frame px). cam: the camera
   * for the W x H frame. lm: { near, far } pose landmarks normalised to the frame, or null.
   * band: { img, x0, y0, s } the far band at full resolution (see farBand), or null.
   * Returns { pt (the ball now, frame px, or null), events, players, camNow, drift, shake, lost }.
   * Everything returned is in the LOCKED camera's picture (cam's): the phone's drift since the lock
   * is taken out. camNow: cam turned to where the phone points now (draw on the live picture with
   * it, and read this frame's bodies with it); drift: [du, dv] frame px; shake: the picture jumped
   * (a knock), so the ball is not looked for; lost: moved past following (re-lock or tap again).
   */
  frame(t, img, cam, k, lm, W, H, band = null) {
    const DW = img.width, DH = img.height;
    // a new camera (a new calibration, or the court re-locked between points): a new flight reader,
    // and the drift counted afresh from this frame. The clutter record is kept: it is in pixels, a
    // re-lock moves the court a few, and it fades in seconds
    if (this.fl?.cam !== cam) { this.fl = new FlightTracker(cam); this.play = playArea(cam, k); this.drift = new Drift(); this.camNow = cam; this.shake = 0; }
    // the video was scrubbed (or the feed stalled): every track and flight is about another moment
    if (this.lastT !== null && (t < this.lastT || t - this.lastT > 0.5)) { this.reset(); this.ghost = { near: null, far: null }; }
    // After the pixels, all the work is in the locked camera's picture, where the court, the flight
    // and the clutter record are: this frame's bodies are carried into it (by the drift read last
    // frame; this frame's own comes with its pixels, below)
    const maps = (cn) => (cn === cam ? [null, null] : [(u, v) => cam.carry(cn, u, v), (u, v) => cn.carry(cam, u, v)]);
    let [toLock, toNow] = maps(this.camNow);
    if (toLock) { const c = (L) => L && L.map((p) => { const q = toLock(p[0] * W, p[1] * H); return [q[0] / W, q[1] / H, p[2]]; }); lm = { near: c(lm.near), far: c(lm.far) }; }
    // Mask the whole player, head and arms included, plus a racket's reach around them: the colour
    // gate lets strong motion through, so an unmasked swinging arm out-scores the ball. When the
    // pose drops out (the far model loses a bent, running player for seconds) keep the last box,
    // growing at a run's pace: a player we cannot see is still not the ball.
    // ponytail: one padded box per player; a per-limb mask if the ball is lost too often near the body
    const ex = [], players = {};
    for (const end of ['near', 'far']) {
      const L = lm[end];
      if (L) {
        const b = boxOf(L), hpx = (b[3] - b[1]) * DH, r = hpx * RACKET_PAD;
        this.ghost[end] = { t, box: [b[0] * DW - r, b[1] * DH - r / 2, b[2] * DW + r, b[3] * DH + r / 2], grow: hpx / 1.7 * 3 };
        // for the flight reader: the body in frame px, the court under the feet, px per metre there
        const g = cam.atHeight(((L[27][0] + L[28][0]) / 2) * W, Math.max(L[27][1], L[28][1]) * H, 0);
        if (g) players[end] = { box: [b[0] * W, b[1] * H, b[2] * W, b[3] * H], g: [g[0], g[1]], scale: cam.scaleAt(g) };
      }
      const gh = this.ghost[end]; if (!gh || t - gh.t > 2) continue;
      const d = (t - gh.t) * gh.grow; ex.push([gh.box[0] - d, gh.box[1] - d, gh.box[2] + d, gh.box[3] + d]);
    }
    // scan from the ceiling line down: a scoreboard or a crowd over the far fence never becomes a
    // candidate at all; up to 0.7 body heights over a player is kept for the toss
    const roiTop = Math.min(DH * 0.3, Math.max(DH * 0.05, this.play.top));
    // the masks go into this frame's own picture for the pixel search
    const box = (e, m) => { const a = m(e[0] / k, e[1] / k), b = m(e[2] / k, e[3] / k); return [a[0] * k, a[1] * k, b[0] * k, b[1] * k]; };
    const exNow = toNow ? ex.map((e) => box(e, toNow)) : ex;
    // The ball coming in to a player is inside his mask for the last few frames before the racket
    // (the pad is ~0.5 m of air round the body): there the flight's prediction overrides the mask.
    // On the college match a ball scoring yellow 200+ was masked 2-6 frames before most near hits.
    const hint = this.fl.predict(t), hNow = hint && (toNow ? toNow(hint.u, hint.v) : [hint.u, hint.v]);
    let blobs = this.det.detect(img, [0, roiTop, DW, DH], exNow, { minArea: 1, maxArea: 320, diff: 18, profile: true, strong: true, keep: hint && { u: hNow[0] * k, v: hNow[1] * k, r: hint.r * k } });
    // this frame's drift, and where the phone points now. The profiles' shift is the picture's
    // average move, and a pan moves the edges of a wide lens more than its centre (by 1 + (x/f)^2):
    // the centre's move is that average over the mean of the factor across the searched pixels
    const d = this.drift.push(this.det.col, this.det.row, this.det.pkey);
    if (d) {
      const f = cam.f * k, a = roiTop - DH / 2, b = DH / 2, mx = 1 + (DW * DW) / 12 / (f * f), my = 1 + (b ** 3 - a ** 3) / (3 * (b - a)) / (f * f);
      this.camNow = Math.hypot(d[0], d[1]) < 0.25 ? cam : cam.turned(d[0] / k / mx, d[1] / k / my);
      [toLock, toNow] = maps(this.camNow);
    }
    // a knock (the picture jumped this frame) or a view moved past following: every difference this
    // frame and the next two is the camera's own
    if (!d || this.drift.jump > 1) this.shake = 3;
    if (band) {
      // the far band at full resolution replaces the half-size copy's blobs inside it; its blobs
      // come back in half-size px (and area) so everything after this reads one scale
      const { img: B, x0, y0, s } = band, f = k / s, toB = (u, v) => [(u / k - x0) * s, (v / k - y0) * s];
      if (this.bandKey !== `${x0},${y0},${s}`) { this.bandKey = `${x0},${y0},${s}`; this.detB.reset(); }
      const inBand = (c) => { const [x, y] = toB(c.u, c.v); return x >= 0 && y >= 0 && x < B.width && y < B.height; };
      // two camera pixels at least: a lone one at full resolution is sensor noise more often than a ball
      const hi = this.detB.detect(B, [0, 0, B.width, B.height], exNow.map((e) => [...toB(e[0], e[1]), ...toB(e[2], e[3])]), { minArea: 2, maxArea: 320 / (f * f), diff: 18, keep: hint && { u: (hNow[0] - x0) * s, v: (hNow[1] - y0) * s, r: hint.r * s } });
      blobs = blobs.filter((c) => !inBand(c)).concat(hi.map((c) => ({ ...c, u: (x0 + c.u / s) * k, v: (y0 + c.v / s) * k, area: c.area * f * f })));
    }
    // Where the flight says the ball must be now, a second, more sensitive look (the band's own
    // pixels when the prediction is in the band). At 30 fps: 2 more of 34 events on the college
    // match. Not at 60, where the ball moves half as far between frames and the plain search
    // already has it: there it cost 2.
    const step = t - (this.lastT ?? t);
    if (hint && step > 1 / 45) {
      const [hu, hv] = hNow;   // in this frame's picture
      const inB = band && hu >= band.x0 && hv >= band.y0 && (hu - band.x0) * band.s < band.img.width && (hv - band.y0) * band.s < band.img.height;
      const s = inB ? band.s : k, o = inB ? [band.x0, band.y0] : [0, 0], r = Math.min(hint.r * s, 40) + 2, cu = (hu - o[0]) * s, cv = (hv - o[1]) * s;
      const exs = exNow.map((e) => [(e[0] / k - o[0]) * s, (e[1] / k - o[1]) * s, (e[2] / k - o[0]) * s, (e[3] / k - o[1]) * s]);
      for (const c of (inB ? this.detB : this.det).near(inB ? band.img : img, [cu - r, cv - r, cu + r, cv + r], exs, LOOK_DIFF, LOOK_YELLOW)) {
        const q = { u: (o[0] + c.u / s) * k, v: (o[1] + c.v / s) * k, area: c.area * (k / s) ** 2 };
        if (!blobs.some((b) => Math.hypot(b.u - q.u, b.v - q.v) < (3 * k) / s)) blobs.push(q);
      }
    }
    // the blobs into the locked picture; none while the picture is jumping
    if (this.shake > 0) { this.shake--; blobs = []; }
    else if (toLock) blobs = blobs.map((c) => { const q = toLock(c.u / k, c.v / k); return { ...c, u: q[0] * k, v: q[1] * k }; });
    const found = blobs.filter((c) => this.play.ok(c) || ex.some((b) => c.u > b[0] && c.u < b[2] && c.v < b[1] && c.v > b[1] - 0.7 * (b[3] - b[1])));
    const dt = Math.min(0.1, t - (this.lastT ?? t)) || 1 / 30; this.lastT = t;
    // learned clutter: decay the record, then drop blobs on spots that keep making them
    const cw = Math.ceil(DW / CLUTTER_CELL), cell = (c) => clamp(Math.floor(c.v / CLUTTER_CELL), 0, Math.ceil(DH / CLUTTER_CELL) - 1) * cw + clamp(Math.floor(c.u / CLUTTER_CELL), 0, cw - 1);   // a blob carried off the frame's edge counts on the edge
    if (this.clutter?.length !== cw * Math.ceil(DH / CLUTTER_CELL)) this.clutter = new Float32Array(cw * Math.ceil(DH / CLUTTER_CELL));
    const fade = 0.5 ** (dt / CLUTTER_HALF), clutter = this.clutter;
    for (let i = 0; i < clutter.length; i++) clutter[i] *= fade;
    const expected = (c) => hint && Math.hypot(c.u / k - hint.u, c.v / k - hint.v) < hint.r;
    // a player we cannot see has no reach: the growing box masks him, and nothing outside it is his
    const hands = [];
    for (const end of ['near', 'far']) { const L = lm[end], p = players[end]; if (L && p) for (const j of [15, 16]) hands.push([L[j][0] * DW, L[j][1] * DH, HAND_REACH * p.scale * k]); }
    const reach = (c) => hands.some(([x, y, r]) => Math.hypot(c.u - x, c.v - y) < r);
    // Wide of the far court and above the net's foot (the umpires' chairs, an official at the net post,
    // the next court) a person's arms and clothes spread his blobs over a patch of cells: there each is
    // judged by its 3 x 3 neighbourhood too. Not over the far court, where the far player's own body
    // would make patches the far ball bounces through.
    // And over the far end above a standing player's head: the fence's top, the hedges and trees behind
    // it, the stands. Sunlit leaves pass for yellow and blink all over a patch in a breeze (the camera's
    // own shift then was 0.04 px, no more than at any other moment). On the handheld USC clips 22-24 this
    // took the readings up there from 130 to 46; indoors 55 of 70 labelled balls were kept (56 before),
    // and the college match's 34 labelled events were unchanged (tracker-test/v2, indoor, evalgrid).
    const wide = (c) => { if (c.v / k < this.play.vHigh) return true; const g = c.v / k < this.play.vNet && cam.atHeight(c.u / k, Math.max(c.v / k, this.play.vFar + 1), 0); return !!g && Math.abs(g[0]) > CT.D + 2.5; };
    const patch = (c) => { const x0 = Math.floor(c.u / CLUTTER_CELL), y0 = Math.floor(c.v / CLUTTER_CELL); let s = 0; for (let y = y0 - 1; y <= y0 + 1; y++) for (let x = x0 - 1; x <= x0 + 1; x++) if (x >= 0 && x < cw && y >= 0) s += clutter[y * cw + x] || 0; return s; };
    let cands = found.filter((c) => (clutter[cell(c)] < CLUTTER_MAX && !(wide(c) && patch(c) >= 2 * CLUTTER_MAX)) || expected(c) || reach(c));
    // VisionMatch's ball classifier (tracker/ballnet.js) on what is left, a few a frame: a blob that does
    // not look like a ball, this frame and the last, is a body, a person off the court or clutter
    if (this.prevPx && BALL_MIN > 0) cands = cands.filter((c) => ballScore(img.data, this.prevPx, img.width, img.height, c.u, c.v, c.area) >= BALL_MIN);
    // last frame's pixels, for the classifier: one buffer kept, not a 0.9 MB copy made every frame
    if (this.prevPx?.length !== img.data.length) this.prevPx = new Uint8ClampedArray(img.data.length);
    this.prevPx.set(img.data);
    // Association gate: what a 40 m/s ball covers between ticks. A track too young to predict
    // from gets the near-baseline figure (a serve hops 130+ px a frame there); an established
    // track is predicted, so its gate can be the figure at the ground under it.
    const nearPx = cam.scaleAt([0, 0, 1]);
    const gate = (u, v, fresh) => { const g = fresh ? null : cam.atHeight(u, v, 0); return Math.max(60, 40 * dt * (g ? Math.min(nearPx, cam.scaleAt(g)) : nearPx)); };
    const pt = this.trk.update(t, cands.map((c) => ({ ...c, u: c.u / k, v: c.v / k })), gate, hint, this.play.vNet);
    // every other blob goes on its spot's record (dropped ones too, so a busy spot stays ignored
    // while it is busy); the ball's own split and ghost blobs, within 12 px of it, do not
    for (const c of found) if ((!pt || Math.hypot(c.u / k - pt.u, c.v / k - pt.v) > 12) && !reach(c)) clutter[cell(c)] += 1;
    const events = this.fl.push(t, pt, players);
    // Where each player stood a moment ago, for an overhead's stance: a server's feet are off the ground
    // at the contact, and their ground point then reads metres inside the court (clip 42: 1.3 m, so the
    // serve was not believed). The median from 1.0 to 0.3 s before the contact is the toss, feet down.
    for (const end of ['near', 'far']) { const h = (this.feet ||= { near: [], far: [] })[end]; if (players[end]) h.push([t, players[end].g]); while (h.length && t - h[0][0] > 3) h.shift(); }
    for (const e of events) if (e.type === 'hit' && e.end) { const g = this.feet[e.end].filter(([s]) => s >= e.t - 1 && s <= e.t - 0.3).map(([, g]) => g); if (g.length >= 3) e.stand = [0, 1].map((i) => g.map((q) => q[i]).sort((a, b) => a - b)[g.length >> 1]); }
    return { pt, events, players, cands, camNow: this.camNow, drift: this.drift.lost ? null : this.drift.d.map((x) => x / k), shake: this.shake > 0, lost: this.drift.lost };
  }
}

// ------------------------------------------------------------------------------- pose
// Pose passes a second, both players together (15 each). MediaPipe stays: nothing public beats it
// for pose on a phone (2026), and its WebGL delegate needs no WebGPU, which the iOS web view may lack.
const POSE_HZ = 30;
const MP_VERSION = '1.0.1';
const MP_CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MP_MODELS = {
  lite: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  full: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task',
};
/**
 * The worker the two pose models run in when the platform allows it: a whole pose pass then
 * costs the page nothing but grabbing the frame, and the ball (10x faster than any limb) is read
 * on every frame while the bodies come back as fast as this phone can manage. No backticks or
 * dollar-braces in here: it is a template string.
 */
const POSE_WORKER = `
let near = null, far = null;
onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      const { FilesetResolver, PoseLandmarker } = await import(m.cdn);
      const fs = await FilesetResolver.forVisionTasks(m.cdn + '/wasm');
      const make = (path, delegate) => PoseLandmarker.createFromOptions(fs, { baseOptions: { modelAssetPath: path, delegate }, runningMode: 'VIDEO', numPoses: 2, minPoseDetectionConfidence: 0.35, minPosePresenceConfidence: 0.35, minTrackingConfidence: 0.4 });
      let delegate = 'GPU';
      try { near = await make(m.models.near, 'GPU'); } catch (err) { delegate = 'CPU'; near = await make(m.models.near, 'CPU'); }
      far = await make(m.models.far, delegate);
      postMessage({ type: 'ready', delegate });
    } catch (err) { postMessage({ type: 'fail', error: String((err && err.message) || err) }); }
    return;
  }
  let r = null;
  try { r = (m.key === 'near' ? near : far).detectForVideo(m.bm, m.ts); } catch (err) { r = null; }
  m.bm.close();
  postMessage({ type: 'pose', key: m.key, t: m.t, box: m.box,
    lms: r ? r.landmarks.map((l) => l.map((p) => [p.x, p.y, p.visibility ?? 1])) : [],
    worlds: r && r.worldLandmarks ? r.worldLandmarks.map((l) => l.map((p) => [p.x, p.y, p.z])) : [] });
};`;
/**
 * The two pose models: the lite one on the whole frame for the near player (who fills half of
 * it), the full one on an up-scaled crop for the far player (~50 px tall). In a worker when the
 * platform allows, on the page otherwise; either way one player per pass, alternating.
 */
class PoseManager {
  constructor() { this.near = null; this.far = null; this.vision = null; this.crop = document.createElement('canvas'); this.cctx = this.crop.getContext('2d'); this.lastFar = null; this.ready = false; this.status = 'off'; this.t = 0; this.fails = 0; this.worker = null; this.busy = false; this.inbox = []; this.flip = false; this.ts = { near: 0, far: 0 }; this.ms = 0; this.lastT = -1; }
  async load(model = 'full', onStatus = () => {}) {
    if (this.ready) return true;
    onStatus('Loading pose models (about 15 MB, once)');
    try { this.delegate = await this._worker(); this.mode = 'worker'; }
    catch (e) { console.warn('[gt] pose worker unavailable, running pose on the page', e); this.worker?.terminate(); this.worker = null; await this._page(model); this.mode = 'page'; }
    this.ready = true; this.status = 'ready';
    onStatus(`Pose ready (${this.mode}, ${this.delegate})`);
    return true;
  }
  _worker() {
    return new Promise((resolve, reject) => {
      // a classic worker, not a module one: MediaPipe loads its WASM glue with importScripts, which
      // module workers lack ("ModuleFactory not set"); import() of the library still works in it
      const w = new Worker(URL.createObjectURL(new Blob([POSE_WORKER], { type: 'text/javascript' })));
      this.worker = w;
      const timer = setTimeout(() => reject(new Error('the pose worker did not start')), 60000);
      w.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || 'pose worker error')); };
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'ready') { clearTimeout(timer); resolve(m.delegate); }
        else if (m.type === 'fail') { clearTimeout(timer); reject(new Error(m.error)); }
        else if (m.type === 'pose') this._take(m);
      };
      w.postMessage({ type: 'init', cdn: MP_CDN, models: { near: MP_MODELS.lite, far: MP_MODELS.full } });
    });
  }
  async _page(model) {
    const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('The pose model did not load in time. Check the internet connection.')), ms));
    const { FilesetResolver, PoseLandmarker } = await Promise.race([import(MP_CDN), timeout(40000)]);
    this.vision = await Promise.race([FilesetResolver.forVisionTasks(MP_CDN + '/wasm'), timeout(40000)]);
    const make = (delegate, m) => PoseLandmarker.createFromOptions(this.vision, { baseOptions: { modelAssetPath: MP_MODELS[m] || MP_MODELS.full, delegate }, runningMode: 'VIDEO', numPoses: 2, minPoseDetectionConfidence: 0.35, minPosePresenceConfidence: 0.35, minTrackingConfidence: 0.4 });
    let delegate = 'GPU';
    try { this.near = await Promise.race([make('GPU', 'lite'), timeout(40000)]); }
    catch (e) { console.warn('[gt] GPU delegate failed, using CPU', e); delegate = 'CPU'; this.near = await make('CPU', 'lite'); }
    this.far = await make(delegate, model);
    this.delegate = delegate;
  }

  /**
   * Fresh results since the last call, [{ key, lm, world, t }], lm normalised to the full frame and
   * world in metres hip-centred (MediaPipe's convention), or null where nobody was found. In the
   * worker the next pass starts as soon as the last is back; on the page one runs when the cadence
   * allows (at most 30 a second, fewer when a pass costs more than half a frame).
   */
  next(source, w, h, cam, t, nowMs) {
    if (!this.ready) return [];
    this.cam = cam; this.w = w; this.h = h;
    if (this.mode === 'worker') {
      if (this.busy && performance.now() - this.jobAt > 2000) this.busy = false;   // a pass that never came back (worker error, lost GPU)
      // at most POSE_HZ passes a second, as on the page: back to back, the pose models alone held
      // a phone's GPU flat out for a whole match, and a phone that hot on a fence throttles the camera
      if (!this.busy && performance.now() - (this.jobAt || 0) >= 1000 / POSE_HZ) this._job(source, t, nowMs);
      const out = this.inbox; this.inbox = []; return out;
    }
    if (t < this.lastT) this.lastT = -1;   // scrubbed back
    if (t - this.lastT < Math.max(1 / POSE_HZ, this.ms / 500) - 1e-3) return [];
    this.lastT = t; this.flip = !this.flip;
    const key = this.flip ? 'near' : 'far', p0 = performance.now(), got = this.detect(source, w, h, cam, nowMs, key)[key];
    this.ms = 0.8 * this.ms + 0.2 * (performance.now() - p0);
    return [{ key, lm: got?.lm ?? null, world: got?.world ?? null, t }];
  }
  /** Hand the worker the next player's picture: the whole frame for the near one, the far crop up-scaled. */
  _job(source, t, nowMs) {
    this.flip = !this.flip;
    const key = this.flip ? 'near' : 'far', box = key === 'near' ? [0, 0, 1, 1] : this._farBox(this.cam, this.w, this.h);
    const sw = source.videoWidth || source.width, sh = source.videoHeight || source.height, bw = (box[2] - box[0]) * sw, bh = (box[3] - box[1]) * sh;
    if (!(bw > 8 && bh > 8)) return;
    const k = (key === 'near' ? 640 : 512) / Math.max(bw, bh), ow = Math.round(bw * k), oh = Math.round(bh * k);
    this.busy = true; this.jobAt = performance.now();
    // Cropped and resized in one call where the browser can; where it cannot (WebKit has refused
    // resize options and video sources in some versions) the crop is drawn on a canvas first, and
    // that is remembered so a failure costs one frame, not every frame
    const viaCanvas = () => { this.crop.width = ow; this.crop.height = oh; this.cctx.drawImage(source, box[0] * sw, box[1] * sh, bw, bh, 0, 0, ow, oh); return createImageBitmap(this.crop); };
    (this.bmCanvas ? viaCanvas() : createImageBitmap(source, box[0] * sw, box[1] * sh, bw, bh, { resizeWidth: ow, resizeHeight: oh }).catch(() => { this.bmCanvas = true; return viaCanvas(); }))
      .then((bm) => { const ts = (this.ts[key] = Math.max(this.ts[key] + 1, Math.round(nowMs))); this.worker.postMessage({ type: 'detect', key, bm, ts, t, box }, [bm]); })
      .catch((e) => { this.busy = false; console.warn('[gt] pose frame grab failed', e); });
  }
  _take(m) {
    this.busy = false; this.ms = 0.8 * this.ms + 0.2 * (performance.now() - this.jobAt);
    const got = this._pick(m.lms, m.worlds, m.key, m.box);
    if (m.key === 'far') this._farSeen(got);
    this.inbox.push({ key: m.key, lm: got?.lm ?? null, world: got?.world ?? null, t: m.t });
  }
  /** The far player found (a new lock) or missed (one more miss on the old one). */
  _farSeen(got) { if (got) { this.lastFar = boxOf(got.lm); this.farMiss = 0; } else this.farMiss = (this.farMiss || 0) + 1; }
  /** Of the bodies found in the picture box, the one standing on this end's half of the court (the tallest). */
  _pick(lms, worlds, key, box) {
    const cam = this.cam, w = this.w, h = this.h, wantNear = key === 'near';
    const onCourt = (lm) => {
      // feet → ground; the near player stands on y < NET, the far one on y > NET (with run-off)
      if (!cam) return 1;
      const g = cam.atHeight(((lm[27][0] + lm[28][0]) / 2) * w, Math.max(lm[27][1], lm[28][1]) * h, 0); if (!g) return 0;
      return Math.abs(g[0]) < CT.D + 3 && (wantNear ? g[1] > -6 && g[1] < CT.NET : g[1] > CT.NET && g[1] < CT.L + 7) ? 1 : 0;
    };
    let best = null, bs = 0;
    lms.forEach((l, k) => {
      const lm = l.map((p) => [box[0] + p[0] * (box[2] - box[0]), box[1] + p[1] * (box[3] - box[1]), p[2]]), b = boxOf(lm), sc = onCourt(lm) * (b[3] - b[1]);
      if (sc > bs) { bs = sc; best = { lm, world: worlds[k] ?? null }; }
    });
    return best;
  }
  /** Where to look for the far player: round the last one found, else the far band of the court, in tiles. */
  _farBox(cam, w, h) {
    let box;
    // the last lock, widened on each pass that missed the player (a server walking across between
    // points leaves a tight crop in one pass), for up to 3 misses before searching afresh
    if (this.lastFar && (this.farMiss || 0) < 3) { const b = this.lastFar; const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, s = Math.max(b[2] - b[0], b[3] - b[1]) * (2.6 + 1.2 * (this.farMiss || 0)); box = [cx - s / 2, cy - s * 0.55, cx + s / 2, cy + s * 0.45]; }
    else if (cam && (this.zone = !this.zone)) {
      // Every other search pass, the serving zone behind the far baseline: where the next point
      // starts. Searching the band tile by tile took longer than a server's walk to the line, and on
      // the college video a far serve went by before the lock came back (255.5 s).
      const pts = [[-4.5, CT.L - 1, 0], [4.5, CT.L - 1, 0], [-4.5, CT.L + 3, 2.6], [4.5, CT.L + 3, 2.6]].map((p) => cam.project(p));
      box = [Math.min(...pts.map((p) => p[0])) / w, Math.min(...pts.map((p) => p[1])) / h, Math.max(...pts.map((p) => p[0])) / w, Math.max(...pts.map((p) => p[1])) / h];
    }
    else if (cam) {
      const pts = [[-CT.D - 2, CT.NET + 1.5, 0], [CT.D + 2, CT.NET + 1.5, 0], [-CT.D - 2, CT.L + 4, 2.6], [CT.D + 2, CT.L + 4, 2.6], [-CT.D - 2, CT.L + 4, 0], [CT.D + 2, CT.L + 4, 0]].map((p) => cam.project(p));
      box = [Math.min(...pts.map((p) => p[0])) / w, Math.min(...pts.map((p) => p[1])) / h, Math.max(...pts.map((p) => p[0])) / w, Math.max(...pts.map((p) => p[1])) / h];
      // The far band is ~5:1. Letterboxed into the model's square input the far player
      // shrinks below what it can find, so search it as half-overlapping tiles (~1.5:1),
      // one per pass, until the first lock hands over to the tight crop above.
      const bwN = box[2] - box[0], n = Math.ceil(bwN / (((box[3] - box[1]) * h / w) * 1.5));
      if (n > 1) { this.tile = ((this.tile || 0) + 1) % (2 * n - 1); const tw = bwN / n, x0 = box[0] + this.tile * tw / 2; box = [x0, box[1], x0 + tw, box[3]]; }
    }
    else box = [0.2, 0.1, 0.8, 0.5];
    return [clamp(box[0], 0, 1), clamp(box[1], 0, 1), clamp(box[2], 0, 1), clamp(box[3], 0, 1)];
  }
  /** On the page: detect one player or both, now. Returns { near, far }, each { lm, world } or null. */
  detect(source, w, h, cam, nowMs, which = 'both') {
    if (!this.ready || this.mode === 'worker') return { near: null, far: null };
    const ts = Math.max(this.t + 1, Math.round(nowMs)); this.t = ts;
    this.cam = cam; this.w = w; this.h = h;
    const out = { near: null, far: null };
    // _pick and boxOf read [x, y, vis] arrays, not MediaPipe's {x, y, visibility} objects
    const flat = (r) => [(r.landmarks || []).map((l) => l.map((p) => [p.x, p.y, p.visibility ?? 1])), (r.worldLandmarks || []).map((l) => l.map((p) => [p.x, p.y, p.z]))];
    try {
      if (which !== 'far') out.near = this._pick(...flat(this.near.detectForVideo(source, ts)), 'near', [0, 0, 1, 1]);
      if (which !== 'near') {
        const box = this._farBox(cam, w, h), bw = (box[2] - box[0]) * w, bh = (box[3] - box[1]) * h;
        if (bw > 8 && bh > 8) {
          const S = 512 / Math.max(bw, bh), sw = source.videoWidth || w, sh = source.videoHeight || h; // a <video> crops in its own pixels
          this.crop.width = Math.round(bw * S); this.crop.height = Math.round(bh * S);
          this.cctx.drawImage(source, box[0] * sw, box[1] * sh, (box[2] - box[0]) * sw, (box[3] - box[1]) * sh, 0, 0, this.crop.width, this.crop.height);
          out.far = this._pick(...flat(this.far.detectForVideo(this.crop, ts)), 'far', box);
          this._farSeen(out.far);
        }
      }
      this.fails = 0;
    } catch (e) { this.fails++; console.warn('[gt] pose detect failed', e); }
    return out;
  }
}
function boxOf(lm) { let x0 = 1, y0 = 1, x1 = 0, y1 = 0; for (const p of lm) { if ((p[2] ?? 1) < 0.2) continue; if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; } return [x0, y0, x1, y1]; }

/** One-euro-ish smoothing of a landmark set (keeps fast swings, kills jitter). */
class LmSmoother {
  constructor(a = 0.55) { this.a = a; this.prev = null; }
  push(lm) { if (!lm) { this.prev = null; return null; } if (!this.prev) { this.prev = lm.map((p) => p.slice()); return this.prev; } const a = this.a; this.prev = lm.map((p, i) => { const q = this.prev[i], d = Math.hypot(p[0] - q[0], p[1] - q[1]), k = clamp(a + d * 25, a, 1); return [q[0] + (p[0] - q[0]) * k, q[1] + (p[1] - q[1]) * k, p[2]]; }); return this.prev; }
}

// ------------------------------------------------------------------------------- form
/** Upright 3-D points (index 2 = up). MediaPipe world: y is DOWN and z toward the camera. */
function uprightFromMp(world) { return world ? world.map((p) => [p[0], p[2], -p[1]]) : null; }
function angle3(a, b, c) { const u = V.sub(a, b), w = V.sub(c, b); const d = V.dot(u, w) / ((V.len(u) * V.len(w)) || 1); return Math.acos(clamp(d, -1, 1)) / DEG; }
function kneeAngles(P) { return [angle3(P[23], P[25], P[27]), angle3(P[24], P[26], P[28])]; }
function hipShoulderSep(P) {
  const a1 = Math.atan2(P[12][1] - P[11][1], P[12][0] - P[11][0]), a2 = Math.atan2(P[24][1] - P[23][1], P[24][0] - P[23][0]);
  let d = (a1 - a2) / DEG; while (d > 180) d -= 360; while (d < -180) d += 360; return Math.abs(d);
}
function stanceRatio(P) { const fa = Math.hypot(P[27][0] - P[28][0], P[27][1] - P[28][1]), hw = Math.hypot(P[23][0] - P[24][0], P[23][1] - P[24][1]); return hw > 0.01 ? fa / hw : null; }
function hipHeight(P) { return (P[23][2] + P[24][2]) / 2; }

/**
 * Body-shape numbers for one stroke from a buffer of upright 3-D frames {t, P}.
 * tc = contact time. Serve adds trophy-knee; groundstrokes add load and separation.
 */
function strokeForm(buf, tc, kind, oppContactT) {
  const win = buf.filter((f) => f.t >= tc - 0.75 && f.t <= tc + 0.05 && f.P);
  if (win.length < 2) return null;
  const form = {};
  let kmin = 181, sep = 0;
  for (const f of win) { const [a, b] = kneeAngles(f.P); kmin = Math.min(kmin, a, b); sep = Math.max(sep, hipShoulderSep(f.P)); }
  const atC = win.reduce((best, f) => (Math.abs(f.t - tc) < Math.abs(best.t - tc) ? f : best), win[0]);
  if (kind === 'serve') {
    const pre = win.filter((f) => f.t < tc - 0.08);
    form.trophyKnee = pre.length ? Math.round(Math.min(...pre.map((f) => Math.min(...kneeAngles(f.P))))) : null;
  } else {
    form.kneeMin = Math.round(kmin);
    form.sep = Math.round(sep);
    form.stance = atC ? Math.round(stanceRatio(atC.P) * 10) / 10 : null;
  }
  // split step: a small hop of the hips just before the opponent struck the ball
  if (oppContactT != null) {
    const sw = buf.filter((f) => f.t >= oppContactT - 0.45 && f.t <= oppContactT + 0.25 && f.P);
    if (sw.length >= 3) { const hs = sw.map((f) => hipHeight(f.P)); const base = Math.min(hs[0], hs[hs.length - 1]); form.splitStep = Math.max(...hs) - base > 0.035; }
  }
  return form;
}

// ------------------------------------------------------------------------------- serves
/**
 * A serve, read from the server's body: the start of every point and of every second serve,
 * seen even where the ball is not (the far end's, often). The serve is the one stroke made from
 * behind the baseline out of the trophy position: the tossing arm up, its wrist well over the
 * head, the hitting elbow up at the shoulders, held through the toss to the contact. On the
 * college match video that held 0.47-1.0 s for all 14 serves in 60-240 s (first and second, both
 * ends), while a stretch, a fist pump or a high ball in a rally held 0.26 s at most. Where the
 * server stands says the side (deuce on their right): read as the median over the trophy, since
 * one pose's feet at the far end can be a metre off.
 * ponytail: the body alone; the toss (a ball rising over the head) and the bounces before it are
 * confirmation to add if a court shows false serves.
 */
const SERVE_HOLD = 0.35;   // s the trophy must hold (5 poses at 15 Hz)
// s without it that still continue one trophy: between the toss and the racket coming up, many
// motions drop both arms below the head for ~0.33 s (302.3 s on the college video), and 0.35 split
// that serve in two halves too short to count
const SERVE_GAP = 0.5;
export class ServeWatch {
  constructor() { this.run = { near: null, far: null }; }
  /**
   * One pose of the player at end ('near' | 'far'), landmarks normalised to the W x H frame.
   * Returns { t (the toss), end, x, y (where the server stands, m) } once per serve, as soon as
   * the trophy has held (before the contact, ~0.8 s after the toss), or null.
   */
  push(t, end, lm, cam, W, H) {
    let r = this.run[end];
    if (r && t - r.last > SERVE_GAP) r = this.run[end] = null;
    if (!lm || !trophy(lm)) return null;
    const g = cam.atHeight(((lm[27][0] + lm[28][0]) / 2) * W, Math.max(lm[27][1], lm[28][1]) * H, 0);
    // on or behind the baseline (the far end's depth is metres unsure, so no limit behind it)
    if (!g || !(end === 'near' ? g[1] < 1 : g[1] > CT.L - 1) || Math.abs(g[0]) > CT.D + 1.5) return null;
    if (!r) r = this.run[end] = { t0: t, last: t, xs: [], fired: false };
    r.last = t; r.xs.push(g[0]);
    if (r.fired || t - r.t0 < SERVE_HOLD) return null;
    r.fired = true;
    const xs = r.xs.slice().sort((a, b) => a - b), x = xs[xs.length >> 1];
    return { t: r.t0, end, x, y: end === 'near' ? Math.min(0, g[1]) : Math.max(CT.L, g[1]) };
  }
}
/** The trophy position: a wrist a third of a torso over the head, and an elbow over the shoulders (image y is down). */
function trophy(lm) {
  const sh = (lm[11][1] + lm[12][1]) / 2, torso = (lm[23][1] + lm[24][1]) / 2 - sh;
  return torso > 0 && Math.min(lm[15][1], lm[16][1]) < lm[0][1] - 0.3 * torso && Math.min(lm[13][1], lm[14][1]) < sh;
}

// ------------------------------------------------------------------------------- clips
/**
 * Pose history per player, so a trend can be shown as the body moving, not a number.
 * Frames are stored normalised to the frame (x, y in 0..1) at ~15 fps.
 */
class ClipStore {
  constructor() { this.buf = [[], []]; this.shots = new Map(); }
  push(who, t, lm) { const b = this.buf[who]; const last = b[b.length - 1]; if (last && t - last.t < 1 / 16) return; b.push({ t, lm: lm.map((p) => [Math.round(p[0] * 1e4) / 1e4, Math.round(p[1] * 1e4) / 1e4, Math.round((p[2] ?? 1) * 100) / 100]) }); while (b.length && t - b[0].t > 14) b.shift(); }
  /** Keep the frames around a stroke, keyed by point n and shot index. */
  keepShot(n, i, who, tc) { const fr = this.buf[who].filter((f) => f.t >= tc - 0.9 && f.t <= tc + 0.5); if (fr.length >= 4) { this.shots.set(`${n}:${i}`, { who, tc, frames: fr }); if (this.shots.size > 160) this.shots.delete(this.shots.keys().next().value); } }
  /**
   * A clip for a trend: each referenced stroke, re-centred on the hips and scaled by the
   * torso so the body shape (not where on court it happened) is what you see.
   */
  build(refs, title, who) {
    const seqs = refs.map((r) => this.shots.get(`${r.n}:${r.i}`)).filter(Boolean);
    if (!seqs.length) return null;
    const frames = [];
    for (const s of seqs) {
      for (const f of s.frames) {
        const L = f.lm, hx = (L[23][0] + L[24][0]) / 2, hy = (L[23][1] + L[24][1]) / 2, sx = (L[11][0] + L[12][0]) / 2, sy = (L[11][1] + L[12][1]) / 2;
        const torso = Math.hypot(sx - hx, sy - hy) || 0.05, k = 0.22 / torso;
        frames.push(L.map((p) => [Math.round((0.5 + (p[0] - hx) * k) * 1000) / 1000, Math.round((0.58 + (p[1] - hy) * k) * 1000) / 1000, p[2]]));
      }
      frames.push(null); // a beat between strokes
    }
    return { w: 1, h: 1, fps: 15, title, who, frames: frames.map((f) => f || frames[0]) };
  }
}

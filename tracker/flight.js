/* tracker/flight.js — the ball as a body in flight, not a dot on the screen.
 *
 * Each flight between two events (a hit, a bounce) is ONE 3-D trajectory: a launch point and
 * a velocity, flown under gravity and drag, which the calibrated camera projects back onto
 * the pixels. Fitting every sample of a flight at once is what one frame cannot do: gravity is
 * 9.81 m/s² at any distance, so how fast the ball curves on the screen says how far away it
 * is. The fit predicts where the next sample must be (the image tracker's search gate), when
 * and where the ball meets the court (a bounce nobody saw is still a bounce), and how sure
 * that is (the line call is a probability, not a guess).
 *
 * Every hit sets an expectation. The near player's shot goes AWAY from the camera, the far
 * player's comes BACK, at the pace of a tennis shot; it lands on the other half, and the other
 * end hits it next. Until gravity's curve shows (a few tenths of a second) that expectation is
 * what tells a fast ball coming at the camera from a slow one rising far away. When a flight
 * breaks, the break is weighed as each thing it could be (a bounce, a hit from either end, a
 * stray blob) by how well a flight from that event explains the samples after it, how near a
 * player it happened, and how likely the rally makes it; the most probable reading wins and
 * carries its probability.
 */

import { CT, V, solveLinear, aeroAccel, BALL_R, netHeightAt } from './engine.js';

const FL_SIG = 2.5;      // px: one ball sample's error at 1280x720 (motion blur, the half-size detector)
const FL_STEP = 1 / 120; // s: integration step (RK2 is exact under gravity alone; drag is gentle at this step)
const FL_G = 9.81;
const FL_MAXOBS = 30;    // samples a fit uses (evenly thinned): the cost stays flat on a long lob
const FL_KD = 0.0203;    // 1/m: drag deceleration per (m/s)², engine.js's aero at Cd 0.55
const FL_Z6 = [0, 0, 0, 0, 0, 0];

/** States [x, y, z, vx, vy, vz] at times taus (s after launch, ascending; negative flies backwards), spinning at rpm (+ topspin). */
export function flyStates(p, v, taus, rpm = 0) {
  const out = new Array(taus.length);
  let q0 = p[0], q1 = p[1], q2 = p[2], w0 = v[0], w1 = v[1], w2 = v[2], t = 0;
  for (let i = 0; i < taus.length; i++) {
    const T = taus[i];
    while (Math.abs(T - t) > 1e-9) {
      const h = T > t ? Math.min(FL_STEP, T - t) : Math.max(-FL_STEP, T - t);
      const a = aeroAccel([w0, w1, w2], rpm);
      const m0 = w0 + a[0] * h / 2, m1 = w1 + a[1] * h / 2, m2 = w2 + a[2] * h / 2;
      const b = aeroAccel([m0, m1, m2], rpm);
      q0 += m0 * h; q1 += m1 * h; q2 += m2 * h; w0 += b[0] * h; w1 += b[1] * h; w2 += b[2] * h; t += h;
    }
    out[i] = [q0, q1, q2, w0, w1, w2];
  }
  return out;
}

const flThin = (a, n) => (a.length <= n ? a : Array.from({ length: n }, (_, i) => a[Math.round((i * (a.length - 1)) / (n - 1))]));
/** d(position at τ)/d(launch velocity): τ under gravity alone, a little less as drag bleeds pace off. */
const flGain = (tau, sp) => { const k = FL_KD * sp; return k * Math.abs(tau) < 1e-4 ? tau : (1 - Math.exp(-k * tau)) / k; };
/** Pixel of world point P, with the gradients d(u)/dP and d(v)/dP. */
function flProj(cam, P) {
  const R = cam.R, d = [P[0] - cam.C[0], P[1] - cam.C[1], P[2] - cam.C[2]];
  const X = V.dot(R[0], d), Y = V.dot(R[1], d), Z = V.dot(R[2], d);
  if (Z < 0.5) return null;
  const a = cam.f / Z, xz = X / Z, yz = Y / Z;
  return { u: cam.cx + cam.f * xz, v: cam.cy + cam.f * yz, du: [0, 1, 2].map((j) => a * (R[0][j] - xz * R[2][j])), dv: [0, 1, 2].map((j) => a * (R[1][j] - yz * R[2][j])) };
}
const flRow = (g, k, s) => [g[0] * s, g[1] * s, g[2] * s, g[0] * s * k, g[1] * s * k, g[2] * s * k];
const flQuad = (a, C, b) => a.reduce((s, ai, i) => s + ai * C[i].reduce((ss, c, j) => ss + c * b[j], 0), 0);

/**
 * Drag-free start for the fit, solved outright. A sample (u, v) says the ball is on that pixel's
 * ray: (R0 - x R2)·(P - C) = 0 and (R1 - y R2)·(P - C) = 0, with x, y the normalised pixel. Under
 * gravity alone P(τ) = p + v τ - ½ g τ² ẑ is linear in (p, v), so every sample adds two linear rows,
 * and so does the prior. Rows are scaled by f / depth so they weigh as pixels; depths from a first pass.
 */
function flInit(cam, obs, taus, prior) {
  const { R, C, f } = cam;
  let X = null;
  for (let pass = 0; pass < 2; pass++) {
    const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), b = new Array(6).fill(0);
    const add = (row, rhs, w) => { for (let i = 0; i < 6; i++) { b[i] += row[i] * rhs * w * w; for (let j = 0; j < 6; j++) A[i][j] += row[i] * row[j] * w * w; } };
    obs.forEach((o, i) => {
      const x = (o.u - cam.cx) / f, y = (o.v - cam.cy) / f, tau = taus[i];
      let depth;
      if (X) depth = V.dot(R[2], V.sub([X[0] + X[3] * tau, X[1] + X[4] * tau, X[2] + X[5] * tau - 0.5 * FL_G * tau * tau], C));
      else if (prior.p) depth = V.dot(R[2], V.sub(prior.p, C));
      else { const g = cam.atHeight(o.u, o.v, 1); depth = g ? V.dot(R[2], V.sub(g, C)) : 15; }
      const w = f / (Math.max(2, depth) * FL_SIG);
      for (const k of [0, 1]) {
        const a = V.sub(R[k], V.mul(R[2], k ? y : x));
        add([a[0], a[1], a[2], a[0] * tau, a[1] * tau, a[2] * tau], V.dot(a, C) + 0.5 * FL_G * tau * tau * a[2], w);
      }
    });
    for (let j = 0; j < 6; j++) {
      const m = j < 3 ? prior.p?.[j] : prior.vm?.[j - 3], s = j < 3 ? prior.ps?.[j] : prior.vs?.[j - 3];
      if (m === undefined) continue;
      const row = FL_Z6.slice(); row[j] = 1; add(row, m, 1 / s);
    }
    for (let j = 3; j < 6; j++) A[j][j] += 1e-4; // a whisper of ridge: a two-sample start stays solvable
    const s = solveLinear(A, b);
    if (!s || s.some((q) => !Number.isFinite(q))) return X;
    X = s;
  }
  return X;
}

/**
 * One flight from its samples (Levenberg-Marquardt on the pixels, Cauchy-weighted so a stray
 * blob cannot drag it). obs: [{t, u, v}] in the camera's pixels; t0 the launch time. prior, all
 * optional: p/ps where it started (m) and how sure; vm/vs the launch velocity the rally expects
 * (m/s) and how sure; dir the sign vy must have (+1 away from the camera, -1 toward it); e =
 * { t, p, ps } a point it passed through later (the bounce or the racket that ended it); rpm
 * the spin it is flown with (a shot's typical topspin: it dips the ball by up to half of g, and
 * a model without it reads every rally ball as long). Returns { t0, p, v, x, rpm, cov, cost, rms, n }.
 */
export function fitFlight(cam, obsAll, t0, prior = {}, guess = null, iters = 10) {
  const obs = flThin(obsAll, FL_MAXOBS), n = obs.length;
  if (n + (prior.p ? 2 : 0) < 3) return null;
  const taus = obs.map((o) => o.t - t0), te = prior.e ? prior.e.t - t0 : null, rpm = prior.rpm ?? 0;
  let x = guess ? guess.slice() : flInit(cam, obs, taus, prior);
  if (!x) return null;
  const wts = new Array(n).fill(1);
  const evalAt = (x, wantJ) => {
    const st = flyStates([x[0], x[1], x[2]], [x[3], x[4], x[5]], te === null ? taus : [...taus, te], rpm), sp = Math.hypot(x[3], x[4], x[5]) || 1e-6;
    const r = [], J = [], row = (res, grad) => { r.push(res); if (wantJ) J.push(grad); };
    for (let i = 0; i < n; i++) {
      const q = flProj(cam, st[i]), k = flGain(taus[i], sp), s = wts[i] / FL_SIG;
      if (!q) { row(60, FL_Z6); row(60, FL_Z6); row(0, FL_Z6); continue; }
      row((q.u - obs[i].u) * s, flRow(q.du, k, s));
      row((q.v - obs[i].v) * s, flRow(q.dv, k, s));
      const zb = st[i][2] + 0.05; row(Math.min(0, zb) / 0.1, zb < 0 ? [0, 0, 10, 0, 0, 10 * k] : FL_Z6); // never through the court
    }
    for (let j = 0; j < 6; j++) {
      const m = j < 3 ? prior.p?.[j] : prior.vm?.[j - 3], s = j < 3 ? prior.ps?.[j] : prior.vs?.[j - 3];
      if (m === undefined) continue;
      const g = FL_Z6.slice(); g[j] = 1 / s; row((x[j] - m) / s, g);
    }
    if (prior.e) { const k = flGain(te, sp); for (let j = 0; j < 3; j++) { const g = FL_Z6.slice(); g[j] = 1 / prior.e.ps[j]; g[j + 3] = k / prior.e.ps[j]; row((st[n][j] - prior.e.p[j]) / prior.e.ps[j], g); } }
    const e = prior.dir ? prior.dir * x[4] - 1.5 : 0;
    row(Math.min(0, e), e < 0 ? [0, 0, 0, 0, prior.dir, 0] : FL_Z6);       // the way the rally says it goes
    const ex = sp - 75;
    row(Math.max(0, ex) / 5, ex > 0 ? [0, 0, 0, x[3] / sp / 5, x[4] / sp / 5, x[5] / sp / 5] : FL_Z6); // nobody hits 170 mph
    return { r, J };
  };
  const sq = (r) => r.reduce((s, v) => s + v * v, 0);
  const normal = (J, r) => {
    const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), g = new Array(6).fill(0);
    for (let k = 0; k < J.length; k++) { const a = J[k]; if (a === FL_Z6) continue; for (let i = 0; i < 6; i++) { if (!a[i]) continue; g[i] += a[i] * r[k]; for (let j = 0; j < 6; j++) A[i][j] += a[i] * a[j]; } }
    return { A, g };
  };
  let E = evalAt(x, true), lam = 1e-3;
  for (let it = 0; it < iters; it++) {
    // re-weight: a sample 3 sigma out counts 0.7, 10 sigma out counts 0.3
    for (let i = 0; i < n; i++) { const e = Math.hypot(E.r[3 * i], E.r[3 * i + 1]) / wts[i]; wts[i] = 1 / Math.sqrt(1 + (e / 3) ** 2); }
    E = evalAt(x, true);
    const cost = sq(E.r), { A, g } = normal(E.J, E.r);
    let stepped = false, done = false;
    for (let tries = 0; tries < 6 && !stepped; tries++) {
      const M = A.map((row, i) => row.map((v, j) => (i === j ? v * (1 + lam) + 1e-9 : v)));
      const d = solveLinear(M, g.map((v) => -v));
      if (!d) { lam *= 10; continue; }
      const xn = x.map((v, i) => v + d[i]), cn = sq(evalAt(xn, false).r);
      if (cn < cost) { x = xn; stepped = true; done = cost - cn < 1e-4 * cost; lam = Math.max(1e-7, lam / 4); } else lam *= 8;
    }
    E = evalAt(x, true);
    if (!stepped || done) break;
  }
  const cost = sq(E.r);
  // covariance of (p, v): the inverse normal matrix, scaled up when the fit is worse than its noise
  let cov = null;
  const { A } = normal(E.J, E.r);
  for (let i = 0; i < 6; i++) A[i][i] += 1e-9;
  const cols = [0, 1, 2, 3, 4, 5].map((j) => solveLinear(A, [0, 1, 2, 3, 4, 5].map((i) => (i === j ? 1 : 0))));
  if (cols.every(Boolean)) { const s2 = Math.max(1, cost / Math.max(1, 2 * n - 6)); cov = cols.map((c, i) => cols.map((d) => d[i] * s2)); }
  let px = 0; for (let i = 0; i < n; i++) px += (E.r[3 * i] ** 2 + E.r[3 * i + 1] ** 2) / (wts[i] * wts[i]);
  return { t0, p: x.slice(0, 3), v: x.slice(3), x, rpm, cov, cost, rms: Math.sqrt(px / Math.max(1, n)) * FL_SIG, n };
}

/** State [x, y, z, vx, vy, vz] of a fitted flight at time t. */
export function flightAt(fit, t) { return flyStates(fit.p, fit.v, [t - fit.t0], fit.rpm)[0]; }

/**
 * Where the fit puts the ball on the screen at time t, and how far off that could be: the
 * pixel covariance J·cov·Jᵀ, its longer axis at 3 sigma, plus the sample noise.
 */
export function flightGate(cam, fit, t) {
  const tau = t - fit.t0, st = flyStates(fit.p, fit.v, [tau], fit.rpm)[0], q = flProj(cam, st);
  if (!q) return null;
  let r = 6 * FL_SIG;
  if (fit.cov) {
    const k = flGain(tau, Math.hypot(...fit.v)), Ju = flRow(q.du, k, 1), Jv = flRow(q.dv, k, 1);
    const suu = flQuad(Ju, fit.cov, Ju), svv = flQuad(Jv, fit.cov, Jv), suv = flQuad(Ju, fit.cov, Jv);
    const lmax = (suu + svv) / 2 + Math.sqrt(((suu - svv) / 2) ** 2 + suv * suv);
    r = Math.min(160, 3 * Math.sqrt(Math.max(0, lmax)) + 3 * FL_SIG);
  }
  return { u: q.u, v: q.v, r, z: st[2], y: st[1] };
}

/**
 * Where and when the flight meets the court after tFrom (null if not within tMax), where it
 * crossed the net on the way, and the bounce point's error sigma [sx, sy] in metres:
 * { t, p, v, netClear, sigma }.
 */
export function flightLanding(fit, tFrom, tMax = 3, cam = null) {
  const taus = []; for (let tau = Math.max(0, tFrom - fit.t0); tau < tFrom - fit.t0 + tMax; tau += 1 / 120) taus.push(tau);
  if (taus.length < 2) return null;
  const st = flyStates(fit.p, fit.v, taus, fit.rpm);
  let netClear = null, netT = null, netAt = null;
  for (let i = 1; i < st.length; i++) {
    const a = st[i - 1], b = st[i];
    if ((a[1] - CT.NET) * (b[1] - CT.NET) <= 0 && a[1] !== b[1] && netClear === null) {
      const k = (CT.NET - a[1]) / (b[1] - a[1]), x = a[0] + (b[0] - a[0]) * k, z = a[2] + (b[2] - a[2]) * k;
      netClear = z - BALL_R - netHeightAt(x); netT = fit.t0 + taus[i - 1] + (taus[i] - taus[i - 1]) * k; netAt = [x, CT.NET, z];
    }
    if (b[2] <= BALL_R && b[5] < 0) {
      const k = (a[2] - BALL_R) / (a[2] - b[2] || 1), tl = fit.t0 + taus[i - 1] + (taus[i] - taus[i - 1]) * k;
      const p = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, BALL_R], v = [b[3], b[4], b[5]];
      return { t: tl, p, v, netClear, netT, netAt, sigma: landingSigma(fit, tl - fit.t0, v, cam, p) };
    }
  }
  return netT ? { t: null, netClear, netT, netAt } : null;
}
/**
 * Bounce-point error: the launch covariance carried along the flight, then slid along it to the
 * court; with cam, and the calibration's own error on that spot of court added (cam.calPx).
 */
function landingSigma(fit, tau, w, cam, p) {
  let s = [0.5, 1.5];
  if (fit.cov) {
    const k = flGain(tau, Math.hypot(...fit.v)), wz = Math.min(-0.5, w[2]);
    const vr = (g) => flQuad(flRow(g, k, 1), fit.cov, flRow(g, k, 1));
    s = [Math.sqrt(Math.max(0, vr([1, 0, -w[0] / wz]))) + 0.03, Math.sqrt(Math.max(0, vr([0, 1, -w[1] / wz]))) + 0.05];
  }
  if (cam?.calPx) { const q = cam.project(p), c = footprint(cam, q[0], q[1], cam.calPx); if (c) s = [Math.hypot(s[0], c[0]), Math.hypot(s[1], c[1])]; }
  return s;
}
/** How far e px on the screen at (u, v) moves a point on the court, across and along (m). */
function footprint(cam, u, v, e) {
  const a = cam.atHeight(u, v, BALL_R), b = cam.atHeight(u, v - e, BALL_R), c = cam.atHeight(u + e, v, BALL_R);
  return a ? [c ? Math.abs(c[0] - a[0]) : 0.3, b ? Math.abs(b[1] - a[1]) : 2] : null;
}

// ---------------------------------------------------------------------------- the rally
/**
 * What the rally expects next, as probabilities: the "possibility of outcome" every reading of
 * a break starts from. After a hit the ball should come down on the OTHER half; after that
 * bounce, the end it bounced on should hit it. Anything else (a volley, a net cord, a second
 * bounce) is allowed, only less likely. Nothing happens twice inside a quarter of a second: a ball
 * that has bounced is in the air ~0.5 s before it can come down again, and no racket strikes twice.
 */
function flPrior(last, type, end, y, t) {
  if (type === 'clutter') return 0.15;
  if (!last) return type === 'hit' ? 0.5 : 0.35;
  if (t - last.t < 0.25 && type === last.type && (type === 'bounce' || end === last.end)) return 0.001;
  if (last.type === 'hit') {
    if (type === 'bounce') return (last.end === 'near' ? y > CT.NET : y < CT.NET) ? 0.85 : 0.04; // in play, or a mishit on the hitter's own side
    return end !== last.end ? 0.1 : 0.01;                                  // a volley; nobody strikes twice
  }
  const side = last.y < CT.NET ? 'near' : 'far';
  if (type === 'hit') return end === side ? 0.82 : 0.02;
  return 0.12;                                                             // a second bounce: the point is over
}
/**
 * The launch the rally expects from a hit at P by that end: away from the camera for the near
 * end, toward it for the far end, at a college groundstroke's pace (~58 mph) or a serve's
 * (~95 mph, struck from over the head and downward), with a groundstroke's or a serve's topspin.
 */
function hitPrior(P, end, cam) {
  const d = end === 'near' ? 1 : -1, serve = P[2] > 2.1;
  // the hitter's depth is read off the feet: ~3 px per metre at the far baseline, ~25 at the near
  const sy = 0.3 + (0.004 * (P[1] - cam.C[1]) ** 2) / Math.max(1, cam.C[2]);
  return { p: [P[0], P[1], P[2]], ps: [0.3, sy, 0.3], dir: d, vm: serve ? [0, 42 * d, -3] : [0, 26 * d, 3], vs: serve ? [6, 10, 4] : [7, 10, 5], rpm: serve ? 1200 : 1800 };
}
/** And from a bounce at B, arriving at velocity w: the same line, slower along the court, and up (restitution ~0.72), with about half the spin. */
function bouncePrior(B, w, sig, rpm) {
  return { p: B, ps: [sig[0], sig[1], 0.03], dir: Math.sign(w[1]) || undefined, vm: [w[0] * 0.7, w[1] * 0.7, Math.abs(w[2]) * 0.72], vs: [3, Math.max(4, Math.abs(w[1]) * 0.35), 3], rpm: rpm * 0.55 };
}
/** The point on pixel (u, v)'s ray where world y is y0: the plane across the court through a player. */
function rayAtY(cam, u, v, y0) {
  const d = cam.ray(u, v); if (Math.abs(d[1]) < 1e-6) return null;
  const s = (y0 - cam.C[1]) / d[1]; return s > 0 ? [cam.C[0] + d[0] * s, y0, cam.C[2] + d[2] * s] : null;
}
/**
 * How far a sample's pixel error moves its point on the court, across and along (m): the ball's
 * own error and the calibration's together. At the far end a pixel is 0.3-0.7 m of court, so a
 * tap-only calibration (~3 px) makes far calls "close" where a line-refined one (<1 px) need not.
 */
function groundSigma(cam, u, v) {
  const f = footprint(cam, u, v, Math.hypot(FL_SIG, cam.calPx || 0)) || [0.3, 2];
  return [f[0] + 0.03, f[1] + 0.05];
}
const FL_SIZE_SIG = 5;   // 1/s: how far a blob's measured growth rate strays (motion blur, the threshold)
const FL_SIZE_MIN = 3;   // half-size px: smaller blobs (the far end) are too coarse to say anything
/**
 * How well flight f explains the ball's apparent size over samples Q, as a log-likelihood bonus:
 * a ball coming at the camera grows and one going away shrinks (area ~ 1/depth^2). For the first
 * 50 ms on the screen a near bounce (still coming) and the near player's hit (now going) look
 * alike, but not in size: on the college match the blob shrank after 7 of 9 near hits and grew
 * after 7 of 10 near bounces. In the 30 fps simulation (sizes with 30% noise and blur) it found 4
 * more of 137 hits with 2 fewer false. 0 where the blobs are too few or too small to say.
 */
export function sizeScore(cam, f, Q) {
  const S = Q.filter((o) => o.a >= FL_SIZE_MIN);
  if (!f || S.length < 3) return 0;
  const tm = S.reduce((a, o) => a + o.t, 0) / S.length, tt = S.reduce((a, o) => a + (o.t - tm) ** 2, 0) || 1e-9;
  const slope = (ys) => { const m = ys.reduce((a, y) => a + y, 0) / ys.length; return S.reduce((a, o, i) => a + (o.t - tm) * (ys[i] - m), 0) / tt; };
  const seen = slope(S.map((o) => Math.log(o.a)));
  const want = slope(S.map((o) => { const P = flightAt(f, o.t); return -2 * Math.log(Math.max(0.5, V.dot(cam.R[2], V.sub(P, cam.C)))); }));
  return 0.5 - 0.5 * Math.min(4, ((seen - want) / FL_SIZE_SIG) ** 2);
}
/** Scores to probabilities (softmax of log-likelihoods), most probable reading first. */
function flRank(H) {
  const m = Math.max(...H.map((h) => h.score)), z = H.reduce((s, h) => s + Math.exp(h.score - m), 0);
  for (const h of H) h.p = Math.exp(h.score - m) / z;
  return H.slice().sort((a, b) => b.p - a.p);
}

/**
 * A landing that belongs to the next court: over a metre outside the doubles sideline on a flight
 * going more across than along. A dual match plays every court at once; this court's shots travel
 * along it (corner to corner is under 1 across for 2 along), the neighbours' strays come in sideways.
 */
function flNextCourt(fit, x) {
  return !!fit && Math.abs(x) > CT.D + 1 && Math.abs(fit.v[0]) > Math.abs(fit.v[1]);
}

const FL_GAP = 0.35;  // s with no sample before a flight counts as lost
/**
 * The online reader. Feed it the image tracker's ball sample each frame (or null) and where the
 * players are; it hands back the hits and bounces it has decided, each with its probability.
 *
 *   players: { near, far }, each null or { box: [u0, v0, u1, v1] the body in px, g: [x, y] the
 *            court under the feet (m), scale: px per metre at the player }
 */
export class FlightTracker {
  constructor(cam) { this.cam = cam; this.reset(); }
  reset() { this.seg = null; this.pend = []; this.last = null; this.lastHitEnd = null; this.gone = null; this.lastObsT = -1e9; }

  _refit(fresh = false) {
    const s = this.seg; if (!s || s.obs.length < 3) return;
    const f = fitFlight(this.cam, s.obs, s.t0, s.prior, fresh || !s.fit ? null : s.fit.x, fresh || !s.fit ? 10 : 3);
    if (f) s.fit = f;
  }
  /**
   * A flight for samples with no event before them (the ball came back into view). A few tenths
   * of a second cannot tell a fast ball coming at the camera from a slow one dropping near it, so
   * the rally says which to expect: with a shot from one end on record, the ball reappearing
   * long after it went out of sight (a high ball leaves the top of the frame) is the reply from
   * the other end. With no rally on, it may also be a toss or a ball bounced before serving.
   */
  _fitStart(Q, gap = 0) {
    const h = this.lastHitEnd, back = h === 'near' ? -1 : 1, pBack = gap > 0.6 ? 0.85 : 0.4;
    const opts = h
      ? [{ dir: back, lp: Math.log(pBack) }, { dir: -back, lp: Math.log(1 - pBack) }]
      : [{ dir: 1, lp: Math.log(0.35) }, { dir: -1, lp: Math.log(0.35) }, { slow: true, lp: Math.log(0.3) }];
    let best = null;
    for (const o of opts) {
      const prior = o.slow ? { vm: [0, 0, 1], vs: [3, 3, 6] } : { dir: o.dir, vm: [0, 20 * o.dir, 3], vs: [10, 15, 8], rpm: h ? 1500 : 0 };
      const f = fitFlight(this.cam, Q, Q[0].t, prior), sc = f ? -0.5 * f.cost + o.lp : -Infinity;
      if (f && (!best || sc > best.sc)) best = { f, prior, sc };
    }
    return best;
  }

  /** Where the physics says the ball is at t, for the image tracker's gate (null without a settled fit). */
  predict(t) {
    const s = this.seg; if (!s?.fit || s.obs.length < 5 || s.fit.rms > 3 * FL_SIG || t - this.lastObsT > 0.5) return null;
    return flightGate(this.cam, s.fit, t);
  }

  push(t, ball, players = {}) {
    const out = [];
    // a flight that went out of view has come down by now: its bounce, unless the rally moved on
    if (this.gone && t >= this.gone.L.t) { const g = this.gone; this.gone = null; if (this.last === g.last) this._landed(out, g.s, g.L); }
    if (ball) {
      const s = this.seg;
      if (!s && this._resume([ball])) return out;
      if (!s) {
        // a long quiet is the end of the rally: the next ball owes nothing to the last one
        if (ball.t - this.lastObsT > 2.5) { this.last = null; this.lastHitEnd = null; }
        this.seg = { t0: ball.t, from: null, obs: [ball], fit: null, prior: {}, gap: ball.t - this.lastObsT }; this.lastObsT = ball.t; return out;
      }
      const settled = s.fit && s.obs.length >= 5 && s.fit.rms < 3 * FL_SIG;
      const g = settled ? flightGate(this.cam, s.fit, ball.t) : null;
      const inGate = settled ? !!g && Math.hypot(ball.u - g.u, ball.v - g.v) < g.r : !this.pend.length;
      if (inGate && ball.t - this.lastObsT < FL_GAP) {
        s.obs.push(ball); this.pend = []; this.lastObsT = ball.t;
        if (!s.from && s.obs.length <= 6) { const b = this._fitStart(s.obs, s.gap); if (b) { s.fit = b.f; s.prior = b.prior; } }
        else this._refit(s.obs.length <= 6);
        // samples that will not make one flight (an event among them): start again from the newest
        if (s.obs.length >= 6 && !(s.fit?.rms < 3 * FL_SIG)) this.seg = { t0: s.obs[s.obs.length - 3].t, from: null, obs: s.obs.slice(-3), fit: null, prior: {} };
        else { this._direction(out, s, players); this._probe(out, players); }
      } else {
        this.pend.push(ball);
        if (this.pend.length >= 3) this._decide(out, players);
      }
    } else if (this.pend.length && t - this.pend[this.pend.length - 1].t > FL_GAP) this.pend = [];
    // a flight that went quiet: if it has come down by now, that bounce happened whether or not
    // anyone saw it (the far end's bounces are ~2 px and often are not)
    if (this.seg && !this.pend.length && t - this.lastObsT > FL_GAP) this._lost(out, t);
    return out;
  }

  /**
   * Which way the ball is going says who struck it last: away from the camera, the near end;
   * toward it, the far end. Once the flight is sure of that (its vy clear of its own error and at
   * a shot's pace) and the rally has a different hitter on record, a hit was missed (the far
   * contact is ~50 px of body and a 2 px ball, behind the net band).
   */
  _direction(out, s, players) {
    const F = s.fit;
    if (s.dirDone || !F?.cov || s.obs.length < 6 || F.rms > 3 * FL_SIG) return;
    const sd = Math.sqrt(Math.max(0, F.cov[4][4]));
    if (!(Math.abs(F.v[1]) > 2 * sd + 3) || Math.hypot(F.v[0], F.v[1]) < 6) return;
    s.dirDone = true;
    // a shot, then, so it spins like one (a toss given spin is pushed sideways by it: none until now)
    if (!s.prior.rpm) { s.prior = { ...s.prior, rpm: 1500 }; this._refit(true); }
    const end = s.fit.v[1] > 0 ? 'near' : 'far';
    if (this.lastHitEnd !== end && s.from?.type !== 'bounce') this._inferHit(out, s, end, players);
  }
  /** Credit a hit nobody saw, at the moment the flight, run backwards, passes the hitter. */
  _inferHit(out, s, end, players) {
    const F = s.fit, pl = players[end], yh = pl ? pl.g[1] : end === 'near' ? -0.5 : CT.L + 0.5, t1 = s.obs[0].t;
    // from the first sample backwards in time (flyStates flies the list in the order given): reversed,
    // the search began 1.8 s back, where the ball was already behind the hitter, so every missed hit
    // was put at the new flight's first sample (0.1 s late at 60 fps, 0.2-0.4 s at 30)
    const taus = []; for (let tau = t1 - F.t0; tau > t1 - F.t0 - 1.8; tau -= 1 / 120) taus.push(tau);
    const back = flyStates(F.p, F.v, taus, F.rpm);
    // At the far end, or where its pixels come back within the hitter's reach: there the flight's
    // depth, run backwards, overshoots the hitter's plane by tenths of a second, but its path on the
    // screen (what the samples pin down) is as good as anywhere. Not at the near end: the near
    // player's mask leaves the first visible sample already within reach.
    const reach = end === 'far' && pl && ((st) => { const q = this.cam.project(st), r = 0.6 * pl.scale, b = pl.box; return q[2] > 0.5 && q[0] > b[0] - r && q[0] < b[2] + r && q[1] > b[1] - r && q[1] < b[3]; });
    let k = back.findIndex((st) => (end === 'near' ? st[1] <= yh : st[1] >= yh) || st[2] < 0 || (reach && reach(st)));
    if (k < 0) k = back.length - 1;
    // never before what is already on record: the camera reads events in order
    const te = Math.max(F.t0 + taus[k], (this.last?.t ?? -Infinity) + 0.01);
    // run backwards a flight's depth error grows fast: past the hitter's plane, take the plane
    let P = back[k];
    if (Math.abs(P[1] - yh) > 1.5) { const q = this.cam.project(P), r = q[2] > 0 && rayAtY(this.cam, q[0], q[1], yh); P = r && r[2] > 0 && r[2] < 3.5 ? r : [pl ? pl.g[0] : 0, yh, 1]; }
    this._emit(out, { type: 'hit', t: te, end, x: P[0], y: P[1], z: Math.min(3.2, Math.max(0.3, P[2])), p: 0.7, inferred: true, feet: pl?.g, flight: null });
  }

  /**
   * The flight went quiet. If it has come down, report the landing it was heading for. If it is
   * still in the air (a high ball out of the top of the frame) keep it: it may come back into
   * view where it says it will, and it lands when it lands.
   */
  _lost(out, t) {
    const s = this.seg; this.seg = null;
    if (!s.fit || s.obs.length < 6 || s.fit.rms > 4 * FL_SIG) return;
    if (!s.from && Math.hypot(s.fit.v[0], s.fit.v[1]) < 6) return;          // a toss or a dribble, not a shot
    const L = flightLanding(s.fit, s.obs[s.obs.length - 1].t, 3, this.cam);
    if (!L?.t) return;
    if (L.t > t) { this.gone = { s, L, last: this.last }; return; }
    this._landed(out, s, L);
  }
  /** A gone flight's new samples, if they are where it said it would be: the same ball, back in view. */
  _resume(Q) {
    const g = this.gone;
    if (!g || Q[0].t >= g.L.t || !Q.every((o) => { const G = flightGate(this.cam, g.s.fit, o.t); return G && Math.hypot(o.u - G.u, o.v - G.v) < G.r; })) return false;
    this.gone = null; this.seg = g.s; g.s.obs.push(...Q); this.lastObsT = Q[Q.length - 1].t; this._refit();
    return true;
  }
  _landed(out, s, L) {
    const p = flPrior(this.last, 'bounce', null, L.p[1], L.t);
    if (p < 0.3 || flNextCourt(s.fit, L.p[0])) return;
    this._emit(out, { type: 'bounce', t: L.t, x: L.p[0], y: L.p[1], sigma: L.sigma, p, inferred: true, flight: s, netClear: L.netClear });
  }

  /**
   * What a break between flight S and the samples Q after it could be. Each reading fits a flight
   * to Q and is scored by that fit, by how near a player it happened, and by what the rally
   * expected (log-likelihoods, added). Each is anchored where the camera is sure, not where S's
   * depth says: a bounce is ON the court under the ball's pixel, a hit is in the plane of the
   * hitter's feet.
   */
  _readings(S, Q, players, only = null) {
    const cam = this.cam, F = S.fit, tl = S.obs[S.obs.length - 1].t, tq = Q[0].t, H = [];
    const lik = (f) => -0.5 * f.cost;
    // the net: the flight crossed the net plane under the tape, and the ball dropped there
    const N = only ? null : flightLanding(F, tl - 0.1, tq - tl + 0.12);
    if (N?.netT && N.netClear < 0.05) {
      const d = Math.sign(F.v[1]) || 1, at = [N.netAt[0], CT.NET - d * 0.15, Math.max(BALL_R, N.netAt[2])];
      const prior = { p: at, ps: [0.3, 0.3, 0.3], vm: [0, -d * 1, 0], vs: [2, 3, 3] }, f = fitFlight(cam, Q, N.netT, prior, null, 6);
      if (f) H.push({ type: 'net', score: lik(f) + Math.log(0.08), f, t: N.netT, at, sig: [0.3, 0.3, 0.3], prior });
    }
    const steps = tq - tl > 0.04 ? 3 : 1;
    for (let k = 0; k <= steps; k++) {
      const te = tl + ((tq - tl) * k) / steps, Ps = flightAt(F, te), q = cam.project(Ps);
      if (q[2] < 0.5) continue;
      // a bounce at te: the ball was on the court under that pixel, coming down
      const B = only && !only.bounce ? null : cam.atHeight(q[0], q[1], BALL_R);
      if (B && Math.abs(B[0]) < CT.D + 4 && B[1] > -5 && B[1] < CT.L + 5) {
        const sig = groundSigma(cam, q[0], q[1]), prior = bouncePrior(B, Ps.slice(3), sig, F.rpm || 0), f = fitFlight(cam, Q, te, prior, null, 6);
        if (f) H.push({ type: 'bounce', score: lik(f) + Math.log(flPrior(this.last, 'bounce', null, B[1], te)) - 0.5 * (Ps[2] / 0.6) ** 2 - (Ps[5] > 0 ? 3 : 0), f, t: te, at: B, sig, prior });
      }
      // a hit at te: by the player whose racket could reach that pixel, at that player's depth
      // (a ball 20 m away can pass over the near player's head on the screen), off the ground
      const k2 = flGain(te - F.t0, Math.hypot(...F.v)), Jy = flRow([0, 1, 0], k2, 1), sy = F.cov ? Math.sqrt(Math.max(0, flQuad(Jy, F.cov, Jy))) : 5;
      for (const end of only ? only.ends : ['near', 'far']) {
        const pl = players[end];
        let P = null, miss = 1;
        if (pl) {
          const r = 0.9 * pl.scale, b = pl.box;   // arm and racket past the body, in px at the player
          const dx = Math.max(b[0] - r - q[0], 0, q[0] - b[2] - r), dy = Math.max(b[1] - r - q[1], 0, q[1] - b[3]);
          miss = Math.hypot(dx, dy) / pl.scale;   // metres out of reach
          P = rayAtY(cam, q[0], q[1], pl.g[1]);
        } else if ((Ps[1] < CT.NET) === (end === 'near')) P = Ps.slice(0, 3);
        if (!P || P[2] < 0.1 || P[2] > 3.6) continue;
        const prior = hitPrior(P, end, cam), depth = -0.5 * ((Ps[1] - P[1]) / (sy + prior.ps[1] + 1)) ** 2, low = Ps[2] < 0.25 ? -0.5 * ((0.25 - Ps[2]) / 0.15) ** 2 : 0;
        const f = fitFlight(cam, Q, te, prior, null, 6);
        if (f) H.push({ type: 'hit', end, score: lik(f) + Math.log(flPrior(this.last, 'hit', end, null, te)) - 0.5 * (miss / 0.4) ** 2 + depth + low, f, t: te, at: P, sig: prior.ps, prior, feet: pl?.g });
      }
    }
    for (const h of H) h.score += sizeScore(cam, h.f, Q);
    return H;
  }

  /** The samples stopped fitting the flight (three outside its gate): read the break. */
  _decide(out, players) {
    const Q = this.pend, tq = Q[0].t;
    // the old flight went quiet before these samples began: it ended on its own, they start anew
    if (this.seg && tq - this.seg.obs[this.seg.obs.length - 1].t > FL_GAP) { this._lost(out, tq); if (this._resume(Q)) { this.pend = []; return; } }
    const S = this.seg, H = [{ type: 'clutter', score: Math.log(flPrior(this.last, 'clutter')) - 2.2 * Q.length }];
    if (S?.fit && S.obs.length >= 5) H.push(...this._readings(S, Q, players));
    else {
      // no settled flight to break from (a new rally, or the old one was lost): the samples start one
      const b = this._fitStart(Q, S ? tq - S.obs[S.obs.length - 1].t : 9);
      if (b) H.push({ type: 'start', score: b.sc + Math.log(0.3) + sizeScore(this.cam, b.f, Q), f: b.f, t: Q[0].t, prior: b.prior });
    }
    const R = flRank(H);
    this.trace?.(H, S, Q);
    // a reading must be more likely than not, or win out after six samples: otherwise wait
    const best = R[0].p >= (Q.length >= 6 ? 0.3 : 0.5) ? R[0] : H[0];
    if (best.type === 'clutter') { if (Q.length >= 6) this.pend = Q.slice(-3); return; } // let more samples speak
    this._commit(out, best, S, Q, players);
  }

  /**
   * When the rally says an event is due (the ball is reaching the next hitter's depth, or the
   * court) the flight is tested before a sample ever misses its gate: at the far end a reply
   * moves a few pixels, and a flight that just bends to take it in loses the hit. The newest
   * samples are read both ways, the old flight carrying on through them or a break before them.
   */
  _probe(out, players) {
    const s = this.seg, n = s.obs.length, F = s.fit;
    if (n < 10 || n - (s.probeN || 0) < 3 || (!s.dirDone && !s.from)) return;
    const t = s.obs[n - 1].t, P = flightAt(F, t), nextEnd = F.v[1] > 0 ? 'far' : 'near', next = players[nextEnd];
    // a flight straining to fit (twice a good one's error) is read every way; otherwise, only what is due
    const only = F.rms > 1.6 * FL_SIG ? null : { bounce: P[2] < 0.6, ends: next && Math.abs(P[1] - next.g[1]) < 4 ? [nextEnd] : [] };
    if (only && !only.bounce && !only.ends.length) return;
    s.probeN = n;
    const k = 4, S1 = { ...s, obs: s.obs.slice(0, n - k) }, Q = s.obs.slice(n - k);
    S1.fit = fitFlight(this.cam, S1.obs, s.t0, s.prior, F.x, 4) || F;
    let cont = 0;
    for (const o of Q) { const g = flightGate(this.cam, S1.fit, o.t), sg = g ? g.r / 3 : 1; cont -= g ? (0.5 * ((o.u - g.u) ** 2 + (o.v - g.v) ** 2)) / (sg * sg) : 50; }
    const H = [{ type: 'continue', score: cont + Math.log(0.5) + sizeScore(this.cam, S1.fit, Q) }, ...this._readings(S1, Q, players, only)];
    const R = flRank(H);
    this.trace?.(H, S1, Q, 'probe');
    if (R[0].type === 'continue' || R[0].p < 0.6) return;
    this.seg = S1;
    this._commit(out, R[0], S1, Q, players);
  }

  /** Put a reading on record: the flight that ended is refitted through the anchor, and a new one begins. */
  _commit(out, best, S, Q, players) {
    if (best.type !== 'start') {
      const F = S.fit;
      // the flight coming in says who struck it: if the rally has someone else on record, that
      // hit was missed, and it goes on record first so the events stay in order
      const by = F.v[1] > 3 ? 'near' : F.v[1] < -3 ? 'far' : null;
      if (by && this.lastHitEnd && by !== this.lastHitEnd && !S.from) this._inferHit(out, S, by, players);
      const ps = best.sig.length === 2 ? [best.sig[0], best.sig[1], 0.05] : best.sig;
      S.fit = fitFlight(this.cam, S.obs, S.t0, { ...S.prior, e: { t: best.t, p: best.at, ps } }, F.x) || F;
      // the net reaches the camera as what it is to the rules: a ball down on the hitter's own side
      const ev = { type: best.type === 'net' ? 'bounce' : best.type, net: best.type === 'net', t: best.t, x: best.at[0], y: best.at[1], z: best.at[2], p: best.p, flight: S };
      if (ev.type === 'bounce') { ev.sigma = best.sig; ev.netClear = flightLanding(S.fit, S.t0)?.netClear ?? null; }
      else { ev.end = best.end; ev.feet = best.feet; }
      if (!(ev.type === 'bounce' && !ev.net && flNextCourt(S.fit, ev.x))) this._emit(out, ev);
    }
    const from = best.type === 'start' ? null : { type: best.type, end: best.end, y: best.at[1] };
    this.seg = { t0: best.t, from, obs: Q.slice(), fit: best.f, prior: best.prior };
    this.pend = []; this.lastObsT = Q[Q.length - 1].t;
  }

  _emit(out, ev) {
    if (ev.type === 'hit') this.lastHitEnd = ev.end; else ev.by = this.lastHitEnd;
    this.last = { type: ev.type, end: ev.end, y: ev.y, t: ev.t };
    out.push(ev);
  }
}

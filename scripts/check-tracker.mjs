// The tracker's ball gate and flight reader: node --test scripts/check-tracker.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// tracker/ has no package.json "type", so node reparses it as ESM and warns once per file.
const printWarning = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.code !== 'MODULE_TYPELESS_PACKAGE_JSON') printWarning.forEach((l) => l(w));
});

const { CT, defaultCamera, DemoMatch, bodyPoints, calibrate, refineCalibration, SINGLES_CORNERS } = await import('../tracker/engine.js');
const { playArea, BallDetector, ServeWatch } = await import('../tracker/vision.js');
const { fitFlight, flyStates, flightLanding, FlightTracker, sizeScore } = await import('../tracker/flight.js');
const { Umpire, Hindsight } = await import('../src/tennis/umpire.js');
const { MatchScore, FORMATS } = await import('../src/tennis/score.js');
globalThis.MatchScore = MatchScore; // engine.js meets it as a page global

test('a stray contact between points does not postpone the next serve', () => {
  const u = new Umpire();
  u.hit({ t: 5, end: 'far', x: 0, y: 22, overhead: false }); // a ball knocked back to the server
  u.hit({ t: 5.4, end: 'near', x: 0.5, y: -0.5, overhead: true });
  assert.equal(u.p?.phase, 'serve');
});

test('a high contact from inside the baseline or out wide is not a serve', () => {
  const u = new Umpire();
  u.hit({ t: 5, end: 'far', x: 1, y: 23.37, overhead: true });   // 0.4 m inside the far baseline (clip 9)
  u.hit({ t: 12, end: 'near', x: 3.6, y: -0.5, overhead: true }); // out by the singles sideline
  assert.equal(u.p, null);
  u.hit({ t: 20, end: 'near', x: 0.5, y: -0.2, overhead: true });
  assert.equal(u.p?.phase, 'serve');
});

test('a ball knocked back after a winner does not reopen the point; rally rhythm does', () => {
  const play = () => {
    const u = new Umpire();
    u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });
    u.bounce({ t: 0.8, x: -2, y: 15 });
    u.hit({ t: 1.6, end: 'far', x: -1, y: 24 });
    u.bounce({ t: 2.6, x: 1, y: 5 });                                // in, and not got back: far wins
    return u;
  };
  const u = play(), out = [];
  u.hit({ t: 8, end: 'near', x: 0, y: -1, overhead: false });       // the near player knocks it back
  u.bounce({ t: 8.9, x: 0, y: 20 });
  for (let t = 9; t < 20; t += 0.1) { const r = u.tick(t); if (r) out.push(r); }
  assert.equal(out.length, 1);
  assert.equal(out[0].draft.winnerEnd, 'far');
  const v = play();                                                 // the near reply was missed and the rally goes on
  v.hit({ t: 7.9, end: 'near', x: 0, y: -1 });                     // held: past the window and the late reply
  v.hit({ t: 8.9, end: 'far', x: 0, y: 24 });
  assert.ok(!v.p.held);
  assert.equal(v.p.lastHit.end, 'far');
});

test('an assumed fault is undone when the server next strikes from inside the court', () => {
  const u = new Umpire();
  u.hit({ t: 10, end: 'near', x: 0.5, y: -0.5, overhead: true }); // the serve; its landing is never seen
  assert.equal(u.tick(11.7), null);
  assert.equal(u.p.phase, 'betweenServes');
  u.hit({ t: 13, end: 'near', x: -1, y: 4.5, overhead: false }); // a groundstroke from mid-court
  assert.equal(u.p.phase, 'rally');
  assert.equal(u.p.serve1In, true);
  assert.deepEqual(u.p.faults, []);
  assert.ok(u.p.shots.some((s) => s.end === 'far' && s.inferred), 'the far return is credited');
});

test('a bounce error of [across, along] reads each line on its own error, and never makes a NaN call', () => {
  // The page passes the tracker's [across, along]; divided as one number it made every call NaN.
  const u = new Umpire();
  u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });   // the serve
  u.bounce({ t: 0.8, x: -2, y: 15, sigma: [0.05, 0.3] });          // in
  u.hit({ t: 1.6, end: 'far', x: -1, y: 24 });                      // returned
  u.bounce({ t: 2.6, x: 1.2, y: -0.4, sigma: [0.05, 1.5] });       // 0.4 m long, 2.9 m inside the sideline
  let d = null;
  for (let t = 3; !d && t < 20; t += 0.1) d = u.tick(t);
  assert.ok(d, 'the point ends');
  const c = d.evidence.call;
  assert.ok(Number.isFinite(c.margin) && c.sigma === 1.5, `the baseline read on the along error: ${JSON.stringify(c)}`);
  assert.equal(d.draft.winnerEnd, 'near', 'long, so the far player lost it');
});

test('a first serve the camera called a fault, played on with no second serve, is decided by the rally', () => {
  const u = new Umpire();
  u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });   // the serve; its landing is never seen
  assert.equal(u.tick(1.8), null);
  assert.equal(u.p.phase, 'betweenServes');                         // an assumed fault
  // No second serve: the players played on. The camera saw the rally only in bounces, by turns.
  u.bounce({ t: 4.0, x: -1, y: 20, sigma: 0.3 });
  u.bounce({ t: 5.6, x: 1, y: 4, sigma: 0.2 });
  u.bounce({ t: 7.2, x: 0.5, y: 19, sigma: 0.3 });
  u.bounce({ t: 8.0, x: 0.8, y: 23, sigma: 0.3 });                 // the near player's ball, not got back
  let d = null;
  for (let t = 8.1; !d && t < 40; t += 0.1) d = u.tick(t);
  assert.ok(d, 'the point ends');
  assert.equal(d.draft.how, 'unreturned', `decided by what was seen, not lost: ${d.draft.how}`);
  assert.equal(d.draft.winnerEnd, 'near');
});

test("the server striking again after a seen in-serve means it was returned, not an ace", () => {
  const u = new Umpire();
  u.hit({ t: 10, end: 'near', x: 0.5, y: -0.5, overhead: true }); // the serve, deuce court
  assert.equal(u.p.phase, 'serve');
  u.bounce({ t: 10.6, x: -2, y: 17.5 }); // in the far deuce box
  u.hit({ t: 12, end: 'near', x: 1, y: 0.5, overhead: false }); // the server's next contact: unseen return
  assert.equal(u.p.phase, 'rally');
  assert.ok(u.p.shots.some((s) => s.end === 'far' && s.inferred), 'the far return is credited');
  assert.equal(u.tick(13.5), null, 'no ace call');
});

test('doubles: a ball in the alley is in; in singles the same ball is out', () => {
  const rally = (o) => {
    const u = new Umpire(o), out = [];
    u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });
    u.bounce({ t: 0.8, x: -2, y: 15, sigma: 0.05 });
    u.hit({ t: 1.6, end: 'far', x: -1, y: 24 });
    out.push(u.bounce({ t: 2.6, x: 4.8, y: 5, sigma: 0.05 }));      // in the near alley, not got back
    for (let t = 2.7; t < 15; t += 0.1) out.push(u.tick(t));
    return out.filter(Boolean)[0].draft;
  };
  assert.equal(rally().winnerEnd, 'near', 'singles: wide, the far player lost it');
  assert.equal(rally({ courtHalf: CT.D, serveWide: CT.D }).winnerEnd, 'far', 'doubles: in, a winner');
});

test("a sure out behind the near baseline, struck back at once, was the near player's contact", () => {
  // indoor video 1255.8 s (and best25 clips 50, 59): the "bounce" 2.9 m deep, the near contact 0.15 s
  // later, reported 0.4 s behind the ticks; the rally ran on and the far player won it
  const rally = (struck) => {
    const u = new Umpire(), out = [];
    u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });
    u.bounce({ t: 0.8, x: -2, y: 15, sigma: 0.05 });
    u.hit({ t: 1.6, end: 'far', x: -1, y: 24 });
    out.push(u.bounce({ t: 2.6, x: 1.4, y: -2.9, sigma: [0.08, 0.26] }));
    for (let t = 2.7; t < 3.1; t += 0.1) out.push(u.tick(t));
    if (struck) {
      out.push(u.hit({ t: 2.75, end: 'near', x: 2.8, y: -1.1 }));
      out.push(u.bounce({ t: 3.5, x: -1, y: 17, sigma: 0.05 }));
      out.push(u.hit({ t: 4.2, end: 'far', x: -1, y: 25 }));
      out.push(u.bounce({ t: 5.2, x: 3.4, y: 10.6, sigma: 0.05 }));   // in, not got back
    }
    for (let t = 5.3; t < 20; t += 0.1) out.push(u.tick(t));
    return out.filter(Boolean)[0].draft;
  };
  assert.equal(rally(false).winnerEnd, 'near', 'nothing after it: out, the far player lost it');
  assert.equal(rally(true).winnerEnd, 'far', 'struck back: play went on, and the far player won it');
});

test("a bounce on the next court is not this court's ball", () => {
  const u = new Umpire();
  u.hit({ t: 0, end: 'near', x: 0.5, y: -0.5, overhead: true });
  u.bounce({ t: 0.8, x: -2, y: 15 });
  u.hit({ t: 1.6, end: 'far', x: -1, y: 24 });
  assert.equal(u.bounce({ t: 2, x: 10, y: 6, sigma: 0.05 }), null);  // 4.5 m past the doubles sideline
  assert.equal(u.p.lastBounce, null, 'not taken as the rally ball landing');
});

test('at a possible no-ad deciding point a same-half serve long after the fault is the next point', () => {
  const serve2 = (halfFree, t2) => {
    const u = new Umpire({ halfFree });
    u.serve({ t: 0, end: 'near', x: 1.2, y: -0.3 });
    for (let t = 0.1; t < 3; t += 0.5) u.tick(t);                    // landing unseen: an assumed fault
    u.serve({ t: t2, end: 'near', x: 1.3, y: -0.3 });                 // the same (deuce) half
    u.tick(t2 + 1.9);                                                 // its contact, unseen, goes on record
    return u.p.serveNo;
  };
  assert.equal(serve2(0, 20), 2, 'otherwise the same half is the second serve');
  assert.equal(serve2(1, 5), 2, 'soon after the fault it still is');
  assert.equal(serve2(1, 20), 1, 'the receiver kept the half: a new point');
});

test('a rally the camera loses for a few seconds stays one point; the next serve after a real pause starts the next', async () => {
  // A college point as the tracker saw it: the serve lands in, 3.7 s with nothing seen, then the
  // rally again from a high far ball just inside the baseline. It was an ace and a new far "serve".
  // The camera cannot tell that "serve" from a real one (tracker-test/servetruth.py), so it reports
  // it as a contested point; the reconciler, through the rules of the score, keeps one point.
  const { reconcile } = await import('../src/tennis/reconcile.js'), { FORMATS } = await import('../src/tennis/score.js');
  const u = new Umpire(), done = [];
  const take = (r) => r && done.push(r);
  u.serve({ t: 135.5, end: 'near', x: -1.2, y: 0 });
  take(u.hit({ t: 136.4, end: 'near', x: -2, y: 1.1, overhead: true }));
  take(u.bounce({ t: 136.8, x: 3.2, y: 15.8 }));
  for (let t = 136.9; t < 140.5; t += 0.1) take(u.tick(t));
  take(u.serve({ t: 140, end: 'far', x: 1.2, y: 23.8 })); // the body read an overhead as a serve
  take(u.hit({ t: 140.5, end: 'far', x: 1.2, y: 23.4, overhead: true }));
  take(u.hit({ t: 141.4, end: 'near', x: 1.3, y: -1.3, overhead: false }));
  take(u.bounce({ t: 142.1, x: -2.4, y: 20 }));
  for (let t = 142.2; t < 150; t += 0.1) take(u.tick(t));
  // the next point, after the pause a real court leaves
  take(u.serve({ t: 162, end: 'far', x: -1, y: 24 }));
  take(u.hit({ t: 162.8, end: 'far', x: -1, y: 24.2, overhead: true }));
  take(u.bounce({ t: 163.4, x: 2, y: 8 })); // in the near deuce box, never returned
  for (let t = 163.5; t < 175; t += 0.1) take(u.tick(t));
  assert.equal(done[0].draft.serverEnd, 'near');
  const contested = done.filter((r) => r.evidence.pSpurious > 0.5);
  assert.equal(contested.length, 1, 'the overhead read as a serve is reported as contested');
  done.forEach((r, i) => { if (done[i + 1]) r.evidence.pauseAfter = done[i + 1].draft.startT - r.draft.endT; });
  // mid-match, as the serve from the ad half says: game 1 to the first server, ends changed, game 2 at
  // 40-0 to the other player serving from the near end; the ace ends it and the far serve starts game 3
  const pre = [0, 0, 0, 0, 1, 1, 1].map((w) => ({ fixed: w }));
  const r = reconcile(FORMATS.find((f) => f.id === 'college').format, 0, 0, [...pre, ...done.map((x) => x.evidence)]);
  const real = done.filter((_, i) => !r.points[pre.length + i].spurious);
  assert.equal(real.length, 2, 'the near point and the next real point; the contested piece is not a point');
  assert.deepEqual(real.map((x) => x.draft.serverEnd), ['near', 'far']);
});

test('hindsight: an overhead read as a serve mid-rally is one point with the rally, not a second', () => {
  // clip 54 of the 80 college clips: the near player's overhead 4.7 s into a rally, seen by the body as a serve
  const E = [['serve', { t: 0, end: 'near', x: -1.3, y: 0 }], ['hit', { t: 0.97, end: 'near', x: -1.2, y: -0.1, overhead: true }], ['bounce', { t: 1.51, x: 3.5, y: 19.6 }],
    ['hit', { t: 2.23, end: 'far', x: 3.1, y: 24.4 }], ['bounce', { t: 2.73, x: -0.5, y: 6 }], ['hit', { t: 3.33, end: 'near', x: -2.5, y: 0.5 }], ['bounce', { t: 4.09, x: 1.7, y: 19.6 }],
    ['hit', { t: 4.67, end: 'far', x: 1.9, y: 26.6 }], ['bounce', { t: 5.33, x: 1.3, y: 6.3 }], ['hit', { t: 5.83, end: 'near', x: -0.4, y: -1.1, overhead: true }], ['serve', { t: 5.93, end: 'near', x: 0.5, y: 0 }],
    ['bounce', { t: 6.59, x: 3, y: 20.4 }], ['hit', { t: 7.08, end: 'far', x: 3.1, y: 27.3 }], ['bounce', { t: 7.88, x: -1.8, y: 3.6 }], ['hit', { t: 8.25, end: 'near', x: -0.8, y: -1.5, overhead: true }],
    ['bounce', { t: 9.4, x: 0.3, y: 18.3 }]];
  const run = (u) => {
    const out = [], take = (r) => r && out.push(r.draft);
    for (const [m, a] of E) take(u[m](a));
    for (let t = 9.5; t < 40; t += 0.1) take(u.tick(t));
    if (u.flush) take(u.flush());
    return out;
  };
  assert.equal(run(new Umpire()).length, 2, 'the camera alone splits it');
  const one = run(new Hindsight(new Umpire()));
  assert.equal(one.length, 1);
  assert.equal(one[0].serverEnd, 'near');
  assert.ok(one[0].startT < 1.5);
});

test('playArea keeps the court and the air over it; drops the stands, the next court and bodies', () => {
  const k = 0.5, cam = defaultCamera(1280, 720), A = playArea(cam, k);
  const at = (p, area = 4) => { const q = cam.project(p); return { u: q[0] * k, v: q[1] * k, area }; };
  assert.ok(A.ok(at([0, CT.NET, 1])), 'over the net');
  assert.ok(A.ok(at([CT.S, 1, 0.8])), 'a low ball at the near singles sideline');
  assert.ok(!A.ok(at([CT.D + 2.5, 7, 0.8])), 'a coach on the near-side bench');
  assert.ok(A.ok(at([CT.S, CT.NET, 1.4])), 'a passing shot crossing the net at the sideline');
  assert.ok(A.ok(at([0, CT.NET, 3])), 'a lob over the middle of the net');
  assert.ok(A.ok(at([-CT.S, CT.L, 1.5])), 'far corner, in the air');
  assert.ok(!A.ok(at([CT.D + 4, CT.L, 1.5])), 'a seated umpire beside the far baseline');
  assert.ok(!A.ok(at([CT.D + 6, CT.L + 6, 1])), 'a player on the next court');
  assert.ok(!A.ok(at([0, CT.L + 10, 6])), 'the stands over the far fence');
  assert.ok(!A.ok(at([0, CT.L, 0], 400)), 'a body-sized blob at the far baseline');
  assert.ok(A.ok(at([0, 0.5, 0], 400)), 'the same blob at the near baseline is ball-sized');
});

// seeded noise, so the checks below are the same every run: uniform, and a rough gaussian
const uniform = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const noise = (seed) => { const u = uniform(seed); return () => (u() + u() + u() - 1.5) * 2; };

test('one flight from its pixels: a far shot, known only where it was struck, lands where it lands', () => {
  const cam = defaultCamera(1280, 720), g = noise(5), p = [-1, 23, 1], v = [1, -24, 5];
  const taus = []; for (let t = 0; t < 0.3; t += 1 / 60) taus.push(t);
  const obs = flyStates(p, v, taus).map((s, i) => { const q = cam.project(s); return { t: taus[i], u: q[0] + 1.5 * g(), v: q[1] + 1.5 * g() }; });
  const f = fitFlight(cam, obs, 0, { p, ps: [0.3, 0.3, 0.3], dir: -1, vm: [0, -20, 3], vs: [7, 10, 5] });
  const L = flightLanding(f, 0), T = flightLanding({ t0: 0, p, v, x: [...p, ...v], cov: null }, 0);
  // 0.3 s of a 2 px ball 20 m away: the bounce is a few metres sure, and the fit must say so honestly
  const e = [Math.abs(L.p[0] - T.p[0]), Math.abs(L.p[1] - T.p[1])];
  assert.ok(e[0] < 0.5 && e[1] < 3, `landed ${L.p.map((x) => x.toFixed(2))} not ${T.p.map((x) => x.toFixed(2))}`);
  assert.ok(e[0] < 3 * L.sigma[0] && e[1] < 3 * L.sigma[1], `error ${e.map((x) => x.toFixed(2))} outside 3 sigma ${L.sigma.map((x) => x.toFixed(2))}`);
});

test('the flight reader finds most hits and bounces of a simulated rally, and invents few', () => {
  // the demo match's true ball through the fence camera, with pixel noise and the far end's dropouts
  const cam = defaultCamera(1280, 720), g = noise(9), drop = uniform(3), sim = new DemoMatch({ seed: 5, firstServer: 0, nearAtStart: 0, format: FORMATS[0].format });
  const ft = new FlightTracker(cam), truth = [], got = [];
  let done = 0, next = 0;
  while (done < 6) {
    for (const e of sim.step(1 / 120)) {
      if (e.type === 'hit') truth.push({ type: 'hit', t: e.t, end: sim.nearOf(e.who) ? 'near' : 'far' });
      if (e.type === 'bounce') truth.push({ type: 'bounce', t: e.t });
      if (e.type === 'pointEnd') { done++; sim.score.pointWon(e.truth.winner); }
    }
    if (sim.t < next) continue;
    next += 1 / 60;
    let ball = null;
    if (sim.ball && sim.phase !== 'between') {
      const p = sim.ball.p, q = cam.project(p), miss = 0.1 + 0.5 * Math.max(0, (p[1] - 8) / 16);
      if (q[2] > 0 && q[0] > 0 && q[0] < 1280 && q[1] > 0 && q[1] < 720 && drop() >= miss) ball = { t: sim.t, u: q[0] + 1.5 * g(), v: q[1] + 1.5 * g() };
    }
    const players = {};
    for (const P of sim.players) {
      const pts = bodyPoints(P).pts.map((x) => cam.project(x)), us = pts.map((q) => q[0]), vs = pts.map((q) => q[1]);
      players[sim.nearOf(P.i) ? 'near' : 'far'] = { box: [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)], g: [P.x, P.y], scale: cam.scaleAt([P.x, P.y, 0]) };
    }
    got.push(...ft.push(sim.t, ball, players));
  }
  const used = new Set(), found = { hit: 0, bounce: 0 }; let wrong = 0;
  for (const e of got) {
    const i = truth.findIndex((t, j) => !used.has(j) && t.type === e.type && Math.abs(t.t - e.t) < 0.12 && (e.type !== 'hit' || t.end === e.end));
    if (i >= 0) { used.add(i); found[e.type]++; } else wrong++;
  }
  const n = (type) => truth.filter((t) => t.type === type).length;
  // the old screen-kink rules found ~45% of hits and ~30% of bounces here, with more false than true
  assert.ok(found.hit >= 0.6 * n('hit'), `hits ${found.hit}/${n('hit')}`);
  assert.ok(found.bounce >= 0.65 * n('bounce'), `bounces ${found.bounce}/${n('bounce')}`);
  assert.ok(wrong <= 0.4 * (found.hit + found.bounce), `${wrong} invented against ${found.hit + found.bounce} found`);
});

test('a ball that leaves the picture in the air is the same ball when it comes back, and lands when it lands', () => {
  // a near-end lob, out of the top of the frame from 0.45 s to 0.95 s, then lost for good at 1.25 s
  const cam = defaultCamera(1280, 720), g = noise(7), p = [0.5, 0.5, 1.0], v = [-1, 16, 9];
  const land = flightLanding({ t0: 0, p, v, x: [...p, ...v], rpm: 1800, cov: null }, 0);
  const ft = new FlightTracker(cam), evs = [];
  for (let t = 0; t < land.t + 0.6; t += 1 / 60) {
    const seen = t < 0.45 || (t > 0.95 && t < 1.25), s = flyStates(p, v, [t], 1800)[0], q = cam.project(s);
    evs.push(...ft.push(t, seen ? { t, u: q[0] + 1.5 * g(), v: q[1] + 1.5 * g() } : null, {}));
  }
  const bounces = evs.filter((e) => e.type === 'bounce'), obs = bounces[0]?.flight.obs;
  assert.equal(bounces.length, 1, evs.map((e) => `${e.type}${e.end || ''}@${e.t.toFixed(2)}`).join(' '));
  assert.ok(obs[0].t < 0.45 && obs[obs.length - 1].t > 0.95, 'one flight across the gap');
  assert.ok(!evs.some((e) => e.type === 'hit' && e.end === 'far'), 'no reply invented in the gap');
  assert.ok(Math.abs(bounces[0].x - land.p[0]) < 0.5 && Math.abs(bounces[0].y - land.p[1]) < 2, `landed ${bounces[0].x.toFixed(2)},${bounces[0].y.toFixed(2)} not ${land.p[0].toFixed(2)},${land.p[1].toFixed(2)}`);
});

test('a spot that keeps blinking is learned as clutter and ignored, and costs the ball nothing', async () => {
  const { BallPipeline } = await import('../tracker/vision.js');
  // half-size frames of a grey court: a light blinking at one spot inside the court (on one frame
  // in three, so the three-frame difference sees it), and a ball crossing the near half, again and again
  const cam = defaultCamera(1280, 720), k = 0.5, DW = 640, DH = 360;
  const at = (p) => cam.project(p).slice(0, 2).map((x) => x * k), blink = at([2.5, 8, 0]);
  const dot = (d, [u, v]) => { for (let y = Math.round(v) - 1; y <= Math.round(v) + 1; y++) for (let x = Math.round(u) - 1; x <= Math.round(u) + 1; x++) { const j = (y * DW + x) * 4; d[j] = 235; d[j + 1] = 235; d[j + 2] = 60; } };
  const run = (withBlink) => {
    const pipe = new BallPipeline(); let blinkLate = 0, ballLate = 0;
    for (let i = 0; i < 180; i++) {
      const t = i / 60, s = t % 1.5, data = new Uint8ClampedArray(DW * DH * 4).fill(90);
      if (withBlink && i % 3 === 0) dot(data, blink);
      const ball = at([-3 + 4 * s, 2 + 4 * s, 0.3 + 1.2 * Math.sin((Math.PI * s) / 1.5)]);
      dot(data, ball);
      const r = pipe.frame(t, { width: DW, height: DH, data }, cam, k, { near: null, far: null }, 1280, 720);
      if (t < 2) continue;
      if (r.cands.some((c) => Math.hypot(c.u - blink[0], c.v - blink[1]) < 3)) blinkLate++;
      if (r.pt && Math.hypot(r.pt.u * k - ball[0], r.pt.v * k - ball[1]) < 4) ballLate++;
    }
    return { blinkLate, ballLate };
  };
  const on = run(true), off = run(false);
  assert.ok(off.ballLate > 40, `the scene's ball is followable (${off.ballLate} of 60 frames)`);
  assert.equal(on.blinkLate, 0, 'the blinking spot still reaches the tracker after two seconds');
  assert.ok(on.ballLate >= off.ballLate - 2, `the ball was followed on ${on.ballLate} frames with the blink, ${off.ballLate} without`);
});

test('a phone that drifts is followed, and a still one reads still', async () => {
  const { BallPipeline } = await import('../tracker/vision.js');
  // a scene of 8 px blocks of random grey, bigger than the frame so it can slide under it
  const cam = defaultCamera(1280, 720), k = 0.5, DW = 640, DH = 360, R = uniform(11), SW = DW + 64, SH = DH + 64, scene = new Uint8Array(SW * SH);
  for (let by = 0; by < SH; by += 8) for (let bx = 0; bx < SW; bx += 8) { const g = 40 + R() * 160; for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) scene[y * SW + x] = g; }
  const frame = (dx, dy) => { const d = new Uint8ClampedArray(DW * DH * 4); for (let y = 0; y < DH; y++) for (let x = 0; x < DW; x++) { const j = (y * DW + x) * 4; d[j] = d[j + 1] = d[j + 2] = scene[(y + 32 - dy) * SW + x + 32 - dx]; d[j + 3] = 255; } return { width: DW, height: DH, data: d }; };
  const run = (move) => { const pipe = new BallPipeline(); let r; for (let i = 0; i <= 40; i++) r = pipe.frame(i / 30, frame(...move(i)), cam, k, { near: null, far: null }, 1280, 720); return r; };
  const still = run(() => [0, 0]), slid = run((i) => [Math.round(i / 4), -Math.round(i / 8)]);   // ends 10, -5 detection px over
  assert.ok(Math.hypot(...still.drift) < 0.3 && still.camNow === cam, `a still picture read as moved ${still.drift}`);
  assert.ok(Math.abs(slid.drift[0] - 20) < 1 && Math.abs(slid.drift[1] + 10) < 1 && !slid.lost, `slid 20, -10 frame px, read ${slid.drift}`);
  assert.ok(slid.camNow !== cam, 'the camera follows the picture');
});

// KNOWN GAP (todo, not a failure): learned clutter drops a ball crossing spots that keep blinking unless the
// flight is predicting it there. Followed 3 of 19 frames before the 7 Oct far-fence patch rule, 0 of 19 after
// (17 of 19 with no leaves). Traced 8 Oct: the detector keeps only its 12 largest blobs, and leaves blinking on
// and off out-number them, so the ball is not even a candidate below the leaves. With more kept, the flight reader
// locks on one blinking spot (a "ball" standing still for 4 s) and its hint shields that spot. Exempting where the
// tracker's own best track goes next did not help: the best track was a leaf hopper. Needs: a flight that does not
// stand still, then the cap raised, then the benchmark round (evalgrid, v2/runall, indoor labels).
test('a deep ball through blinking leaves over the far fence is still the ball', { todo: 'learned clutter drops a ball crossing blinking spots' }, async () => {
  const { BallPipeline, playArea } = await import('../tracker/vision.js');
  // 3 s of leaves blinking over the far end (yellow-green dots, each on one frame in three) in the rows
  // where clutter patches are judged (under the play area's ceiling, over a far player's head), then a
  // deep ball coming down through them to the far baseline
  const cam = defaultCamera(1280, 720), k = 0.5, DW = 640, DH = 360, A = playArea(cam, k), ceil = A.top, top = A.vHigh * k, R = uniform(17);
  const leaves = Array.from({ length: 60 }, () => [200 + R() * 240, ceil + R() * (top - ceil)]);
  const dot = (d, [u, v], c) => { for (let y = Math.round(v) - 1; y <= Math.round(v) + 1; y++) for (let x = Math.round(u) - 1; x <= Math.round(u) + 1; x++) { if (x < 0 || y < 0 || x >= DW || y >= DH) continue; const j = (y * DW + x) * 4; d[j] = c[0]; d[j + 1] = c[1]; d[j + 2] = c[2]; } };
  const lob = (s) => [0.3, 1 + 15 * s, 1 + 8 * s - 4.9 * s * s];   // from the near baseline, 3 m over the net, down at the far baseline
  const run = (withLeaves) => {
    const pipe = new BallPipeline(); let up = 0, kept = 0;
    for (let i = 0; i < 300; i++) {
      const t = i / 60, data = new Uint8ClampedArray(DW * DH * 4).fill(90);
      if (withLeaves) leaves.forEach((p, n) => { if ((i + n) % 3 === 0) dot(data, p, [150, 190, 60]); });
      const s = t - 3, b = s >= 0 && s < 1.8 ? cam.project(lob(s)).slice(0, 2).map((x) => x * k) : null;
      if (b) dot(data, b, [235, 235, 60]);
      const r = pipe.frame(t, { width: DW, height: DH, data }, cam, k, { near: null, far: null }, 1280, 720);
      if (b && b[1] < top && b[1] >= ceil) { up++; if (r.pt && Math.hypot(r.pt.u * k - b[0], r.pt.v * k - b[1]) < 4) kept++; }
    }
    return { up, kept };
  };
  const on = run(true), off = run(false);
  assert.ok(off.up >= 15 && off.kept > 0.6 * off.up, `the ball is followable in those rows (${off.kept} of ${off.up} frames)`);
  assert.ok(on.kept >= off.kept - 2, `the ball was followed on ${on.kept} frames there with the leaves, ${off.kept} without`);
});

test('a person beside the court is not the ball, even near a player; the ball still is', async () => {
  const { BallPipeline } = await import('../tracker/vision.js');
  // An official at the right net post shifting about (blue-grey, not ball colour), the near player on
  // the right of the baseline, and a ball crossing the near half for 1 s in every 1.5. Between balls
  // the tracker used to take the official: the near player's padded box made him "within reach", so
  // he was never learned as clutter (tracker-test/indoor: 39% of its ball there was people). One who
  // walks along the net is never in one place long enough to be clutter: his colour gives him away.
  const cam = defaultCamera(1280, 720), k = 0.5, DW = 640, DH = 360;
  const at = (p) => cam.project(p).slice(0, 2).map((x) => x * k);
  const dot = (d, [u, v], c) => { for (let y = Math.round(v) - 1; y <= Math.round(v) + 1; y++) for (let x = Math.round(u) - 1; x <= Math.round(u) + 1; x++) { const j = (y * DW + x) * 4; d[j] = c[0]; d[j + 1] = c[1]; d[j + 2] = c[2]; } };
  const near = poseAt(cam, [2.5, -0.5], false);
  const run = (withOfficial, walks) => {
    const pipe = new BallPipeline(); let onOfficial = 0, ballLate = 0;
    for (let i = 0; i < 240; i++) {
      const t = i / 60, s = t % 1.5, data = new Uint8ClampedArray(DW * DH * 4).fill(90);
      const off = at([CT.D + 1 + (walks ? 0.75 * t : 0), CT.NET, 1.2]);
      if (withOfficial) dot(data, [off[0] + 6 * Math.sin(i * 1.7), off[1] + 4 * Math.cos(i * 2.3)], [150, 180, 220]);
      const ball = s < 1 && at([-3 + 4 * s, 2 + 4 * s, 0.3 + 1.2 * Math.sin(Math.PI * s)]);
      if (ball) dot(data, ball, [235, 235, 60]);
      const r = pipe.frame(t, { width: DW, height: DH, data }, cam, k, { near, far: null }, 1280, 720);
      if (t < 2 || !r.pt) continue;
      if (Math.hypot(r.pt.u * k - off[0], r.pt.v * k - off[1]) < 10) onOfficial++;
      if (ball && Math.hypot(r.pt.u * k - ball[0], r.pt.v * k - ball[1]) < 4) ballLate++;
    }
    return { onOfficial, ballLate };
  };
  const off0 = run(false);
  assert.ok(off0.ballLate > 30, `the scene's ball is followable (${off0.ballLate} frames)`);
  for (const walks of [false, true]) {
    const on = run(true, walks), who = walks ? 'walking' : 'standing';
    assert.equal(on.onOfficial, 0, `the ${who} official was called the ball on ${on.onOfficial} frames`);
    assert.ok(on.ballLate >= off0.ballLate - 2, `the ball was followed on ${on.ballLate} frames with the ${who} official, ${off0.ballLate} without`);
  }
});

test('a hit the camera missed is put at the contact, not where the ball was next seen', () => {
  // a near forehand at t = 0, hidden by the player's mask for its first 0.2 s, then seen at 30 fps
  const cam = defaultCamera(1280, 720), g = noise(11), p = [0.5, -0.3, 1.0], v = [-1.5, 22, 4.5];
  const ft = new FlightTracker(cam), evs = [];
  ft.lastHitEnd = 'far'; ft.last = { type: 'bounce', t: -0.5, y: 3 };   // the far player's ball bounced on the near half
  const near = { box: [560, 300, 700, 560], g: [0.5, -0.8], scale: cam.scaleAt([0.5, -0.8, 0]) };
  for (let t = 0.2; t < 0.8; t += 1 / 30) {
    const q = cam.project(flyStates(p, v, [t], 1800)[0]);
    evs.push(...ft.push(t, { t, u: q[0] + 1.5 * g(), v: q[1] + 1.5 * g() }, { near }));
  }
  const hit = evs.find((e) => e.type === 'hit');
  assert.ok(hit && hit.end === 'near', evs.map((e) => `${e.type}${e.end || ''}@${e.t.toFixed(2)}`).join(' '));
  assert.ok(Math.abs(hit.t) < 0.08, `credited at ${hit.t.toFixed(3)} s, struck at 0`);
});

/** A court rendered through camera cam (1280 x 720, 2 x 2 samples a pixel): lines, net tape and mesh, noise. */
function renderCourt(cam, seed = 17) {
  const u = uniform(seed), Wd = 1280, Hd = 720, w = 0.05, data = new Uint8ClampedArray(Wd * Hd * 4);
  const lines = [[0, w / 2, 'y', CT.D], [0, CT.L - w / 2, 'y', CT.D], [0, CT.nearSvc + w / 2, 'y', CT.S], [0, CT.farSvc - w / 2, 'y', CT.S], [-CT.D + w / 2, 0, 'x'], [CT.D - w / 2, 0, 'x'], [-CT.S + w / 2, 0, 'x'], [CT.S - w / 2, 0, 'x'], [0, 0, 'c']];
  const onLine = (x, y) => lines.some(([lx, ly, k, half]) => (k === 'y' ? Math.abs(y - ly) < w / 2 && Math.abs(x) <= half : k === 'x' ? Math.abs(x - lx) < w / 2 && y >= 0 && y <= CT.L : Math.abs(x) < w / 2 && y >= CT.nearSvc && y <= CT.farSvc));
  for (let y = 0; y < Hd; y++) for (let x = 0; x < Wd; x++) {
    let cov = 0, dark = 0;
    for (const [a, b] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      const d = cam.ray(x + a, y + b), sn = (CT.NET - cam.C[1]) / d[1], zn = cam.C[2] + d[2] * sn;
      if (sn > 0 && Math.abs(cam.C[0] + d[0] * sn) < CT.postX && zn > 0 && zn < CT.netH) { if (zn > CT.netH - 0.054) cov++; else dark++; continue; }
      const gp = cam.atHeight(x + a, y + b, 0); if (gp && onLine(gp[0], gp[1])) cov++;
    }
    const j = (y * Wd + x) * 4, m = 1 - dark / 8, n = () => (u() - 0.5) * 16;
    data[j] = (60 + 175 * cov / 4) * m + n(); data[j + 1] = (100 + 135 * cov / 4) * m + n(); data[j + 2] = (150 + 85 * cov / 4) * m + n(); data[j + 3] = 255;
  }
  return { width: Wd, height: Hd, data };
}
/** How far camera c puts the far baseline from where truth sees it, along the court (m, worst of three points). */
const farAlong = (truth, c) => Math.max(...[-CT.S, 0, CT.S].map((x) => { const q = truth.project([x, CT.L, 0]); return Math.abs(c.atHeight(q[0], q[1], 0)[1] - CT.L); }));

test('the four taps, refined on the painted lines, put the far baseline where it is', () => {
  // a court rendered through the fence camera, net and all; the taps 3-5 px off, as a finger is
  const truth = defaultCamera(1280, 720), img = renderCourt(truth);
  const off = [[5, -4], [-4, 5], [3, 4], [-5, -3]], taps = SINGLES_CORNERS.map(([x, y], i) => { const q = truth.project([x, y, 0]); return [q[0] + off[i][0], q[1] + off[i][1]]; });
  const tapped = calibrate(taps, 1280, 720, 108), fixed = refineCalibration(tapped, img, taps);
  assert.ok(fixed.lineN > 60, `${fixed.lineN ?? 0} line points used`);
  assert.ok(farAlong(truth, tapped) > 1, `the taps alone are ${farAlong(truth, tapped).toFixed(2)} m out at the far baseline`);
  assert.ok(farAlong(truth, fixed) < 0.1, `refined, the far baseline is ${farAlong(truth, fixed).toFixed(2)} m out`);
  assert.ok(fixed.calPx < 1, `line error ${fixed.calPx.toFixed(2)} px`);
});

test('a phone bumped on the fence is found again from the camera in use (the between-point re-lock)', () => {
  // the mount tips 0.4 degrees down and turns 0.3 across: ~4 px at the far baseline, ~1.5 m of court there
  const Cam = defaultCamera(1280, 720).constructor, before = Cam.lookAt(1280, 720, 108, [0.15, -3.2, 2.35], [0, 9.2, 0], -0.6);
  const after = Cam.lookAt(1280, 720, 108, [0.15, -3.2, 2.35], [0.06, 9.0, 0], -0.6), img = renderCourt(after, 29);
  const taps = SINGLES_CORNERS.map(([x, y]) => before.project([x, y, 0]).slice(0, 2));   // what the page anchors on
  const again = refineCalibration(before, img, taps);
  assert.ok(farAlong(after, before) > 0.5, `the old camera is ${farAlong(after, before).toFixed(2)} m out after the bump`);
  assert.ok(again !== before && farAlong(after, again) < 0.1, `re-locked, the far baseline is ${farAlong(after, again).toFixed(2)} m out`);
});

test('the second look finds a faint ball where the flight says it is, and nowhere else', () => {
  // a far ball 12 grey levels off the court (the frame-wide threshold is 18), moving 3 px a frame
  const DW = 320, DH = 180, det = new BallDetector(), frames = [];
  for (let f = 0; f < 3; f++) { const d = new Uint8ClampedArray(DW * DH * 4); for (let i = 0; i < DW * DH; i++) d.set([150, 120, 90, 255], i * 4); for (const [x, y] of [[100 + 3 * f, 60], [101 + 3 * f, 60]]) d.set([170, 136, 80, 255], (y * DW + x) * 4); frames.push({ width: DW, height: DH, data: d }); }
  let plain = [];
  for (const fr of frames) plain = det.detect(fr, [0, 0, DW, DH], [], { minArea: 1, diff: 18 });
  assert.equal(plain.length, 0, 'the plain search sees nothing at its threshold');
  const there = det.near(frames[2], [96, 54, 116, 66], [], 9, 30), elsewhere = det.near(frames[2], [200, 100, 240, 140], [], 9, 30);
  assert.ok(there.length === 1 && Math.abs(there[0].u - 106.5) < 1, JSON.stringify(there));
  assert.equal(elsewhere.length, 0);
});

test('a ball coming at the camera that grows reads as coming, and as going if it shrinks', () => {
  // a near-end flight toward the camera, sampled at 30 fps, with blobs that grow (true) or shrink
  const cam = defaultCamera(1280, 720), f = { t0: 0, p: [0, 14, 1.2], v: [0, -22, 2], rpm: 1500 };
  const Q = [0.1, 0.133, 0.167, 0.2, 0.233].map((t) => ({ t, a: 0 })), depth = (t) => { const P = flyStates(f.p, f.v, [t], 1500)[0]; return P[1] - cam.C[1]; };
  const grow = Q.map((o) => ({ ...o, a: 400 / depth(o.t) ** 2 * 10 })), shrink = Q.map((o, i) => ({ ...o, a: grow[Q.length - 1 - i].a }));
  assert.ok(sizeScore(cam, f, grow) > 0.4, `growing ${sizeScore(cam, f, grow).toFixed(2)}`);
  assert.ok(sizeScore(cam, f, shrink) < sizeScore(cam, f, grow) - 0.5, `shrinking ${sizeScore(cam, f, shrink).toFixed(2)}`);
  assert.equal(sizeScore(cam, f, grow.map((o) => ({ ...o, a: 1 }))), 0, 'blobs too small to say: no opinion');
});

test('balls lying on the court stay still when the phone re-exposes', () => {
  // three frames of a textured court with yellow balls at rest; the third is 12% brighter (a cloud passed)
  const DW = 320, DH = 180, u = uniform(23), base = new Uint8ClampedArray(DW * DH * 4);
  for (let i = 0; i < DW * DH; i++) { const c = 70 + 120 * u(); base.set([c * 0.7, c * 0.9, c, 255], i * 4); }
  for (const [bx, by] of [[40, 50], [200, 120], [260, 60]]) for (let y = by - 2; y <= by + 2; y++) for (let x = bx - 2; x <= bx + 2; x++) base.set([220, 235, 70, 255], (y * DW + x) * 4);
  const det = new BallDetector(), frame = (k) => ({ width: DW, height: DH, data: base.map((v, i) => (i % 4 === 3 ? v : Math.min(255, v * k))) });
  det.detect(frame(1), [0, 0, DW, DH]); det.detect(frame(1), [0, 0, DW, DH]);
  const got = det.detect(frame(1.12), [0, 0, DW, DH], [], { minArea: 1, diff: 18 });
  assert.equal(got.length, 0, `${got.length} blobs from an exposure step`);
});

/** A pose (33 landmarks, normalised) standing at court point g through cam: a trophy, or arms down. */
function poseAt(cam, g, trophy) {
  const foot = cam.project([g[0], g[1], 0]), head = cam.project([g[0], g[1], 1.75]), h = foot[1] - head[1], x = foot[0] / 1280;
  const at = (dy, dx = 0) => [x + dx / 1280, (head[1] + dy * h) / 720, 1];
  const L = Array.from({ length: 33 }, () => at(0.5));
  L[0] = at(0.02); L[11] = at(0.18, -0.12 * h); L[12] = at(0.18, 0.12 * h); L[23] = at(0.52, -0.08 * h); L[24] = at(0.52, 0.08 * h);
  L[27] = at(1, -0.1 * h); L[28] = at(1, 0.1 * h); L[25] = at(0.76, -0.1 * h); L[26] = at(0.76, 0.1 * h);
  L[13] = trophy ? at(0.12, -0.25 * h) : at(0.35, -0.2 * h); L[14] = at(0.35, 0.2 * h);
  L[15] = trophy ? at(-0.35, -0.2 * h) : at(0.5, -0.2 * h); L[16] = at(0.5, 0.2 * h);
  return L;
}

test('a serve is read off the server: the trophy held on the baseline, once, with its half', () => {
  const cam = defaultCamera(1280, 720), sw = new ServeWatch(), got = [];
  const feed = (t0, t1, end, g, trophy) => { for (let t = t0; t < t1; t += 1 / 15) { const s = sw.push(t, end, poseAt(cam, g, trophy), cam, 1280, 720); if (s) got.push(s); } };
  feed(0, 0.8, 'near', [1.2, -0.3], true);                // a near serve from the deuce half (the server's right, +x)
  feed(3, 3.2, 'near', [1.2, -0.3], true);                // a fist pump on the baseline: too brief
  feed(5, 5.8, 'near', [1.0, 6.0], true);                 // an overhead from inside the court: not a serve
  feed(8, 9, 'far', [-1.5, CT.L + 0.4], false);           // the far player waiting, arms down
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.ok(got[0].end === 'near' && got[0].t === 0 && got[0].x > 0.8, JSON.stringify(got[0]));
});

test('serves the body shows count the points, second serves and halves where the ball is missed', () => {
  // the far player serves: a fault (contact and landing unseen), the second serve 2 s later (unseen),
  // a rally the camera loses, then the next point from the other half; then a stray ball before a near serve
  const u = new Umpire(), done = [];
  const take = (r) => { if (r) done.push(r.draft); };
  take(u.serve({ t: 10, end: 'far', x: -1.5, y: CT.L + 0.3 }));
  take(u.serve({ t: 12, end: 'far', x: -1.4, y: CT.L + 0.3 }));
  take(u.bounce({ t: 13.6, x: 2, y: 8 }));                // the second serve lands in the near deuce box (+x, from the far end)
  take(u.hit({ t: 14.2, end: 'near', x: -2, y: 0.5, overhead: false }));
  for (let t = 14.3; t < 30; t += 0.5) take(u.tick(t));     // the rally goes unseen
  take(u.serve({ t: 31, end: 'far', x: 1.4, y: CT.L + 0.3 }));
  for (let t = 31.1; t < 34; t += 0.5) take(u.tick(t));
  assert.ok(done.length >= 1 && done[0].serveNo === 2 && done[0].side === 'deuce' && done[0].outcome !== 'df', JSON.stringify(done));
  assert.equal(u.p?.side, 'ad', 'the next serve, from the other half, is the next point');
  assert.equal(u.p?.serveNo, 1);
  // a first serve nobody saw land is taken for a fault, and the camera waits up to 25 s for the second
  // serve; one from the OTHER half 15 s later is the next point (the rally went unseen), not that second serve
  const v = new Umpire(), out = [];
  out.push(v.serve({ t: 50, end: 'near', x: 1.2, y: -0.3 }));
  for (let t = 50.1; t < 65; t += 0.5) out.push(v.tick(t));
  assert.equal(v.p?.phase, 'betweenServes');
  out.push(v.serve({ t: 65, end: 'near', x: -1.2, y: -0.3 }));
  for (let t = 65.1; t < 68; t += 0.5) out.push(v.tick(t));
  assert.equal(v.p?.side, 'ad');
  assert.equal(v.p?.serveNo, 1, 'a new point');
  assert.equal(out.filter(Boolean).length, 1, 'the deuce point closed');
  // once the bodies are read, a stray ball taken for a serve (even with a "fault" seen landing) gives
  // way to the serve the body shows from that half: a first serve, not that stray's second
  const w = new Umpire();
  w.serve({ t: 100, end: 'near', x: 1.2, y: -0.3 }); for (let t = 100.1; t < 102; t += 0.5) w.tick(t);   // the bodies are read: an ace
  w.bounce({ t: 102.3, x: -2, y: 16 }); for (let t = 102.4; t < 112; t += 0.5) w.tick(t);
  assert.equal(w.p, null, 'that point is over');
  w.hit({ t: 120, end: 'near', x: 1.0, y: -0.4, overhead: true });   // a ball knocked from behind the baseline, read as a serve
  w.bounce({ t: 120.7, x: -1, y: 20.5 });                            // and "landing" long: a fault, seen
  assert.equal(w.p?.phase, 'betweenServes');
  w.serve({ t: 124, end: 'near', x: 1.3, y: -0.3 }); for (let t = 124.1; t < 126.5; t += 0.5) w.tick(t);
  assert.ok(w.p?.posed && w.p.serveNo === 1 && w.p.startT > 124, JSON.stringify({ no: w.p?.serveNo, start: w.p?.startT }));
});

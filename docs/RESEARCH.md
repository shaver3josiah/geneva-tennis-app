# Research behind the match tracker (October 2026)

What the coach should see, what the models can do from a phone on the back fence, and the
open-source work the tracker builds on. Links go to the primary sources.

## 1. The stats that matter to a college coach

Ranked by coaching value. S = strategy, T = technique, M = mindset, X = scouting.

| # | Stat | Use | Why it earns its place |
|---|---|---|---|
| 1 | Points won in rallies of 0–4 shots (and serve +1 / return +1) | S X | About 70% of points end within four shots (0–4 / 5–8 / 9+ ≈ 70 / 20 / 10). Winning the first four shots wins the match well over 90% of the time ([Brain Game Tennis](https://braingametennis.com/one-minute-clinic-focus-on-the-first-4-shots-in-practice/); [Fitzpatrick 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11235650/)). |
| 2 | First-serve points won %, read with first-serve-in % | S | The largest winner/loser gap in ~4,400 college matches, 2017–19 ([Tennis Analytics](https://www.tennisanalytics.net/mens-college-tennis-case-study/)). College first-serve-in averages ~63%. |
| 3 | Second-serve points won %, double faults | S M | College winners vs losers: double faults 2.8 vs 3.4 (men), 3.6 vs 4.6 (women). |
| 4 | Return in play %, return points won, return depth | S | The "returns made" gap is about 3 per match. |
| 5 | Winners / forced / unforced errors by wing | T X | Errors are the strongest losing correlate; the wing split finds the weak side, on both sides of the net. |
| 6 | Pressure points: break points, no-ad deciding points, 30-30, tiebreaks | M S | In no-ad, the deciding point swings the game 100%; 30-40 about 55–62%. |
| 7 | Serve placement (Wide / Body / T) by side | X S | The direct scouting read. Players drift to their most reliable spot on big points ([Tennis Abstract](https://www.tennisabstract.com/blog/2019/02/07/break-point-serve-tendencies-on-the-atp-tour/)). |
| 8 | Net approaches and net points won | S | College winners took 55% of net points and won about 67% of them ([Brain Game Tennis](https://braingametennis.com/the-net-gets-no-respect-that-changes-now/)). |
| 9 | Rally-length win %, shot direction, depth | S X | Diagnoses a style mismatch. |
| 10 | Runs, the point after an error, first point of the game | M | Cheap flags. The effects are small, so the app alerts on runs, not single points. |

**Mindset signals the data supports.** These are pressure-point win % against normal points, error contagion (an error after an
error), runs, and tempo between points. Pros won 65.9% of first-serve points on break points against 73.4% otherwise ([Meffert
2018](https://onlinelibrary.wiley.com/doi/10.1080/17461391.2018.1490821)). Gaps are larger for weaker players ([Klaassen &
Magnus](http://www.janmagnus.nl/papers/JRM057.pdf)). All of these are proxies, not validated mental-toughness scores.

**Depth zones.** The tracker uses the Match Charting Project zones in metres: **deep** is the last 3 m (10 ft) before the
baseline, **mid** runs from there to the service line, and **short** is inside the service line ([MCP guide](https://www.tennisabstract.com/blog/2015/09/23/the-match-charting-project-quick-start-guide/)).

**Sanity ranges.** App-measured Division III first serves average about 70 mph (SD 12–14;
[study](https://digitalcommons.wku.edu/ijesab/vol2/iss17/90)). College rally balls run about 40–65 mph. Forehand topspin runs about
1,200–2,500 rpm at college level; the ATP average is 2,708 rpm ([ATP](https://www.atptour.com/en/news/sinner-2024-insights)).

**Formats** (ITA rulebook I.B, unchanged for 2026-27). Duals are three doubles then six singles. Doubles is one set to 6 with a
7-point tiebreak at 6-all. Singles is best of three, with a full third set. Everything is no-ad: the receiver chooses the side
for the deciding point. The 10-point match tiebreak replaces a third set only in the shortened format, once the dual is decided.
Players change ends after the odd games of each set, counted afresh every set, and every 6 points in a tiebreak (ITF Rule 10).

**Coaching during a match.** ITA I.M.9 lets coaches use phones "for texting and data purposes". It bars tablets, video replay
and "Player Analysis Technology" for coaching during a match. Players may use no devices. Get written clearance before coaching
off the live feed.

## 2. What exists in open source

No open-source project covers the whole feature list. SwingVision, which is closed, is the only product with this exact
fence-mounted setup ([setup guide](https://swing.vision/guides/set-up-your-recording)). It claims speeds within 10% and runs
on-device neural networks trained on 500M shots.

| Project | What it does | Use here |
|---|---|---|
| [TrackNet](https://github.com/yastrebksv/TrackNet), [TennisCourtDetector](https://github.com/yastrebksv/TennisCourtDetector), [TennisProject](https://github.com/yastrebksv/TennisProject) | Heatmap ball detection, 14-keypoint court net, bounce model | The three-frame idea; too heavy for a phone browser |
| [abdullahtarek/tennis_analysis](https://github.com/abdullahtarek/tennis_analysis) | YOLOv8 players + ball, court keypoints, speed via a mini-court | Pipeline shape (detect, homography, speed) |
| [antoinekeller/tennis_shot_recognition](https://github.com/antoinekeller/tennis_shot_recognition) | MoveNet pose + GRU classifier of forehand / backhand / serve | The pose-sequence approach to stroke form |
| [WASB-SBDT](https://github.com/nttcom/WASB-SBDT) (MIT) | HRNet ball detector, 1.5M params, tennis F1 ≈ 0.95 | Best upgrade candidate (see §4) |
| [TrackNetV4](https://github.com/TrackNetV4/TrackNetV4) (MIT) | Frame-difference "motion prompt" inside the net, F1 ≈ 0.975 | Confirms frame differencing as the core signal |
| [TT3D](https://arxiv.org/abs/2504.10035), [SynthNet](https://github.com/flexfalk/3DTennisBallTrajectory) | Monocular 3D trajectory with drag and Magnus | The physics fit used here |
| [MediaPipe Pose Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker) (Apache-2.0) | 33-point body pose in the browser, 2D and 3D | Used: both players |
| [TAPNext / TAPNext++](https://github.com/google-deepmind/tapnet) (Google DeepMind, 2026) | Online "track any point": a recurrent transformer, causal, re-detects after occlusion | Not used. JAX/PyTorch only, ~5 ms a frame on an H100, no web export, and it tracks texture a 2 px ball does not have. Its idea is used: an online tracker that predicts, and recovers what it could not see |

License notes: YOLO11 and YOLO26 are AGPL-3.0 and are avoided. TrackNetV5 is academic-only. Several popular tennis repos
carry no license file at all, which means all rights reserved.

## 3. What the tracker does, and why

- **Camera.** On iOS 17+ the default back camera is a virtual multi-lens device whose zoom reaches **0.5**, so the tracker applies
  the minimum zoom. Many Android WebViews cannot reach the ultra-wide lens at all; Chromium clamps zoom at 1x. For those
  phones the calibration accepts the near service line plus the far corners. The camera is asked for **30 fps**
  (what the coaches' phones record at, and what the flight reader is tuned and scored at) and 16:9 (the calibration assumes
  square pixels). On a 1x lens (an iPhone Air, most Androids including the CMF Phone) the page says to mount the phone as far
  back as the fence allows, 6 m or more.
- **Court.** You tap four points, which gives a homography. The tracker then recovers focal length, rotation and camera
  position from it (Zhang's constraints, principal point at the image centre). Four taps are good to a few pixels, and at the
  far end a pixel is 0.3-0.7 m of court, so the camera is then **fitted again to the painted lines**: about 150 points along
  them, each found as a white ridge across the line, with the taps as a weak anchor. Lines the net's tape could be mistaken for
  are skipped. On the test video the hand taps were ~8 px out and the line error fell from 2-4 px to under 1 px; on rendered
  courts with taps 5 px out, the far baseline went from 1-2.6 m out to 2-3 cm. The calibration's own error (taps alone ~3 px,
  refined <1 px) is added to every bounce's sigma, so a far call is "close" when the calibration cannot support it. The page
  reports the lens angle, camera height and how many line points matched, so a bad calibration is obvious, and how sharp the
  far end is from that mount ("29 cm a pixel") with the one change that would sharpen it most. A pixel at the far baseline
  spans D²/(f·h) of court: 45 cm from the old advice (0.5x, 3 m back, arm's reach), 17 cm from a 1x lens 7 m back at 4 m. So
  the page offers a Standard (1x) lens choice for fences 6 m or more back and suggests a pole clamp to raise the phone.
- **Keeping the court locked.** The phone moves during a match: on the college video the court jumped 11 px at the far
  baseline mid-match (about 3 m of court there) and drifts about 1 px over a minute. Between points (no ball seen for a
  second), every 8 s, the camera is fitted again to the lines, starting from the camera in use and repeating on the same
  still until it settles, and replaced if the court moved. With a camera moved since calibration (views 3-8 px off), far-half
  bounces landed a median 1.12 m from where they were (90th percentile 1.86 m); re-locked, 0.32 m (0.68 m), about what a fresh
  calibration gives (0.23 m, 0.69 m). Hit and bounce timing barely depends on calibration, so the event counts did not
  change; the line calls do. A move too big to follow (no line match for about a minute) asks for taps.
- **Two bodies, two detectors.** One MediaPipe Pose Landmarker (the lite model) reads the full frame for the near player. A
  second (the full model) reads an up-scaled crop of the far half, where the far player is only ~5% of the frame height
  through a 0.5x lens. Separate detectors give separate identities, so foreground and background can never swap. Ends change
  by the ITF rule, so the app always knows which named player is near. Both models run in a web worker (a classic one:
  MediaPipe loads its WASM glue with importScripts), one player per pass, alternating, so pose never holds up the ball; where
  a worker cannot start they run on the page. Either way at most 30 passes a second (15 a player), and on the page fewer when
  a pass costs more than half a frame: back to back, the worker held a phone's GPU flat out for a whole match. Where WebKit
  will not crop and resize a video frame in one call, the crop is drawn on a canvas first. MediaPipe stays: nothing public
  beats it for pose on a phone, and its WebGL delegate needs no WebGPU, which the iOS web view may lack.
- **Frame.** The detector's half-size copy of each video frame comes off the GPU through a small WebGL framebuffer (~3 ms
  on a laptop) rather than a CPU canvas (~24 ms, because the whole frame came back from the decoder first). Each output pixel
  **averages** the camera pixels under it: a phone's 1080p stream is 3x the copy, and a single bilinear tap read one camera
  pixel in nine, so a 2 px far ball was missing from most frames (the 720p test video, 2:1, never showed this). The shader
  runs in highp, since phone GPUs run mediump as 16-bit floats. The far half of the court comes back as well, as a second
  band read at the camera's own resolution (~200k pixels), where the ball is 1-3 px. A phone that cannot fit both into
  two-thirds of a 30 fps frame drops the band for the match. The page shows the video element itself, and each frame is
  processed once, at its own timestamp (requestVideoFrameCallback). It refuses to calibrate or track with the phone upright.
- **Ball pixels.** A three-frame difference marks where this frame differs from both of the previous two, which erases the
  ghost of where the ball just was. An optic-yellow colour check and connected components over the moving pixels follow.
  This is the classical cousin of TrackNet's three-frame input, cheap enough for a phone (about 2 ms a frame at 640x360).
  Earlier frames are scaled to the new frame's brightness when it steps by more than 2%: a phone re-exposes constantly, and
  balls lying on the court would otherwise light up. Blobs up to 10:1 pass, since indoors a near ball is a motion-blur streak
  (BlurBall). Where the flight says the ball must be, the search runs a second time inside that window at half the threshold
  (9 grey levels, a looser yellow): a 1-2 px far ball often differs by only 10-15 levels, which is noise across a whole frame
  but not in a 40 px window. Averaged over five calibrations of the college clip at 30 fps it raised found events from 25.0
  to 26.4 of 34 and cut false ones from 6.2 to 5.2. It is off at 60 fps, where it cost two events.
- **Ball flights (`tracker/flight.js`).** Each flight between two events is one 3-D trajectory under gravity and drag, fitted
  to all of its samples at once through the calibrated camera (Levenberg-Marquardt, Cauchy-weighted), flown with a shot's
  typical topspin (1,800 rpm, a serve 1,200; without it every rally ball was predicted ~2 m long). One camera sees depth
  only through gravity's curve, so until that shows, every hit sets the expectation: the near player's shot goes away from
  the camera at a shot's pace, the far player's comes back, it lands on the other half and the other end plays it next. The
  fit predicts where the ball must be next (the image tracker's gate), when and where it meets the court, and how sure that
  is. When a flight breaks, each reading (bounce, hit from either end, the net, a stray blob) fits a flight to the samples
  after it and is scored by that fit, by how near a player it happened, at which depth, and by what the rally expected; the
  scores become probabilities and the most probable reading is recorded with its probability. A bounce is anchored on the
  court under the ball's pixel and a hit in the plane of the hitter's feet, where the camera is sure. The direction of a
  flight says who struck it, so a contact the camera missed (a high ball leaves the frame) is still credited, and a flight
  that goes quiet still reports the bounce it was heading for. Such a missed hit is placed where the flight, run backwards,
  meets the hitter's plane (at the far end, or where its pixels come back within the hitter's reach). A reversed search had
  put every one at the next flight's first sample: 0.1 s late at 60 fps, 0.2-0.4 s at 30, which also inflated the shot's
  measured pace. Each reading is also scored on the ball's apparent size: a ball coming at the camera grows and one going away
  shrinks, which separates a near bounce (still coming) from the near player's hit (now going) where the pixels alone look
  alike for 50 ms. On the clip the blob shrank after 7 of 9 near hits and grew after 7 of 10 near bounces. As a score it changed
  no decision on the clip and found 4 more of 137 hits (2 fewer false) in the 30 fps simulation. The bounce's position error
  goes to the camera for the call.
- **Serves, from the server's body** (`ServeWatch` in `tracker/vision.js`, `Umpire.serve` in `src/tennis/umpire.js`). Every
  point starts with a serve, and the half it is served from follows the score (deuce after an even number of points in the
  game, ad after an odd one). So the serve, not the ball, is what counts the points. The camera reads it off the pose: a
  wrist a third of a torso over the head and an elbow over the shoulders (the trophy position), held for 0.35 s, with the
  feet on or behind a baseline. The half is where the server stood, the median over the trophy. The camera takes the
  contact from that end within 1.8 s of the toss as the serve, or puts the serve on record at the toss plus 0.8 s when the
  contact is missed. A second toss from the same half before the point ended is the second serve; one from the other half
  is the next point (the rally before it ended unseen). Once the bodies are being read, a second serve must be one they
  show, and a point opened on a ball read as a serve gives way to the serve the body shows. The far crop keeps its lock
  through three missed passes and, once lost, searches the serving zone behind the far baseline every other pass.
  No microphone: the score is never heard, only seen. On the college match video, labelled against the video's own score
  overlay and checked frame by frame:
  - 60-240 s (the stretch the rules were set on): 14 of 14 serves, all on the right half, no false ones; the camera's points
    started at 13 of 13 serves with the second serve where it was. Without the serves it was 4 of 13, with 7 points begun
    where nobody served.
  - 250-324 s (fresh, the whole page in a browser at 30 fps): 8 of 8 serves on the right half, no false ones; 7 of 8 points
    began at their serve. Two stray balls read as serves were caught: the reconciler called one "not a point", and the
    rule above (added after this run) covers the other.
  - Limits: one video, one pair of players, indoors. A far player against a dark backdrop, a server whose motion hides
    the toss arm, or a far lock lost at a change of ends could still cost a serve. The toss itself (a ball rising over
    the head) and the bounces before it are confirmation not yet used.
- **Checks.** `scripts/check-tracker.mjs` runs the flight reader over the demo match's true ball through the fence camera,
  with noise and far-end dropouts. On 20 simulated points it finds about 80% of hits and 85% of bounces against the old
  screen-kink rules' 45% and 30% (with fewer false events than found, where the old rules had more). Mid-flight, 0.3 s after
  the hit, it predicts the bounce within a median 0.3-0.6 m for near-end shots and 1.5 m for far-end ones, inside its own
  2-sigma error for 185 of 186 simulated shots. On 34 hand-labelled hits and bounces of a college match filmed from behind the baseline
  (1x lens, 7 m back), read at **30 fps** as the phones record, it finds 28 with 4 false events; before the October changes it
  found 24 with 11 false at 30 fps (29 and 7 at 60 fps). Its misses are near-court bounces read as the near player's hit (in
  the first 50 ms the two look alike to one camera) and far replies (a few pixels at 30 m). It needs the pose models: without
  the player masks a swinging body out-scores the ball. The recorded video goes through the same pipeline in a browser
  (WebGL averaging, the band, line refinement, the pose worker, the re-lock through the real 11 px jump) without errors.
  **How to read these numbers.** One 34-event clip is a small test: a reading on a knife edge (a near bounce called a bounce
  at 0.58 or a hit at 0.53) flips with a 1 px calibration change and takes the rest of its rally with it, so a single run
  moves by several events. Changes are therefore scored averaged over five calibrations of the same camera
  (`tracker-test/evalgrid.sh`), and the single-run figures above are one draw from that spread.
- **Pace, spin, net clearance.** Each hit-to-bounce flight is fitted in two stages. Stage 1: launch speed and angle from the
  two events. Stage 2: angle and spin against the tracked pixels, with a drag + Magnus model (Cd ≈ 0.55, CL = 1/(2 + v/rω)).
  On the demo's rendered pixels this measures pace within **1.6 mph RMS** of the simulation's truth.
- **Swing speed.** Racket-head speed comes from impact physics, v_out = e·v_in + (1+e)·V with e ≈ 0.42
  ([Cross & Lindsey](https://twu.tennis-warehouse.com/learning_center/racquetpower.php)), not from wrist pixels. No reliable
  published wrist-to-racket ratio exists.
- **Form.** These come from MediaPipe's 3D world landmarks: the minimum knee angle in the load, trophy-position knee bend on
  the serve, stance width over hip width, hip–shoulder separation, and a split-step hop before the opponent's contact. Trend
  clips replay the body as a skeleton: legs in optic yellow, trunk and arms in gold.
- **Trend alerts.** Twelve detectors cover first-serve drop, double-fault clusters, errors on one wing, the reset after an
  error, pressure points, opponent serve patterns, long-rally losses, short balls, fading knee bend, missed split steps, runs and
  falling serve pace. They mute for 12 points after firing, so the panel stays readable.

## 4. Expected accuracy, and the upgrade path

- **Near court:** the player and the ball are well resolved, and pace, depth, form and serve placement are dependable.
- **Far court:** the ball is 1–3 px at 1080p, so pace and depth there are coarser and spin is a class (top, flat, slice) more than an rpm.
  The far player's gross form reads; fine joint angles do not.
- **Charting:** keep the one-tap confirm, as SwingVision itself does for scoring.
- **Upgrades, in order of value (research as of October 2026).**
  1. **A learned ball detector on crops.** BlurBall (CVPRW 2026, MIT) and WASB (MIT) are ~1.5M parameters with F1 95-96, and
     BlurBall also reads the blur streak's length and angle. Nothing published targets a 2-3 px ball from a fixed baseline
     camera, and there is no phone-browser benchmark, so this needs labelled Geneva footage (this tracker's confident flights
     are a start) and a fine-tune first. Run it on small crops where the flight says the ball must be, through onnxruntime-web's
     plain **WASM** build: its WebGPU build crashes on iOS, Safari 26's WebGPU is unconfirmed inside the app's web view, and
     LiteRT.js (July 2026) has no phone numbers yet. Without cross-origin isolation the WASM runs single-threaded, so crops, not
     frames.
  2. **Spin as an unknown in the flight fit.** TT3D/TT4D anchor the bounce on the surface and fit spin instead of assuming it.
     Here the pace fit (hit to bounce) already does; the online flight still flies a typical topspin.
  3. **Sound for timing.** Table-tennis bounces from audio reach 0.98 precision with sub-millisecond timing. Nothing exists
     for tennis, and neighbouring courts make the same sounds, so it would only ever sharpen a hit the camera already saw.
  4. Learned event spotting (E2E-Spot, T-DEED) scores well on broadcast tennis but needs tens of thousands of labelled events,
     and T-DEED is GPL. Not soon.

  Pose stays MediaPipe (above). Line calls: ITF electronic line calling needs ±25 mm at its lower tiers. SwingVision claims
  97% within 10 cm from one phone, but that is the company's own figure. From one phone, the far end shows "close" rather than
  making a hard call.
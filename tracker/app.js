/* tracker/app.js — the page: setup, the analysis loop, charting, panels, sync, exports. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const IN_APP = !!window.ReactNativeWebView;
const W = 1280, H = 720;          // internal frame size for drawing and overlays
const DW = 640, DH = 360;          // detection size (the ball tracker reads a CPU copy at this size)
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const S = {
  mode: null, running: false, speed: 1,
  match: { id: 'local-' + Date.now().toString(36), title: 'Practice match', names: ['Geneva', 'Opponent'], formatId: 'college', format: null, firstServer: 0, nearAtStart: 0, date: today() },
  score: null, points: [], alerts: [], cur: null, pending: null,
  cam: null, calib: [], calibrating: false,
  sim: null, ball: new BallPipeline(), pose: new PoseManager(), sm: [new LmSmoother(), new LmSmoother()],
  formBuf: [[], []], clips: new ClipStore(), lastLm: [null, null], lastShot: null, truthCmp: [],
  bounces: [], unsent: [], removed: [], lastSyncAt: 0, syncState: 'idle', sheets: { url: '', token: '' },
  autoConfirm: true, units: 'mph', fps: 0, frames: 0, fpsAt: 0, simAcc: 0, lastTs: 0, liveEv: null, dirty: true,
  // camera scoring (hits and bounces into points), the reconciler (points into the score the
  // players are playing) and the near player's shirt (who is at the camera end)
  ump: new Umpire(), rc: null, dets: [], reid: new PlayerReId(), look: null, readjusted: 0, asked: 0, serves: new ServeWatch(),
};
// the demo's detector and image tracker are the pipeline's own, so the overlay and the shot
// measurement read one ball history whichever mode is on
S.det = S.ball.det; S.trk = S.ball.trk;
try { const saved = JSON.parse(localStorage.getItem('gt_sheets') || '{}'); S.sheets = { url: saved.url || '', token: saved.token || '' }; } catch {}

const view = $('view'), overlay = $('overlay'), video = $('video');
view.width = overlay.width = W; view.height = overlay.height = H;
// The frame canvas is CPU-backed on purpose: the ball detector reads it every frame, and a
// GPU canvas pays a full readback (~20 ms) per read. The overlay stays on the GPU.
const vctx = view.getContext('2d', { willReadFrequently: true }), octx = overlay.getContext('2d');
const det = document.createElement('canvas'); det.width = DW; det.height = DH;
const dctx = det.getContext('2d', { willReadFrequently: true });
/**
 * The half-size frame the ball detector reads, straight off the GPU: the video drawn into a small
 * WebGL framebuffer and read back (~3 ms on a laptop), where drawing it into a CPU canvas cost
 * ~24 ms (the whole frame came back from the decoder before it was scaled). The 2-D canvas is
 * the fallback where WebGL2 is missing or its context was lost.
 *
 * Each output pixel AVERAGES the camera pixels under it. A phone's 1080p stream is 3x the half-size
 * copy, and one bilinear tap read one camera pixel in nine: a 2 px far ball was simply not there
 * in most frames (the 720p test video, 2:1, never showed it). highp, because phone GPUs run mediump
 * as 16-bit floats, which misplaces a tap by up to a texel across a 1920-wide texture.
 *
 * With band (see farBand) the far half of the court comes back too, at the camera's own resolution,
 * in the rows under the half-size copy. Returns { img, band }.
 */
const grab = (() => {
  dctx.imageSmoothingQuality = 'high';   // the fallback averages too, where the browser can
  const viaCanvas = (src) => { dctx.drawImage(src, 0, 0, DW, DH); return { img: dctx.getImageData(0, 0, DW, DH), band: null }; };
  const c = document.createElement('canvas'); c.width = DW; c.height = DH;
  const gl = c.getContext('webgl2', { antialias: false, depth: false, preserveDrawingBuffer: false });
  if (!gl) return viaCanvas;
  const sh = (type, src) => { const x = gl.createShader(type); gl.shaderSource(x, src); gl.compileShader(x); return x; };
  const pr = gl.createProgram();
  // uv.y = 0 at the framebuffer's first row, which readPixels returns first: the rows come back top-down.
  // r: the part of the video drawn (uv x, y, w, h); n x n bilinear taps, st apart, cover each output pixel.
  gl.attachShader(pr, sh(gl.VERTEX_SHADER, '#version 300 es\nuniform vec4 r; in vec2 p; out vec2 uv; void main() { uv = r.xy + (p * 0.5 + 0.5) * r.zw; gl_Position = vec4(p, 0.0, 1.0); }'));
  gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float; uniform sampler2D t; uniform vec2 st; uniform int n; in vec2 uv; out vec4 o;\nvoid main() { vec4 a = vec4(0.0); float c = 0.5 * float(n - 1); for (int i = 0; i < n; i++) for (int j = 0; j < n; j++) a += texture(t, uv + (vec2(float(i), float(j)) - c) * st); o = a / float(n * n); }'));
  gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { console.warn('[gt] frame shader', gl.getProgramInfoLog(pr)); return viaCanvas; }
  gl.useProgram(pr);
  const U = { r: gl.getUniformLocation(pr, 'r'), st: gl.getUniformLocation(pr, 'st'), n: gl.getUniformLocation(pr, 'n') };
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  const img = { width: DW, height: DH, data: new Uint8Array(DW * DH * 4) };
  let bandData = null;
  // one rectangle of the video into ow x oh pixels at framebuffer row y0; a bilinear tap averages
  // 2 x 2 camera pixels, so n taps a side cover a footprint of up to 2n
  const pass = (r, ow, oh, y0, tw, th) => {
    const n = Math.min(4, Math.max(1, Math.ceil(Math.max((r[2] * tw) / ow, (r[3] * th) / oh) / 2)));
    gl.viewport(0, y0, ow, oh); gl.uniform4f(U.r, r[0], r[1], r[2], r[3]); gl.uniform2f(U.st, r[2] / ow / n, r[3] / oh / n); gl.uniform1i(U.n, n);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  return (src, band = null) => {
    if (gl.isContextLost()) return viaCanvas(src);
    const tw = src.videoWidth || src.width, th = src.videoHeight || src.height, bw = band ? band.w : 0, bh = band ? band.h : 0;
    if (c.width !== Math.max(DW, bw) || c.height !== DH + bh) { c.width = Math.max(DW, bw); c.height = DH + bh; }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    pass([0, 0, 1, 1], DW, DH, 0, tw, th);
    if (band) pass([band.x0 / W, band.y0 / H, bw / band.s / W, bh / band.s / H], bw, bh, DH, tw, th);
    gl.readPixels(0, 0, DW, DH, gl.RGBA, gl.UNSIGNED_BYTE, img.data);
    if (!band) return { img, band: null };
    if (bandData?.length !== bw * bh * 4) bandData = new Uint8Array(bw * bh * 4);
    gl.readPixels(0, DH, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, bandData);
    return { img, band: { img: { width: bw, height: bh, data: bandData }, x0: band.x0, y0: band.y0, s: band.s } };
  };
})();

function post(msg) { if (IN_APP) window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
function formatOf(id) { return (FORMATS.find((f) => f.id === id) || FORMATS[0]).format; }
function names() { return S.match.names; }

// ---------------------------------------------------------------------------- toasts
let toastTimer = 0;
function toast(t1, t2 = '', actions = [], ms = 3200) {
  $('toT1').textContent = t1; $('toT2').textContent = t2;
  const box = $('toActs'); box.innerHTML = '';
  for (const a of actions) { const b = document.createElement('button'); b.className = 'btn sm ' + (a.cls || ''); b.textContent = a.label; b.onclick = () => { a.run(); hideToast(); }; box.appendChild(b); }
  $('toast').classList.add('show'); clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(hideToast, ms);
}
function hideToast() { $('toast').classList.remove('show'); }

// ---------------------------------------------------------------------------- setup
function startSheet() {
  const m = S.match, fm = FORMATS;
  const modes = [
    ['demo', 'Watch the demo match', 'A full simulated match through the fence camera: tracking, stats, trends and the coach sheet, live.', '<path d="M5 3l14 9-14 9V3z"/>'],
    ['camera', 'Track live', 'Phone on the back fence, 0.5x lens, landscape. Follows both players and the ball.', '<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>'],
    ['video', 'Analyse a video', 'Load a match you filmed from behind the baseline.', '<rect x="2" y="2" width="20" height="20" rx="2.5"/><path d="M7 2v20M17 2v20M2 12h20"/>'],
    ['chart', 'Chart by hand', 'No camera. Tap who won each point and how. Same stats, same sheet.', '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>'],
  ];
  $('startModal').innerHTML = `<div class="sheetm" role="dialog" aria-labelledby="stTitle">
    <div class="hero"><svg viewBox="0 0 64 64" aria-hidden="true"><use href="#gt-mark"/></svg><div><h1 id="stTitle">Match Tracker</h1><p>Geneva Tennis · ${esc(m.title)}</p></div></div>
    <div class="modes">${modes.map(([k, t, d, ic]) => `<button class="mode" data-mode="${k}" aria-pressed="${k === (IN_APP ? 'camera' : 'demo')}"><b><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${ic}</svg>${t}</b><span>${d}</span></button>`).join('')}</div>
    <div class="two"><div class="field"><label for="nm0">Our player</label><input id="nm0" value="${esc(m.names[0])}" maxlength="40"></div><div class="field"><label for="nm1">Opponent</label><input id="nm1" value="${esc(m.names[1])}" maxlength="40"></div></div>
    <div class="two"><div class="field"><label for="fmt">Format</label><select id="fmt">${fm.map((f) => `<option value="${f.id}" ${f.id === m.formatId ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}</select></div>
      <div class="field"><label>Serving first</label><div class="seg" id="segSrv"><button data-v="0" aria-pressed="${m.firstServer === 0}">${esc(m.names[0])}</button><button data-v="1" aria-pressed="${m.firstServer === 1}">${esc(m.names[1])}</button></div></div></div>
    <div class="two"><div class="field"><label>On the camera end first</label><div class="seg" id="segNear"><button data-v="0" aria-pressed="${m.nearAtStart === 0}">${esc(m.names[0])}</button><button data-v="1" aria-pressed="${m.nearAtStart === 1}">${esc(m.names[1])}</button></div></div>
      <div class="field"><label for="camSel">Camera</label><select id="camSel"><option value="">Widest back camera (0.5x)</option><option value="std">Standard lens (1x): fence 6 m+ back</option></select></div></div>
    <div class="two"><div class="field"><label>Between points</label><div class="seg" id="segPace"><button data-v="match" aria-pressed="${m.pace !== 'quick'}">Match pace</button><button data-v="quick" aria-pressed="${m.pace === 'quick'}">Quick play</button></div></div></div>
    <p class="note">Between points: Match pace waits out 6 s of quiet before it calls a point over (a dual match rests 10-25 s); Quick play, 3 s, for practice games played straight on. Mount on the back fence, centred, landscape, as high as you can: a pole clamp at 3-4 m makes far calls up to 1.7x sharper. Fence 6 m (20 ft) or more behind the baseline: choose the Standard lens (1x), about 2x sharper at the far end. Closer than that, 0.5x so the near corners fit. Video never leaves the phone.</p>
    <p class="note"><b>Setup:</b> fix the phone to the back fence, not in your hand, behind the baseline with the whole court in view.</p>
    <div class="row2" style="margin-top:14px"><button class="btn gold wide" id="goBtn">Start</button></div>
  </div>`;
  $('startModal').hidden = false;
  let mode = IN_APP ? 'camera' : 'demo';
  $('startModal').querySelectorAll('.mode').forEach((b) => (b.onclick = () => { mode = b.dataset.mode; $('startModal').querySelectorAll('.mode').forEach((x) => x.setAttribute('aria-pressed', x === b)); }));
  for (const id of ['segSrv', 'segNear', 'segPace']) $(id).querySelectorAll('button').forEach((b) => (b.onclick = () => $(id).querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b))));
  listCameras();
  $('goBtn').onclick = async () => {
    m.names = [$('nm0').value.trim() || 'Geneva', $('nm1').value.trim() || 'Opponent'];
    m.formatId = $('fmt').value; m.format = formatOf(m.formatId);
    m.firstServer = +$('segSrv').querySelector('[aria-pressed="true"]').dataset.v;
    m.nearAtStart = +$('segNear').querySelector('[aria-pressed="true"]').dataset.v;
    m.pace = $('segPace').querySelector('[aria-pressed="true"]').dataset.v;
    if (!IN_APP && m.title === 'Practice match') m.title = `${m.names[0]} vs ${m.names[1]}`;
    $('startModal').hidden = true;
    await begin(mode);
  };
}
async function listCameras() {
  try {
    const devs = (await navigator.mediaDevices?.enumerateDevices?.()) || [];
    const sel = $('camSel'); if (!sel) return;
    for (const d of devs.filter((d) => d.kind === 'videoinput')) sel.add(new Option(d.label || 'Camera', d.deviceId));
  } catch {}
}

async function begin(mode) {
  S.mode = mode; S.running = true;
  if (!S.rc) resetDetections(); else S.ump = newUmpire();
  $('stage').dataset.src = mode;
  setChip('chipSrc', { demo: 'Demo match', camera: 'Live camera', video: 'Video', chart: 'Charting' }[mode], 'on');
  S.ball.reset(); newPoint();
  if (mode === 'demo') {
    S.cam = defaultCamera(W, H);
    S.sim = new DemoMatch({ seed: 11, firstServer: S.match.firstServer, nearAtStart: S.match.nearAtStart, format: S.match.format, names: S.match.names });
    // The simulation plays on its own, true scoreboard; the tracker keeps its own from what the
    // camera sees. The two can disagree, and the Live tab says when they do.
    S.autoConfirm = true;
    setChip('chipPose', 'Pose: simulated', 'on');
    toast('Demo match', 'Tracking runs on the rendered pixels. Tap Fast-forward to build up a match.', [], 4200);
  } else if (mode === 'camera') {
    S.autoConfirm = false;
    vctx.clearRect(0, 0, W, H);   // the <video> under it is the picture now
    try { await startCamera(); watchFrames(); } catch (e) { toast('Camera did not start', e.name === 'NotAllowedError' ? 'Allow camera access for this app in Settings.' : (e.message || String(e)), [], 7000); }
    loadPose();
    beginCalibration();
  } else if (mode === 'video') {
    S.autoConfirm = false;
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'video/*';
    inp.onchange = async () => { const f = inp.files[0]; if (!f) return; video.srcObject = null; video.src = URL.createObjectURL(f); video.loop = false; video.muted = true; vctx.clearRect(0, 0, W, H); await video.play().catch(() => {}); watchFrames(); loadPose(); beginCalibration(); };
    inp.click();
  } else {
    S.autoConfirm = false; setChip('chipPose', 'Pose: off', ''); setChip('chipBall', 'Ball: off', '');
    vctx.fillStyle = '#0b0b0d'; vctx.fillRect(0, 0, W, H);
  }
  renderPad(); renderAll(); requestAnimationFrame(loop);
}

/**
 * The widest lens the platform will hand a web page.
 *  1. iOS 17+: the default back camera is the virtual dual-wide/triple device, which offers
 *     zoom down to 0.5. Apply the minimum and that IS the 0.5x ultra-wide.
 *  2. Otherwise, now that permission is granted the labels are readable: reopen on a device
 *     named ultra-wide (English labels; Samsung lists it as its own camera on some models).
 *  3. Otherwise keep the default and say so; the calibration has a service-line fallback for
 *     a 1x lens that cannot see the near corners.
 */
async function startCamera() {
  // 'std': the standard 1x lens, chosen (from 6 m back it is about twice as sharp at the far end)
  const pick = $('camSel')?.value, std = pick === 'std', sel = std ? '' : pick;
  // 30 fps: what these phones record at, what the flight reader is tuned and scored at, and half
  // the heat of 60 on a fence in the sun. 16:9, because the frame is 16:9 and a 4:3 picture
  // stretched into it would have pixels that are not square, which the calibration assumes.
  const v = { width: { ideal: 1920 }, height: { ideal: 1080 }, aspectRatio: { ideal: 16 / 9 }, frameRate: { ideal: 30 } };
  let stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...v, ...(sel ? { deviceId: { exact: sel } } : { facingMode: { ideal: 'environment' } }) } });
  let track = stream.getVideoTracks()[0], lens = std ? 'standard' : 'default';
  if (!sel && !std) {
    let z = null; try { z = track.getCapabilities?.().zoom; } catch {}
    if (z && z.min < 1) { try { await track.applyConstraints({ advanced: [{ zoom: z.min }] }); lens = 'zoom ' + z.min + 'x'; } catch {} }
    else {
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      const uw = cams.find((d) => /ultra.?wide|0[.,]5/i.test(d.label));
      if (uw && uw.deviceId !== track.getSettings().deviceId) {
        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...v, deviceId: { exact: uw.deviceId } } });
        track = stream.getVideoTracks()[0]; lens = 'ultra-wide';
      }
    }
  } else lens = 'chosen';
  video.srcObject = stream; await video.play();
  // the calibration's fallback lens when the court alone cannot say (an iPhone Air and most
  // Androids, a CMF Phone among them, hand the page only the 1x lens: ~68 degrees across)
  S.hfov = lens === 'default' || std ? 68 : 108;
  setChip('chipSrc', lens === 'default' || std ? 'Live · 1x lens' : 'Live · wide lens', lens === 'default' ? 'warn' : 'on');
  if (lens === 'default') toast('Using the standard lens', 'This phone did not offer the 0.5x lens to the page. Mount it as far back as the fence allows (6 m, 20 ft, or more) and as high as you can, so the near corners are in view; if they are still cut off, calibrate with the service line.', [], 8000);
  try { await navigator.wakeLock?.request?.('screen'); } catch {}
}
function loadPose() {
  setChip('chipPose', 'Pose: loading', 'warn');
  S.pose.load('full', (s) => setChip('chipPose', s.startsWith('Pose ready') ? 'Pose: 2 players' : 'Pose: loading', s.startsWith('Pose ready') ? 'on' : 'warn'))
    .catch((e) => { setChip('chipPose', 'Pose: offline', 'bad'); toast('Pose model unavailable', e.message || String(e), [], 6000); });
}

// ---------------------------------------------------------------------------- calibration
const CAL_SETS = {
  corners: { world: SINGLES_CORNERS, steps: ['near-left corner', 'near-right corner', 'far-right corner', 'far-left corner'], hint: 'where the baseline meets the singles sideline' },
  // A 1x lens (or an iOS WebView that will not hand over the 0.5x) cuts off the near
  // corners. The near service line's ends and the far corners lock the court just as well.
  service: { world: SERVICE_SET, steps: ['near service line, left end', 'near service line, right end', 'far-right corner', 'far-left corner'], hint: 'service line where it meets the singles sideline, then the far baseline corners' },
};
let calSet = 'corners';
/** The camera (or the loaded video) is upright: squashed into the 16:9 frame, nothing would line up. */
const portrait = () => video.videoHeight > video.videoWidth;
function beginCalibration() {
  S.calibrating = true; S.calib = [];
  $('calib').hidden = false; calibCue();
  overlay.style.pointerEvents = 'auto';
}
function calibCue() {
  const k = S.calib.length;
  const set = CAL_SETS[calSet];
  $('caT1').textContent = `Tap the ${set.steps[k]}`;
  $('caT2').textContent = `Point ${k + 1} of 4 · ${set.hint}`;
  $('caSkip').textContent = k === 0 ? (calSet === 'corners' ? 'Near corners hidden?' : 'Use corners') : 'Use default';
}
overlay.addEventListener('pointerdown', (e) => {
  if (!S.calibrating) return;
  if (portrait()) { toast('Turn the phone sideways', 'The court is locked in landscape, the way the phone hangs on the fence.'); return; }
  const r = overlay.getBoundingClientRect();
  // the canvas is letterboxed (object-fit: contain) — map the tap back into frame pixels
  const k = Math.min(r.width / W, r.height / H), ox = (r.width - W * k) / 2, oy = (r.height - H * k) / 2;
  const u = (e.clientX - r.left - ox) / k, v = (e.clientY - r.top - oy) / k;
  if (u < 0 || v < 0 || u > W || v > H) return;
  S.calib.push([u, v]);
  if (S.calib.length === 4) finishCalibration(); else calibCue();
});
$('caUndo').onclick = () => { S.calib.pop(); calibCue(); };
$('caSkip').onclick = () => {
  if (!S.calib.length) { calSet = calSet === 'corners' ? 'service' : 'corners'; calibCue(); return; }
  setCam(defaultCamera(W, H)); S.cam.calPx = 12;   // a guess at the mount: every bounce's error says so
  endCalib('Using the standard fence position. Tap the court later for better speeds.');
};
function finishCalibration() {
  const world = CAL_SETS[calSet].world, tapped = calibrate(S.calib, W, H, S.hfov || 108, world);
  if (!tapped || tapped.calErr > 25) { S.calib = []; calibCue(); toast('That did not line up', 'Tap the four corners again, in order.', [], 4000); return; }
  // the taps refined on the painted lines, read off a still at the camera's own resolution
  let cam = tapped;
  try { if (video.videoWidth) cam = refineCalibration(tapped, still(), S.calib, world, true); } catch (e) { console.warn('[gt] line refinement failed', e); }
  setCam(cam); S.relockT = null; S.relockFails = 0;
  const hfov = 2 * Math.atan(W / 2 / cam.f) / DEG;
  endCalib(`Court locked ${cam.lineN ? `on ${cam.lineN} line points (${cam.calPx.toFixed(1)} px)` : 'on the taps alone (the lines did not match: far calls will say close more often)'} · ${hfov.toFixed(0)}° lens · camera ${cam.C[2].toFixed(1)} m high, ${(-cam.C[1]).toFixed(1)} m back. ${mountAdvice(cam)}`, 9000);
}
function endCalib(msg, ms = 4200) { S.calibrating = false; $('calib').hidden = true; overlay.style.pointerEvents = 'none'; toast('Calibrated', msg, [], ms); }
/**
 * How sharp the far end is from this mount, and the one change that would sharpen it most. A
 * camera pixel at the far baseline spans D^2 / (f h) of court along it (D the distance, f the
 * focal length, h the height): 45 cm from the old advice (0.5x, 3 m back, arm's reach), 17 cm from
 * a 1x lens 7 m back at 4 m. So: the 1x lens when the mount is far enough back for it to keep the
 * near corners, otherwise height.
 */
function mountAdvice(cam) {
  const q = cam.project([0, CT.L, 0]), a = cam.atHeight(q[0], q[1], 0), b = cam.atHeight(q[0], q[1] - 1, 0);
  if (!a || !b) return '';
  const cm = Math.round(((b[1] - a[1]) / ((video.videoWidth || W) / W)) * 100), h = cam.C[2];
  // the 1x lens from this spot: twice the focal length on the same line of sight
  const tele = new cam.constructor(W, H, cam.f * 2, cam.R, cam.C);
  const fits = [[-CT.S, 0], [CT.S, 0]].every(([x, y]) => { const p = tele.project([x, y, 0]); return p[2] > 0 && p[0] >= 0 && p[0] <= W && p[1] <= H; });
  let tip = '';
  if (S.hfov > 90 && fits) tip = ` From ${(-cam.C[1]).toFixed(0)} m back the Standard lens (1x) would be about 2x sharper and still see the near corners: choose it under Camera next time.`;
  else if (h < 3.3) tip = ` A pole clamp holding the phone at 4 m would make it about ${(4 / h).toFixed(1)}x sharper.`;
  return `Far baseline: ${cm} cm a pixel.${tip}`;
}
/** A still of the camera at its own resolution, for the line fit. */
function still() {
  const c = S.stillCv || (S.stillCv = document.createElement('canvas')); c.width = video.videoWidth; c.height = video.videoHeight;
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(video, 0, 0);
  return x.getImageData(0, 0, c.width, c.height);
}
/** Where two cameras put the court apart, in px: the most any baseline point moved. */
/** The live picture's camera: the locked one turned to where the phone points now. onView: a locked-picture point on the live one. */
function liveCam() { return S.live?.of === S.cam ? S.live.cam : S.cam; }
function onView(u, v) { const c = liveCam(); return c === S.cam ? [u, v] : c.carry(S.cam, u, v).slice(0, 2); }
function courtShift(a, b) { return Math.max(...[[0, CT.L], [-CT.S, CT.L], [CT.S, CT.L], [0, 0], [-CT.S, 0], [CT.S, 0]].map(([x, y]) => { const p = a.project([x, y, 0]), q = b.project([x, y, 0]); return Math.hypot(p[0] - q[0], p[1] - q[1]); })); }
/**
 * Keeping the court locked. A fence mount gets bumped, sags in the heat, or is re-aimed: on the
 * college match video the court jumped 11 px at the far baseline mid-match (about 3 m of court
 * there), and a calibration from the start would have called every far ball after that against
 * the wrong lines. So between points, every RELOCK_S seconds, the camera is fitted again to the
 * painted lines, starting from the camera in use, and replaced when the court has moved. The fit
 * is steady to ~0.1 px on a still court, so a real move stands out. It costs a few hundred ms on a
 * phone, so only with no ball seen for a second (never on a toss). A move too big to follow (past
 * ~20 px) asks for taps.
 */
const RELOCK_S = 8, RELOCK_PX = 0.5;
function relock(t, lost) {
  if ((!lost && (S.ump.p || t - (S.lastBallT ?? -Infinity) < 1)) || t - (S.relockT ?? -Infinity) < (lost ? 1 : RELOCK_S) || !video.videoWidth || S.cam.calPx >= 12) return;
  S.relockT = t;
  // From where the phone points now (BallPipeline follows its drift: a court that drifted 40 px is a
  // few px from there), again on the same still until the court stops moving: past ~10 px a first
  // pass finds only some of the lines and lands part of the way (the 11 px jump: f 1089 where it was
  // 1059); a second pass from there lands where a fresh calibration does
  const old = S.cam, now = liveCam(), img = still();
  let cam = now;
  for (let i = 0; i < 3; i++) { const next = refineCalibration(cam, img, SINGLES_CORNERS.map(([x, y]) => cam.project([x, y, 0]).slice(0, 2))); if (next === cam) break; const step = courtShift(cam, next); cam = next; if (step < RELOCK_PX) break; }
  if (cam === now) {
    // a player on a line or a shadow fails one check; a court that never matches for a minute has moved
    if (old.lineN && ++S.relockFails === 8) toast('Court lines lost', 'If the phone moved, tap the court again so the calls follow it.', [{ label: 'Tap the court', cls: 'gold', run: beginCalibration }], 0);
    return;
  }
  S.relockFails = 0;
  const moved = courtShift(old, cam);
  if (moved < RELOCK_PX) return;   // the same view: keep the camera, and the flight state that hangs on it
  setCam(cam);
  if (moved > 2 && !S.toldMoving) toast('Court re-locked', `The phone moved: ${moved.toFixed(0)} px at the baseline. Calls follow the new view, but fix the phone to the fence so it stays put.`, [], 3500);
}

// ---------------------------------------------------------------------------- the point in progress
/** While the camera has a point open (until it reports, ~6 s after the last ball) the source chip says so. */
function playStatus() {
  const on = !!S.ump.p; if (on === !!S.inPlay) return;
  S.inPlay = on;
  const c = $('chipSrc')?.querySelector('span:last-child'); if (!c) return;
  if (on) { S.srcText = c.textContent; c.textContent = 'Point in play…'; } else if (S.srcText) c.textContent = S.srcText;
}
function newPoint() {
  S.cur = { serve1In: null, serveNo: 1, s1: null, s2: null, placement: null, shots: [], startT: null, lastHit: null, lastBounce: null, ended: false };
}
newPoint();  // never null: resetDetections() renders the pad (from begin and __gtInit) before the first point starts
// ---------------------------------------------------------------------------- detections, the reconciler, the record
// Every point starts as a DETECTION: the camera's or a person's (the pad). The
// reconciler decides what each one was (src/tennis/reconcile.js), and S.points is rebuilt from
// its decisions, so a call it revisits at a changeover rewrites exactly the records it changed
// and the host gets those records again. A person's entry is never revisited.
const KIND = (o) => (o === 'ace' ? 'ace' : o === 'df' ? 'df' : 'rally');
const WON_BY_HITTER = ['ace', 'serviceWinner', 'winner'];
// The demo plays points 2.2 s apart; a real court's 10-25 s pause is what the camera waits on otherwise,
// or a practice game's few seconds (the coach's Quick play). The demo's simulated court hides nothing.
function newUmpire() {
  // doubles: the alleys are in, and a server stands out toward the doubles sideline
  const court = S.match.formatId === 'doubles' ? { courtHalf: CT.D, serveWide: CT.D } : {};
  const u = new Umpire(S.mode === 'demo' ? { between: 0, ...court } : { ...(S.match.pace === 'quick' ? { between: 3 } : {}), ...(S.cam ? { farHidden: farHidden(S.cam) } : {}), ...court });
  if (S.score) u.o.halfFree = halfFree(S.score);
  return u;
}
/** 1 while the next point or the one after could be a no-ad deciding point, where the receiver picks the half. */
function halfFree(sc) { return !sc.inTiebreak && sc.format.noAd && sc.points[0] >= 2 && sc.points[1] >= 2 ? 1 : 0; }
/** How far down the court the floor is still seen (m): where the sightline over the net tape lands, less 1.5 m. Past it a landing is behind the tape or through the mesh. */
function farHidden(cam) { const C = cam.C; return (C[2] > CT.netH + 0.1 ? C[1] + ((CT.NET - C[1]) * C[2]) / (C[2] - CT.netH) : CT.NET) - 1.5; }
/** A new camera for the court: the camera's idea of what the far end hides follows it. */
function setCam(cam) { S.cam = cam; if (S.ump && S.mode !== 'demo') S.ump.o.farHidden = farHidden(cam); }
function resetDetections() {
  S.rc = new Reconciler(S.match.format, S.match.firstServer, S.match.nearAtStart);
  S.ump = newUmpire();
  S.dets = [];
  // Points already on record (a reload, the host's copy) are history, pinned as decided.
  for (const p of S.points) {
    const d = { rec: p, ev: { fixed: p.winner, kind: KIND(p.outcome) } };
    S.dets.push(d);
    d.decision = S.rc.add(d.ev).point;
  }
  materialize(true);
}
function addDetection(d) {
  S.dets.push(d);
  const out = S.rc.add(d.ev);
  d.ev = S.rc.evidence[S.dets.length - 1];
  d.decision = out.point;
  if (out.anchor) out.result.points.forEach((p, j) => (S.dets[j].decision = p));
  afterDecision(out, S.dets.length - 1);
}
/** The camera closed a point. Link it to the one before (the pause, a change of ends) first. */
function onUmpire(u) {
  const ev = u.evidence;
  const look = S.look && S.look.n ? S.look.rgb.map((c) => c / S.look.n) : null;
  S.look = null;
  const id = look ? S.reid.classify(look) : null;
  if (id) ev.near = id;
  const prev = S.dets[S.dets.length - 1];
  if (prev && prev.endT != null && S.mode !== 'demo') prev.ev.pauseAfter = u.draft.startT - prev.endT; // the demo has no changeover rests
  if (prev && prev.nearId && id) prev.ev.ends = { changed: prev.nearId.who !== id.who, conf: Math.min(prev.nearId.conf, id.conf) };
  const nearNow = S.score.near; // what the scoreboard believed while the shots were measured
  const rec = { ...u.draft, serve1Speed: S.cur.s1 ?? null, serve2Speed: S.cur.s2 ?? null, placement: S.cur.placement ?? null,
    shots: S.cur.shots.map((s) => { const c = { ...s }; delete c.measured; delete c.obs; return c; }), durSec: Math.round((u.draft.endT - u.draft.startT) * 10) / 10, src: 'auto' };
  addDetection({ rec, ev, endT: u.draft.endT, nearId: id, look, nearAtRec: nearNow });
  newPoint();
}
/** A person charted a point on the pad. If the camera was mid-point, the person has it now. */
function addManual(rec) {
  S.ump.p = null;
  addDetection({ rec: { ...rec }, ev: { fixed: rec.winner, kind: KIND(rec.outcome) } });
  newPoint();
}
/** A person confirmed or corrected detection i. */
function fixDetection(i, winner, kind, rec) {
  const d = S.dets[i]; if (!d) return;
  d.rec = rec ? { ...d.rec, ...rec } : { ...d.rec, src: 'confirmed' };
  const out = S.rc.fix(i, winner, kind);
  out.result.points.forEach((p, j) => (S.dets[j].decision = p));
  d.ev = S.rc.evidence[i];
  materialize(false);
  const moved = out.adjustments.filter((a) => a.i !== i).length;
  if (moved) toast('Score readjusted', `Your correction moved ${moved} other point${moved === 1 ? '' : 's'} to fit the rules.`, [], 4500);
}
/** The coach says detection i was part of the one before it: not a point of its own. Same path as a correction. */
function mergeDetection(i) {
  if (!S.dets[i] || i < 1) return;
  const out = S.rc.drop(i);
  out.result.points.forEach((p, j) => (S.dets[j].decision = p));
  S.dets[i].ev = S.rc.evidence[i];
  materialize(false);
  const moved = out.adjustments.filter((a) => a.i !== i).length;
  toast('Merged with previous', `Now ${scoreLineNow()}.${moved ? ` ${moved} other point${moved === 1 ? '' : 's'} moved to fit the rules.` : ''}`, [], 3500);
}
function undoPoint() {
  if (!S.dets.length) return;
  S.dets.pop(); S.rc.pop(); S.ump.p = null;
  materialize(false); newPoint();
  toast('Point removed', `Score ${S.score.setsLabel()} ${S.score.pointLabel()}`);
}

/** One point record from a detection and the reconciler's decision about it. */
function recordOf(d, sh, sc) {
  const snap = sc.snapshot(), n = sc.history.length + 1, r = d.rec, dec = d.decision || {};
  const human = d.ev.fixed === 0 || d.ev.fixed === 1;
  const winner = sh.winner, server = sc.server;
  // the camera reports ends; the decoded score says who was at which end
  const camWinner = r.winnerEnd ? (r.winnerEnd === 'near' ? sc.near : 1 - sc.near) : r.winner;
  let outcome = r.outcome;
  if (!human && outcome !== 'unseen') {
    if (sh.kind === 'ace' || sh.kind === 'df') outcome = sh.kind;
    else if (camWinner !== winner) outcome = WON_BY_HITTER.includes(outcome) ? 'ue' : 'winner'; // the players' call went the other way
    else if (outcome === 'ace' || outcome === 'df') outcome = winner === server ? 'serviceWinner' : 'ue';
  }
  const endedBy = WON_BY_HITTER.includes(outcome) ? winner : 1 - winner;
  // shots were labelled with the ends the scoreboard believed at the time; follow the decode
  const swap = d.nearAtRec != null && d.nearAtRec !== sc.near;
  const shots = (r.shots || []).map((s) => (swap ? { ...s, who: 1 - s.who } : s));
  const notes = [...(dec.notes || []), r.note].filter(Boolean);
  const rec = {
    serve1In: r.serve1In ?? true, serveNo: r.serveNo || 1, serve1Speed: r.serve1Speed ?? null, serve2Speed: r.serve2Speed ?? null, placement: r.placement ?? null,
    wing: r.wing ?? null, finalKind: r.finalKind ?? (outcome === 'ace' || outcome === 'df' || outcome === 'serviceWinner' ? 'serve' : 'ground'), rally: r.rally ?? 1, netApproach: r.netApproach ?? null,
    durSec: r.durSec ?? null, at: r.at || Date.now(), ...snap, n, winner, outcome, endedBy, shots, src: human ? (r.src || 'manual') : 'auto',
    conf: human ? null : Math.round((dec.conf ?? 1) * 100) / 100, note: notes.join(' ') || null,
  };
  sc.pointWon(winner);
  return rec;
}
/** A point the camera missed, added by the reconciler so the score stays right. */
function unseenOf(winner, sc) {
  const snap = sc.snapshot(), n = sc.history.length + 1;
  sc.pointWon(winner);
  return { ...snap, n, winner, outcome: 'unseen', endedBy: winner, serve1In: true, serveNo: 1, rally: 0, shots: [], at: Date.now(), src: 'inferred', conf: null,
    note: 'The camera missed this point. The rules say it was played, and who must have won it.' };
}
const sameRec = (a, b) => a && b && a.n === b.n && a.winner === b.winner && a.outcome === b.outcome && a.src === b.src && a.note === b.note && a.scoreBefore === b.scoreBefore;
/** Rebuild S.points from the decisions; queue for the host every record from the first change. */
function materialize(silent) {
  const sc = new MatchScore(S.match.format, S.match.firstServer, S.match.nearAtStart);
  const was = S.score ? { label: S.score.setsLabel(), near: S.score.near, won: S.score.matchWinner } : null;
  const pts = [];
  S.dets.forEach((d, i) => {
    const sh = S.rc.shown[i];
    d.n = null;
    if (!sh) return;
    if (!sh.spurious) { const rec = recordOf(d, sh, sc); d.n = rec.n; pts.push(rec); }
    if (sh.insertedAfter === 0 || sh.insertedAfter === 1) pts.push(unseenOf(sh.insertedAfter, sc));
  });
  const old = S.points;
  let first = 0;
  while (first < pts.length && first < old.length && sameRec(pts[first], old[first])) first++;
  S.points = pts; S.score = sc;
  if (S.ump) S.ump.o.halfFree = halfFree(sc);
  if (silent) { S.dirty = true; renderPad(); return; }
  S.unsent = S.unsent.filter((x) => x.n <= first).concat(pts.slice(first));
  for (let k = pts.length; k < old.length; k++) S.removed.push(old[k].n);
  for (const p of pts.slice(Math.max(first, old.length))) for (const sh of p.shots || []) { S.clips.keepShot(p.n, sh.i, sh.who, sh._tc ?? 0); delete sh._tc; }
  for (const a of detectTrends(S.points, names(), S.alerts)) raiseAlert(a);
  const gameMoved = !was || was.label !== sc.setsLabel() || first < old.length;
  if (S.unsent.length >= 3 || S.removed.length || gameMoved) flush(sc.matchWinner !== null);
  if (was && was.near !== sc.near) toast('Change ends', `${names()[sc.near]} is now on the camera end.`, [], 3000);
  if (sc.matchWinner !== null && (!was || was.won === null)) toast('Match', `${names()[sc.matchWinner]} wins ${sc.setsLabel()}`, [], 0);
  S.dirty = true; renderPad(); save();
}
const OUT_WORD = { ace: 'Ace', df: 'Double fault', serviceWinner: 'Service winner', winner: 'Winner', ue: 'Unforced error', fe: 'Forced error', unseen: 'Point' };
/**
 * Say what was decided. A readjustment at a changeover is announced with its reasons. A point
 * the reconciler is unsure of waits for Confirm unless hands-free is on; the rest save
 * themselves with a Fix button in reach.
 */
function afterDecision(out, i) {
  const d = S.dets[i], p = out.point, nm = names();
  // learn the near player's shirt from points nobody doubts
  if (d.look && !p.ask && p.conf >= 0.97 && !p.spurious) S.reid.learn(p.near, d.look);
  materialize(false);
  if (out.adjustments.length) {
    S.readjusted += out.adjustments.length;
    const lines = out.adjustments.map((a) => (a.to.spurious ? 'one detection was not a point' : `point to ${nm[a.to.winner]}${a.to.notes[0] ? ' (' + a.to.notes[0].replace(/\.$/, '') + ')' : ''}`));
    toast(out.anchor === 'ends' ? 'Score readjusted at the changeover' : 'Score readjusted', lines.join('; ') + `. Now ${scoreLineNow()}.`, [], 7000);
    return;
  }
  if (p.spurious) { toast('Not counted', p.notes[0] || '', [], 2600); return; }
  const rec = S.points[d.n - 1]; if (!rec) return;
  const line = `${OUT_WORD[rec.outcome] || 'Point'} · point to ${nm[p.winner]}`;
  const sub = [p.notes.join(' '), `${Math.round(p.conf * 100)}% sure`].filter(Boolean).join(' · ');
  const fix = { label: 'Fix', run: () => openFix({ ...rec, det: i }) };
  const merge = i > 0 && !S.rc.shown[i - 1]?.spurious ? [{ label: 'Merge with previous', run: () => mergeDetection(i) }] : [];
  if (p.ask && !S.autoConfirm) {
    S.asked++;
    toast(line, `Not sure. ${sub}`, [{ label: 'Confirm', cls: 'gold', run: () => fixDetection(i, p.winner, p.kind) }, fix, ...merge], 0);
  } else toast(line, sub, [fix, ...merge], p.questionable || p.close || p.ask ? 4600 : 2000);
}

// ---------------------------------------------------------------------------- sync (every 3 points or game end)
function summaryLite() {
  const st = computeStats(S.points);
  return st.players.map((p) => ({ fsPct: pct(p.firstServeIn), winners: p.winners, ue: p.ue, aces: p.aces, dfs: p.dfs }));
}
function scoreLineNow() { return `${S.score.setsLabel()}${S.score.matchWinner === null ? ' ' + S.score.pointLabel() : ''}`.trim(); }
function flush(final) {
  if (!S.unsent.length && !S.removed.length && !final) return;
  const batch = { points: S.unsent.slice(), removed: S.removed.slice(), scoreLine: scoreLineNow(), final: !!final, summary: summaryLite() };
  S.unsent = []; S.removed = [];
  if (IN_APP) { post({ type: 'gt:points', ...batch }); S.lastSyncAt = Date.now(); setSync('on', `Synced · ${S.points.length} pts`); return; }
  S.lastSyncAt = Date.now();
  if (S.sheets.url) pushSheets().catch(() => {});
  else setSync('on', `Saved · ${S.points.length} pts`);
}
async function pushSheets() {
  setSync('warn', 'Sheet: sending');
  const body = { token: S.sheets.token, action: 'pushPoints', match: { id: S.match.id, title: S.match.title, sheetId: S.match.sheetId || null }, header: pointLogRows([], names())[0], rows: pointLogRows(S.points, names()).slice(1).map((r) => r.map(cellV)), summary: summaryRows(computeStats(S.points), names()).map((r) => r.map(cellV)) };
  try {
    const r = await fetch(S.sheets.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'connector refused');
    if (j.url) S.match.sheetUrl = j.url;
    setSync('on', `Sheet ✓ · ${S.points.length} pts`);
  } catch (e) { setSync('bad', 'Sheet: retrying'); console.warn('[gt] sheets push failed', e); }
}
const cellV = (c) => (c && typeof c === 'object' ? c.v : c ?? '');
function setSync(state, text) { S.syncState = state; setChip('chipSync', text, state); }
function save() { if (IN_APP) return; try { localStorage.setItem('gt_match_' + S.match.id, JSON.stringify({ match: S.match, points: S.points, alerts: S.alerts })); } catch {} }

// ---------------------------------------------------------------------------- alerts and clips
function raiseAlert(a) {
  S.alerts.push(a);
  post({ type: 'gt:alert', alert: a });
  const n = S.alerts.filter((x) => !x.seen).length;
  $('trendN').hidden = !n; $('trendN').textContent = n;
  let clip = null;
  if (a.shotRefs?.length) {
    clip = S.clips.build(a.shotRefs.slice(-5), a.title, a.who);
    if (clip) { a.clipId = 'c' + a.id.replace(/[^a-z0-9]/gi, '').slice(0, 30) + S.points.length; S.clipData = S.clipData || {}; S.clipData[a.clipId] = clip; post({ type: 'gt:clip', clip: { id: a.clipId, alertId: a.id, title: a.title, who: a.who, fps: clip.fps, frames: JSON.stringify(clip) } }); }
  }
  toast(a.title, a.cue, clip ? [{ label: 'Watch body shape', cls: 'gold', run: () => playClip(a.clipId) }] : [], 5200);
  S.dirty = true;
}
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24]];
const LEGS = [[23, 25], [25, 27], [27, 31], [24, 26], [26, 28], [28, 32], [27, 29], [28, 30]];
function drawSkeleton(ctx, lm, w, h, col, legCol, lw = 3, ghost = false) {
  if (!lm) return;
  const P = (i) => [lm[i][0] * w, lm[i][1] * h], vis = (i) => (lm[i][2] ?? 1) > 0.3;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.globalAlpha = ghost ? 0.25 : 1;
  for (const [a, b] of BONES) { if (!vis(a) || !vis(b)) continue; const A = P(a), B = P(b); ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); }
  for (const [a, b] of LEGS) { if (!vis(a) || !vis(b)) continue; const A = P(a), B = P(b); ctx.strokeStyle = legCol; ctx.lineWidth = lw * 1.7; ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); }
  const hd = P(0); ctx.fillStyle = col; ctx.beginPath(); ctx.arc(hd[0], hd[1], lw * 1.8, 0, Math.PI * 2); ctx.fill();
  for (const i of [25, 26, 27, 28]) { if (!vis(i)) continue; const q = P(i); ctx.fillStyle = '#0B0B0D'; ctx.strokeStyle = legCol; ctx.lineWidth = lw * 0.7; ctx.beginPath(); ctx.arc(q[0], q[1], lw * 1.25, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
  ctx.globalAlpha = 1;
}
function playClip(id) {
  const clip = S.clipData?.[id]; if (!clip) return;
  const a = S.alerts.find((x) => x.clipId === id);
  const box = $('clipView');
  box.innerHTML = `<div class="clipbox" role="dialog" aria-label="Body shape clip"><h3>${esc(a?.title || 'Body shape')}</h3><canvas id="clipCv" width="720" height="560"></canvas>
    <p class="note" style="margin:8px 0">${esc(a?.detail || '')} Gold: arms and trunk. Optic yellow: legs. Faint figure: the first stroke in the set, for comparison.</p>
    <div class="row2"><button class="btn sm" id="clSlow">0.5x</button><button class="btn sm gold" id="clSave">Save video</button><button class="btn sm" id="clHtml">Save as page</button><button class="btn sm" id="clClose" style="margin-left:auto">Close</button></div></div>`;
  box.hidden = false;
  const cv = $('clipCv'), cx = cv.getContext('2d'); let k = 0, rate = 1, acc = 0, last = performance.now(), on = true;
  const ghost = clip.frames[Math.min(clip.frames.length - 1, Math.floor(clip.frames.length * 0.15))];
  const tick = (now) => { if (!on) return; acc += (now - last) / 1000 * clip.fps * rate; last = now; while (acc >= 1) { k = (k + 1) % clip.frames.length; acc -= 1; }
    cx.fillStyle = '#0d0d10'; cx.fillRect(0, 0, cv.width, cv.height);
    cx.strokeStyle = 'rgba(255,255,255,.06)'; for (let y = 40; y < cv.height; y += 40) { cx.beginPath(); cx.moveTo(0, y); cx.lineTo(cv.width, y); cx.stroke(); }
    const sx = cv.width, sy = cv.height;
    drawSkeleton(cx, ghost, sx, sy, '#DAAF48', '#DDF54A', 5, true);
    drawSkeleton(cx, clip.frames[k], sx, sy, '#DAAF48', '#DDF54A', 6);
    cx.fillStyle = '#9C9CA9'; cx.font = '600 15px Barlow Condensed, sans-serif'; cx.fillText(`${names()[clip.who] || ''} · frame ${k + 1}/${clip.frames.length}`, 14, 24);
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  $('clSlow').onclick = () => { rate = rate === 1 ? 0.5 : 1; $('clSlow').textContent = rate === 1 ? '0.5x' : '1x'; };
  $('clClose').onclick = () => { on = false; box.hidden = true; };
  $('clHtml').onclick = () => download(`GenevaTennis_${(a?.title || 'clip').replace(/\W+/g, '_')}.html`, 'text/html', clipPage(clip, a));
  $('clSave').onclick = () => recordClip(cv, clip);
}
function recordClip(cv, clip) {
  if (!cv.captureStream || typeof MediaRecorder === 'undefined') { toast('Video save not supported here', 'Use "Save as page" instead.'); return; }
  const type = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
  const rec = new MediaRecorder(cv.captureStream(30), type ? { mimeType: type } : undefined), chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => { const blob = new Blob(chunks, { type: rec.mimeType }); const ext = rec.mimeType.includes('mp4') ? 'mp4' : 'webm'; blobOut(`GenevaTennis_body_shape.${ext}`, blob); };
  rec.start(); toast('Recording the clip', 'One full loop, then it saves.', [], 2500);
  setTimeout(() => rec.stop(), Math.min(15000, (clip.frames.length / clip.fps) * 1000 + 400));
}
function clipPage(clip, a) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(a?.title || 'Body shape')}</title><body style="margin:0;background:#0b0b0d;color:#f4f1ea;font:15px system-ui;display:grid;place-items:center;min-height:100vh"><div style="width:min(720px,96vw)"><h2 style="font-weight:700;letter-spacing:.04em">${esc(a?.title || 'Body shape')}</h2><p style="color:#9c9ca9">${esc(a?.detail || '')}</p><canvas id="c" width="720" height="560" style="width:100%;background:#0d0d10;border-radius:12px"></canvas><p style="color:#82828f;font-size:13px">Geneva Tennis Match Tracker · joint positions only, no video.</p></div><script>const C=${JSON.stringify(clip)};const B=${JSON.stringify(BONES)},L=${JSON.stringify(LEGS)};const c=document.getElementById('c'),x=c.getContext('2d');let k=0;function d(f,a,w){x.globalAlpha=a;x.lineCap='round';for(const[p,q]of B){x.strokeStyle='#DAAF48';x.lineWidth=w;x.beginPath();x.moveTo(f[p][0]*720,f[p][1]*560);x.lineTo(f[q][0]*720,f[q][1]*560);x.stroke()}for(const[p,q]of L){x.strokeStyle='#DDF54A';x.lineWidth=w*1.7;x.beginPath();x.moveTo(f[p][0]*720,f[p][1]*560);x.lineTo(f[q][0]*720,f[q][1]*560);x.stroke()}x.globalAlpha=1}setInterval(()=>{x.fillStyle='#0d0d10';x.fillRect(0,0,720,560);d(C.frames[Math.floor(C.frames.length*.15)],.25,5);d(C.frames[k],1,6);k=(k+1)%C.frames.length},1000/C.fps)<\/script>`;
}

// ---------------------------------------------------------------------------- files, email
function download(name, mime, text) { blobOut(name, new Blob([text], { type: mime })); }
function blobOut(name, blob) {
  if (window.GT_PREVIEW) {
    // The hosted demo cannot start a download itself; the viewer's downloads capability can,
    // after the viewer confirms. Without it, say so instead of a button that does nothing.
    if (S.dl) { S.dl.save({ filename: name, data: blob }).then(() => toast('Saved', name)).catch((e) => { if (e?.code !== 'declined') toast('Could not save that file here', e?.message || 'Use Copy for Google Sheets instead.'); }); return; }
    toast('Saving files is off in this view', 'Use Copy for Google Sheets instead: it works here.', [], 5200); return;
  }
  if (IN_APP) { const fr = new FileReader(); fr.onload = () => post({ type: 'gt:file', name, mime: blob.type, base64: String(fr.result).split(',')[1] }); fr.readAsDataURL(blob); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}
function meta() { return { title: S.match.title, date: S.match.date, names: names(), formatLabel: (FORMATS.find((f) => f.id === S.match.formatId) || {}).label, chartedBy: 'Geneva Tennis Match Tracker' }; }
function exportXlsx() { const bytes = buildXlsx(matchWorkbook(meta(), S.points, S.alerts)); blobOut(matchFileName(meta(), 'xlsx'), new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })); }
function exportCsv() { download(matchFileName(meta(), 'csv'), 'text/csv', toCSV(pointLogRows(S.points, names()))); }
async function copyTsv() {
  const tsv = toTSV(pointLogRows(S.points, names()));
  try { await navigator.clipboard.writeText(tsv); toast('Copied for Google Sheets', 'Paste into cell A1 of any sheet. Columns land cleanly.'); }
  catch { download('points.txt', 'text/plain', tsv); }
}
function emailStats() {
  const st = computeStats(S.points), rows = summaryRows(st, names());
  const text = `${S.match.title} — ${S.match.date}\nScore: ${scoreLineNow()}\n\n` + rows.map((r) => r.map(cellV).join('  |  ')).join('\n') + `\n\nSent from the Geneva Tennis Match Tracker.`;
  if (IN_APP) { const bytes = buildXlsx(matchWorkbook(meta(), S.points, S.alerts)); post({ type: 'gt:email', subject: `${S.match.title} — stats`, body: text, name: matchFileName(meta(), 'xlsx'), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: bytesToBase64(bytes) }); return; }
  exportXlsx();
  location.href = `mailto:?subject=${encodeURIComponent(S.match.title + ' — stats')}&body=${encodeURIComponent(text.slice(0, 1800) + '\n\n(The Excel file just downloaded: attach it.)')}`;
}

// ---------------------------------------------------------------------------- the loop
function loop(ts) {
  if (!S.running) return;
  const dtReal = S.lastTs ? Math.min(0.1, (ts - S.lastTs) / 1000) : 1 / 60; S.lastTs = ts;
  S.frames++; if (ts - S.fpsAt > 1000) { S.fps = Math.round((S.frames * 1000) / (ts - S.fpsAt)); S.frames = 0; S.fpsAt = ts; $('chipFps').firstElementChild.textContent = `${S.fps} fps`; }
  if (S.mode === 'demo') demoTick(dtReal);
  else if (S.mode === 'camera' || S.mode === 'video') liveTick(ts);
  drawOverlay();
  if (S.dirty) { S.dirty = false; renderAll(); }
  requestAnimationFrame(loop);
}

// ---- demo: the simulation, the renderer, then the SAME detector the camera uses
function demoTick(dtReal) {
  const sim = S.sim, step = 1 / 60;
  S.simAcc += dtReal * S.speed;
  let n = 0;
  // Stepping the simulation is cheap; rendering and detecting are not, so they happen once
  // per displayed frame however many simulation steps that frame covered.
  while (S.simAcc >= step && n < 16) { S.simAcc -= step; n++; for (const e of sim.step(step)) onSimEvent(e); }
  const u = S.ump.tick(sim.t); if (u) onUmpire(u);
  playStatus();
  const bodies = renderDemo(vctx, S.cam, sim);
  S.detTick = (S.detTick || 0) + 1;
  if (S.speed > 1 || S.detTick % 2 === 0) detectBall(sim.t, bodies);   // ~30 Hz at 1x
  feedPose(sim.t, bodies);
  if (S.detTick % 5 === 0) sampleShirt(S.lastLm[sim.score.near]);
}
/**
 * The near player's shirt colour while a point is on, for PlayerReId: the mean of the middle of
 * the torso (between the shoulders and the hips), read off the frame the detector already has.
 */
function sampleShirt(lm) {
  if (!lm || !S.ump.p) return;
  const xs = [lm[11][0], lm[12][0], lm[23][0], lm[24][0]].map((x) => x * W), ys = [lm[11][1], lm[12][1], lm[23][1], lm[24][1]].map((y) => y * H);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = Math.round((x1 - x0) * 0.6), h = Math.round((y1 - y0) * 0.6);
  if (w < 3 || h < 3) return;
  let px;
  // read off the detector's half-size copy of the frame (the live picture is the <video> itself)
  const F = S.frameImg; if (!F) return;
  const k = F.width / W, xa = Math.round((x0 + (x1 - x0) * 0.2) * k), ya = Math.round((y0 + (y1 - y0) * 0.2) * k);
  const xb = Math.min(F.width, xa + Math.max(1, Math.round(w * k))), yb = Math.min(F.height, ya + Math.max(1, Math.round(h * k)));
  const sum = [0, 0, 0]; let m = 0;
  for (let y = Math.max(0, ya); y < yb; y++) for (let x = Math.max(0, xa); x < xb; x++, m++) { const j = (y * F.width + x) * 4; sum[0] += F.data[j]; sum[1] += F.data[j + 1]; sum[2] += F.data[j + 2]; }
  if (!m) return;
  S.look = S.look || { rgb: [0, 0, 0], n: 0 };
  for (let c = 0; c < 3; c++) S.look.rgb[c] += sum[c] / m;
  S.look.n++;
}
function feedPose(t, bodies) {
  for (const i of [0, 1]) {
    const b = bodies[i]; if (!b) continue;
    const lm = b.pts.map((p) => { const q = S.cam.project(p); return [q[0] / W, q[1] / H, 1]; });
    S.lastLm[i] = lm;
    S.formBuf[i].push({ t, P: b.pts }); if (S.formBuf[i].length > 240) S.formBuf[i].shift();
    S.clips.push(i, t, lm);
  }
}
function detectBall(t, bodies) {
  dctx.drawImage(view, 0, 0, DW, DH);
  const k = DW / W;
  const roi = [0, DH * 0.08, DW, DH];
  const ex = [];
  for (const b of bodies || []) {
    if (!b) continue;
    // ignore the trunk and legs (big moving blobs), keep the hands and racket area open
    const pts = [11, 12, 23, 24, 25, 26, 27, 28].map((i) => S.cam.project(b.pts[i]));
    const xs = pts.map((p) => p[0] * k), ys = pts.map((p) => p[1] * k);
    ex.push([Math.min(...xs) - 4, Math.min(...ys) - 4, Math.max(...xs) + 4, Math.max(...ys) + 6]);
  }
  const img = (S.frameImg = dctx.getImageData(0, 0, DW, DH));
  const cands = S.det.detect(img, roi, ex, { minArea: 1, maxArea: 260 });
  const pt = S.trk.update(t, cands.map((c) => ({ ...c, u: c.u / k, v: c.v / k })), 1);
  S.ballPt = pt;
  setChip('chipBall', pt ? 'Ball: locked' : 'Ball: searching', pt ? 'on' : 'warn');
}

/** Simulation truth events → the tracker's own measurement and charting path. */
function onSimEvent(e) {
  if (e.type === 'pointStart') {
    // The camera may still be waiting out the last ball of the previous point: its shots are its own.
    if (!S.ump.p) { newPoint(); S.cur.startT = e.t; }
    S.trk.reset(); return;
  }
  if (e.type === 'hit') {
    if (!S.cur.startT) S.cur.startT = e.t;
    S.cur.lastHit = { t: e.t, who: e.who, kind: e.kind, wing: e.wing, x: e.pos[0], y: e.pos[1], z: e.pos[2], serveNo: e.serveNo, truth: e };
    if (e.kind === 'serve' && e.serveNo === 2) S.cur.serveNo = 2;
    // The camera hears ends, not names: the near or far end, where the hitter stood, and
    // whether the racket was above the head (a serve is; a baseline groundstroke is not).
    const end = e.end || ((S.mode === 'demo' ? S.sim.score.near : S.score.near) === e.who ? 'near' : 'far');
    const at = e.feet || e.pos;
    const u = S.ump.hit({ t: e.t, end, x: at[0], y: at[1], overhead: e.overhead ?? e.pos[2] > 2 });
    if (u) onUmpire(u);
    return;
  }
  if (e.type === 'bounce') {
    measureBounce(e);
    const u = S.ump.bounce({ t: e.t, x: e.x, y: e.y, sigma: e.sigma });
    if (u) onUmpire(u);
    return;
  }
  if (e.type === 'pointEnd') S.sim.score.pointWon(e.truth.winner); // the simulation plays on the truth
}
/** Speed, spin, depth and form for the flight that just landed. Measurement only; no calls. */
function measureBounce(e) {
  const near = (who) => S.score.near === who;
  if (S.cur.lastHit && !e.second) {
    const h = S.cur.lastHit;
    if (S.cur.lastBounce && S.cur.lastBounce.hitT === h.t) return;  // already measured this flight
    const obs = S.trk.between(h.t, e.t);
    // A pace nobody hits means this hit and this bounce do not belong together: no pace then (null,
    // which the stats skip), never a wrong one or a 0 that drags the averages down.
    const plausible = (mph) => mph > 15 && mph < (h.kind === 'serve' ? 160 : 130);
    const raw = fitShot(S.cam, obs, h, { t: e.t, x: e.x, y: e.y }, h.kind), fit = raw && plausible(raw.speed) ? raw : null;
    const speed = fit ? fit.speed : plausible(e.mph) ? e.mph : h.truth.speedTrue || null;
    const spin = fit ? fit.rpm : h.truth.rpmTrue ? Math.round(h.truth.rpmTrue) : null;
    // the demo knows the true pace; live there is nothing to compare with
    if (fit && h.truth.speedTrue) S.truthCmp.push({ speed: fit.speed - h.truth.speedTrue, n: obs.length }); if (S.truthCmp.length > 80) S.truthCmp.shift();
    const recvFar = near(h.who);   // the receiver is at the far end when the hitter is near
    const shot = { i: S.cur.shots.length, who: h.who, kind: h.kind === 'serve' ? 'serve' : 'ground', wing: h.wing || null, speed: speed == null ? null : Math.round(speed), spin: spin == null ? null : Math.round(spin),
      swing: speed == null ? null : Math.round(swingFromImpact(speed, S.cur.lastHitIn || 0)), depth: h.kind === 'serve' ? null : depthOf(h.who, e.y, recvFar), dir: h.kind === 'serve' ? null : directionOf(h.x, e.x, near(h.who)),
      bounce: { x: Math.round(e.x * 100) / 100, y: Math.round(e.y * 100) / 100 }, netClear: fit && fit.netClear != null ? Math.round(fit.netClear * 100) / 100 : null, t: Math.round((h.t - S.cur.startT) * 100) / 100, _tc: h.t, measured: !!fit, obs: obs.length };
    if (!inSingles(e.x, e.y) && shot.depth) shot.depth = 'out';
    // form from the body buffer around contact; split step vs the opponent's previous contact
    const prevOpp = [...S.cur.shots].reverse().find((s) => s.who !== h.who);
    const form = strokeForm(S.formBuf[h.who], h.t, shot.kind, prevOpp ? prevOpp._tc : null);
    if (form) shot.form = form;
    if (h.kind === 'serve') {
      if (h.serveNo === 1) S.cur.s1 = shot.speed; else S.cur.s2 = shot.speed;
      const sideNow = S.score.side;
      const inBox = inServiceBox(e.x, e.y, sideNow, near(h.who));
      if (h.serveNo === 1) S.cur.serve1In = inBox;
      if (inBox) S.cur.placement = servePlacement(e.x, sideNow, near(h.who));
      else S.cur.placement = S.cur.placement || servePlacement(e.x, sideNow, near(h.who));
    }
    S.cur.lastHitIn = speed * 0.62;
    S.cur.shots.push(shot);
    S.cur.lastBounce = { hitT: h.t };
    S.lastShot = shot; showSpeed(shot);
    S.bounces.push({ x: e.x, y: e.y, depth: shot.depth || (h.kind === 'serve' ? 'serve' : 'mid'), who: h.who, t: Date.now() }); if (S.bounces.length > 60) S.bounces.shift();
    S.dirty = true;
  }
}
function showSpeed(shot) {
  $('speed').hidden = false;
  $('spV').textContent = shot.speed ?? '—';
  $('spU').textContent = `mph · ${shot.kind === 'serve' ? 'serve' : (shot.wing === 'BH' ? 'backhand' : shot.wing === 'FH' ? 'forehand' : 'shot')} · ${names()[shot.who]}`;
  $('spS').textContent = [shot.spin ? `${shot.spin > 0 ? 'topspin' : 'slice'} ${Math.abs(shot.spin)} rpm` : '', shot.depth ? `${shot.depth}` : '', shot.netClear != null ? `net +${shot.netClear.toFixed(2)} m` : ''].filter(Boolean).join(' · ');
}

// ---- live camera / video
let liveFrame = 0;
/**
 * One pass per NEW video frame, at that frame's own time: the physics fits times, so a frame
 * drawn twice must not count twice and a capture timestamp beats the display clock. Where the
 * platform has no requestVideoFrameCallback the display clock stands in.
 */
function watchFrames() {
  if (!video.requestVideoFrameCallback || S.watching) return;
  S.watching = true;
  const cb = (now, m) => { S.vframe = { n: m.presentedFrames, t: S.mode === 'video' ? m.mediaTime : (m.captureTime ?? m.expectedDisplayTime ?? now) / 1000 }; video.requestVideoFrameCallback(cb); };
  video.requestVideoFrameCallback(cb);
}
function liveTick(ts) {
  if (video.readyState < 2 || S.calibrating || !S.cam) return;
  if (portrait()) { setChip('chipBall', 'Turn the phone sideways', 'bad'); return; }
  const fr = S.vframe;
  if (video.requestVideoFrameCallback) { if (!fr || fr.n === S.lastFrameN) return; S.lastFrameN = fr.n; }
  const t = fr ? fr.t : S.mode === 'video' ? video.currentTime : ts / 1000;
  liveFrame++;
  // Pose is the dear part (two models every frame was most of the old frame time): one player per
  // pass, alternating, in a worker when there is one. The ball, which moves 10x faster, every frame.
  for (const got of S.pose.next(video, W, H, liveCam(), t, ts)) {
    // a serve, from the server's body: the camera knows a point (or a second serve) is starting,
    // and from which half, even when the ball is missed
    const sv = S.serves.push(got.t, got.key, got.lm, liveCam(), W, H);
    if (sv) { const u = S.ump.serve(sv); if (u) onUmpire(u); }
    const i = got.key === 'near' ? S.score.near : 1 - S.score.near, lm = S.sm[i].push(got.lm);
    S.lastLm[i] = lm;
    if (lm) { S.clips.push(i, got.t, lm); const P = uprightFromMp(got.world); if (P) { S.formBuf[i].push({ t: got.t, P }); if (S.formBuf[i].length > 240) S.formBuf[i].shift(); } }
  }
  // the detector reads a half-size copy straight from the video (no full-size frame on the CPU),
  // and the far half of the court at the camera's own resolution
  if (!S.bandOff && (S.bandFor !== S.cam || S.bandVW !== video.videoWidth)) { S.bandFor = S.cam; S.bandVW = video.videoWidth; S.band = farBand(S.cam, W, H, video.videoWidth / W, DW / W); }
  const w0 = performance.now(), g = grab(video, S.band);
  const r = S.ball.frame(t, (S.frameImg = g.img), S.cam, DW / W, { near: S.lastLm[S.score.near], far: S.lastLm[1 - S.score.near] }, W, H, g.band);
  // The band costs about what the half-size copy does. A phone that cannot do both inside two
  // thirds of a 30 fps frame drops the band for the match: every frame at half size beats every
  // other frame at full. ponytail: one-way switch, measured after the first 3 s (JIT, pose loading)
  S.workMs = 0.9 * (S.workMs ?? 0) + 0.1 * (performance.now() - w0);
  if (S.band && liveFrame > 90 && S.workMs > 22) { S.band = null; S.bandOff = true; console.warn(`[gt] far band off: ${S.workMs.toFixed(1)} ms a frame`); }
  S.ballPt = r.pt; if (r.pt) S.lastBallT = t;
  // The phone moved since the court was locked (a hand, wind, a knock): the calls follow it, the
  // coach is told once to fix it, and a view moved past following re-locks at the first chance
  S.live = { of: S.cam, cam: r.camNow };
  if (!S.toldMoving && (r.shake || r.lost || Math.hypot(...(r.drift || [0, 0])) > 12)) { S.toldMoving = true; toast('The phone is moving', 'Calls follow it, but fix it to the fence, behind the baseline, so they stay on the lines.', [], 6000); }
  if (r.lost) S.relockT = -Infinity;
  setChip('chipBall', r.pt ? 'Ball: locked' : 'Ball: searching', r.pt ? 'on' : 'warn');
  for (const e of r.events) liveEvent(e);
  const u = S.ump.tick(t); if (u) onUmpire(u);
  playStatus();
  if (liveFrame % 5 === 0) sampleShirt(S.lastLm[S.score.near]);
  relock(t, r.lost);
}
/**
 * A hit or bounce the flight reader decided, into the same path the demo's events take. Each
 * carries its probability; a bounce also carries its position error, along and across the court,
 * of which the camera gets the one that matters: the error toward the nearest line.
 */
function liveEvent(e) {
  if (e.type === 'hit') {
    const who = e.end === 'near' ? S.score.near : 1 - S.score.near, lm = S.lastLm[who];
    // a serve is struck from over the head: the flight says how high the contact was, the wrists agree or not
    const overhead = e.z > 2.0 || (lm ? Math.min(lm[15][1], lm[16][1]) < lm[0][1] : false);
    const isServe = !S.cur.shots.length && who === S.score.server;
    onSimEvent({ type: 'hit', t: e.t, who, kind: isServe ? 'serve' : 'ground', wing: null, pos: [e.x, e.y, e.z ?? 1], serveNo: S.cur.serveNo, speedTrue: 0, rpmTrue: 0, end: e.end, feet: (overhead && e.stand) || e.feet || [e.x, e.y], overhead });   // an overhead's stance: the feet before the jump
    return;
  }
  // the flight that landed knows its own launch pace: the shot keeps it if the pace fit cannot run
  const f = e.flight?.from?.type === 'hit' && e.flight.fit;
  onSimEvent({ type: 'bounce', t: e.t, x: e.x, y: e.y, sigma: lineSigma(e.x, e.y, e.sigma), mph: f ? Math.hypot(...f.v) * MPH : null });
}
/** Of a bounce's error [across, along], the one toward the line it is closest to (in its own sigmas). */
function lineSigma(x, y, sig = [0.1, 0.3]) {
  const near = (v, ls) => Math.min(...ls.map((l) => Math.abs(v - l)));
  return near(x, [-CT.S, 0, CT.S]) / sig[0] < near(y, [0, CT.nearSvc, CT.farSvc, CT.L]) / sig[1] ? sig[0] : sig[1];
}
/**
 * The flight as the physics reads it, for the overlay: its path from now to the court, and the
 * call it would make there (the chance the bounce is in, from the fit's own error). Worked out
 * again only when the fit changes.
 */
function flightView(t) {
  const seg = S.ball.fl?.seg;
  if (!seg?.fit || seg.obs.length < 6 || !S.ballPt) return null;
  if (S.fv?.seg === seg && S.fv.n === seg.obs.length) return S.fv;
  const L = flightLanding(seg.fit, t, 2.5, S.cam), t1 = L?.t ?? t + 0.6, path = [];
  for (let k = 0; k <= 12; k++) { const q = liveCam().project(flightAt(seg.fit, t + ((t1 - t) * k) / 12)); if (q[2] > 0) path.push(q); }
  let pIn = null;
  if (L?.t) {
    const sv = S.ump.p?.phase === 'serve' ? S.ump.p : null, [x, y] = L.p;
    const m = sv ? serviceMargin(sv.serverEnd, sv.side, x, y) : rallyMargin(seg.fit.v[1] > 0 ? 'near' : 'far', x, y);
    pIn = Math.round(100 / (1 + Math.exp((-1.7 * m) / lineSigma(x, y, L.sigma))));   // logistic ≈ normal CDF; the camera's margin, so the two agree
  }
  return (S.fv = { seg, n: seg.obs.length, path, land: L?.t ? liveCam().project(L.p) : null, pIn });
}

// ---------------------------------------------------------------------------- overlay
function drawOverlay() {
  octx.clearRect(0, 0, W, H);
  const cam = liveCam();
  if (S.calibrating) {
    S.calib.forEach((p, i) => { octx.fillStyle = '#DDF54A'; octx.beginPath(); octx.arc(p[0], p[1], 9, 0, Math.PI * 2); octx.fill(); octx.fillStyle = '#0B0B0D'; octx.font = '700 12px Oswald, sans-serif'; octx.fillText(i + 1, p[0] - 4, p[1] + 4); });
    return;
  }
  if (!cam || S.mode === 'chart') return;
  // the calibrated court, faint, so the coach can see the lock is right
  if (S.mode !== 'demo') {
    octx.strokeStyle = 'rgba(221,245,74,.45)'; octx.lineWidth = 1.5;
    const seg = (a, b) => { const p = cam.project([a[0], a[1], 0]), q = cam.project([b[0], b[1], 0]); octx.beginPath(); octx.moveTo(p[0], p[1]); octx.lineTo(q[0], q[1]); octx.stroke(); };
    seg([-CT.S, 0], [CT.S, 0]); seg([CT.S, 0], [CT.S, CT.L]); seg([CT.S, CT.L], [-CT.S, CT.L]); seg([-CT.S, CT.L], [-CT.S, 0]); seg([-CT.S, CT.nearSvc], [CT.S, CT.nearSvc]); seg([-CT.S, CT.farSvc], [CT.S, CT.farSvc]); seg([0, CT.nearSvc], [0, CT.farSvc]);
  }
  // bodies: near player gold, far player court blue, legs in optic yellow
  const near = S.score?.near ?? 0;
  for (const i of [0, 1]) drawSkeleton(octx, S.lastLm[i], W, H, i === near ? '#DAAF48' : '#62B0E8', '#DDF54A', i === near ? 3.2 : 2);
  // ball trail
  const hst = S.trk.history, now = hst.length ? hst[hst.length - 1].t : 0;
  for (let i = 1; i < hst.length; i++) {
    const p = hst[i - 1], q = hst[i]; if (now - q.t > 0.7 || q.t - p.t > 0.12) continue;
    octx.strokeStyle = `rgba(221,245,74,${0.15 + 0.8 * (1 - (now - q.t) / 0.7)})`; octx.lineWidth = 3; octx.beginPath(); octx.moveTo(...onView(p.u, p.v)); octx.lineTo(...onView(q.u, q.v)); octx.stroke();
  }
  if (S.ballPt) { octx.strokeStyle = '#DDF54A'; octx.lineWidth = 2; octx.beginPath(); octx.arc(...onView(S.ballPt.u, S.ballPt.v), 11, 0, Math.PI * 2); octx.stroke(); }
  // where the physics says this flight is going, and its call there
  const fv = S.mode !== 'demo' && flightView(now);
  if (fv && fv.path.length > 1) {
    octx.setLineDash([4, 6]); octx.strokeStyle = 'rgba(244,241,234,.75)'; octx.lineWidth = 2; octx.beginPath();
    fv.path.forEach((q, i) => (i ? octx.lineTo(q[0], q[1]) : octx.moveTo(q[0], q[1]))); octx.stroke(); octx.setLineDash([]);
    if (fv.land) {
      const c = fv.pIn >= 50 ? '#46D68C' : '#FF5A5A';
      octx.strokeStyle = c; octx.lineWidth = 2.5; octx.beginPath(); octx.ellipse(fv.land[0], fv.land[1], 10, 4, 0, 0, Math.PI * 2); octx.stroke();
      octx.fillStyle = c; octx.font = '700 13px Barlow Condensed, sans-serif'; octx.fillText(`${fv.pIn}% IN`, fv.land[0] + 13, fv.land[1] + 4);
    }
  }
  // recent bounces, coloured AND labelled by depth
  const col = { deep: '#46D68C', mid: '#FFC24D', short: '#FF5A5A', out: '#9C9CA9', serve: '#62B0E8' };
  const nowMs = Date.now();
  for (const b of S.bounces) {
    const age = (nowMs - b.t) / 1000; if (age > 6) continue;
    const p = cam.project([b.x, b.y, 0]); const a = Math.max(0, 1 - age / 6);
    octx.globalAlpha = a; octx.strokeStyle = col[b.depth] || '#fff'; octx.lineWidth = 2.5;
    octx.beginPath(); octx.ellipse(p[0], p[1], 12, 5, 0, 0, Math.PI * 2); octx.stroke();
    if (age < 2.5) { octx.fillStyle = col[b.depth] || '#fff'; octx.font = '700 13px Barlow Condensed, sans-serif'; octx.fillText(b.depth === 'out' ? 'OUT' : b.depth.toUpperCase(), p[0] + 14, p[1] + 4); }
    octx.globalAlpha = 1;
  }
}

// ---------------------------------------------------------------------------- scoreboard and pad
function renderBoard() {
  const sc = S.score; if (!sc) return;
  const nm = names(), sets = sc.sets, sit = sc.situation();
  const pts = sc.points, tb = sc.inTiebreak;
  const ptStr = (i) => { if (sc.matchWinner !== null) return ''; if (tb) return String(pts[i]); const lab = sc.pointLabel(); const parts = lab.split('-'); if (lab === 'Deuce') return '40'; if (parts.length === 2) { const srvFirst = sc.server === i ? parts[0] : parts[1]; return srvFirst; } return lab; };
  const row = (i) => `<div class="row r${i}"><div class="nm"><span class="sv ${sc.server === i && sc.matchWinner === null ? 'on' : ''}" aria-label="${sc.server === i ? 'serving' : ''}"></span>${esc(nm[i])}<span class="end ${sc.near === i ? 'near' : 'far'}">${sc.near === i ? 'NEAR' : 'FAR'}</span></div>
    <div class="sets">${sets.map((s, k) => `<span class="${k === sets.length - 1 ? 'cur' : ''}">${s[i]}</span>`).join('')}</div><div class="pts num">${ptStr(i)}</div></div>`;
  const label = sit.matchPoint ? 'Match point' : sit.setPoint ? 'Set point' : sit.breakPoint ? 'Break point' : sc.inTiebreak ? 'Tiebreak' : sc.pointLabel() === 'Deuce' || sc.pointLabel() === '40-40' ? (sc.format.noAd ? 'Deciding point' : 'Deuce') : '';
  $('board').innerHTML = row(0) + row(1) + (label && sc.matchWinner === null ? `<div class="sit">${label}</div>` : '');
  $('chipLive').hidden = !(S.mode === 'camera');
}
let fixState = null;
function openFix(rec) { fixState = { winner: rec?.winner ?? null, outcome: rec?.outcome ?? null, wing: rec?.wing ?? null, base: rec || null }; renderPad(); }
function renderPad() {
  const pad = $('pad'); if (!S.score) { pad.innerHTML = ''; return; }
  const nm = names(), sc = S.score;
  if (sc.matchWinner !== null) { pad.innerHTML = `<div class="grp"><button class="btn gold" id="pEnd">Match over · send final sheet</button><button class="btn" id="pUndo">Undo last point</button></div>`; $('pEnd').onclick = () => { flush(true); toast('Final sheet sent', 'The coach has every point.'); }; $('pUndo').onclick = undoPoint; return; }
  if (fixState) {
    const f = fixState;
    const outs = f.winner === null ? [] : [['ace', 'Ace'], ['serviceWinner', 'Service winner'], ['winner', 'Winner'], ['fe', 'Forced error by ' + nm[1 - f.winner]], ['ue', 'Unforced error by ' + nm[1 - f.winner]], ['df', 'Double fault by ' + nm[1 - f.winner]]]
      // the server of the point being charted: an earlier point being fixed had its own
      .filter(([k]) => { const srv = f.base?.det != null ? f.base.server : sc.server; return k === 'ace' || k === 'serviceWinner' ? f.winner === srv : k === 'df' ? f.winner !== srv : true; });
    pad.innerHTML = `<div class="grp"><div class="lbl">Point to</div><button class="btn us ${f.winner === 0 ? 'gold' : ''}" data-w="0">${esc(nm[0])}</button><button class="btn them ${f.winner === 1 ? 'gold' : ''}" data-w="1">${esc(nm[1])}</button></div>
      ${f.winner !== null ? `<div class="sep"></div><div class="grp"><div class="lbl">How</div>${outs.map(([k, l]) => `<button class="btn sm ${f.outcome === k ? 'gold' : ''}" data-o="${k}">${esc(l)}</button>`).join('')}</div>` : ''}
      ${f.outcome && !['ace', 'df', 'serviceWinner'].includes(f.outcome) ? `<div class="sep"></div><div class="grp"><div class="lbl">Shot</div>${['FH', 'BH', 'Volley', 'Overhead'].map((w) => `<button class="btn sm ${f.wing === w ? 'gold' : ''}" data-g="${w}">${w}</button>`).join('')}</div>` : ''}
      <div class="grp" style="margin-left:auto"><button class="btn" id="pCancel">Cancel</button><button class="btn gold" id="pSave" ${f.winner === null || !f.outcome ? 'disabled' : ''}>Save point</button></div>`;
    pad.querySelectorAll('[data-w]').forEach((b) => (b.onclick = () => { f.winner = +b.dataset.w; f.outcome = null; renderPad(); }));
    pad.querySelectorAll('[data-o]').forEach((b) => (b.onclick = () => { f.outcome = b.dataset.o; renderPad(); }));
    pad.querySelectorAll('[data-g]').forEach((b) => (b.onclick = () => { f.wing = b.dataset.g; renderPad(); }));
    $('pCancel').onclick = () => { fixState = null; renderPad(); };
    $('pSave').onclick = () => {
      const o = f.outcome, winner = f.winner, srv = sc.server;
      const endedBy = ['ace', 'serviceWinner', 'winner'].includes(o) ? winner : 1 - winner;
      const base = f.base || {};
      const wing = ['FH', 'BH'].includes(f.wing) ? f.wing : null;
      const rec = { serve1In: o === 'df' ? false : (S.cur.serve1In ?? base.serve1In ?? true), serveNo: o === 'df' ? 2 : (S.cur.serveNo || base.serveNo || 1), serve1Speed: S.cur.s1 ?? base.serve1Speed ?? null, serve2Speed: S.cur.s2 ?? base.serve2Speed ?? null, placement: S.cur.placement ?? base.placement ?? null,
        outcome: o, winner, endedBy, wing, finalKind: ['ace', 'df', 'serviceWinner'].includes(o) ? 'serve' : f.wing === 'Volley' ? 'volley' : f.wing === 'Overhead' ? 'overhead' : 'ground',
        rally: o === 'df' ? 0 : ['ace', 'serviceWinner'].includes(o) ? 1 : Math.max(2, base.rally || S.cur.shots.length || 3), netApproach: f.wing === 'Volley' || f.wing === 'Overhead' ? endedBy : base.netApproach ?? null, shots: base.shots || S.cur.shots.map((s) => ({ ...s })), src: base.src === 'auto' ? 'confirmed' : 'manual' };
      void srv;
      fixState = null; hideToast();
      if (base.det != null) fixDetection(base.det, winner, KIND(o), rec); else addManual(rec);
    };
    return;
  }
  const demo = S.mode === 'demo';
  pad.innerHTML = `<div class="grp">${demo ? `<button class="btn ${S.speed === 1 ? 'gold' : ''}" data-sp="1">1x</button><button class="btn ${S.speed === 2 ? 'gold' : ''}" data-sp="2">2x</button><button class="btn ${S.speed === 4 ? 'gold' : ''}" data-sp="4">4x</button><button class="btn" id="pFf">Fast-forward 12 pts</button>`
      : `<button class="btn ${S.cur.serve1In === false ? 'bad' : ''}" id="pFault">${S.cur.serve1In === false ? '2nd serve' : '1st serve fault'}</button>`}</div>
    <div class="sep"></div>
    <div class="grp"><button class="btn us" id="pW0">Point ${esc(nm[0])}</button><button class="btn them" id="pW1">Point ${esc(nm[1])}</button></div>
    <div class="grp" style="margin-left:auto"><button class="btn" id="pUndo" ${S.dets.length ? '' : 'disabled'}>Undo</button>${!demo ? `<button class="btn ${S.autoConfirm ? 'gold' : ''}" id="pHands" aria-pressed="${S.autoConfirm}">Hands-free</button>` : ''}</div>`;
  pad.querySelectorAll('[data-sp]').forEach((b) => (b.onclick = () => { S.speed = +b.dataset.sp; renderPad(); }));
  $('pFf') && ($('pFf').onclick = () => fastForward(12));
  $('pFault') && ($('pFault').onclick = () => { if (S.cur.serve1In === false) return; S.cur.serve1In = false; S.cur.serveNo = 2; renderPad(); });
  $('pW0').onclick = () => openFix({ winner: 0 }); $('pW1').onclick = () => openFix({ winner: 1 });
  $('pUndo').onclick = undoPoint;
  $('pHands') && ($('pHands').onclick = () => { S.autoConfirm = !S.autoConfirm; renderPad(); toast(S.autoConfirm ? 'Hands-free on' : 'Hands-free off', S.autoConfirm ? 'Every call saves itself. The ones it is unsure of are marked in the sheet, and a changeover can still readjust them.' : 'Calls it is sure of save themselves. The doubtful ones wait for Confirm.'); });
}
/** Demo only: play points out of sight to build up a match quickly (truth, no rendering). */
function fastForward(nPts) {
  const sim = S.sim; let done = 0, guard = 0;
  const target = S.points.length + nPts;
  while (S.points.length < target && guard++ < 200000 && S.score.matchWinner === null) {
    const evs = sim.step(1 / 30);
    sim._f = (sim._f || 0) + 1;
    if (sim._f % 2 === 0) { const bodies = []; for (const i of [0, 1]) bodies[i] = bodyPoints(sim.players[i]); feedPose(sim.t, bodies); }
    for (const e of evs) { if (e.type === 'bounce' && S.cur.lastHit) { S.trk.history = sim.trail.map((p) => { const q = S.cam.project([p[1], p[2], p[3]]); return { t: p[0], u: q[0], v: q[1] }; }); } onSimEvent(e); if (e.type === 'pointEnd') done++; }
    const u = S.ump.tick(sim.t); if (u) onUmpire(u);
  }
  toast('Fast-forwarded', `${done} points played. ${S.alerts.length} trend${S.alerts.length === 1 ? '' : 's'} raised so far.`);
  S.dirty = true;
}

// ---------------------------------------------------------------------------- panels
function setChip(id, text, cls) { const c = $(id); if (!c) return; c.className = 'chip ' + (cls || ''); c.querySelector('span:last-child').textContent = text; }
$('tabs').querySelectorAll('.tab').forEach((t) => (t.onclick = () => {
  $('tabs').querySelectorAll('.tab').forEach((x) => x.setAttribute('aria-selected', x === t));
  $('panes').querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.dataset.pane === t.dataset.pane));
  if (t.dataset.pane === 'trends') { S.alerts.forEach((a) => (a.seen = true)); $('trendN').hidden = true; }
  S.dirty = true;
}));
$('btnDrawer').onclick = () => $('side').classList.toggle('open');
$('btnSetup').onclick = () => startSheet();

function renderAll() {
  renderBoard();
  const st = computeStats(S.points), nm = names(), P = st.players;
  const on = (k) => $('panes').querySelector(`.pane[data-pane="${k}"]`).classList.contains('on');
  if (on('live')) renderLive(st);
  if (on('stats')) renderStats(st);
  if (on('trends')) renderTrends();
  if (on('scout')) renderScout(st);
  if (on('sheet')) renderSheet();
  if (on('share')) renderShare();
  void nm; void P;
}
function kpi(label, val, sub, cls = '') { return `<div class="kpi ${cls}"><div class="k">${esc(label)}</div><div class="v num">${val ?? '—'}</div><div class="d">${esc(sub || '')}</div></div>`; }
const pc = (r) => { const x = pct(r); return x === null ? '—' : x + '%'; };
function renderLive(st) {
  const nm = names(), P = st.players, s = S.lastShot;
  const acc = S.truthCmp.length ? Math.sqrt(S.truthCmp.reduce((a, b) => a + b.speed * b.speed, 0) / S.truthCmp.length) : null;
  $('paneLive').innerHTML = `
    <div class="card"><h3>Last shot <small>${s ? esc(nm[s.who]) : ''}</small></h3>
      <div class="kpis">${kpi('Ball pace', s?.speed, 'mph, est.')}${kpi('Spin', s?.spin != null ? Math.abs(s.spin) : null, s?.spin != null ? (s.spin >= 0 ? 'rpm topspin' : 'rpm slice') : 'rpm')}${kpi('Swing', s?.swing, 'mph racket head')}
      ${kpi('Depth', s?.depth ? s.depth.toUpperCase() : s?.kind === 'serve' ? 'SERVE' : null, s?.bounce ? `bounce ${s.bounce.y.toFixed(1)} m` : '')}${kpi('Net', s?.netClear != null ? '+' + s.netClear.toFixed(2) : null, 'metres over tape')}${kpi('Knee', s?.form?.kneeMin ?? s?.form?.trophyKnee ?? null, s?.form ? 'min knee angle °' : 'form')}</div></div>
    <div class="card"><h3>Court <small>last 60 bounces</small></h3><canvas class="mini" id="mini" width="360" height="540"></canvas>
      <div class="legend"><span><i style="background:#46D68C"></i>Deep</span><span><i style="background:#FFC24D"></i>Mid</span><span><i style="background:#FF5A5A"></i>Short</span><span><i style="background:#62B0E8"></i>Serve</span></div></div>
    <div class="card"><h3>This match</h3><div class="kpis">${kpi('1st serve in', pc(P[0].firstServeIn), nm[0], 'us')}${kpi('Winners', P[0].winners, `${P[0].ue} unforced errors`, 'us')}${kpi('Aces', P[0].aces, `${P[0].dfs} double faults`, 'us')}
      ${kpi('1st serve in', pc(P[1].firstServeIn), nm[1], 'them')}${kpi('Winners', P[1].winners, `${P[1].ue} unforced errors`, 'them')}${kpi('Aces', P[1].aces, `${P[1].dfs} double faults`, 'them')}</div></div>
    <div class="card"><h3>Tracker health</h3><p class="note">${S.fps} fps · ${S.trk.best ? 'ball locked' : 'searching for the ball'} · ${S.mode === 'demo' ? 'pose from the simulation' : S.pose.ready ? `two pose models ${S.pose.mode === 'worker' ? 'in a background worker' : 'on the page'} (near: lite, whole frame; far: full, up-scaled crop)` : 'pose model not loaded'}${S.cam?.calErr != null ? ` · calibration ±${S.cam.calErr.toFixed(1)} px` : ''}${acc != null ? `<br>Speed vs the simulation's truth: ±${acc.toFixed(1)} mph RMS over ${S.truthCmp.length} measured flights.` : ''}
      <br>Camera: ${S.dets.length} detections · ${S.readjusted} readjusted at a changeover · ${S.points.filter((p) => p.src === 'inferred').length} missed points filled in · ${S.points.filter((p) => p.note && /call stands/.test(p.note)).length} calls the camera disagreed with${S.reid.ready() ? ' · shirts learned' : ''}
      ${S.mode === 'demo' && S.sim ? `<br>Scoreboard ${esc(scoreLineNow())} · the simulation's truth ${esc(S.sim.score.setsLabel())} ${esc(S.sim.score.matchWinner === null ? S.sim.score.pointLabel() : '')}` : ''}</p></div>`;
  drawMini();
}
function drawMini() {
  const cv = $('mini'); if (!cv) return; const c = cv.getContext('2d'), w = cv.width, h = cv.height;
  const sx = (x) => w / 2 + (x / (CT.D + 1.5)) * (w / 2), sy = (y) => h - ((y + 2) / (CT.L + 4)) * h;
  c.fillStyle = '#1d4f3a'; c.fillRect(0, 0, w, h);
  c.fillStyle = '#2f5f9a'; c.fillRect(sx(-CT.D), sy(CT.L), sx(CT.D) - sx(-CT.D), sy(0) - sy(CT.L));
  c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 1.5;
  const L = (a, b, d, e) => { c.beginPath(); c.moveTo(sx(a), sy(b)); c.lineTo(sx(d), sy(e)); c.stroke(); };
  L(-CT.D, 0, CT.D, 0); L(-CT.D, CT.L, CT.D, CT.L); L(-CT.D, 0, -CT.D, CT.L); L(CT.D, 0, CT.D, CT.L); L(-CT.S, 0, -CT.S, CT.L); L(CT.S, 0, CT.S, CT.L);
  L(-CT.S, CT.nearSvc, CT.S, CT.nearSvc); L(-CT.S, CT.farSvc, CT.S, CT.farSvc); L(0, CT.nearSvc, 0, CT.farSvc);
  c.strokeStyle = '#ddd'; c.lineWidth = 3; L(-CT.D - 0.9, CT.NET, CT.D + 0.9, CT.NET);
  const col = { deep: '#46D68C', mid: '#FFC24D', short: '#FF5A5A', out: '#9C9CA9', serve: '#62B0E8' };
  for (const b of S.bounces) { c.fillStyle = col[b.depth] || '#fff'; c.beginPath(); c.arc(sx(b.x), sy(b.y), 4, 0, Math.PI * 2); c.fill(); }
  c.fillStyle = '#9C9CA9'; c.font = '600 11px Barlow Condensed, sans-serif'; c.fillText('CAMERA END', 8, h - 6); c.fillText('FAR END', 8, 14);
}
function renderStats(st) {
  const nm = names(), rows = summaryRows(st, nm);
  const better = (a, b) => { const na = parseFloat(String(a).replace(/.*\(|%\)|[^0-9.\-]/g, '')), nb = parseFloat(String(b).replace(/.*\(|%\)|[^0-9.\-]/g, '')); return [na, nb]; };
  const body = rows.slice(1).map((r) => {
    const cells = r.map(cellV);
    if (cells.length < 3 || (cells[1] === '' && cells[2] === '')) return `<tr class="sec"><td colspan="3">${esc(cells[0])}</td></tr>`;
    const [a, b] = better(cells[1], cells[2]);
    return `<tr><td>${esc(cells[0])}</td><td class="${a > b ? 'best' : ''}">${esc(cells[1])}</td><td class="${b > a ? 'best' : ''}">${esc(cells[2])}</td></tr>`;
  }).join('');
  const mom = st.momentum, mx = Math.max(3, ...mom.map(Math.abs));
  const path = mom.map((m, i) => `${i ? 'L' : 'M'}${(i / Math.max(1, mom.length - 1)) * 340 + 10},${60 - (m / mx) * 48}`).join(' ');
  const rb = (r) => `${pc(r)}`;
  $('paneStats').innerHTML = `<div class="card"><h3>Momentum <small>${st.pointsPlayed} points</small></h3><svg viewBox="0 0 360 120" width="100%" role="img" aria-label="Momentum line"><line x1="10" x2="350" y1="60" y2="60" stroke="rgba(255,255,255,.15)"/><path d="${path}" fill="none" stroke="#DAAF48" stroke-width="2.5"/><text x="12" y="16" fill="#DAAF48" font-size="11" font-family="Barlow Condensed">${esc(nm[0])} ahead</text><text x="12" y="114" fill="#62B0E8" font-size="11" font-family="Barlow Condensed">${esc(nm[1])} ahead</text></svg></div>
    <div class="card"><h3>Rally length <small>% of points won</small></h3><table class="cmp"><tr><th></th><th>${esc(nm[0])}</th><th>${esc(nm[1])}</th></tr>
      <tr><td>0-4 shots</td><td>${rb(st.players[0].rallyShort)}</td><td>${rb(st.players[1].rallyShort)}</td></tr><tr><td>5-8 shots</td><td>${rb(st.players[0].rallyMid)}</td><td>${rb(st.players[1].rallyMid)}</td></tr><tr><td>9+ shots</td><td>${rb(st.players[0].rallyLong)}</td><td>${rb(st.players[1].rallyLong)}</td></tr></table></div>
    <div class="card"><h3>Match stats</h3><table class="cmp"><tr><th></th><th>${esc(nm[0])}</th><th>${esc(nm[1])}</th></tr>${body}</table></div>`;
}
function renderTrends() {
  const list = [...S.alerts].reverse();
  $('paneTrends').innerHTML = list.length ? list.map((a) => `<div class="alert ${a.severity}"><span class="sev">${a.severity === 'fix' ? 'Fix now' : a.severity === 'watch' ? 'Watch' : 'Scouting'}</span><div class="ti">${esc(a.title)}</div><div class="de">${esc(a.detail)}</div><div class="cue"><b>Say at the changeover</b>${esc(a.cue)}</div><div class="meta">After point ${a.at} · ${esc(a.kind)}${a.clipId ? `<button class="btn sm gold" data-clip="${a.clipId}" style="margin-left:auto">Watch body shape</button>` : ''}</div></div>`).join('')
    : `<div class="card"><h3>No trends yet</h3><p class="note">Alerts appear when a pattern holds: first-serve drops, errors piling up on one wing, a serve losing its knee bend, an opponent who keeps serving to one spot. Each comes with the cue to give at the changeover.</p></div>`;
  $('paneTrends').querySelectorAll('[data-clip]').forEach((b) => (b.onclick = () => playClip(b.dataset.clip)));
}
function renderScout(st) {
  const nm = names(), O = st.players[1], U = st.players[0];
  const bar = (obj, side) => { const tot = obj.Wide + obj.Body + obj.T || 1; return ['Wide', 'Body', 'T'].map((k) => `<div style="display:flex;align-items:center;gap:8px;margin:4px 0"><span style="width:44px;font:600 .72rem Barlow Condensed;letter-spacing:.1em;color:#9C9CA9">${k.toUpperCase()}</span><span style="flex:1;height:14px;border-radius:7px;background:rgba(255,255,255,.06);overflow:hidden"><i style="display:block;height:100%;width:${(obj[k] / tot) * 100}%;background:${side === 'them' ? '#62B0E8' : '#C99A2C'}"></i></span><span class="num" style="width:44px;text-align:right;color:#F4F1EA">${Math.round((obj[k] / tot) * 100)}%</span></div>`).join(''); };
  const wingErr = (p) => `${p.ueFH} FH · ${p.ueBH} BH`;
  $('paneScout').innerHTML = `<div class="card"><h3>${esc(nm[1])} serves <small>deuce side</small></h3>${bar(O.placement.deuce, 'them')}</div>
    <div class="card"><h3>${esc(nm[1])} serves <small>ad side</small></h3>${bar(O.placement.ad, 'them')}</div>
    <div class="card"><h3>Where ${esc(nm[1])} breaks down</h3><table class="cmp"><tr><td>Unforced errors</td><td>${wingErr(O)}</td></tr><tr><td>Wins long rallies (9+)</td><td>${pc(O.rallyLong)}</td></tr><tr><td>Second-serve points won</td><td>${pc(O.secondServeWon)}</td></tr><tr><td>Pressure points won</td><td>${pc(O.pressurePoints)}</td></tr><tr><td>Rally ball pace</td><td>${O.shotSpeed.avg ? Math.round(O.shotSpeed.avg) + ' mph' : '—'}</td></tr></table></div>
    <div class="card"><h3>Changeover notes</h3><ol style="padding-left:18px;color:#F4F1EA;font-size:.9rem;line-height:1.5">${changeoverNotes(st).map((t) => `<li>${esc(t)}</li>`).join('')}</ol></div>
    <div class="card"><h3>${esc(nm[0])} serves</h3>${bar(U.placement.deuce, 'us')}<p class="note" style="margin:6px 0">Ad side</p>${bar(U.placement.ad, 'us')}</div>`;
}
function changeoverNotes(st) {
  const nm = names(), O = st.players[1], U = st.players[0], notes = [];
  const fav = (pl) => { const e = Object.entries(pl).sort((a, b) => b[1] - a[1])[0]; const tot = pl.Wide + pl.Body + pl.T; return tot >= 4 ? [e[0], Math.round((e[1] / tot) * 100)] : null; };
  const d = fav(O.placement.deuce), a = fav(O.placement.ad);
  if (d && d[1] >= 50) notes.push(`${nm[1]} goes ${d[0]} on the deuce side ${d[1]}% of the time. Shade that way on return.`);
  if (a && a[1] >= 50) notes.push(`${nm[1]} goes ${a[0]} on the ad side ${a[1]}%. Start a half-step toward it.`);
  if (O.ueBH > O.ueFH + 2) notes.push(`${nm[1]}'s backhand is leaking: ${O.ueBH} unforced errors. Play the backhand corner.`);
  if (O.ueFH > O.ueBH + 2) notes.push(`${nm[1]}'s forehand is breaking down: ${O.ueFH} unforced errors. Make them hit forehands.`);
  if (pct(U.firstServeIn) !== null && pct(U.firstServeIn) < 55) notes.push(`${nm[0]} is making ${pct(U.firstServeIn)}% of first serves. Take pace off, hit spots.`);
  if (pct(U.rallyLong) !== null && U.rallyLong.of >= 4 && pct(U.rallyLong) < 40) notes.push(`${nm[0]} is losing the long rallies. Look to end points earlier.`);
  if (U.ueBH > U.ueFH + 2) notes.push(`${nm[0]}'s backhand errors: ${U.ueBH}. More net clearance, aim deep middle.`);
  if (!notes.length) notes.push('Not enough points for a pattern yet. Keep charting.');
  return notes.slice(0, 5);
}
function renderSheet() {
  const rows = pointLogRows(S.points, names()), hd = rows[0].map(cellV);
  // Any point can be fixed from here, not only from its own toast. The first column says which
  // rows the reconciler is unsure of in words, so it does not lean on the row tint.
  const fixable = new Set(S.dets.filter((d) => d.n != null).map((d) => d.n));
  const body = rows.slice(1).reverse().map((r, k) => {
    const p = S.points[S.points.length - 1 - k];
    const can = p && fixable.has(p.n), doubt = can && p.conf != null && p.conf < 0.9;
    const act = can ? `<td class="fixc">${doubt ? 'Check' : 'Fix'}</td>` : '<td class="fixc off">&mdash;</td>';
    const attrs = can ? ` data-n="${p.n}" role="button" tabindex="0" aria-label="Fix point ${p.n}${doubt ? ', not sure' : ''}"` : '';
    return `<tr class="${p?.pressure ? 'press' : ''}${doubt ? ' doubt' : ''}${can ? ' fixable' : ''}"${attrs}>${act}${r.map((c) => { const v = cellV(c), s = c && typeof c === 'object' ? c.s : ''; return `<td class="${s === 'good' ? 'good' : s === 'bad' ? 'bad' : ''}">${esc(v)}</td>`; }).join('')}</tr>`;
  }).join('');
  $('paneSheet').innerHTML = `<div class="card"><h3>Coach sheet <small>${S.points.length} points · tap a row to fix it</small></h3><div class="sheetwrap"><table class="sheet"><thead><tr><th></th>${hd.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body || `<tr><td colspan="${hd.length}" style="padding:18px;color:#82828F">No points yet.</td></tr>`}</tbody></table></div></div>
    <div class="row2"><button class="btn gold" id="shX">Excel (.xlsx)</button><button class="btn" id="shC">CSV</button><button class="btn" id="shT">Copy for Google Sheets</button></div>`;
  $('shX').onclick = exportXlsx; $('shC').onclick = exportCsv; $('shT').onclick = copyTsv;
  const fixRow = (tr) => {
    const n = +tr.dataset.n, i = S.dets.findIndex((d) => d.n === n), p = S.points[n - 1];
    if (i < 0 || !p) return;
    openFix({ ...p, det: i });
    $('pad').scrollIntoView({ block: 'nearest' });
    toast(`Fixing point ${n}`, `${p.scoreBefore} · set ${p.set}, game ${p.game}. Choose who won it below; later points re-score to match.`, [], 4200);
  };
  $('paneSheet').querySelectorAll('tr[data-n]').forEach((tr) => {
    tr.onclick = () => fixRow(tr);
    tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fixRow(tr); } };
  });
}
function renderShare() {
  const conn = !!S.sheets.url;
  $('paneShare').innerHTML = `<div class="card"><h3>Send to the coach</h3><div class="list">
      <button class="btn gold" id="sx">Download Excel (.xlsx)</button>
      <button class="btn" id="se">Email the stats</button>
      <button class="btn" id="st">Copy for Google Sheets</button>
      ${window.GT_PREVIEW ? '<a class="btn" id="sn" href="https://sheets.new" target="_blank" rel="noopener">New Google Sheet</a>' : '<button class="btn" id="sn">New Google Sheet</button>'}
      ${S.match.sheetUrl ? `<a class="btn" href="${esc(S.match.sheetUrl)}" target="_blank" rel="noopener">Open the live Google Sheet</a>` : ''}</div>
      <p class="note" style="margin-top:8px">"New Google Sheet" copies every point, then opens a blank sheet: paste into A1.</p></div>
    <div class="card"><h3>Live Google Sheet <small>${conn ? 'connected' : 'optional'}</small></h3>
      <p class="note">With the team's Apps Script connector, this page pushes the sheet every 3 points and at the end of every game. Setup takes 3 minutes: see sheets-connector/README.md.</p>
      <div class="field" style="margin-top:10px"><label for="su">Web app URL</label><input id="su" value="${esc(S.sheets.url)}" placeholder="https://script.google.com/macros/s/…/exec"></div>
      <div class="field"><label for="sk">Token</label><input id="sk" value="${esc(S.sheets.token)}" placeholder="the TOKEN in Code.gs"></div>
      <div class="row2"><button class="btn" id="sv">Save</button><button class="btn" id="sp">Test</button></div></div>
    <div class="card"><h3>Match</h3><p class="note">${esc(S.match.title)} · ${esc(S.match.date)} · ${esc((FORMATS.find((f) => f.id === S.match.formatId) || {}).label || '')}</p>
      <div class="row2" style="margin-top:8px"><button class="btn bad" id="sEnd">End match &amp; send</button></div></div>`;
  $('sx').onclick = exportXlsx; $('se').onclick = emailStats; $('st').onclick = copyTsv;
  $('sn').onclick = async (e) => { if (window.GT_PREVIEW) { copyTsv(); return; } e.preventDefault?.(); await copyTsv(); window.open('https://sheets.new', '_blank', 'noopener'); };
  $('sv').onclick = () => { S.sheets = { url: $('su').value.trim(), token: $('sk').value.trim() }; try { localStorage.setItem('gt_sheets', JSON.stringify(S.sheets)); } catch {} toast('Saved', S.sheets.url ? 'The sheet updates every 3 points.' : 'Connector cleared.'); };
  $('sp').onclick = async () => { try { const r = await fetch($('su').value.trim(), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: $('sk').value.trim(), action: 'ping' }) }); const j = await r.json(); toast(j.ok ? 'Connected' : 'Refused', j.ok ? `Writing as ${j.owner || 'the coach'}` : j.error || ''); } catch (e) { toast('Could not reach it', 'Deploy as a Web app with access "Anyone".'); } };
  $('sEnd').onclick = () => { flush(true); toast('Final sheet sent', `${S.points.length} points.`); };
}

// ---------------------------------------------------------------------------- host bridge and boot
window.__gtInit = (cfg) => {
  S.inited = true;
  Object.assign(S.match, { id: cfg.matchId || S.match.id, title: cfg.title || S.match.title, names: cfg.names || S.match.names, formatId: cfg.formatId || S.match.formatId, firstServer: cfg.firstServer ?? 0, nearAtStart: cfg.nearAtStart ?? 0, sheetUrl: cfg.sheetUrl || null });
  S.match.format = cfg.format || formatOf(S.match.formatId);
  const saved = Array.isArray(cfg.points) ? cfg.points.slice().sort((x, y) => x.n - y.n) : [];
  // The host re-sends this after a WebView reload; never drop points charted since.
  if (saved.length >= S.points.length) S.points = saved;
  resetDetections();
  S.alerts = detectTrends(S.points, names(), []);  // already raised before: do not re-announce
  if (S.mode) { S.dirty = true; renderPad(); toast('Match loaded', `${S.points.length} points · ${scoreLineNow()}`); return; }
  startSheet();
};
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(false); });
S.match.format = formatOf(S.match.formatId);
if (window.GT_PREVIEW && window.claude?.use) window.claude.use('downloads').then((d) => { S.dl = d; }).catch(() => {});
// In the app the host answers gt:ready with __gtInit. Opened from the Locker there is no match
// to load, so after a few seconds the page starts on its own.
if (IN_APP) { post({ type: 'gt:ready' }); setTimeout(() => { if (!S.inited && !S.mode && $('startModal').hidden) startSheet(); }, 4000); } else startSheet();

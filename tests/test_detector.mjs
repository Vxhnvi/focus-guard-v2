/**
 * Behavioural test for detector.js.
 *
 * Feeds synthetic frames representing an empty room vs. an occupied one and
 * checks the detector reaches the right verdict. Runs the REAL detector.js -
 * OffscreenCanvas/ImageData are stubbed just enough to serve pixels.
 */

const W = 96, H = 72;
let currentFrame = null; // Uint8ClampedArray RGBA, set by the harness

globalThis.OffscreenCanvas = class {
  constructor(w, h) { this.width = w; this.height = h; }
  getContext() {
    return {
      drawImage() { /* the harness supplies pixels directly */ },
      getImageData: () => ({ data: currentFrame, width: W, height: H }),
    };
  }
};
globalThis.FaceDetector = undefined; // force the motion path

const { createPresenceDetector } = await import('../detector.js');

// ------------------------------------------------------------ frame factory

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(1234);
const gauss = () => {
  const u = Math.max(rand(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
};

/**
 * @param {object} o
 * @param {number} o.noise      sensor noise sigma in grey levels
 * @param {number} o.exposure   global brightness offset (auto-exposure drift)
 * @param {?{x:number,y:number,r:number,shade:number}} o.blob a person's head
 */
function frame({ noise = 2.0, exposure = 0, blob = null } = {}) {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Static background: a gentle gradient plus a "furniture" edge.
      let v = 90 + (y / H) * 30 + (x > 70 ? 22 : 0);
      if (blob) {
        const dx = x - blob.x, dy = y - blob.y;
        if (dx * dx + dy * dy < blob.r * blob.r) v += blob.shade;
      }
      v += exposure + gauss() * noise;
      const i = (y * W + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = Math.max(0, Math.min(255, v));
      px[i + 3] = 255;
    }
  }
  return px;
}

async function run(label, frames, { sensitivity = 2 } = {}) {
  const det = createPresenceDetector({ sensitivity });
  let presentCount = 0;
  const fractions = [];
  for (const f of frames) {
    currentFrame = f;
    const r = await det.analyze({ videoWidth: W, videoHeight: H, readyState: 4 });
    if (!r.warmingUp) { fractions.push(r.fraction); if (r.present) presentCount++; }
  }
  const n = fractions.length;
  const avg = fractions.reduce((a, b) => a + b, 0) / n;
  const pct = (presentCount / n) * 100;
  return { label, presentPct: pct, avgFraction: avg, samples: n };
}

const SAMPLES = 40;
const results = [];

// --- Scenario A: empty room, pure sensor noise. Expect ~never present.
results.push(await run('empty room (noise only)',
  Array.from({ length: SAMPLES }, () => frame({ noise: 2.0 }))));

// --- Scenario B: empty room + auto-exposure drift. The classic false positive.
results.push(await run('empty room + exposure drift',
  Array.from({ length: SAMPLES }, (_, i) =>
    frame({ noise: 2.0, exposure: Math.sin(i / 3) * 14 }))));

// --- Scenario C: person breathing/drifting. Expect present most of the time.
results.push(await run('person at desk (micro-movement)',
  Array.from({ length: SAMPLES }, (_, i) =>
    frame({
      noise: 2.0,
      blob: { x: 48 + Math.sin(i / 2.2) * 2.4, y: 34 + Math.cos(i / 3.1) * 1.8, r: 15, shade: -45 },
    }))));

// --- Scenario D: person shifts posture occasionally (still counts as present).
results.push(await run('person mostly still, shifts every ~5 frames',
  Array.from({ length: SAMPLES }, (_, i) =>
    frame({
      noise: 2.0,
      blob: { x: 48 + (Math.floor(i / 5) % 2) * 3, y: 34, r: 15, shade: -45 },
    }))));

// --- Scenario E: lens covered / lights off. Must not read as present.
results.push(await run('lens covered (dark)',
  Array.from({ length: SAMPLES }, () => {
    const px = new Uint8ClampedArray(W * H * 4);
    for (let p = 0; p < W * H; p++) {
      const v = Math.max(0, 3 + gauss() * 1.2);
      px[p * 4] = px[p * 4 + 1] = px[p * 4 + 2] = v; px[p * 4 + 3] = 255;
    }
    return px;
  })));

console.log('scenario                                  present%   avg changed px');
console.log('-'.repeat(72));
for (const r of results) {
  console.log(
    r.label.padEnd(42),
    `${r.presentPct.toFixed(0).padStart(6)}%`,
    `${(r.avgFraction * 100).toFixed(3).padStart(13)}%`,
  );
}

// ------------------------------------------------------------------ verdicts
const by = (l) => results.find((r) => r.label.startsWith(l));
const checks = [
  ['empty room stays absent',        by('empty room (noise').presentPct <= 5],
  ['exposure drift not mistaken',    by('empty room + exposure').presentPct <= 10],
  ['person detected reliably',       by('person at desk').presentPct >= 80],
  ['shifting person detected',       by('person mostly still').presentPct >= 50],
  ['dark frame never present',       by('lens covered').presentPct === 0],
];
console.log();
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);

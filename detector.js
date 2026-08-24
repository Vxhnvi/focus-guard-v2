/**
 * Dependency-free "is a human sitting here?" detector.
 *
 * There is no ML model bundled (Manifest V3 forbids loading remote scripts,
 * so a TensorFlow/MediaPipe download is not an option). Instead this measures
 * *motion*, which turns out to be a decent proxy: a person at a desk always
 * produces micro-movement - breathing, blinking, head drift, hand shifts -
 * while an empty chair produces only sensor noise.
 *
 * Three tricks make that reliable enough to act on:
 *
 *  1. Downscale to 96x72 and apply a 3x3 box blur. Sensor noise is spatially
 *     independent, so averaging 9 neighbours cuts it roughly threefold while
 *     leaving real movement intact.
 *  2. Subtract each frame's mean brightness before differencing. Webcam
 *     auto-exposure and mains flicker shift the whole frame at once; without
 *     this compensation every lighting wobble reads as a person.
 *  3. Require several positive samples inside a short window before declaring
 *     presence, so one noisy frame cannot claim you are at your desk for the
 *     next two minutes.
 *
 * If Chrome exposes the native FaceDetector (behind
 * chrome://flags/#enable-experimental-web-platform-features) it is used as a
 * stronger, unambiguous signal on top of the motion check.
 */

import { SENSITIVITY } from './config.js';

const W = 96;
const H = 72;
const PIXELS = W * H;
const DIFF_FLOOR = 12;         // minimum per-pixel grey delta that counts
const NOISE_K = 3.5;           // how many noise sigmas a real change must clear
const Q25_TO_SIGMA = 3.138;    // 25th percentile of |N(0,s)| is 0.3186*s
const CONFIRM_WINDOW_MS = 4000; // hits must land inside this window
const DARK_MEAN = 8;           // below this the lens is covered / room is black
const FACE_EVERY = 4;          // run the costly face pass every Nth sample
const FACE_W = 240;            // motion works at 96x72, but faces need pixels
const FACE_H = 180;

function makeFaceDetector() {
  try {
    if (typeof self.FaceDetector !== 'function') return null;
    return new self.FaceDetector({ fastMode: true, maxDetectedFaces: 1 });
  } catch {
    return null;
  }
}

export function createPresenceDetector({ sensitivity = 2 } = {}) {
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Separate, larger surface for the optional face pass. A 96x72 thumbnail is
  // far too small for any face detector to find anything in.
  let faceCanvas = null;
  let faceCtx = null;

  let prev = null;
  let prevMean = 0;
  let hits = [];
  let sampleCount = 0;
  let faceDetector = makeFaceDetector();
  let faceBroken = false;
  let tuning = SENSITIVITY[sensitivity] || SENSITIVITY[2];

  const cur = new Float32Array(PIXELS);
  const blurTmp = new Float32Array(PIXELS);
  const grayTmp = new Float32Array(PIXELS);
  const diffTmp = new Float32Array(PIXELS);

  function setSensitivity(level) {
    tuning = SENSITIVITY[level] || SENSITIVITY[2];
  }

  /**
   * Estimate this frame's noise floor from the difference image itself.
   *
   * A person occupies a minority of the frame, so the lower quartile of
   * per-pixel differences is essentially pure sensor noise. For half-normal
   * noise the 25th percentile sits at 0.3186 sigma, so scaling it back up
   * recovers sigma without being dragged around by the moving pixels.
   *
   * This matters because cheap webcams in dim rooms get very noisy, and a
   * fixed threshold would let that noise masquerade as a person - failing
   * open and silently suppressing every alert.
   */
  function noiseSigma(diffs) {
    const step = 7; // stride-sample; exactness is not required for a quartile
    const sample = [];
    for (let p = 0; p < PIXELS; p += step) sample.push(diffs[p]);
    sample.sort((a, b) => a - b);
    const q25 = sample[Math.floor(sample.length * 0.25)] || 0;
    return q25 * Q25_TO_SIGMA;
  }

  function grayscaleAndBlur(imageData, out) {
    const d = imageData.data;
    for (let p = 0, i = 0; p < PIXELS; p++, i += 4) {
      grayTmp[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }
    // Separable 3x3 box blur (horizontal then vertical), edges clamped.
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const xl = x > 0 ? x - 1 : 0;
        const xr = x < W - 1 ? x + 1 : W - 1;
        blurTmp[row + x] = (grayTmp[row + xl] + grayTmp[row + x] + grayTmp[row + xr]) / 3;
      }
    }
    let sum = 0;
    for (let y = 0; y < H; y++) {
      const yt = (y > 0 ? y - 1 : 0) * W;
      const yb = (y < H - 1 ? y + 1 : H - 1) * W;
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const v = (blurTmp[yt + x] + blurTmp[row + x] + blurTmp[yb + x]) / 3;
        out[row + x] = v;
        sum += v;
      }
    }
    return sum / PIXELS;
  }

  /**
   * Accepts either a playing <video> element or a raw VideoFrame, so callers
   * can use MediaStreamTrackProcessor (timer-independent) or a plain interval.
   */
  function sourceReady(source) {
    if (!source) return false;
    if (typeof source.videoWidth === 'number') {
      return source.readyState >= 2 && source.videoWidth > 0;
    }
    const w = source.displayWidth ?? source.codedWidth ?? source.width;
    return typeof w === 'number' && w > 0;
  }

  /**
   * @param {HTMLVideoElement|VideoFrame} source
   * @returns {{present:boolean, fraction:number, faces:number, mode:string,
   *            dark:boolean, warmingUp:boolean}}
   */
  async function analyze(source) {
    if (!sourceReady(source)) {
      return { present: false, fraction: 0, faces: 0, mode: '', dark: false, noise: 0, warmingUp: true };
    }

    ctx.drawImage(source, 0, 0, W, H);
    const frame = ctx.getImageData(0, 0, W, H);
    const mean = grayscaleAndBlur(frame, cur);
    const dark = mean < DARK_MEAN;

    let fraction = 0;
    let sigma = 0;
    if (prev) {
      // Exposure-compensated per-pixel difference.
      for (let p = 0; p < PIXELS; p++) {
        diffTmp[p] = Math.abs((cur[p] - mean) - (prev[p] - prevMean));
      }
      // Raise the bar to clear this frame's own noise floor, so a grainy
      // low-light camera cannot pass sensor noise off as a human.
      sigma = noiseSigma(diffTmp);
      const threshold = Math.max(DIFF_FLOOR, NOISE_K * sigma);
      let changed = 0;
      for (let p = 0; p < PIXELS; p++) if (diffTmp[p] > threshold) changed++;
      fraction = changed / PIXELS;
    }

    // Swap buffers (copy, since `cur` is reused next frame).
    if (!prev) prev = new Float32Array(PIXELS);
    prev.set(cur);
    prevMean = mean;

    // Optional native face pass - a face is proof, not inference.
    let faces = 0;
    sampleCount++;
    if (faceDetector && !faceBroken && sampleCount % FACE_EVERY === 0) {
      try {
        if (!faceCanvas) {
          faceCanvas = new OffscreenCanvas(FACE_W, FACE_H);
          faceCtx = faceCanvas.getContext('2d');
        }
        faceCtx.drawImage(source, 0, 0, FACE_W, FACE_H);
        const found = await faceDetector.detect(faceCanvas);
        faces = found?.length || 0;
      } catch {
        faceBroken = true; // some builds expose the constructor but throw
        faceDetector = null;
      }
    }

    const now = Date.now();
    hits = hits.filter((t) => now - t < CONFIRM_WINDOW_MS);
    const moved = !dark && fraction >= tuning.changedFraction;
    if (moved) hits.push(now);

    const present = faces > 0 || hits.length >= tuning.confirmHits;
    const mode = faces > 0 ? 'face' : present ? 'motion' : '';

    return { present, fraction, faces, mode, dark, noise: sigma, warmingUp: false };
  }

  function reset() {
    prev = null;
    prevMean = 0;
    hits = [];
    sampleCount = 0;
  }

  return {
    analyze,
    reset,
    setSensitivity,
    get hasNativeFaceDetection() {
      return Boolean(faceDetector);
    },
  };
}

/**
 * Focus Guard - offscreen camera worker.
 *
 * Holds the webcam stream (impossible in a service worker) and reports
 * presence timestamps back over a long-lived port. That steady message traffic
 * doubles as a keepalive, so the service worker stays resident for as long as
 * the camera is running.
 *
 * Frames are analysed in-page and discarded immediately. Nothing is stored,
 * encoded, or transmitted anywhere.
 */

import { getConfig } from './config.js';
import { createPresenceDetector } from './detector.js';

const SAMPLE_MS = 400;    // how often we look at a frame
const REPORT_MS = 2000;   // how often we talk to the service worker
const STALL_MS = 10000;   // no samples for this long => declare the camera dead

const video = document.getElementById('cam');

let stream = null;
let detector = null;
let port = null;
let running = false;

let lastSeenAt = 0;       // last moment a human was detected
let lastSampleAt = 0;
let lastReportAt = 0;
let lastStatus = { mode: '', fraction: 0, dark: false };
let frameReader = null;
let intervalId = null;
let watchdogId = null;

// ------------------------------------------------------------------ port I/O

function ensurePort() {
  if (port) return port;
  try {
    port = chrome.runtime.connect({ name: 'fg-presence' });
    port.onDisconnect.addListener(() => {
      port = null; // service worker went to sleep; reconnect on next report
    });
  } catch {
    port = null;
  }
  return port;
}

function report(force = false) {
  const now = Date.now();
  if (!force && now - lastReportAt < REPORT_MS) return;
  lastReportAt = now;
  const p = ensurePort();
  if (!p) return;
  try {
    p.postMessage({
      type: 'presence',
      seenAt: lastSeenAt,
      mode: lastStatus.mode,
      fraction: lastStatus.fraction,
      dark: lastStatus.dark,
    });
  } catch {
    port = null;
  }
}

function reportError(error) {
  const p = ensurePort();
  if (!p) return;
  try {
    p.postMessage({ type: 'cameraError', error });
  } catch {
    port = null;
  }
}

// --------------------------------------------------------------- the sampler

async function sample(source) {
  const result = await detector.analyze(source);
  lastSampleAt = Date.now();

  const wasPresent = lastStatus.mode !== '';
  lastStatus = { mode: result.mode, fraction: result.fraction, dark: result.dark };

  if (result.present) {
    lastSeenAt = lastSampleAt;
    // Tell the worker straight away on a present -> absent -> present flip so
    // an in-flight away timer is cancelled promptly.
    report(!wasPresent);
  } else {
    report(false);
  }
}

/**
 * Preferred loop: MediaStreamTrackProcessor pulls frames straight from the
 * track, so it keeps running even if Chrome throttles timers in this hidden
 * document. Falls back to setInterval where unavailable.
 */
async function runFrameLoop(track) {
  const processor = new MediaStreamTrackProcessor({ track });
  frameReader = processor.readable.getReader();
  while (running) {
    const { value: frame, done } = await frameReader.read();
    if (done) break;
    try {
      if (Date.now() - lastSampleAt >= SAMPLE_MS) await sample(frame);
    } finally {
      frame.close();
    }
  }
}

function runIntervalLoop() {
  intervalId = setInterval(() => {
    if (!running) return;
    sample(video).catch((err) => console.warn('[FocusGuard] sample failed', err));
  }, SAMPLE_MS);
}

// ------------------------------------------------------------ start and stop

async function startCamera(sensitivity) {
  if (running) {
    detector?.setSensitivity(sensitivity);
    return;
  }
  running = true;
  detector = createPresenceDetector({ sensitivity });
  lastSampleAt = Date.now();

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 320 },
        height: { ideal: 240 },
        frameRate: { ideal: 10, max: 15 },
      },
    });
  } catch (err) {
    running = false;
    reportError(describeCameraError(err));
    return;
  }

  video.srcObject = stream;
  try {
    await video.play();
  } catch {
    /* hidden documents sometimes reject play(); frames still decode */
  }

  const [track] = stream.getVideoTracks();
  track?.addEventListener('ended', () => reportError('Camera stream ended'));

  if (typeof MediaStreamTrackProcessor === 'function' && track) {
    runFrameLoop(track).catch((err) => {
      console.warn('[FocusGuard] frame loop failed, falling back', err);
      if (running && !intervalId) runIntervalLoop();
    });
  } else {
    runIntervalLoop();
  }

  // Safety net: if sampling silently stops, say so rather than freezing the
  // last-seen timestamp and pretending the user is still there.
  watchdogId = setInterval(() => {
    if (running && Date.now() - lastSampleAt > STALL_MS) {
      reportError('Camera stalled - falling back to keyboard/mouse only');
    } else {
      report(false); // also keeps the service worker warm
    }
  }, REPORT_MS * 2);

  report(true);
}

function stopCamera() {
  running = false;
  if (intervalId) clearInterval(intervalId);
  if (watchdogId) clearInterval(watchdogId);
  intervalId = watchdogId = null;
  try {
    frameReader?.cancel();
  } catch {
    /* already closed */
  }
  frameReader = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  detector = null;
  lastStatus = { mode: '', fraction: 0, dark: false };
}

function describeCameraError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera permission not granted - open Focus Guard options and click "Grant camera access"';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No usable camera found on this computer';
  }
  if (name === 'NotReadableError') {
    return 'Camera is busy in another app (Zoom, Teams, Meet?)';
  }
  return `Camera error: ${err?.message || name || 'unknown'}`;
}

// ---------------------------------------------------------------- messaging

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  if (msg.type === 'startCamera') {
    startCamera(msg.sensitivity ?? 2).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'stopCamera') {
    stopCamera();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

// The service worker may create this document and only then send startCamera;
// if that message is lost (worker torn down mid-flight) we still self-start.
getConfig().then((cfg) => {
  if (cfg.useCamera) startCamera(cfg.cameraSensitivity);
});

window.addEventListener('unload', stopCamera);

import {
  DEFAULTS,
  SENSITIVITY,
  STARTER_DISTRACTIONS,
  getConfig,
  setConfig,
  randomTopic,
  ntfyUrl,
  normaliseSite,
} from './config.js';
import { createPresenceDetector } from './detector.js';
import { qrToSvg } from './qr.js';

const el = (id) => document.getElementById(id);

const TEXT_FIELDS = ['ntfyTopic', 'ntfyServer'];
const RANGE_FIELDS = [
  'awaySeconds',
  'repeatSeconds',
  'maxRepeats',
  'graceSeconds',
  'breakMinutes',
  'distractGraceSeconds',
  'distractRepeatSeconds',
];
const CHECK_FIELDS = ['useCamera', 'desktopNotify', 'notifyOnReturn'];


let toastTimer = null;

function toast(msg = 'Saved') {
  const t = el('savedToast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1400);
}

function fmtSeconds(s) {
  s = Number(s);
  if (s <= 0) return 'none';
  if (s < 60) return `${s} sec`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? `${m} min ${rest} sec` : `${m} min`;
}

function paintLabels() {
  el('awayVal').textContent = fmtSeconds(el('awaySeconds').value);
  el('repeatVal').textContent = fmtSeconds(el('repeatSeconds').value);
  el('graceVal').textContent = fmtSeconds(el('graceSeconds').value);
  el('distractGraceVal').textContent = fmtSeconds(el('distractGraceSeconds').value);
  el('distractRepeatVal').textContent = fmtSeconds(el('distractRepeatSeconds').value);
  el('breakVal').textContent = `${Number(el('breakMinutes').value)} min`;
  const n = Number(el('maxRepeats').value);
  el('repeatsVal').textContent = n === 0 ? 'never - ring forever' : n === 1 ? '1 alert' : `${n} alerts`;
  el('kvThreshold').textContent =
    `${(SENSITIVITY[el('cameraSensitivity').value]?.changedFraction * 100 || 0).toFixed(2)}%`;
  paintTopicLink();
}

function paintTopicLink() {
  const topic = el('ntfyTopic').value.trim();
  const server = el('ntfyServer').value.trim() || DEFAULTS.ntfyServer;
  // One URL feeds both the link and the code beside it, so there is no way for
  // the thing you can click and the thing you can scan to disagree.
  const url = topic ? ntfyUrl(server, topic) : '';
  const link = el('topicLink');
  if (url) link.href = url;
  link.hidden = !url;
  paintQr(url);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const QR_TARGET_PX = 164;
// qr.js's own default, repeated here because the sizing maths below needs to
// know it rather than guess.
const QR_QUIET = 6;

/**
 * Draw the topic URL as a scannable QR code.
 *
 * Rendered at module size 1 and then scaled by whole pixels: a code displayed
 * at a fractional module size gets rows one pixel wider than their neighbours,
 * which is the sort of thing that scans on one phone and not another. Asking
 * for a round 164px and rounding down keeps every module square and identical,
 * at the cost of a few pixels of size.
 *
 * Built with createElementNS rather than an innerHTML string, so the only thing
 * that ever reaches the DOM is a path of numbers.
 */
function paintQr(url) {
  const box = el('qrBox');
  const none = el('qrNone');
  box.querySelector('svg')?.remove();

  const fail = (msg) => {
    none.textContent = msg;
    none.hidden = false;
  };

  if (!url) return fail('No topic yet');

  let art;
  try {
    art = qrToSvg(url, { moduleSize: 1, quiet: QR_QUIET });
  } catch (err) {
    // Only reachable by self-hosting at a very long address; a topic on its own
    // cannot come close to overflowing the encoder.
    console.warn('[FocusGuard] QR encode failed', err);
    return fail('That server address is too long to fit in a code - subscribe by typing the topic instead.');
  }
  none.hidden = true;

  const modules = art.size + QR_QUIET * 2; // moduleSize 1, so this is also art.width
  const scale = Math.max(2, Math.floor(QR_TARGET_PX / modules));
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', art.viewBox);
  svg.setAttribute('width', String(modules * scale));
  svg.setAttribute('height', String(modules * scale));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `QR code linking to ${url}`);

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(modules));
  bg.setAttribute('height', String(modules));
  bg.setAttribute('fill', '#fff');
  svg.append(bg);

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', art.path);
  path.setAttribute('fill', '#000');
  svg.append(path);

  box.append(svg);
}

async function load() {
  const cfg = await getConfig();
  for (const id of TEXT_FIELDS) el(id).value = cfg[id] ?? '';
  for (const id of RANGE_FIELDS) el(id).value = cfg[id];
  for (const id of CHECK_FIELDS) el(id).checked = Boolean(cfg[id]);
  el('cameraSensitivity').value = String(cfg.cameraSensitivity);
  el('distractMode').value = cfg.distractMode;
  paintSites(cfg.distractSites);
  paintLabels();
  refreshPermNote();
}

async function save(patch) {
  try {
    await setConfig(patch);
    toast();
  } catch (err) {
    // chrome.storage.sync caps each item at 8KB, which a very long site list
    // could exceed. Say so rather than failing silently.
    toast(/quota/i.test(String(err?.message)) ? 'Too much to sync - shorten the list' : 'Could not save');
    console.warn('[FocusGuard] save failed', err);
  }
}

// ------------------------------------------------------------------- binding

for (const id of TEXT_FIELDS) {
  el(id).addEventListener('change', () => {
    const value = el(id).value.trim();
    el(id).value = value;
    save({ [id]: value || DEFAULTS[id] });
    if (id === 'ntfyServer') el(id).value = value || DEFAULTS.ntfyServer;
    paintTopicLink();
  });
  el(id).addEventListener('input', paintTopicLink);
}

for (const id of RANGE_FIELDS) {
  el(id).addEventListener('input', paintLabels);
  el(id).addEventListener('change', () => save({ [id]: Number(el(id).value) }));
}

for (const id of CHECK_FIELDS) {
  el(id).addEventListener('change', async () => {
    await save({ [id]: el(id).checked });
    if (id === 'useCamera') chrome.runtime.sendMessage({ type: 'setCamera' }, () => void chrome.runtime.lastError);
  });
}

// ------------------------------------------------------------- distractions

function paintSites(sites) {
  el('distractSites').value = sites.join('\n');
  const n = sites.length;
  el('siteCount').textContent = n === 1 ? '1 site listed' : `${n} sites listed`;
}

/**
 * The textarea is free text, so normalise on the way out rather than nagging
 * per keystroke: keep the entries that resolve to a hostname, report the ones
 * that don't, and rewrite the box with the cleaned list so what is on screen
 * is exactly what is stored.
 */
function readSites() {
  const lines = el('distractSites').value.split('\n');
  const sites = [];
  const seen = new Set();
  const rejected = [];

  for (const line of lines) {
    const raw = line.trim();
    if (!raw || raw.startsWith('#')) continue;
    const host = normaliseSite(raw);
    if (!host) {
      rejected.push(raw);
      continue;
    }
    if (seen.has(host)) continue;
    seen.add(host);
    sites.push(host);
  }

  sites.sort();
  return { sites, rejected };
}

async function commitSites(sites, rejected = []) {
  paintSites(sites);
  el('siteBad').hidden = rejected.length === 0;
  if (rejected.length) {
    el('siteBad').textContent =
      `Ignored, not a hostname: ${rejected.slice(0, 4).join(', ')}` +
      (rejected.length > 4 ? ` and ${rejected.length - 4} more` : '');
  }
  // An empty list is a legitimate choice: it silences the feature without
  // having to switch the mode to "off".
  await save({ distractSites: sites });
}

el('distractMode').addEventListener('change', async () => {
  await save({ distractMode: el('distractMode').value });
});

el('distractSites').addEventListener('change', async () => {
  const { sites, rejected } = readSites();
  await commitSites(sites, rejected);
});

el('resetSites').addEventListener('click', async () => {
  await commitSites([...STARTER_DISTRACTIONS].sort());
  toast('Starter list restored');
});

el('openStats').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('stats.html') });
});

el('cameraSensitivity').addEventListener('change', async () => {
  const level = Number(el('cameraSensitivity').value);
  await save({ cameraSensitivity: level });
  detector?.setSensitivity(level);
  paintLabels();
  chrome.runtime.sendMessage({ type: 'setCamera' }, () => void chrome.runtime.lastError);
});

el('genTopic').addEventListener('click', async () => {
  // A topic already exists on any normal install, so this button is for
  // rotating one you think has leaked - and rotating it silently would leave
  // the phone subscribed to the old topic, still looking perfectly healthy
  // while receiving nothing. Make that consequence say itself out loud.
  if (
    el('ntfyTopic').value.trim() &&
    !confirm(
      'Replace your topic with a new random one?\n\n' +
        'Your phone is subscribed to the current topic, so alerts will stop ' +
        'reaching it until you subscribe to the new one.',
    )
  ) {
    return;
  }
  el('ntfyTopic').value = randomTopic();
  await save({ ntfyTopic: el('ntfyTopic').value });
  paintTopicLink();
});

el('copyTopic').addEventListener('click', async () => {
  const topic = el('ntfyTopic').value.trim();
  if (!topic) return;
  try {
    await navigator.clipboard.writeText(topic);
    toast('Topic copied');
  } catch {
    el('ntfyTopic').select();
    toast('Press Ctrl+C to copy');
  }
});

// ---------------------------------------------------------------- test alert

/**
 * A custom ntfy server is not in host_permissions, so ask for it here where we
 * still have a user gesture to justify the prompt.
 *
 * https only. The topic name travels in the URL path and acts as a shared
 * secret, so sending it over plain http would leak it to anything on the
 * network - and it lets the extension declare a narrower optional permission.
 */
async function ensureHostPermission(server) {
  try {
    const url = new URL(server);
    if (url.protocol !== 'https:') return { ok: false, reason: 'not-https' };
    if (url.origin === 'https://ntfy.sh') return { ok: true };
    const pattern = `${url.origin}/*`;
    if (await chrome.permissions.contains({ origins: [pattern] })) return { ok: true };
    const granted = await chrome.permissions.request({ origins: [pattern] });
    return { ok: granted, reason: granted ? '' : 'denied' };
  } catch {
    return { ok: false, reason: 'bad-url' };
  }
}

el('testAlert').addEventListener('click', async () => {
  el('testOk').hidden = true;
  el('testBad').hidden = true;

  const topic = el('ntfyTopic').value.trim();
  if (!topic) {
    el('testBad').hidden = false;
    el('testBad').textContent = 'Pick a topic first - hit Generate.';
    return;
  }

  const server = el('ntfyServer').value.trim() || DEFAULTS.ntfyServer;
  await setConfig({ ntfyTopic: topic, ntfyServer: server });

  const perm = await ensureHostPermission(server);
  if (!perm.ok) {
    el('testBad').hidden = false;
    el('testBad').textContent =
      perm.reason === 'not-https'
        ? 'Use an https:// address. Your topic name travels in the URL and would be readable over plain http.'
        : perm.reason === 'bad-url'
          ? `"${server}" is not a valid server address.`
          : `Focus Guard needs permission to reach ${server}.`;
    return;
  }

  el('testAlert').disabled = true;
  el('testAlert').textContent = 'Sending...';
  chrome.runtime.sendMessage({ type: 'testAlert' }, (res) => {
    void chrome.runtime.lastError;
    el('testAlert').disabled = false;
    el('testAlert').textContent = 'Send test alert';
    if (res?.ok) {
      el('testOk').hidden = false;
      el('testOk').textContent = 'Sent. It should be on your phone within a second or two.';
    } else {
      el('testBad').hidden = false;
      el('testBad').textContent = res?.error || 'Could not reach the ntfy server.';
    }
  });
});

// --------------------------------------------------------------- camera test

let detector = null;
let testStream = null;
let testTimer = null;

async function refreshPermNote() {
  try {
    const status = await navigator.permissions.query({ name: 'camera' });
    el('permNote').hidden = status.state === 'granted';
    el('grantCam').disabled = status.state === 'granted';
    if (status.state === 'granted') el('grantCam').textContent = 'Camera access granted';
    status.onchange = () => refreshPermNote();
  } catch {
    el('permNote').hidden = false;
  }
}

el('grantCam').addEventListener('click', async () => {
  el('camBad').hidden = true;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    s.getTracks().forEach((t) => t.stop());
    toast('Camera access granted');
  } catch (err) {
    el('camBad').hidden = false;
    el('camBad').textContent = `Permission denied: ${err?.message || err}`;
  }
  refreshPermNote();
});

async function startTest() {
  el('camBad').hidden = true;
  try {
    testStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 10 } },
    });
  } catch (err) {
    el('camBad').hidden = false;
    el('camBad').textContent = `Could not open the camera: ${err?.message || err}`;
    return;
  }

  const video = el('preview');
  video.srcObject = testStream;
  await video.play().catch(() => {});

  detector = createPresenceDetector({ sensitivity: Number(el('cameraSensitivity').value) });
  el('kvFace').textContent = detector.hasNativeFaceDetection ? 'available' : 'unavailable (fine)';
  el('previewWrap').hidden = false;
  el('toggleTest').textContent = 'Stop camera test';

  testTimer = setInterval(async () => {
    const r = await detector.analyze(video);
    const pct = r.fraction * 100;
    el('kvFraction').textContent = `${pct.toFixed(2)}%`;
    const trigger = SENSITIVITY[el('cameraSensitivity').value].changedFraction * 100;
    el('meterFill').style.width = `${Math.min(100, (pct / (trigger * 3)) * 100)}%`;
    el('meterFill').style.background = r.present ? 'var(--ok)' : 'var(--brand)';
    el('kvNoise').textContent =
      `${r.noise.toFixed(1)} ${r.noise > 9 ? '(grainy - try more light)' : '(fine)'}`;

    if (r.warmingUp) el('testVerdict').textContent = 'Waiting for frames...';
    else if (r.dark) el('testVerdict').textContent = 'Too dark - is the lens covered?';
    else if (r.faces > 0) el('testVerdict').textContent = 'Face detected - definitely there';
    else if (r.present) el('testVerdict').textContent = 'Movement detected - counted as present';
    else el('testVerdict').textContent = 'Nothing moving - counted as away';
  }, 300);
}

function stopTest() {
  clearInterval(testTimer);
  testTimer = null;
  testStream?.getTracks().forEach((t) => t.stop());
  testStream = null;
  el('preview').srcObject = null;
  el('previewWrap').hidden = true;
  el('toggleTest').textContent = 'Start camera test';
  detector = null;
}

el('toggleTest').addEventListener('click', () => (testStream ? stopTest() : startTest()));
window.addEventListener('unload', stopTest);

// ------------------------------------------------------------------- reloading

/**
 * chrome.runtime.reload() re-reads an unpacked extension from disk, which is
 * exactly what the arrow on chrome://extensions does. Saves a trip there after
 * editing the files.
 *
 * The catch is that it tears down the service worker, and chrome.storage.session
 * goes with it - so a study session in progress would be silently lost. Ask
 * first in that case rather than eating someone's afternoon.
 */
let reloadArmed = false;

function sessionActive() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'getState' }, (res) => {
      void chrome.runtime.lastError; // worker asleep is not an error here
      resolve(Boolean(res?.session?.active));
    });
  });
}

el('reloadExt').addEventListener('click', async () => {
  if (!reloadArmed && (await sessionActive())) {
    reloadArmed = true;
    el('reloadWarn').hidden = false;
    el('reloadWarn').textContent =
      'A study session is running. Reloading ends it and resets the timers - ' +
      'time already recorded is safe in your stats. Click again to reload anyway.';
    el('reloadExt').textContent = 'Reload anyway';
    return;
  }
  stopTest(); // don't leave the camera held open across the reload
  chrome.runtime.reload();
});

el('verNum').textContent = chrome.runtime.getManifest().version;

/**
 * The Reload button only makes sense for an unpacked extension being edited on
 * disk. A store-installed copy updates itself, and reloading it would just
 * restart the worker for no reason - so hide the whole card there.
 *
 * update_url is injected into the manifest by the Web Store and is absent when
 * loaded unpacked, which is the standard way to tell the two apart.
 */
if ('update_url' in chrome.runtime.getManifest()) {
  el('devCard').hidden = true;
  el('devHeading').hidden = true;
}

load();

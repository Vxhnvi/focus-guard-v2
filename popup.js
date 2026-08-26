import { fmtDuration, setConfig } from './config.js';

const el = (id) => document.getElementById(id);
let pollTimer = null;
let busy = false;

function ask(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      // Swallow "receiving end does not exist" while the worker spins up.
      void chrome.runtime.lastError;
      resolve(res || null);
    });
  });
}

/** Countdown form: 9:05 rather than "9m 5s", which is hard to read ticking. */
function clock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function render(state) {
  if (!state) return;
  const { session, cfg, awayFor, away, onBreak, breakLeft, distractedFor } = state;
  const now = Date.now();

  el('useCamera').checked = cfg.useCamera;
  el('setupNote').hidden = Boolean(cfg.ntfyTopic);
  el('alertInfo').textContent = `Rings after ${fmtDuration(cfg.awaySeconds * 1000)} away`;

  const problem = session.cameraError || session.lastError;
  el('errNote').hidden = !(session.active && problem);
  el('errNote').textContent = problem || '';

  // --- not in a session ---------------------------------------------------
  if (!session.active) {
    el('dot').className = 'dot';
    el('headline').textContent = 'Not studying';
    el('sub').textContent = 'Press start when you sit down.';
    el('watching').textContent = 'idle';
    el('elapsed').textContent = '--';
    el('focused').textContent = session.focusMs ? fmtDuration(session.focusMs) : '--';
    el('awayCount').textContent = String(session.awayCount || 0);
    el('toggle').textContent = 'Start study session';
    el('toggle').className = 'primary';
    el('camHint').textContent = "Adds presence detection so reading doesn't count as away.";
    el('breakCard').hidden = true;
    el('breakLive').hidden = true;
    el('distractNote').hidden = true;
    return;
  }

  // --- on a break --------------------------------------------------------
  el('breakLive').hidden = !onBreak;
  el('breakCard').hidden = onBreak;

  if (onBreak) {
    el('breakLeft').textContent = clock(breakLeft);
    el('breakSub').textContent =
      breakLeft > 0
        ? 'Alerts paused. Your phone rings when this hits zero.'
        : 'Break is up.';
    el('dot').className = 'dot brk';
    el('headline').textContent = 'On a break';
    el('sub').textContent = `Back in ${clock(breakLeft)} - or press Back early.`;
    el('watching').textContent = 'break';
    el('elapsed').textContent = fmtDuration(now - session.startedAt);
    el('focused').textContent = fmtDuration(session.focusMs);
    el('awayCount').textContent = String(session.awayCount);
    el('toggle').textContent = 'End session';
    el('toggle').className = 'primary danger';
    el('distractNote').hidden = true;
    return;
  }

  // --- distraction -------------------------------------------------------
  const distracting = Boolean(session.distractHost) && cfg.distractMode !== 'off';
  el('distractNote').hidden = !distracting;
  if (distracting) {
    const mode = cfg.distractMode === 'track' ? 'Logging it' : 'This is not studying';
    el('distractNote').textContent =
      `${mode}: ${session.distractHost}, ${fmtDuration(distractedFor)} so far.`;
  }

  // --- presence ----------------------------------------------------------
  const graceLeft = session.startedAt + cfg.graceSeconds * 1000 - now;

  if (away) {
    el('dot').className = 'dot away';
    el('headline').textContent = 'Away from the desk';
    const rings = cfg.maxRepeats === 0
      ? 'ringing until you return'
      : `alert ${session.alertsSent} of ${cfg.maxRepeats} sent`;
    el('sub').textContent = `Gone ${fmtDuration(awayFor)} - ${rings}.`;
  } else if (graceLeft > 0) {
    el('dot').className = 'dot grace';
    el('headline').textContent = 'Settling in';
    el('sub').textContent = `Watching properly in ${Math.ceil(graceLeft / 1000)}s.`;
  } else {
    el('dot').className = 'dot on';
    el('headline').textContent = 'At your desk';
    const left = Math.max(0, cfg.awaySeconds * 1000 - awayFor);
    el('sub').textContent =
      awayFor < 20000
        ? 'Presence confirmed just now.'
        : `Quiet for ${fmtDuration(awayFor)} - phone rings in ${fmtDuration(left)}.`;
  }

  const signals = ['keyboard/mouse'];
  if (cfg.useCamera) {
    if (session.cameraReady) signals.push(session.cameraMode === 'face' ? 'face' : 'camera');
    else signals.push('camera starting');
  }
  if (cfg.distractMode === 'block') signals.push('blocking');
  else if (cfg.distractMode === 'notify') signals.push('tabs');
  el('watching').textContent = `watching: ${signals.join(' + ')}`;

  el('elapsed').textContent = fmtDuration(now - session.startedAt);
  el('focused').textContent = fmtDuration(session.focusMs);
  el('awayCount').textContent = String(session.awayCount);
  el('toggle').textContent = 'End session';
  el('toggle').className = 'primary danger';
  el('camHint').textContent = session.cameraReady
    ? 'Running locally. Frames never leave this computer.'
    : "Adds presence detection so reading doesn't count as away.";
}

async function refresh() {
  if (busy) return;
  render(await ask({ type: 'getState' }));
}

/** Run an action without letting the poll paint a half-updated state. */
async function act(message) {
  busy = true;
  await ask(message);
  busy = false;
  await refresh();
}

el('toggle').addEventListener('click', async () => {
  const state = await ask({ type: 'getState' });
  await act({ type: state?.session?.active ? 'stop' : 'start' });
});

el('breakPills').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-min]');
  if (!btn) return;
  act({ type: 'startBreak', minutes: Number(btn.dataset.min) });
});

el('breakPlus').addEventListener('click', () => act({ type: 'extendBreak', minutes: 5 }));
el('breakEnd').addEventListener('click', () => act({ type: 'endBreak' }));

el('useCamera').addEventListener('change', async (e) => {
  // The camera is off on a fresh install, so the first tick is usually also the
  // first time permission is needed - and Chrome will only prompt for it from a
  // page you can see, which a popup is not. Send them to Settings instead of
  // silently leaving the signal stuck on "camera starting" forever.
  if (e.target.checked && !(await cameraGranted())) {
    e.target.checked = false;
    el('errNote').hidden = false;
    el('errNote').textContent =
      'Chrome needs to ask for camera access on a full page. Opening Settings...';
    setTimeout(() => chrome.runtime.openOptionsPage(), 900);
    return;
  }
  await setConfig({ useCamera: e.target.checked });
  await ask({ type: 'setCamera' });
  await refresh();
});

async function cameraGranted() {
  try {
    const status = await navigator.permissions.query({ name: 'camera' });
    return status.state === 'granted';
  } catch {
    // Older Chrome without the camera permission descriptor: don't block, just
    // let the normal path try and report failure the usual way.
    return true;
  }
}

for (const id of ['openOptions', 'openOptions2']) {
  el(id).addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

el('openStats').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('stats.html') });
});

refresh();
pollTimer = setInterval(refresh, 1000);
window.addEventListener('unload', () => clearInterval(pollTimer));

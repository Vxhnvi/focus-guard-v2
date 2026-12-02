/**
 * Focus Guard - service worker.
 *
 * Owns the study-session state machine and decides when to ring the phone.
 *
 * Because an MV3 service worker can be torn down at any moment, *all* timing
 * lives in timestamps inside chrome.storage.session rather than in memory or
 * in setInterval handles. Every entry point just calls tick(), which
 * recomputes the truth from those timestamps. That makes the logic idempotent
 * and immune to the worker dying halfway through a session.
 *
 * Three things it watches:
 *   1. Absence  - no keyboard/mouse input and no movement on camera.
 *   2. Breaks   - a deliberate, timed absence that must not overrun.
 *   3. Distraction - a listed time-sink site in the focused tab.
 */

import {
  DEFAULTS,
  IDLE_DETECTION_SECONDS,
  getConfig,
  fmtDuration,
  ntfyUrl,
  asciiHeader,
  hostOf,
  isDistracting,
  randomTopic,
} from './config.js';

import { addToDay } from './history.js';

const TICK_ALARM = 'fg-tick';
const DEADLINE_ALARM = 'fg-deadline';
const OFFSCREEN_URL = 'offscreen.html';

/** How often session totals get folded into the daily history. */
const FLUSH_EVERY_MS = 20_000;
/** How recently we need evidence of presence to call someone "at the desk". */
const AT_DESK_MS = 30_000;

const BLANK_FLUSHED = {
  focusMs: 0, breakMs: 0, distractMs: 0,
  awayCount: 0, alerts: 0, blocks: 0, breaks: 0,
  sites: {},
};

const BLANK_SESSION = {
  active: false,
  startedAt: 0,
  lastInputAt: 0,
  lastCameraAt: 0,
  cameraReady: false,
  cameraError: '',
  cameraMode: '',      // 'motion' | 'face' | ''
  locked: false,
  awaySince: 0,        // 0 = currently present
  awayCount: 0,
  alertsSent: 0,       // alerts for the *current* absence, reset on return
  alertsTotal: 0,      // every alert this session, for the history
  lastAlertAt: 0,
  lastTickAt: 0,
  focusMs: 0,
  lastError: '',
  lastAlertOk: 0,

  // --- breaks ---
  breakUntil: 0,       // 0 = not on a break
  breakStartedAt: 0,
  breakMs: 0,
  breaksTaken: 0,

  // --- distraction ---
  distractHost: '',    // host currently being flagged, '' = clean
  distractSince: 0,    // when that host became the focused tab
  distractMs: 0,
  distractSites: {},   // hostname -> ms this session
  distractAlertAt: 0,
  blocks: 0,
  allowUntil: {},      // hostname -> timestamp of a temporary reprieve

  // --- history watermarks ---
  flushed: BLANK_FLUSHED,
  lastFlushAt: 0,
};

// ---------------------------------------------------------------- state I/O

async function loadSession() {
  const { session } = await chrome.storage.session.get({ session: BLANK_SESSION });
  return { ...BLANK_SESSION, ...session };
}

async function saveSession(session) {
  await chrome.storage.session.set({ session });
}

// ------------------------------------------------------------ offscreen doc

let creatingOffscreen = null;

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return true;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return true;
  }
  try {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification:
        'Reads the webcam locally to check whether you are still sitting at the desk. Frames never leave the device.',
    });
    await creatingOffscreen;
    return true;
  } catch (err) {
    // Most likely cause: another createDocument won the race.
    if (await hasOffscreen()) return true;
    console.warn('[FocusGuard] offscreen create failed', err);
    return false;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreen() {
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch (err) {
    console.warn('[FocusGuard] offscreen close failed', err);
  }
}

async function startCamera(cfg) {
  const ok = await ensureOffscreen();
  if (!ok) return;
  try {
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'startCamera',
      sensitivity: cfg.cameraSensitivity,
    });
  } catch (err) {
    // Offscreen doc may still be booting; it pulls config itself on load.
    console.debug('[FocusGuard] startCamera message deferred', err?.message);
  }
}

// --------------------------------------------------------------- the alarms

async function armAlarms(session, cfg) {
  // Coarse safety net so we still act if the worker was asleep.
  await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.5 });

  // Precise one-shot for whichever deadline comes next.
  const now = Date.now();
  if (session.breakUntil > now) {
    // A break must end punctually, so this alarm is the important one.
    await chrome.alarms.create(DEADLINE_ALARM, { when: session.breakUntil });
    return;
  }

  const deadline = presenceTimestamp(session, cfg) + cfg.awaySeconds * 1000;
  if (deadline - now > 31_000) {
    await chrome.alarms.create(DEADLINE_ALARM, { when: deadline });
  }
}

async function clearAlarms() {
  await chrome.alarms.clear(TICK_ALARM);
  await chrome.alarms.clear(DEADLINE_ALARM);
}

// ------------------------------------------------------------- the decision

/** The most recent moment we had positive evidence the user was there. */
function presenceTimestamp(session, cfg) {
  const cameraCounts = cfg.useCamera && session.cameraReady && !session.locked;
  return Math.max(session.lastInputAt, cameraCounts ? session.lastCameraAt : 0);
}

function atDesk(session, cfg, now) {
  return now - presenceTimestamp(session, cfg) < AT_DESK_MS;
}

/**
 * Serialise ticks.
 *
 * tick() is reachable from many directions at once - the periodic alarm, the
 * idle-state event, camera heartbeats every couple of seconds, tab switches,
 * and the popup polling. Each one does a read-modify-write on
 * chrome.storage.session with awaits in the middle, so two overlapping runs
 * could both decide an alert is due and ring the phone twice. Only one service
 * worker instance exists at a time, so chaining them through a single promise
 * fully removes the overlap.
 */
let tickQueue = Promise.resolve();

function tick(reason = 'tick') {
  const next = tickQueue.then(() => runTick(reason)).catch(async (err) => {
    console.warn('[FocusGuard] tick failed', err);
    return loadSession();
  });
  tickQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function runTick(reason = 'tick') {
  const session = await loadSession();
  if (!session.active) return session;

  const cfg = await getConfig();
  const now = Date.now();

  // Refresh the input signal. 'active' means the OS saw input within the
  // detection interval; 'locked' means the screen is locked, so the camera
  // is meaningless and the user is definitively away from the desk.
  try {
    const state = await chrome.idle.queryState(IDLE_DETECTION_SECONDS);
    session.locked = state === 'locked';
    if (state === 'active') {
      session.lastInputAt = now;
    } else {
      // Chrome only tells us "no input for N seconds", so an earlier poll may
      // have recorded a timestamp up to N seconds too late. Walk it back.
      session.lastInputAt = Math.min(
        session.lastInputAt,
        now - IDLE_DETECTION_SECONDS * 1000,
      );
    }
  } catch (err) {
    console.warn('[FocusGuard] idle query failed', err);
  }

  // ---------------------------------------------------------------- breaks
  //
  // A break is a sanctioned absence: no away alerts, no distraction alerts,
  // no focus time. Break length is measured from the stored timestamps rather
  // than accumulated per tick, so it stays exact even if the worker sleeps
  // through the whole thing.
  //
  // This runs *before* dt is measured, and both paths reset lastTickAt. If they
  // didn't, the gap the break occupied would be handed to focusMs on the tick
  // that ends it - crediting you with focus time for being on a break.

  if (session.breakUntil > 0) {
    if (now < session.breakUntil) {
      session.lastTickAt = now;
      await flushHistory(session, now);
      await saveSession(session);
      await updateBadge(session, false, true);
      if (reason !== 'heartbeat') await armAlarms(session, cfg);
      return session;
    }

    // The break has run out.
    const endedAt = session.breakUntil;
    session.breakMs += Math.max(0, endedAt - session.breakStartedAt);
    session.breakUntil = 0;
    session.breakStartedAt = 0;
    session.lastTickAt = now;

    const back = atDesk(session, cfg, now);
    if (back) {
      // He is sitting right here, so a desktop nudge is plenty.
      await push(cfg, {
        title: 'Focus Guard: break over',
        body: 'Break time is up. Back to it.',
        priority: 'default',
        tags: 'alarm_clock',
        forceDesktop: true,
        skipPhone: true,
      });
    } else {
      // Overstaying. Ring the phone, then hand over to the normal away
      // machinery so it keeps nagging at the usual interval instead of
      // falling silent or double-ringing immediately.
      session.awaySince = endedAt;
      session.awayCount += 1;
      session.alertsSent = 1;
      session.alertsTotal += 1;
      session.lastAlertAt = now;
      const { delivered, error } = await push(cfg, {
        title: 'Focus Guard: break is over',
        body:
          `Your break ended ${fmtDuration(now - endedAt)} ago and you are not back.\n` +
          `Focus time this session: ${fmtDuration(session.focusMs)}.\n` +
          `Come back to the screen and study.`,
        priority: 'urgent',
        tags: 'rotating_light,alarm_clock',
        forceDesktop: true,
      });
      session.lastError = error;
      if (delivered) session.lastAlertOk = Date.now();
    }
  }

  // ------------------------------------------------------------- absence

  const dt = Math.min(Math.max(now - (session.lastTickAt || now), 0), 60_000);
  session.lastTickAt = now;

  const awayMs = cfg.awaySeconds * 1000;
  const lastPresentAt = presenceTimestamp(session, cfg);
  const awayFor = now - lastPresentAt;
  const inGrace = now - session.startedAt < cfg.graceSeconds * 1000;
  const away = !inGrace && awayFor >= awayMs;

  // Accumulate focused time. Cap dt so a dead worker doesn't gift you an hour.
  if (!away) session.focusMs += dt;

  if (away) {
    if (!session.awaySince) {
      // Fall back to a synthetic timestamp: awaySince must never be 0, or the
      // truthiness check above would re-fire the transition on every tick.
      session.awaySince = lastPresentAt || now - awayMs;
      session.awayCount += 1;
      session.alertsSent = 0;
      session.lastAlertAt = 0;
    }
    const repeatMs = Math.max(cfg.repeatSeconds, 30) * 1000;
    const dueForAlert =
      !session.lastAlertAt || now - session.lastAlertAt >= repeatMs;
    const underCap = cfg.maxRepeats === 0 || session.alertsSent < cfg.maxRepeats;

    if (dueForAlert && underCap) {
      session.alertsSent += 1;
      session.alertsTotal += 1;
      session.lastAlertAt = now;
      // Persist the counters *before* the slow network call, so a worker
      // teardown mid-fetch can't cause a duplicate alert on the next tick.
      await saveSession(session);
      const { delivered, error } = await sendAlert(cfg, session, awayFor);
      session.lastError = error;
      if (delivered) session.lastAlertOk = Date.now();
    }
  } else if (session.awaySince) {
    const wasAwayFor = now - session.awaySince;
    session.awaySince = 0;
    session.alertsSent = 0;
    session.lastAlertAt = 0;
    if (cfg.notifyOnReturn && wasAwayFor >= awayMs) {
      const { error } = await push(cfg, {
        title: 'Focus Guard: back at the desk',
        body: `Welcome back after ${fmtDuration(wasAwayFor)}. Focus time so far: ${fmtDuration(session.focusMs)}.`,
        priority: 'low',
        tags: 'white_check_mark',
        silentDesktop: true,
      });
      session.lastError = error;
    }
  }

  // ---------------------------------------------------------- distraction

  await handleDistraction(session, cfg, now, dt, inGrace);

  await flushHistory(session, now);
  await saveSession(session);
  await updateBadge(session, away, false);
  if (reason !== 'heartbeat') await armAlarms(session, cfg);
  return session;
}

// ---------------------------------------------------------------- distraction

/**
 * The focused tab, or null if Chrome itself isn't the focused application.
 *
 * That last part matters: a YouTube tab sitting in the background while you
 * type in Word is not a distraction, so presence of the tab isn't enough - it
 * has to be the thing you are actually looking at.
 */
async function focusedTab() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false });
    if (!win || win.focused === false) return null;
    const tabs = await chrome.tabs.query({ active: true, windowId: win.id });
    const tab = tabs?.[0];
    if (!tab) return null;
    const url = tab.url || tab.pendingUrl || '';
    return { id: tab.id, url, host: hostOf(url) };
  } catch (err) {
    // Missing `tabs` permission, or the window vanished mid-query.
    console.debug('[FocusGuard] focusedTab failed', err?.message);
    return null;
  }
}

function isAllowed(session, host, now) {
  const until = session.allowUntil?.[host];
  return Boolean(until && until > now);
}

/** Drop expired reprieves so the map can't grow without bound. */
function pruneAllowances(session, now) {
  for (const [host, until] of Object.entries(session.allowUntil || {})) {
    if (!until || until <= now) delete session.allowUntil[host];
  }
}

async function handleDistraction(session, cfg, now, dt, inGrace) {
  if (cfg.distractMode === 'off') {
    session.distractHost = '';
    session.distractSince = 0;
    return;
  }

  pruneAllowances(session, now);

  const tab = await focusedTab();
  const host = tab?.host || '';
  const flagged =
    Boolean(host) &&
    isDistracting(host, cfg.distractSites) &&
    !isAllowed(session, host, now);

  if (!flagged) {
    session.distractHost = '';
    session.distractSince = 0;
    return;
  }

  if (session.distractHost !== host) {
    session.distractHost = host;
    session.distractSince = now;
  } else {
    // Only charge time once we know it's the same site as last tick.
    session.distractMs += dt;
    session.distractSites[host] = (session.distractSites[host] || 0) + dt;
  }

  // Tracking happens in every mode. Blocking also ignores the settling-in
  // window, because a block isn't an interruption - it's just the site being
  // unavailable, and the navigation listener blocks during grace anyway.
  if (cfg.distractMode === 'track') return;

  if (cfg.distractMode === 'block') {
    if (await blockTab(tab.id, host, tab.url)) {
      session.blocks += 1;
      session.distractHost = '';
      session.distractSince = 0;
      await maybeNotifyDistraction(session, cfg, now, host, 0, true);
    }
    return;
  }

  // Notify mode: a quick lookup shouldn't earn a phone alert.
  if (inGrace) return;
  const onFor = now - session.distractSince;
  if (onFor < cfg.distractGraceSeconds * 1000) return;
  await maybeNotifyDistraction(session, cfg, now, host, onFor, false);
}

/** Rate-limited "you're on a time sink" alert. Phone *and* desktop. */
async function maybeNotifyDistraction(session, cfg, now, host, onFor, blocked) {
  const repeatMs = Math.max(cfg.distractRepeatSeconds, 30) * 1000;
  if (session.distractAlertAt && now - session.distractAlertAt < repeatMs) return;
  session.distractAlertAt = now;
  session.alertsTotal += 1;

  const body = blocked
    ? `${host} is blocked while you are studying.\n` +
      `Focus time this session: ${fmtDuration(session.focusMs)}.`
    : `You have been on ${host} for ${fmtDuration(onFor)}.\n` +
      `Focus time this session: ${fmtDuration(session.focusMs)}.\n` +
      `Close the tab and get back to studying.`;

  const { delivered, error } = await push(cfg, {
    title: blocked ? `Focus Guard: blocked ${host}` : 'Focus Guard: that is not studying',
    body,
    priority: 'high',
    tags: blocked ? 'no_entry,books' : 'eyes,books',
    forceDesktop: true,
  });
  session.lastError = error;
  if (delivered) session.lastAlertOk = Date.now();
}

/**
 * Send a tab to the local "blocked" page.
 *
 * Deliberately a redirect rather than a declarativeNetRequest rule: it needs no
 * extra permission beyond `tabs`, and it lets us show a page that explains what
 * happened and offers a way out, instead of Chrome's bare error.
 */
async function blockTab(tabId, host, originalUrl) {
  if (!tabId) return false;
  try {
    const target =
      `${chrome.runtime.getURL('blocked.html')}?host=${encodeURIComponent(host)}` +
      `&url=${encodeURIComponent(originalUrl || '')}`;
    await chrome.tabs.update(tabId, { url: target });
    return true;
  } catch (err) {
    console.warn('[FocusGuard] block failed', err);
    return false;
  }
}

// ------------------------------------------------------------------- history

/**
 * Fold session totals into the daily history.
 *
 * Writes deltas against a watermark rather than absolute totals, so a session
 * that crosses midnight puts each slice of time in the day it belongs to.
 */
async function flushHistory(session, now, force = false) {
  if (!force && now - (session.lastFlushAt || 0) < FLUSH_EVERY_MS) return;

  const mark = { ...BLANK_FLUSHED, ...(session.flushed || {}) };
  const markSites = mark.sites || {};

  const sites = {};
  for (const [host, ms] of Object.entries(session.distractSites || {})) {
    const delta = ms - (markSites[host] || 0);
    if (delta > 0) sites[host] = delta;
  }

  const deltas = {
    focusMs: session.focusMs - mark.focusMs,
    breakMs: session.breakMs - mark.breakMs,
    distractedMs: session.distractMs - mark.distractMs,
    awayCount: session.awayCount - mark.awayCount,
    alerts: session.alertsTotal - mark.alerts,
    blocks: session.blocks - mark.blocks,
    breaks: session.breaksTaken - mark.breaks,
    sites,
  };

  session.lastFlushAt = now;

  const anything =
    Object.keys(sites).length > 0 ||
    ['focusMs', 'breakMs', 'distractedMs', 'awayCount', 'alerts', 'blocks', 'breaks']
      .some((k) => deltas[k] > 0);
  if (!anything) return;

  await addToDay(deltas, now);

  session.flushed = {
    focusMs: session.focusMs,
    breakMs: session.breakMs,
    distractMs: session.distractMs,
    awayCount: session.awayCount,
    alerts: session.alertsTotal,
    blocks: session.blocks,
    breaks: session.breaksTaken,
    sites: { ...session.distractSites },
  };
}

// ------------------------------------------------------------ notifications

async function sendAlert(cfg, session, awayFor) {
  return push(cfg, {
    title: 'Focus Guard: get back to your desk',
    body:
      `You have been away ${fmtDuration(awayFor)}.\n` +
      `Focus time this session: ${fmtDuration(session.focusMs)}.\n` +
      `Come back to the screen and study.`,
    priority: 'urgent',
    tags: 'rotating_light,books',
  });
}

/**
 * Push to the phone via ntfy, with a desktop notification as backup.
 *
 * Deliberately does NOT touch session storage - callers own that, so a push
 * cannot clobber state the caller is holding in memory. Never throws: a failed
 * alert must not wedge the session.
 *
 * @returns {{delivered: boolean, error: string}}
 */
async function push(cfg, { title, body, priority, tags, silentDesktop, forceDesktop, skipPhone }) {
  let delivered = false;
  let error = '';

  if (skipPhone) {
    // Nothing to send; the desktop notification below is the whole message.
  } else if (cfg.ntfyTopic) {
    try {
      // NOTE: use X-Priority, not Priority. `Priority` is a forbidden header
      // name in fetch() and Chrome will silently drop or reject it.
      const res = await fetch(ntfyUrl(cfg.ntfyServer, cfg.ntfyTopic), {
        method: 'POST',
        // Without a timeout a hung connection would stall the whole tick
        // queue, silently freezing away-detection until the worker restarts.
        signal: AbortSignal.timeout(10_000),
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Title': asciiHeader(title),
          'X-Priority': priority,
          'X-Tags': tags,
        },
        body,
      });
      if (res.ok) delivered = true;
      else error = `ntfy responded ${res.status}`;
    } catch (err) {
      error = `ntfy unreachable: ${err?.message || err}`;
    }
  } else {
    error = 'No ntfy topic set - open Options to configure it.';
  }

  if (cfg.desktopNotify || forceDesktop || (!delivered && !skipPhone)) {
    try {
      const failed = !delivered && !skipPhone;
      await chrome.notifications.create(`fg-${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message: failed ? `${body}\n\n(Phone alert failed: ${error})` : body,
        priority: silentDesktop ? 0 : 2,
        requireInteraction: !silentDesktop,
      });
    } catch (err) {
      console.warn('[FocusGuard] desktop notification failed', err);
    }
  }

  return { delivered, error };
}

async function updateBadge(session, away, onBreak) {
  try {
    if (!session.active) {
      await chrome.action.setBadgeText({ text: '' });
      return;
    }
    const text = onBreak ? 'BRK' : away ? '!' : session.distractHost ? '??' : 'ON';
    const color = onBreak ? '#B45309' : away ? '#DC2626' : session.distractHost ? '#B45309' : '#4F46E5';
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch (err) {
    console.debug('[FocusGuard] badge update failed', err?.message);
  }
}

// ------------------------------------------------------ session lifecycle

async function startSession() {
  const cfg = await getConfig();
  const now = Date.now();
  const session = {
    ...BLANK_SESSION,
    active: true,
    startedAt: now,
    lastInputAt: now,
    lastCameraAt: 0,
    lastTickAt: now,
    lastFlushAt: now,
    distractSites: {},
    allowUntil: {},
    flushed: { ...BLANK_FLUSHED, sites: {} },
  };
  await saveSession(session);
  await addToDay({ sessions: 1 }, now);

  try {
    await chrome.idle.setDetectionInterval(IDLE_DETECTION_SECONDS);
  } catch (err) {
    console.warn('[FocusGuard] setDetectionInterval failed', err);
  }

  if (cfg.useCamera) await startCamera(cfg);
  await armAlarms(session, cfg);
  await updateBadge(session, false, false);
  // Catch a distracting tab that was already open when Start was pressed.
  return tick('start');
}

async function stopSession() {
  const session = await loadSession();
  const now = Date.now();

  // Close out an unfinished break so its time isn't lost.
  if (session.breakUntil > 0) {
    session.breakMs += Math.max(0, Math.min(now, session.breakUntil) - session.breakStartedAt);
    session.breakUntil = 0;
    session.breakStartedAt = 0;
  }

  await flushHistory(session, now, true);

  const finished = { ...session, active: false, awaySince: 0, distractHost: '', distractSince: 0 };
  await saveSession(finished);
  await clearAlarms();
  await closeOffscreen();
  await updateBadge(finished, false, false);
  return finished;
}

async function startBreak(minutes) {
  const session = await loadSession();
  if (!session.active) return session;
  const cfg = await getConfig();
  const now = Date.now();
  const mins = Math.min(Math.max(Number(minutes) || cfg.breakMinutes, 1), 120);

  session.breakStartedAt = now;
  session.breakUntil = now + mins * 60_000;
  session.breaksTaken += 1;
  // Starting a break clears any in-flight absence: this one is sanctioned.
  session.awaySince = 0;
  session.alertsSent = 0;
  session.lastAlertAt = 0;
  session.distractHost = '';
  session.distractSince = 0;
  session.lastTickAt = now;

  await saveSession(session);
  await armAlarms(session, cfg);
  await updateBadge(session, false, true);
  return session;
}

async function endBreak() {
  const session = await loadSession();
  if (!session.active || !session.breakUntil) return session;
  const now = Date.now();

  session.breakMs += Math.max(0, now - session.breakStartedAt);
  session.breakUntil = 0;
  session.breakStartedAt = 0;
  // Ending a break is itself an interaction, so the away clock restarts here
  // rather than back before the break began.
  session.lastInputAt = now;
  session.lastTickAt = now;

  await saveSession(session);
  return tick('break-end');
}

async function extendBreak(minutes) {
  const session = await loadSession();
  if (!session.active || !session.breakUntil) return session;
  const cfg = await getConfig();
  const mins = Math.min(Math.max(Number(minutes) || 5, 1), 60);
  session.breakUntil += mins * 60_000;
  await saveSession(session);
  await armAlarms(session, cfg);
  return session;
}

async function allowSite(host, minutes) {
  const session = await loadSession();
  const cfg = await getConfig();
  const clean = String(host || '').toLowerCase();
  if (!clean) return session;
  const mins = Math.min(Math.max(Number(minutes) || cfg.distractAllowMinutes, 1), 60);
  session.allowUntil = { ...(session.allowUntil || {}), [clean]: Date.now() + mins * 60_000 };
  session.distractHost = '';
  session.distractSince = 0;
  await saveSession(session);
  return session;
}

// ------------------------------------------------------------- entry points

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  // Materialise defaults so the options page shows real values on first run.
  const cfg = await chrome.storage.sync.get(DEFAULTS);

  // Pick a topic on a fresh install, so the options page can show a working QR
  // code straight away instead of an empty field the user has to understand
  // before anything works at all.
  //
  // Both conditions matter. Only on 'install', never on 'update': regenerating
  // the topic would leave the phone subscribed to the old one, so alerts would
  // simply stop arriving with nothing on screen to explain why. And only when
  // the field is empty, because storage.sync may already carry a topic from
  // another computer.
  //
  // Sync is not guaranteed to have arrived by the time this runs, so a second
  // computer can still generate its own topic before the first one's reaches
  // it. That case is visible rather than silent - the topic and its QR are the
  // first thing on the options page - and the hint beside the field says to
  // paste in an existing topic if you have one.
  if (reason === 'install' && !cfg.ntfyTopic) cfg.ntfyTopic = randomTopic();

  await chrome.storage.sync.set(cfg);
});

// If Chrome restarts mid-session, rebuild the moving parts.
chrome.runtime.onStartup.addListener(async () => {
  const session = await loadSession();
  if (!session.active) return;
  const cfg = await getConfig();
  if (cfg.useCamera) await startCamera(cfg);
  await armAlarms(session, cfg);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === TICK_ALARM || alarm.name === DEADLINE_ALARM) {
    await tick(alarm.name);
  }
});

// Fires the instant the OS flips between active/idle/locked - gives us an
// accurate "last input" timestamp without polling.
chrome.idle.onStateChanged.addListener(async (state) => {
  const session = await loadSession();
  if (!session.active) return;
  if (state === 'active') session.lastInputAt = Date.now();
  session.locked = state === 'locked';
  await saveSession(session);
  await tick('idle-change');
});

// Long-lived port from the offscreen document. The steady message traffic also
// resets the service worker's idle timer, keeping it alive while the camera
// is running.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'fg-presence') return;
  port.onMessage.addListener(async (msg) => {
    const session = await loadSession();
    if (!session.active) return;

    if (msg.type === 'presence') {
      session.cameraReady = true;
      session.cameraError = '';
      session.cameraMode = msg.mode || 'motion';
      if (msg.seenAt) session.lastCameraAt = msg.seenAt;
      await saveSession(session);
      await tick('heartbeat');
    } else if (msg.type === 'cameraError') {
      session.cameraReady = false;
      session.cameraError = msg.error || 'Camera unavailable';
      await saveSession(session);
      await tick('camera-error');
    }
  });
});

// --- tab watching, for the distraction check -------------------------------
//
// onUpdated handles navigation in block mode directly, so a listed site dies on
// the spot rather than up to 30 seconds later when the next tick lands. Both
// listeners also tick, which is what does the tracking and the notify mode.

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const session = await loadSession();
  if (!session.active) return;

  const now = Date.now();
  if (session.breakUntil > now) return; // breaks are sanctioned

  const cfg = await getConfig();
  if (cfg.distractMode === 'block') {
    const host = hostOf(changeInfo.url);
    if (host && isDistracting(host, cfg.distractSites) && !isAllowed(session, host, now)) {
      if (await blockTab(tabId, host, changeInfo.url)) {
        session.blocks += 1;
        await maybeNotifyDistraction(session, cfg, now, host, 0, true);
        await saveSession(session);
        return;
      }
    }
  }
  await tick('tab-updated');
});

chrome.tabs.onActivated.addListener(async () => {
  await tick('tab-activated');
});

chrome.windows.onFocusChanged.addListener(async () => {
  await tick('window-focus');
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false; // not ours

  (async () => {
    switch (msg?.type) {
      case 'getState': {
        const session = await tick('poll');
        const cfg = await getConfig();
        const now = Date.now();
        const lastPresentAt = presenceTimestamp(session, cfg);
        sendResponse({
          session,
          cfg,
          awayFor: session.active ? now - lastPresentAt : 0,
          away: Boolean(session.awaySince),
          onBreak: session.breakUntil > now,
          breakLeft: Math.max(0, session.breakUntil - now),
          distractedFor: session.distractHost ? now - session.distractSince : 0,
        });
        break;
      }
      case 'start':
        sendResponse({ session: await startSession() });
        break;
      case 'stop':
        sendResponse({ session: await stopSession() });
        break;
      case 'startBreak':
        sendResponse({ session: await startBreak(msg.minutes) });
        break;
      case 'endBreak':
        sendResponse({ session: await endBreak() });
        break;
      case 'extendBreak':
        sendResponse({ session: await extendBreak(msg.minutes) });
        break;
      case 'allowSite':
        sendResponse({ session: await allowSite(msg.host, msg.minutes) });
        break;
      case 'setCamera': {
        const cfg = await getConfig();
        const session = await loadSession();
        if (session.active) {
          if (cfg.useCamera) {
            await startCamera(cfg);
          } else {
            await closeOffscreen();
            session.cameraReady = false;
            session.cameraMode = '';
            await saveSession(session);
          }
        }
        sendResponse({ ok: true });
        break;
      }
      case 'testAlert': {
        const cfg = await getConfig();
        const { delivered, error } = await push(cfg, {
          title: 'Focus Guard: test alert',
          body: 'If this reached your phone, Focus Guard is wired up correctly.',
          priority: 'high',
          tags: 'bell',
        });
        sendResponse({ ok: delivered, error });
        break;
      }
      default:
        sendResponse({ error: 'unknown message' });
    }
  })();

  return true; // async response
});

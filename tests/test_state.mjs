/**
 * Behavioural test for background.js - the away-detection state machine.
 *
 * Mocks the chrome.* surface and Date.now(), then drives the REAL service
 * worker through scripted timelines and asserts when the phone rings.
 */

// ------------------------------------------------------------ virtual clock

let NOW = 1_700_000_000_000;
const realNow = Date.now;
Date.now = () => NOW;
const advance = (seconds) => { NOW += seconds * 1000; };

// ----------------------------------------------------------- chrome.* mocks

const listeners = {
  alarm: [], idle: [], message: [], connect: [], installed: [], startup: [],
  tabUpdated: [], tabActivated: [], windowFocus: [],
};
const sent = [];          // ntfy POSTs
const desktop = [];       // chrome.notifications
const tabUpdates = [];    // chrome.tabs.update calls, i.e. blocks
let alarms = {};
let idleState = 'active';
let offscreenOpen = false;
const syncStore = {};
let sessionStore = {};
let localStore = {};

// The tab the user is looking at, and whether Chrome is the focused app at all.
let currentTab = { id: 7, url: 'https://docs.example.edu/notes' };
let windowFocused = true;

const mkEvent = (bucket) => ({ addListener: (fn) => listeners[bucket].push(fn) });

globalThis.chrome = {
  runtime: {
    onMessage: mkEvent('message'),
    onConnect: mkEvent('connect'),
    onInstalled: mkEvent('installed'),
    onStartup: mkEvent('startup'),
    getURL: (p) => `chrome-extension://test/${p}`,
    getContexts: async () => (offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
    sendMessage: async () => ({ ok: true }),
    lastError: undefined,
  },
  storage: {
    sync: {
      get: async (defaults) => ({ ...defaults, ...syncStore }),
      set: async (patch) => Object.assign(syncStore, patch),
    },
    session: {
      get: async (defaults) => ({ ...defaults, ...sessionStore }),
      set: async (patch) => Object.assign(sessionStore, patch),
    },
    local: {
      // Structured-clone the way real storage does, so callers can't hold a
      // live reference to what they just wrote.
      get: async (defaults) => ({ ...defaults, ...structuredClone(localStore) }),
      set: async (patch) => Object.assign(localStore, structuredClone(patch)),
    },
  },
  alarms: {
    create: async (name, info) => { alarms[name] = info; },
    clear: async (name) => { delete alarms[name]; },
    onAlarm: mkEvent('alarm'),
  },
  idle: {
    queryState: async () => idleState,
    setDetectionInterval: async () => {},
    onStateChanged: mkEvent('idle'),
  },
  tabs: {
    query: async () => (currentTab ? [{ ...currentTab }] : []),
    update: async (tabId, props) => {
      tabUpdates.push({ tabId, url: props.url, at: NOW });
      if (currentTab && currentTab.id === tabId) currentTab.url = props.url;
      return { ...currentTab };
    },
    create: async () => ({}),
    onUpdated: mkEvent('tabUpdated'),
    onActivated: mkEvent('tabActivated'),
  },
  windows: {
    getLastFocused: async () => ({ id: 1, focused: windowFocused }),
    onFocusChanged: mkEvent('windowFocus'),
  },
  offscreen: {
    createDocument: async () => { offscreenOpen = true; },
    closeDocument: async () => { offscreenOpen = false; },
  },
  notifications: { create: async (id, opts) => { desktop.push(opts); } },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
};

globalThis.fetch = async (url, init) => {
  sent.push({
    url,
    title: init.headers['X-Title'],
    priority: init.headers['X-Priority'],
    tags: init.headers['X-Tags'],
    body: init.body,
    at: NOW,
  });
  return { ok: true, status: 200 };
};

await import('../background.js');

// ------------------------------------------------------------------ drivers

const msg = (m) => new Promise((resolve) => {
  let done = false;
  for (const fn of listeners.message) {
    const r = fn(m, {}, (res) => { done = true; resolve(res); });
    if (r === true && !done) return; // async responder will resolve us
  }
  if (!done) resolve(null);
});

const fireAlarm = async (name = 'fg-tick') => {
  for (const fn of listeners.alarm) await fn({ name });
};

const setIdle = async (state) => {
  idleState = state;
  for (const fn of listeners.idle) await fn(state);
};

/** Navigate the focused tab, firing onUpdated the way Chrome would. */
const goTo = async (url, id = currentTab?.id ?? 7) => {
  currentTab = { id, url };
  for (const fn of listeners.tabUpdated) await fn(id, { url }, { id, url });
};

/** Switch to another tab without a navigation. */
const switchTab = async (url, id = 9) => {
  currentTab = { id, url };
  for (const fn of listeners.tabActivated) await fn({ tabId: id, windowId: 1 });
};

/** Simulate the offscreen document connecting and reporting presence. */
function connectCamera() {
  const portListeners = [];
  const port = {
    name: 'fg-presence',
    onMessage: { addListener: (fn) => portListeners.push(fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: () => {},
  };
  for (const fn of listeners.connect) fn(port);
  return {
    seen: async () => { for (const fn of portListeners) await fn({ type: 'presence', seenAt: NOW, mode: 'motion' }); },
    quiet: async () => { for (const fn of portListeners) await fn({ type: 'presence', seenAt: 0, mode: '' }); },
    error: async (e) => { for (const fn of portListeners) await fn({ type: 'cameraError', error: e }); },
  };
}

async function reset(cfg = {}) {
  sessionStore = {};
  localStore = {};
  alarms = {};
  sent.length = 0;
  desktop.length = 0;
  tabUpdates.length = 0;
  offscreenOpen = false;
  idleState = 'active';
  currentTab = { id: 7, url: 'https://docs.example.edu/notes' };
  windowFocused = true;
  for (const k of Object.keys(syncStore)) delete syncStore[k];
  Object.assign(syncStore, {
    ntfyTopic: 'test-topic', ntfyServer: 'https://ntfy.sh',
    awaySeconds: 120, repeatSeconds: 120, maxRepeats: 3, graceSeconds: 30,
    useCamera: false, cameraSensitivity: 2, desktopNotify: false, notifyOnReturn: false,
    breakMinutes: 10,
    // Off by default so the presence scenarios never touch the tab mocks; the
    // distraction scenarios opt in explicitly.
    distractMode: 'off', distractSites: [],
    distractGraceSeconds: 20, distractRepeatSeconds: 120, distractAllowMinutes: 5,
    ...cfg,
  });
}

/** The day bucket the history layer wrote for a given moment. */
const dayOf = (ts = NOW) => {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return localStore.history?.[key] || null;
};

// ------------------------------------------------------------------- results

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });

// === Scenario 1: present the whole time -> silence ========================
await reset();
await msg({ type: 'start' });
for (let i = 0; i < 20; i++) { advance(30); await fireAlarm(); }
check('active user is never alerted', sent.length === 0, `${sent.length} alerts`);
const s1 = (await msg({ type: 'getState' })).session;
check('focus time accrues while present', s1.focusMs > 500_000, `${Math.round(s1.focusMs / 1000)}s`);

// === Scenario 2: walks away -> rings at the threshold, then repeats =======
await reset();
await msg({ type: 'start' });
advance(40);                       // clear the 30s grace window
await fireAlarm();
await setIdle('idle');             // last input ~15s before now
const idleAt = NOW;
for (let i = 0; i < 20; i++) { advance(30); await fireAlarm(); }

const firstDelay = (sent[0].at - idleAt) / 1000;
check('first alert fires near the 120s threshold',
  firstDelay >= 90 && firstDelay <= 135, `fired ${firstDelay}s after going idle`);
check('alert count respects maxRepeats=3', sent.length === 3, `${sent.length} alerts`);
const gaps = sent.slice(1).map((s, i) => (s.at - sent[i].at) / 1000);
check('repeats spaced ~120s apart',
  gaps.every((g) => g >= 110 && g <= 150), `gaps: ${gaps.join(', ')}s`);
check('alerts are urgent priority',
  sent.every((s) => s.priority === 'urgent'), sent[0]?.priority);
check('alert title is ASCII-safe',
  sent.every((s) => /^[\x20-\x7E]*$/.test(s.title)), sent[0]?.title);

// === Scenario 3: grace period suppresses an immediate alert ===============
await reset({ graceSeconds: 120, awaySeconds: 45 });
await msg({ type: 'start' });
await setIdle('idle');
for (let i = 0; i < 3; i++) { advance(30); await fireAlarm(); }   // t=90s < grace
check('grace period stays silent', sent.length === 0, `${sent.length} alerts`);
advance(90); await fireAlarm();                                   // now past grace
check('alerts resume after grace', sent.length >= 1, `${sent.length} alerts`);

// === Scenario 4: camera keeps you present while keyboard is idle ==========
await reset({ useCamera: true });
await msg({ type: 'start' });
const cam = connectCamera();
advance(40); await fireAlarm();
await setIdle('idle');                     // no typing at all from here on
for (let i = 0; i < 20; i++) { advance(30); await cam.seen(); await fireAlarm(); }
check('camera presence prevents false alarm while reading',
  sent.length === 0, `${sent.length} alerts`);

// === Scenario 5: camera AND keyboard both quiet -> rings ==================
await reset({ useCamera: true });
await msg({ type: 'start' });
const cam2 = connectCamera();
advance(40); await cam2.seen(); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 12; i++) { advance(30); await cam2.quiet(); await fireAlarm(); }
check('both signals quiet does ring', sent.length >= 1, `${sent.length} alerts`);

// === Scenario 6: returning resets the repeat counter ======================
await reset({ maxRepeats: 2 });
await msg({ type: 'start' });
advance(40); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 12; i++) { advance(30); await fireAlarm(); }
const beforeReturn = sent.length;
await setIdle('active');                   // sits back down
advance(30); await fireAlarm();
const st6 = (await msg({ type: 'getState' })).session;
check('return clears the alert counter', st6.alertsSent === 0, `alertsSent=${st6.alertsSent}`);
check('return is recorded as one walk-off', st6.awayCount === 1, `awayCount=${st6.awayCount}`);
await setIdle('idle');                     // leaves again
for (let i = 0; i < 12; i++) { advance(30); await fireAlarm(); }
check('second absence rings again',
  sent.length > beforeReturn, `${beforeReturn} -> ${sent.length} alerts`);
const st6b = (await msg({ type: 'getState' })).session;
check('second walk-off counted', st6b.awayCount === 2, `awayCount=${st6b.awayCount}`);

// === Scenario 7: maxRepeats=0 means ring forever ==========================
await reset({ maxRepeats: 0, repeatSeconds: 60 });
await msg({ type: 'start' });
advance(40); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 40; i++) { advance(30); await fireAlarm(); }
check('maxRepeats=0 keeps ringing', sent.length >= 8, `${sent.length} alerts`);

// === Scenario 8: locked screen ignores the camera =========================
await reset({ useCamera: true });
await msg({ type: 'start' });
const cam3 = connectCamera();
advance(40); await fireAlarm();
await setIdle('locked');
// Camera still claims to see movement, but a locked screen means not studying.
for (let i = 0; i < 12; i++) { advance(30); await cam3.seen(); await fireAlarm(); }
check('locked screen rings despite camera motion', sent.length >= 1, `${sent.length} alerts`);

// === Scenario 9: camera failure degrades to keyboard-only =================
await reset({ useCamera: true });
await msg({ type: 'start' });
const cam4 = connectCamera();
await cam4.error('Camera is busy in another app');
advance(40); await fireAlarm();
const st9 = (await msg({ type: 'getState' })).session;
check('camera error surfaced to the UI',
  st9.cameraError.includes('busy') && st9.cameraReady === false, st9.cameraError);
await setIdle('idle');
for (let i = 0; i < 12; i++) { advance(30); await fireAlarm(); }
check('still rings with a broken camera', sent.length >= 1, `${sent.length} alerts`);

// === Scenario 10: stopping ends everything ===============================
await reset();
await msg({ type: 'start' });
advance(40); await fireAlarm();
await msg({ type: 'stop' });
check('stop closes the offscreen document', offscreenOpen === false);
check('stop clears the alarms', Object.keys(alarms).length === 0, Object.keys(alarms).join(','));
await setIdle('idle');
for (let i = 0; i < 12; i++) { advance(30); await fireAlarm(); }
check('stopped session never alerts', sent.length === 0, `${sent.length} alerts`);

// === Scenario 11: missing topic falls back to a desktop notification =====
await reset({ ntfyTopic: '', desktopNotify: false });
await msg({ type: 'start' });
advance(40); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 12; i++) { advance(30); await fireAlarm(); }
check('no topic -> nothing posted to ntfy', sent.length === 0);
check('no topic -> desktop notification instead', desktop.length >= 1, `${desktop.length} shown`);

// === Scenario 12: concurrent ticks must not double-ring ===================
// tick() is reachable from the alarm, the idle event, camera heartbeats and
// the popup poll simultaneously. Overlapping read-modify-write on the session
// used to let two runs both decide an alert was due.
await reset({ useCamera: true, maxRepeats: 5 });
await msg({ type: 'start' });
const cam5 = connectCamera();
advance(40); await fireAlarm();
await setIdle('idle');
advance(120);
// Fire four entry points at once, without awaiting in between.
await Promise.all([fireAlarm('fg-tick'), fireAlarm('fg-deadline'), cam5.quiet(), msg({ type: 'getState' })]);
check('simultaneous ticks ring exactly once', sent.length === 1, `${sent.length} alerts`);
const st12 = (await msg({ type: 'getState' })).session;
check('alert counter incremented once', st12.alertsSent === 1, `alertsSent=${st12.alertsSent}`);
check('walk-off counted once', st12.awayCount === 1, `awayCount=${st12.awayCount}`);

// === Scenario 13: a hung ntfy server must not wedge the queue ============
await reset();
await msg({ type: 'start' });
const savedFetch = globalThis.fetch;
let hangReleased = false;
globalThis.fetch = () => new Promise((resolve) => {
  setTimeout(() => { hangReleased = true; resolve({ ok: false, status: 504 }); }, 5);
});
advance(40); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
globalThis.fetch = savedFetch;
const st13 = (await msg({ type: 'getState' })).session;
check('slow/failing ntfy still advances the session', hangReleased && st13.active === true);
check('delivery failure recorded for the UI',
  st13.lastError.includes('504') || st13.lastError.length > 0, st13.lastError);

// ==========================================================================
// Breaks
// ==========================================================================

// === Scenario 14: a break silences the away alerts ========================
await reset({ awaySeconds: 60, repeatSeconds: 60, maxRepeats: 0, graceSeconds: 0 });
await msg({ type: 'start' });
advance(30); await fireAlarm();
await msg({ type: 'startBreak', minutes: 10 });
await setIdle('idle');                       // gets up and walks off, legitimately
for (let i = 0; i < 15; i++) { advance(30); await fireAlarm(); }   // 450s of a 600s break
check('break silences away alerts', sent.length === 0, `${sent.length} alerts`);
const b14 = await msg({ type: 'getState' });
check('break is reported to the UI', b14.onBreak === true && b14.breakLeft > 0,
  `onBreak=${b14.onBreak} left=${Math.round(b14.breakLeft / 1000)}s`);
check('no walk-off counted for a sanctioned break',
  b14.session.awayCount === 0, `awayCount=${b14.session.awayCount}`);

// === Scenario 15: an overstayed break rings, then keeps nagging ===========
advance(200); await fireAlarm();              // now past the 600s break end
check('break running out rings the phone', sent.length === 1, `${sent.length} alerts`);
check('break-over alert is urgent', sent[0]?.priority === 'urgent', sent[0]?.priority);
check('break-over alert says so', /break/i.test(sent[0]?.title || ''), sent[0]?.title);
const b15 = (await msg({ type: 'getState' })).session;
check('overstayed break counts as walking off', b15.awayCount === 1, `awayCount=${b15.awayCount}`);
check('break end does not double-ring', sent.length === 1, `${sent.length} alerts`);
for (let i = 0; i < 6; i++) { advance(30); await fireAlarm(); }
check('overstayed break keeps nagging on the repeat interval',
  sent.length >= 3, `${sent.length} alerts`);

// === Scenario 16: back at the desk when the break ends -> no phone ========
await reset({ desktopNotify: false, graceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'startBreak', minutes: 1 });
advance(70); await fireAlarm();               // still typing, so present
check('present at break end -> phone stays quiet', sent.length === 0, `${sent.length} alerts`);
check('present at break end -> desktop nudge instead',
  desktop.some((d) => /break over/i.test(d.title)), `${desktop.length} notifications`);

// === Scenario 17: break time is never credited as focus time ==============
// Regression: dt used to be measured before the break block, so the entire
// break gap landed in focusMs on the tick that ended it.
await reset({ graceSeconds: 0 });
await msg({ type: 'start' });
advance(10); await fireAlarm();
await msg({ type: 'startBreak', minutes: 5 });
for (let i = 0; i < 9; i++) { advance(30); await fireAlarm(); }   // 270s into the break
advance(60); await fireAlarm();                                   // break ends at 300s
const s17 = (await msg({ type: 'getState' })).session;
check('break time is recorded as break time',
  s17.breakMs >= 295_000 && s17.breakMs <= 305_000, `breakMs=${Math.round(s17.breakMs / 1000)}s`);
check('break time is not credited as focus time',
  s17.focusMs < 20_000, `focusMs=${Math.round(s17.focusMs / 1000)}s`);
check('break counted once', s17.breaksTaken === 1, `breaksTaken=${s17.breaksTaken}`);

// === Scenario 18: coming back early banks the real elapsed time ===========
await reset({ awaySeconds: 60, repeatSeconds: 60, graceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'startBreak', minutes: 20 });
advance(120);
await msg({ type: 'endBreak' });
const s18 = (await msg({ type: 'getState' })).session;
check('ending early records only the time taken',
  s18.breakMs >= 115_000 && s18.breakMs <= 125_000, `breakMs=${Math.round(s18.breakMs / 1000)}s`);
check('ending early leaves the break', s18.breakUntil === 0, `breakUntil=${s18.breakUntil}`);
await setIdle('idle');
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
check('watching resumes after an early return', sent.length >= 1, `${sent.length} alerts`);

// === Scenario 19: extending a break pushes the deadline out ===============
await reset({ graceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'startBreak', minutes: 5 });
await msg({ type: 'extendBreak', minutes: 5 });
advance(320); await fireAlarm();              // past 5 min, inside the extended 10
check('extending a break keeps it quiet', sent.length === 0, `${sent.length} alerts`);
check('extended break still running',
  (await msg({ type: 'getState' })).onBreak === true);

// === Scenario 20: a break cannot start outside a session =================
await reset();
await msg({ type: 'startBreak', minutes: 10 });
const s20 = (await msg({ type: 'getState' })).session;
check('no break without a session', s20.breakUntil === 0 && s20.breaksTaken === 0,
  `breakUntil=${s20.breakUntil}`);

// ==========================================================================
// Distraction
// ==========================================================================

const DISTRACT = { distractSites: ['youtube.com', 'reddit.com'], graceSeconds: 0 };

// === Scenario 21: notify mode allows a quick look, then complains =========
await reset({ ...DISTRACT, distractMode: 'notify', distractGraceSeconds: 60, distractRepeatSeconds: 120 });
await msg({ type: 'start' });
await goTo('https://m.youtube.com/watch?v=abc');   // subdomain of a listed site
advance(20); await fireAlarm();
check('a quick look is not punished', sent.length === 0, `${sent.length} alerts`);
const d21 = await msg({ type: 'getState' });
check('distraction is tracked from the first tick',
  d21.session.distractHost === 'm.youtube.com', `host=${d21.session.distractHost}`);
advance(60); await fireAlarm();
check('lingering on a time sink rings the phone', sent.length === 1, `${sent.length} alerts`);
check('distraction alerts are high, not urgent',
  sent[0]?.priority === 'high', sent[0]?.priority);
check('distraction alert names the site',
  (sent[0]?.body || '').includes('m.youtube.com'), sent[0]?.title);
check('distraction alert also lands on the desktop',
  desktop.length >= 1, `${desktop.length} notifications`);
check('notify mode never touches the tab', tabUpdates.length === 0, `${tabUpdates.length} redirects`);

// === Scenario 22: distraction nagging is rate limited =====================
for (let i = 0; i < 10; i++) { advance(30); await fireAlarm(); }   // 300s more
check('distraction nagging respects the repeat interval',
  sent.length >= 2 && sent.length <= 4, `${sent.length} alerts over 320s at 120s repeat`);

// === Scenario 23: leaving the site clears the flag =======================
await goTo('https://docs.example.edu/notes');
advance(30); await fireAlarm();
const d23 = (await msg({ type: 'getState' })).session;
check('closing the time sink clears the flag',
  d23.distractHost === '' && d23.distractSince === 0, `host=${d23.distractHost}`);
check('time on the site was accumulated', d23.distractMs > 200_000,
  `distractMs=${Math.round(d23.distractMs / 1000)}s`);
check('per-site totals recorded', (d23.distractSites['m.youtube.com'] || 0) > 200_000,
  JSON.stringify(d23.distractSites));

// === Scenario 24: track mode is completely silent ========================
await reset({ ...DISTRACT, distractMode: 'track', distractGraceSeconds: 0 });
await msg({ type: 'start' });
await goTo('https://www.reddit.com/r/all');
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
check('track mode never alerts', sent.length === 0, `${sent.length} alerts`);
check('track mode never blocks', tabUpdates.length === 0, `${tabUpdates.length} redirects`);
const d24 = (await msg({ type: 'getState' })).session;
check('track mode still records the time', d24.distractMs > 180_000,
  `distractMs=${Math.round(d24.distractMs / 1000)}s`);
await msg({ type: 'stop' });
const day24 = dayOf();
check('stopping flushes distraction time into the day history',
  (day24?.distractedMs || 0) > 180_000, `distractedMs=${Math.round((day24?.distractedMs || 0) / 1000)}s`);
check('per-site history recorded',
  (day24?.sites?.['reddit.com'] || 0) > 180_000, JSON.stringify(day24?.sites));

// === Scenario 25: block mode redirects on navigation ====================
await reset({ ...DISTRACT, distractMode: 'block', distractGraceSeconds: 0 });
await msg({ type: 'start' });
await goTo('https://www.reddit.com/r/all');
check('block mode redirects the tab', tabUpdates.length === 1, `${tabUpdates.length} redirects`);
check('redirect goes to the local blocked page',
  /blocked\.html\?host=reddit\.com/.test(tabUpdates[0]?.url || ''), tabUpdates[0]?.url);
check('blocking also tells the phone', sent.length === 1, `${sent.length} alerts`);
check('block alert names the site', /reddit\.com/.test(sent[0]?.title || ''), sent[0]?.title);
const d25 = (await msg({ type: 'getState' })).session;
check('block counted', d25.blocks === 1, `blocks=${d25.blocks}`);

// The blocked page is an extension page, so it must never look distracting
// itself - otherwise blocking would redirect forever.
advance(30); await fireAlarm();
check('the blocked page does not re-block itself',
  tabUpdates.length === 1, `${tabUpdates.length} redirects`);

// === Scenario 26: block mode acts during the settling-in window ==========
await reset({ ...DISTRACT, distractMode: 'block', graceSeconds: 300 });
currentTab = { id: 7, url: 'https://www.reddit.com/r/all' };   // already open at Start
await msg({ type: 'start' });
check('block mode ignores the grace window', tabUpdates.length === 1,
  `${tabUpdates.length} redirects`);

// === Scenario 27: allowSite buys a limited reprieve ======================
await reset({ ...DISTRACT, distractMode: 'block', distractGraceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'allowSite', host: 'reddit.com', minutes: 5 });
await goTo('https://www.reddit.com/r/all');
advance(30); await fireAlarm();
check('an allowed site is not blocked', tabUpdates.length === 0, `${tabUpdates.length} redirects`);
advance(400); await fireAlarm();               // reprieve expired
check('the reprieve expires', tabUpdates.length === 1, `${tabUpdates.length} redirects`);

// === Scenario 28: a background tab is not a distraction =================
await reset({ ...DISTRACT, distractMode: 'notify', distractGraceSeconds: 0 });
await msg({ type: 'start' });
currentTab = { id: 7, url: 'https://www.youtube.com/watch?v=abc' };
windowFocused = false;                          // Chrome is not the focused app
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
check('a background tab in an unfocused Chrome is ignored',
  sent.length === 0, `${sent.length} alerts`);
const d28 = (await msg({ type: 'getState' })).session;
check('unfocused Chrome accrues no distraction time',
  d28.distractMs === 0, `distractMs=${d28.distractMs}`);

// === Scenario 29: breaks suppress distraction alerts too ================
await reset({ ...DISTRACT, distractMode: 'notify', distractGraceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'startBreak', minutes: 10 });
await goTo('https://www.youtube.com/watch?v=abc');
for (let i = 0; i < 10; i++) { advance(30); await fireAlarm(); }
check('a break is allowed to be spent on YouTube',
  sent.length === 0, `${sent.length} alerts`);
const d29 = (await msg({ type: 'getState' })).session;
check('break time on a time sink is not counted as distraction',
  d29.distractMs === 0, `distractMs=${d29.distractMs}`);

// === Scenario 30: off mode never looks at tabs ===========================
await reset({ ...DISTRACT, distractMode: 'off' });
await msg({ type: 'start' });
await goTo('https://www.youtube.com/watch?v=abc');
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
const d30 = (await msg({ type: 'getState' })).session;
check('off mode ignores tabs entirely',
  sent.length === 0 && tabUpdates.length === 0 && d30.distractMs === 0,
  `${sent.length} alerts, ${tabUpdates.length} redirects`);

// === Scenario 31: internal pages can never be flagged ===================
await reset({ distractMode: 'block', distractSites: ['youtube.com'], graceSeconds: 0 });
await msg({ type: 'start' });
for (const url of ['chrome://extensions', 'about:blank', 'file:///home/x/notes.html']) {
  await goTo(url);
  advance(30); await fireAlarm();
}
check('internal and local pages are never blocked',
  tabUpdates.length === 0, `${tabUpdates.length} redirects`);

// === Scenario 32: switching tabs is noticed without a navigation =========
await reset({ ...DISTRACT, distractMode: 'notify', distractGraceSeconds: 0, distractRepeatSeconds: 30 });
await msg({ type: 'start' });
await switchTab('https://www.reddit.com/r/all', 11);
check('a tab switch alone is enough to notice', sent.length === 1, `${sent.length} alerts`);

// ==========================================================================
// Daily history
// ==========================================================================

// === Scenario 33: a session crossing midnight splits across two days ====
await reset({ graceSeconds: 0 });
const nearMidnight = new Date(NOW);
nearMidnight.setHours(23, 50, 0, 0);
NOW = nearMidnight.getTime();
const tsBefore = NOW;
await msg({ type: 'start' });
for (let i = 0; i < 40; i++) { advance(30); await fireAlarm(); }   // 20 minutes, over midnight
const tsAfter = NOW;
await msg({ type: 'stop' });

const dA = dayOf(tsBefore);
const dB = dayOf(tsAfter);
check('midnight: both calendar days get a bucket',
  Boolean(dA) && Boolean(dB) && Object.keys(localStore.history).length === 2,
  Object.keys(localStore.history || {}).join(', '));
check('midnight: focus time is split, not dumped in one day',
  (dA?.focusMs || 0) > 0 && (dB?.focusMs || 0) > 0,
  `${Math.round((dA?.focusMs || 0) / 1000)}s + ${Math.round((dB?.focusMs || 0) / 1000)}s`);
check('midnight: no focus time lost in the split',
  Math.abs((dA.focusMs + dB.focusMs) - 1_200_000) < 60_000,
  `${Math.round((dA.focusMs + dB.focusMs) / 1000)}s of 1200s`);
check('midnight: the session is counted on the day it started',
  dA.sessions === 1 && dB.sessions === 0, `${dA.sessions} / ${dB.sessions}`);

// === Scenario 34: walk-offs, alerts and breaks reach the history =========
await reset({ awaySeconds: 60, repeatSeconds: 60, maxRepeats: 2, graceSeconds: 0 });
await msg({ type: 'start' });
advance(30); await fireAlarm();
await setIdle('idle');
for (let i = 0; i < 8; i++) { advance(30); await fireAlarm(); }
await setIdle('active');
advance(30); await fireAlarm();
await msg({ type: 'startBreak', minutes: 5 });
advance(120);
await msg({ type: 'endBreak' });
await msg({ type: 'stop' });
const d34 = dayOf();
check('history records the walk-off', (d34?.awayCount || 0) === 1, `awayCount=${d34?.awayCount}`);
check('history records the alerts sent', (d34?.alerts || 0) === 2, `alerts=${d34?.alerts}`);
check('history records the break', (d34?.breaks || 0) === 1, `breaks=${d34?.breaks}`);
check('history records break duration',
  (d34?.breakMs || 0) >= 115_000 && (d34?.breakMs || 0) <= 125_000,
  `breakMs=${Math.round((d34?.breakMs || 0) / 1000)}s`);

// === Scenario 35: stopping mid-break does not lose the break time ========
await reset({ graceSeconds: 0 });
await msg({ type: 'start' });
await msg({ type: 'startBreak', minutes: 30 });
advance(300);
await msg({ type: 'stop' });
const d35 = dayOf();
check('a break interrupted by End session is still recorded',
  (d35?.breakMs || 0) >= 295_000 && (d35?.breakMs || 0) <= 305_000,
  `breakMs=${Math.round((d35?.breakMs || 0) / 1000)}s`);

// -------------------------------------------------------------------- report

Date.now = realNow;
console.log('state machine behaviour\n' + '-'.repeat(66));
let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
  if (!r.ok) failed++;
}
console.log('-'.repeat(66));
console.log(`  ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

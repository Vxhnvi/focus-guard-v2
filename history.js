/**
 * Daily study history.
 *
 * Kept in chrome.storage.local as one bucket per local calendar day:
 *
 *   { "2026-08-23": { focusMs, breakMs, distractedMs, awayCount, ... } }
 *
 * The service worker writes *deltas* rather than absolute session totals. That
 * matters for two reasons: a session can be interrupted and resumed, and a late
 * night session can cross midnight, in which case each delta needs to land in
 * whichever day it actually happened on.
 */

const KEY = 'history';
const RETAIN_DAYS = 120;

export const BLANK_DAY = {
  focusMs: 0,       // time at the desk, not on a break
  breakMs: 0,       // time on a deliberate break
  distractedMs: 0,  // time on a listed distracting site
  awayCount: 0,     // times you walked off mid-session
  alerts: 0,        // phone alerts sent
  blocks: 0,        // times a distracting page was blocked
  sessions: 0,      // sessions started
  breaks: 0,        // breaks taken
  sites: {},        // hostname -> ms spent distracted there
};

const NUMERIC_FIELDS = Object.keys(BLANK_DAY).filter((k) => k !== 'sites');

/** Local calendar date as YYYY-MM-DD. Local, not UTC - "today" means today. */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function loadHistory() {
  try {
    const stored = await chrome.storage.local.get({ [KEY]: {} });
    const history = stored?.[KEY];
    return history && typeof history === 'object' ? history : {};
  } catch {
    return {};
  }
}

/**
 * Serialise writes.
 *
 * Ticks are already serialised inside the service worker, but a block event or
 * a session ending can also write, and those arrive from separate event
 * handlers. Without this chain two overlapping read-modify-writes would silently
 * lose whichever delta finished first.
 */
let writeQueue = Promise.resolve();

function enqueue(job) {
  const next = writeQueue.then(job, job);
  writeQueue = next.then(
    () => undefined,
    (err) => { console.warn('[FocusGuard] history write failed', err); },
  );
  return next;
}

/** Merge a set of deltas into the bucket for the day `at` falls in. */
export function addToDay(deltas, at = Date.now()) {
  return enqueue(async () => {
    const history = await loadHistory();
    const key = dayKey(at);
    const day = { ...BLANK_DAY, ...(history[key] || {}) };
    day.sites = { ...(day.sites || {}) };

    for (const field of NUMERIC_FIELDS) {
      const delta = Number(deltas?.[field]) || 0;
      if (delta > 0) day[field] = (Number(day[field]) || 0) + delta;
    }
    for (const [host, ms] of Object.entries(deltas?.sites || {})) {
      const delta = Number(ms) || 0;
      if (delta > 0) day.sites[host] = (Number(day.sites[host]) || 0) + delta;
    }

    history[key] = day;
    prune(history, at);
    await chrome.storage.local.set({ [KEY]: history });
    return day;
  });
}

/** Drop buckets older than the retention window so storage can't grow forever. */
function prune(history, at) {
  const cutoff = dayKey(at - RETAIN_DAYS * 86400000);
  for (const key of Object.keys(history)) {
    // YYYY-MM-DD sorts lexicographically, so a string compare is a date compare.
    if (key < cutoff) delete history[key];
  }
}

export function clearHistory() {
  return enqueue(() => chrome.storage.local.set({ [KEY]: {} }));
}

/** Oldest-first array of the last `n` days, including days with no activity. */
export function lastNDays(history, n, endTs = Date.now()) {
  const out = [];
  const end = new Date(endTs);
  end.setHours(12, 0, 0, 0); // midday avoids DST shifts eating a day
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(end.getTime() - i * 86400000);
    const key = dayKey(d.getTime());
    out.push({ key, date: d, ...BLANK_DAY, ...(history[key] || {}) });
  }
  return out;
}

/** Sum a set of day buckets into one. */
export function totalDays(days) {
  const total = { ...BLANK_DAY, sites: {} };
  for (const day of days) {
    for (const field of NUMERIC_FIELDS) total[field] += Number(day[field]) || 0;
    for (const [host, ms] of Object.entries(day.sites || {})) {
      total.sites[host] = (total.sites[host] || 0) + (Number(ms) || 0);
    }
  }
  return total;
}

/** Hostnames sorted by time wasted, descending. */
export function topSites(day, limit = 6) {
  return Object.entries(day.sites || {})
    .map(([host, ms]) => ({ host, ms: Number(ms) || 0 }))
    .filter((s) => s.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

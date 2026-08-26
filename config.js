/**
 * Shared configuration, defaults and small helpers.
 * Imported by the service worker, popup, options page and offscreen document.
 */

export const IDLE_DETECTION_SECONDS = 15; // chrome.idle minimum is 15

/**
 * Sites that eat study sessions. Deliberately opinionated so the feature works
 * out of the box; the options page lets you edit the list.
 */
export const STARTER_DISTRACTIONS = [
  'youtube.com',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'reddit.com',
  'tiktok.com',
  'snapchat.com',
  'netflix.com',
  'primevideo.com',
  'hotstar.com',
  'jiocinema.com',
  'twitch.tv',
  'discord.com',
  'pinterest.com',
  'quora.com',
  '9gag.com',
  'web.whatsapp.com',
];

export const DEFAULTS = {
  // --- phone alert ---
  ntfyServer: 'https://ntfy.sh',
  ntfyTopic: '',

  // --- timing (seconds) ---
  awaySeconds: 120,      // how long you may be absent before the phone rings
  repeatSeconds: 120,    // how often it rings again while you stay away
  maxRepeats: 5,         // 0 = keep ringing until you come back
  graceSeconds: 30,      // quiet window right after you press Start

  // --- detection ---
  // Off on a fresh install. The camera is the strongest signal but it is also
  // the most invasive thing this extension can ask for, so it stays untouched
  // until someone deliberately turns it on.
  useCamera: false,
  cameraSensitivity: 2,  // 1 = strict (less false "present"), 3 = twitchy

  // --- breaks ---
  breakMinutes: 10,      // length offered by default in the popup

  // --- distraction ---
  distractMode: 'notify',      // 'off' | 'track' | 'notify' | 'block'
  distractSites: STARTER_DISTRACTIONS,
  distractGraceSeconds: 20,    // quick lookups shouldn't count (notify mode)
  distractRepeatSeconds: 120,  // don't nag more often than this
  distractAllowMinutes: 5,     // length of the "I actually need this" escape

  // --- extras ---
  desktopNotify: true,   // also raise a desktop notification
  notifyOnReturn: false, // push a short "welcome back" when you sit down again
};

export const SENSITIVITY = {
  // fraction of the downscaled frame that must change to count as movement
  1: { changedFraction: 0.010, confirmHits: 3 },
  2: { changedFraction: 0.005, confirmHits: 2 },
  3: { changedFraction: 0.002, confirmHits: 2 },
};

export async function getConfig() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  const cfg = { ...DEFAULTS, ...stored };
  // A corrupted or hand-edited list must not break the watcher.
  if (!Array.isArray(cfg.distractSites)) cfg.distractSites = STARTER_DISTRACTIONS;
  return cfg;
}

export async function setConfig(patch) {
  await chrome.storage.sync.set(patch);
}

/** Human-readable duration: 95000 -> "1m 35s" */
export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Compact form for the stats page, where seconds are noise: "2h 5m", "40m" */
export function fmtHours(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

export function randomTopic() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
  return `focusguard-${suffix}`;
}

/** Strip trailing slashes so `${server}/${topic}` never doubles up. */
export function ntfyUrl(server, topic) {
  const base = String(server || DEFAULTS.ntfyServer).trim().replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(String(topic || '').trim())}`;
}

/**
 * HTTP header values must be Latin-1. Titles are user-visible so scrub them
 * rather than letting fetch() throw on an em dash or emoji.
 */
export function asciiHeader(value) {
  return String(value).replace(/[^\x20-\x7E]/g, '').trim() || 'Focus Guard';
}

// ------------------------------------------------------------ site matching

/**
 * Hostname of a tab URL, lowercased and stripped of `www.`.
 * Returns '' for anything that isn't a normal web page, so internal pages
 * (chrome://, the extension's own pages, file://) can never count as a
 * distraction and can never be blocked.
 */
export function hostOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Normalise whatever the user typed into a bare hostname. */
export function normaliseSite(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  s = s.replace(/^\*\./, '').replace(/:\d+$/, '');
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
}

/**
 * True if `host` is the listed site or a subdomain of it, so one entry of
 * `youtube.com` also covers `m.youtube.com` and `music.youtube.com`.
 */
export function isDistracting(host, sites) {
  if (!host || !Array.isArray(sites)) return false;
  for (const raw of sites) {
    const site = String(raw || '').trim().toLowerCase();
    if (!site) continue;
    if (host === site || host.endsWith(`.${site}`)) return true;
  }
  return false;
}

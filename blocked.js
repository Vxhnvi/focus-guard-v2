/**
 * The page a distracting tab gets redirected to in block mode.
 *
 * The escape hatch is deliberate. A blocker with no way out gets uninstalled
 * the first time it eats a legitimate lecture link, so instead this grants a
 * short, counted reprieve and says so.
 */

import { fmtDuration } from './config.js';

const el = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const host = (params.get('host') || '').toLowerCase();
const original = params.get('url') || '';

el('host').textContent = host || 'This site';
document.title = host ? `${host} is blocked` : 'Blocked while you study';

function ask(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      void chrome.runtime.lastError;
      resolve(res || null);
    });
  });
}

async function showStats() {
  const state = await ask({ type: 'getState' });
  if (!state?.session?.active) return;
  el('focused').textContent = fmtDuration(state.session.focusMs);
  el('blocks').textContent = String(state.session.blocks || 0);
  el('stats').hidden = false;
  const mins = state.cfg?.distractAllowMinutes || 5;
  el('allow').textContent = `I need this - allow ${mins} min`;
}

el('close').addEventListener('click', () => {
  // Falls back to a blank tab if Chrome refuses to close the last one.
  window.close();
  setTimeout(() => { location.replace('about:blank'); }, 150);
});

el('allow').addEventListener('click', async () => {
  el('allow').disabled = true;
  await ask({ type: 'allowSite', host });
  // Only http(s) came in here, but re-check rather than trusting the query.
  const safe = /^https?:\/\//i.test(original) ? original : `https://${host}/`;
  location.replace(safe);
});

showStats();

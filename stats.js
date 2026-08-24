/**
 * The stats page.
 *
 * The bar chart is hand-drawn SVG. Manifest V3 forbids loading remote scripts,
 * so a charting library would have to be vendored in wholesale for what amounts
 * to fourteen rectangles.
 */

import { fmtHours } from './config.js';
import { loadHistory, lastNDays, totalDays, topSites, clearHistory, dayKey } from './history.js';

const el = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/** Round a millisecond total up to a tidy axis maximum. */
function niceCeil(ms) {
  const steps = [15, 30, 45, 60, 90, 120, 180, 240, 360, 480, 600, 720];
  const mins = ms / 60000;
  for (const step of steps) if (mins <= step) return step * 60000;
  return Math.ceil(mins / 120) * 120 * 60000;
}

function renderChart(days) {
  const wrap = el('chart');
  wrap.textContent = '';

  const W = 580, H = 176, L = 44, R = 8, T = 10, B = 26;
  const plotW = W - L - R;
  const plotH = H - T - B;
  const max = niceCeil(Math.max(...days.map((d) => d.focusMs + d.breakMs), 60000));

  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`,
    width: '100%',
    height: H,
    role: 'img',
    'aria-label': 'Focus time over the last fourteen days',
  });

  // Horizontal gridlines and their labels.
  for (const frac of [0, 0.5, 1]) {
    const y = T + plotH - frac * plotH;
    root.appendChild(svg('line', {
      x1: L, y1: y, x2: W - R, y2: y,
      stroke: frac === 0 ? '#d1d5db' : '#eceef2', 'stroke-width': 1,
    }));
    const label = svg('text', {
      x: L - 7, y: y + 3.5, 'text-anchor': 'end',
      fill: '#9ca3af', 'font-size': 9.5,
    });
    label.textContent = frac === 0 ? '0' : fmtHours(max * frac);
    root.appendChild(label);
  }

  const slot = plotW / days.length;
  const barW = Math.min(26, slot * 0.62);
  const todayKey = dayKey();

  days.forEach((day, i) => {
    const x = L + slot * i + (slot - barW) / 2;
    const distracted = Math.min(day.distractedMs, day.focusMs);
    const clean = Math.max(0, day.focusMs - distracted);
    const isToday = day.key === todayKey;

    // Each day gets its own group so the <title> below scopes to that bar. A
    // <title> parented to the <svg> would instead become the whole chart's
    // accessible name, and fourteen of them would fight over it.
    const group = svg('g');

    const segments = [
      { ms: clean, fill: '#4f46e5' },
      { ms: distracted, fill: '#f59e0b' },
      { ms: day.breakMs, fill: '#cbd5e1' },
    ];

    let cursor = T + plotH;
    let drewAnything = false;
    for (const seg of segments) {
      if (seg.ms <= 0) continue;
      const h = Math.max(1.5, (seg.ms / max) * plotH);
      cursor -= h;
      group.appendChild(svg('rect', {
        x, y: cursor, width: barW, height: h, fill: seg.fill,
      }));
      drewAnything = true;
    }

    if (!drewAnything) {
      // An empty day still gets a stub, so gaps read as "nothing" not "missing".
      group.appendChild(svg('rect', {
        x, y: T + plotH - 2, width: barW, height: 2, fill: '#e5e7eb',
      }));
    }

    const tip = svg('title');
    tip.textContent =
      `${day.date.toDateString()}\n` +
      `focused ${fmtHours(day.focusMs)} (${fmtHours(distracted)} distracted)\n` +
      `breaks ${fmtHours(day.breakMs)}, walked off ${day.awayCount}x`;
    group.appendChild(tip);
    root.appendChild(group);

    const letter = svg('text', {
      x: x + barW / 2, y: H - 9, 'text-anchor': 'middle',
      'font-size': 9.5, fill: isToday ? '#4f46e5' : '#9ca3af',
      'font-weight': isToday ? 700 : 400,
    });
    letter.textContent = DAY_LETTERS[day.date.getDay()];
    root.appendChild(letter);
  });

  wrap.appendChild(root);
}

function renderSites(total) {
  const box = el('sites');
  box.textContent = '';
  const sites = topSites(total, 8);

  if (!sites.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent =
      'No time logged on any listed distracting site in the last 14 days. Either you are focused, or the list needs more entries.';
    box.appendChild(empty);
    return;
  }

  const worst = sites[0].ms;
  for (const site of sites) {
    const row = document.createElement('div');
    row.className = 'sitebar';

    const name = document.createElement('span');
    name.className = 'host';
    name.textContent = site.host;

    const track = document.createElement('span');
    track.className = 'track';
    const fill = document.createElement('i');
    fill.style.width = `${Math.max(2, (site.ms / worst) * 100)}%`;
    track.appendChild(fill);

    const time = document.createElement('b');
    time.textContent = fmtHours(site.ms);

    row.append(name, track, time);
    box.appendChild(row);
  }
}

function renderTable(days) {
  const table = el('table');
  table.textContent = '';

  const head = document.createElement('tr');
  for (const label of ['Day', 'Focused', 'Distracted', 'Breaks', 'Walked off', 'Sessions']) {
    const th = document.createElement('th');
    th.textContent = label;
    head.appendChild(th);
  }
  table.appendChild(head);

  const todayKey = dayKey();
  for (const day of [...days].reverse()) {
    const tr = document.createElement('tr');
    if (day.key === todayKey) tr.className = 'today';

    const cells = [
      day.key === todayKey
        ? 'Today'
        : day.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
      day.focusMs ? fmtHours(day.focusMs) : '-',
      day.distractedMs ? fmtHours(day.distractedMs) : '-',
      day.breakMs ? `${fmtHours(day.breakMs)} (${day.breaks})` : '-',
      day.awayCount ? String(day.awayCount) : '-',
      day.sessions ? String(day.sessions) : '-',
    ];
    cells.forEach((text, i) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (i === 2 && day.distractedMs) td.className = 'warnv';
      tr.appendChild(td);
    });
    table.appendChild(tr);
  }
}

function renderSummary(days) {
  const today = days[days.length - 1];
  const week = totalDays(days.slice(-7));

  el('todayFocus').textContent = today.focusMs ? fmtHours(today.focusMs) : '0m';
  el('todaySub').textContent = today.sessions
    ? `${today.sessions} session${today.sessions === 1 ? '' : 's'}, ${fmtHours(today.breakMs)} on breaks`
    : 'no sessions yet today';

  el('weekFocus').textContent = week.focusMs ? fmtHours(week.focusMs) : '0m';
  const activeDays = days.slice(-7).filter((d) => d.focusMs > 0).length;
  el('weekSub').textContent = activeDays
    ? `${activeDays} of the last 7 days, ${fmtHours(week.focusMs / Math.max(activeDays, 1))} average`
    : 'last 7 days';

  el('todayDistract').textContent = today.distractedMs ? fmtHours(today.distractedMs) : '0m';
  const share = today.focusMs > 0 ? Math.round((today.distractedMs / today.focusMs) * 100) : 0;
  el('distractSub').textContent = today.distractedMs
    ? `${share}% of today's session time${today.blocks ? `, ${today.blocks} blocked` : ''}`
    : 'nothing logged on listed sites';

  el('todayAway').textContent = String(today.awayCount || 0);
  el('awaySub').textContent = today.alerts
    ? `${today.alerts} alert${today.alerts === 1 ? '' : 's'} sent to your phone`
    : 'no alerts needed';
}

async function render() {
  const history = await loadHistory();
  const days = lastNDays(history, 14);
  renderSummary(days);
  renderChart(days);
  renderSites(totalDays(days));
  renderTable(days);
}

el('reset').addEventListener('click', async () => {
  if (!confirm('Delete all recorded study history? This cannot be undone.')) return;
  await clearHistory();
  el('resetOk').hidden = false;
  await render();
  setTimeout(() => { el('resetOk').hidden = true; }, 2500);
});

el('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

render();
// Cheap live-ish updates while a session is running in the background.
setInterval(render, 30_000);

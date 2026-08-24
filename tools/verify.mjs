/**
 * Static integrity check for the extension folder.
 *
 * Catches the class of mistake that unit tests can't see because it only shows
 * up once Chrome loads the thing: a typo'd element id, a stylesheet that isn't
 * there, an import pointing at a file that was renamed, a manifest listing a
 * missing icon.
 *
 * Run with:  node tools/verify.mjs
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { writeFileSync, mkdtempSync } from 'node:fs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const problems = [];
const notes = [];
const fail = (where, msg) => problems.push(`${where}: ${msg}`);
const note = (msg) => notes.push(msg);

const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const has = (p) => existsSync(join(ROOT, p));

function walk(dir, out = []) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(rel, out);
    } else {
      out.push(rel);
    }
  }
  return out;
}

const files = walk('.');
const jsFiles = files.filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
const htmlFiles = files.filter((f) => f.endsWith('.html'));

// ------------------------------------------------------------ 1. JS syntax
//
// node --check only parses .mjs as a module, and these are ES modules loaded by
// Chrome as type="module", so stage each one under an .mjs name to parse it.

const stage = mkdtempSync(join(tmpdir(), 'fg-verify-'));
for (const file of jsFiles) {
  const staged = join(stage, file.replace(/[\\/]/g, '_').replace(/\.js$/, '.mjs'));
  writeFileSync(staged, read(file));
  try {
    execFileSync(process.execPath, ['--check', staged], { stdio: 'pipe' });
  } catch (err) {
    fail(file, `syntax error\n    ${String(err.stderr || err).split('\n').slice(0, 4).join('\n    ')}`);
  }
}
note(`parsed ${jsFiles.length} JavaScript files`);

// ---------------------------------------------------------- 2. JS imports

let importCount = 0;
for (const file of jsFiles) {
  const src = read(file);
  const base = dirname(file) === '.' ? '' : `${dirname(file)}/`;
  for (const m of src.matchAll(/^\s*(?:import|export)[^'"]*from\s+['"](\.[^'"]+)['"]/gm)) {
    importCount++;
    const target = `${base}${m[1]}`.replace(/^\.\//, '');
    const normalised = resolve('/', target).slice(1);
    if (!has(normalised)) fail(file, `imports missing file "${m[1]}"`);
  }
}
note(`resolved ${importCount} local imports`);

// ------------------------------------------- 3. HTML assets and element ids

const idsByHtml = new Map();
const scriptsByHtml = new Map();

for (const file of htmlFiles) {
  const src = read(file);
  const base = dirname(file) === '.' ? '' : `${dirname(file)}/`;

  // Every local src=/href= must exist.
  for (const m of src.matchAll(/(?:src|href)="([^"#][^"]*)"/g)) {
    const ref = m[1];
    if (/^(https?:|data:|mailto:|chrome)/.test(ref) || ref === '#') continue;
    const target = `${base}${ref}`.replace(/^\.\//, '').split(/[?#]/)[0];
    if (!has(target)) fail(file, `references missing asset "${ref}"`);
  }

  // Duplicate ids are legal HTML but make getElementById a coin toss.
  const ids = [];
  for (const m of src.matchAll(/\bid="([^"]+)"/g)) ids.push(m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) fail(file, `duplicate element ids: ${[...new Set(dupes)].join(', ')}`);
  idsByHtml.set(file, new Set(ids));

  const scripts = [];
  for (const m of src.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)) scripts.push(m[1]);
  scriptsByHtml.set(file, scripts);

  // MV3's content security policy rejects inline script outright.
  const inline = src.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g);
  if (inline) fail(file, `${inline.length} inline <script> block(s) - blocked by the MV3 CSP`);
  if (/\son(click|change|input|load|submit)=/i.test(src)) {
    fail(file, 'inline event handler attribute - blocked by the MV3 CSP');
  }
}

// Pair each script with the page that loads it, then check every id it pokes at
// actually exists there. A typo here is invisible until the page throws.
let idChecks = 0;
for (const [html, scripts] of scriptsByHtml) {
  const ids = idsByHtml.get(html);
  for (const script of scripts) {
    const path = script.replace(/^\.\//, '');
    if (!has(path)) continue;
    const src = read(path);
    for (const m of src.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) {
      idChecks++;
      if (!ids.has(m[1])) fail(path, `getElementById('${m[1]}') has no match in ${html}`);
    }
    // el('x') is the shorthand used throughout these files.
    for (const m of src.matchAll(/\bel\(\s*'([^']+)'\s*\)/g)) {
      idChecks++;
      if (!ids.has(m[1])) fail(path, `el('${m[1]}') has no match in ${html}`);
    }
  }
}
note(`checked ${idChecks} element id references against their pages`);

// -------------------------------------------------------------- 4. manifest

let manifest = null;
try {
  manifest = JSON.parse(read('manifest.json'));
} catch (err) {
  fail('manifest.json', `is not valid JSON: ${err.message}`);
}

if (manifest) {
  if (manifest.manifest_version !== 3) fail('manifest.json', 'manifest_version must be 3');

  const refs = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    manifest.options_page,
    manifest.options_ui?.page,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.web_accessible_resources || []).flatMap((r) => r.resources || []),
  ].filter(Boolean);

  for (const ref of refs) {
    if (ref.includes('*')) continue;
    if (!has(ref)) fail('manifest.json', `references missing file "${ref}"`);
  }

  if (manifest.background?.service_worker && manifest.background.type !== 'module') {
    fail('manifest.json', 'service worker uses import, so background.type must be "module"');
  }

  // Every chrome.<api> the code touches needs either a permission or to be
  // permission-free. Flag the ones that definitely need declaring.
  const NEEDS_PERMISSION = {
    'chrome.alarms': 'alarms',
    'chrome.idle': 'idle',
    'chrome.notifications': 'notifications',
    'chrome.offscreen': 'offscreen',
    'chrome.storage': 'storage',
    'chrome.tabs.query': 'tabs',
  };
  const allCode = jsFiles.map(read).join('\n');
  const granted = new Set(manifest.permissions || []);
  for (const [api, perm] of Object.entries(NEEDS_PERMISSION)) {
    if (allCode.includes(api) && !granted.has(perm)) {
      fail('manifest.json', `code calls ${api} but "${perm}" is not in permissions`);
    }
  }
  for (const perm of granted) {
    const api = Object.entries(NEEDS_PERMISSION).find(([, p]) => p === perm)?.[0];
    if (api && !allCode.includes(api)) note(`permission "${perm}" is declared but unused`);
  }

  // storage.session is only readable from the worker unless it's opened up, and
  // the popup/stats pages read it through messages, so no note needed there.
  note(`manifest v${manifest.version}, permissions: ${[...granted].join(', ')}`);
}

// ------------------------------------------ 5. config keys actually exist

const configSrc = read('config.js');
const defaultKeys = new Set(
  [...configSrc.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]),
);
const uiFiles = ['popup.js', 'options.js', 'background.js', 'offscreen.js', 'blocked.js'];
for (const file of uiFiles) {
  if (!has(file)) continue;
  for (const m of read(file).matchAll(/\bcfg\??\.(\w+)/g)) {
    if (!defaultKeys.has(m[1])) fail(file, `reads cfg.${m[1]}, which is not in DEFAULTS`);
  }
}
note(`cross-checked config keys against ${defaultKeys.size} DEFAULTS entries`);

// ------------------------------------------------------- 6. icons are real

for (const size of [16, 32, 48, 128]) {
  const path = `icons/icon${size}.png`;
  if (!has(path)) { fail(path, 'missing'); continue; }
  const buf = readFileSync(join(ROOT, path));
  if (buf.subarray(1, 4).toString() !== 'PNG') fail(path, 'is not a PNG');
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== size || h !== size) fail(path, `is ${w}x${h}, expected ${size}x${size}`);
}
note('icons present and correctly sized');

// -------------------------------------------------------------------- report

const line = '-'.repeat(66);
console.log(`extension integrity\n${line}`);
for (const n of notes) console.log(`  ok    ${n}`);
if (problems.length) {
  console.log(line);
  for (const p of problems) console.log(`  FAIL  ${p}`);
}
console.log(line);
console.log(problems.length ? `  ${problems.length} problem(s) found` : '  no problems found');
process.exit(problems.length ? 1 : 0);

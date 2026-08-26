/**
 * Dumps encoded QR matrices as JSON lines, one per input string.
 *
 * Exists so tools/check_qr_scan.py can feed real images to a real scanner
 * without reimplementing anything. Reads one payload per line on stdin, or
 * uses a built-in set of ntfy-shaped URLs when stdin is empty.
 */

import { encodeQR, _internals } from '../qr.js';

const DEFAULTS = [
  'https://ntfy.sh/fg-a1b2c3d4',
  'https://ntfy.sh/focusguard-7f3k9m2q',
  'https://ntfy.sh/focusguard-study-alarm-2026-abcdefgh',
  `https://ntfy.sh/${'topic-'.repeat(5)}end`,
  `https://study.example.org:8443/${'x'.repeat(60)}`,
  // One at the exact ceiling of each version, so every size gets scanned.
  ...[1, 2, 3, 4, 5, 6].map((v) =>
    Array.from({ length: _internals.byteModeCapacity(v) }, (_, i) =>
      String.fromCharCode(33 + ((i * 7 + v) % 94)),
    ).join(''),
  ),
];

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let out = '';
  for await (const chunk of process.stdin) out += chunk;
  return out;
}

const raw = await readStdin();
const payloads = raw.trim() ? raw.split('\n').filter(Boolean) : DEFAULTS;

for (const text of payloads) {
  const { size, modules, version, mask } = encodeQR(text);
  process.stdout.write(
    `${JSON.stringify({ text, size, version, mask, modules: Array.from(modules) })}\n`,
  );
}

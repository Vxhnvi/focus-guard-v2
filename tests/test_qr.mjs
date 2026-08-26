/**
 * Correctness test for qr.js.
 *
 * A QR code that is structurally *plausible* but subtly wrong looks perfectly
 * fine on screen and simply refuses to scan, which is the worst kind of bug to
 * ship: it fails on someone else's phone, silently, after they have already
 * decided the extension is broken. So nothing here trusts the encoder's own
 * view of its output.
 *
 * The strategy is independent re-derivation:
 *
 *   - The Reed-Solomon generator is pinned mathematically. A monic polynomial
 *     of degree d with d given roots is unique, so checking degree, monic-ness
 *     and the roots leaves exactly one possible polynomial.
 *   - Every error-correction block is verified by syndrome, i.e. the defining
 *     property of a valid codeword, computed by Horner rather than by division.
 *   - The function patterns, the data walk and the format-information layout
 *     are written again here, from the specification, and the two independent
 *     implementations have to agree.
 *   - Format information is additionally checked against the 32 published bit
 *     strings from the standard's table, which is knowledge from outside this
 *     codebase.
 *   - Finally every symbol is decoded back to its input the way a scanner does
 *     it: read the format, recover the mask, unmask, de-interleave, parse.
 *
 * The mask index is deliberately never taken from encodeQR's return value when
 * decoding - it is read out of the matrix, so a wrongly written format block
 * cannot hide.
 */

import { encodeQR, qrToSvg, formatBits, _internals } from '../qr.js';

const {
  LEVEL_M,
  sizeOf,
  dataCapacity,
  byteModeCapacity,
  smallestVersion,
  encodeData,
  buildCodewords,
  rsEncode,
  rsGenerator,
  gfMul,
  MASKS,
  ECC_INDICATOR_M,
} = _internals;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  return Boolean(ok);
}
/** Collapse a whole family of assertions into one line of output. */
function checkAll(name, items, fn) {
  const bad = [];
  for (const item of items) {
    let ok = false;
    let why = '';
    try {
      const r = fn(item);
      ok = r === true || r?.ok === true;
      why = r?.why || '';
    } catch (err) {
      why = String(err?.message || err);
    }
    if (!ok) bad.push(`${JSON.stringify(item)}${why ? `: ${why}` : ''}`);
  }
  return check(
    name,
    bad.length === 0,
    bad.length ? `${bad.length}/${items.length} failed - ${bad.slice(0, 3).join('; ')}` : '',
  );
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const VERSIONS = range(1, 6);

// ===========================================================================
// 1. The field
// ===========================================================================
//
// gfMul is the foundation everything else stands on, so check the field axioms
// rather than a couple of sample products.

const alphaPow = (k) => {
  let v = 1;
  for (let i = 0; i < k; i++) v = gfMul(v, 2);
  return v;
};

check('GF(256): 1 is the multiplicative identity', range(0, 255).every((a) => gfMul(a, 1) === a));
check('GF(256): 0 annihilates', range(0, 255).every((a) => gfMul(a, 0) === 0));
check(
  'GF(256): multiplication commutes',
  range(0, 255).every((a) => range(0, 255).every((b) => gfMul(a, b) === gfMul(b, a))),
);
check(
  'GF(256): distributes over addition',
  range(1, 255).every((a) =>
    range(1, 255).every((b) => gfMul(a, b ^ 7) === (gfMul(a, b) ^ gfMul(a, 7))),
  ),
);
check(
  'GF(256): every non-zero element is invertible',
  range(1, 255).every((a) => range(1, 255).some((b) => gfMul(a, b) === 1)),
);

// alpha = 2 must generate the whole group, which is what makes 0x11D primitive.
const orbit = new Set();
for (let k = 0; k < 255; k++) orbit.add(alphaPow(k));
check('GF(256): alpha=2 is primitive (order 255)', orbit.size === 255 && alphaPow(255) === 1);

// ===========================================================================
// 2. Reed-Solomon
// ===========================================================================

const evalPoly = (coeffs, x) => coeffs.reduce((acc, c) => gfMul(acc, x) ^ c, 0);
const DEGREES = [...new Set(VERSIONS.map((v) => LEVEL_M[v].eccPerBlock))].sort((a, b) => a - b);

checkAll('RS generator has the right degree and is monic', DEGREES, (d) => {
  const g = rsGenerator(d);
  return g.length === d + 1 && g[0] === 1;
});

// Degree + monic + these d roots pins the polynomial uniquely, so this is a
// complete specification of the generator, not a spot check.
checkAll('RS generator vanishes at alpha^0..alpha^(d-1)', DEGREES, (d) => {
  const g = rsGenerator(d);
  const bad = range(0, d - 1).filter((i) => evalPoly(g, alphaPow(i)) !== 0);
  return bad.length ? { ok: false, why: `non-zero at alpha^${bad.join(',alpha^')}` } : true;
});

// Independent anchor: the degree-10 generator as published in the standard's
// annex, written as exponents of alpha.
const GEN10_ALPHA = [0, 251, 67, 46, 61, 118, 70, 64, 94, 32, 45];
check(
  'RS generator for 10 ECC codewords matches the published coefficients',
  rsGenerator(10).every((c, i) => c === alphaPow(GEN10_ALPHA[i])),
  `got ${rsGenerator(10).join(',')}`,
);

// A systematic RS codeword is by definition a multiple of the generator, so it
// must vanish at every root. Checked on real payloads further down too.
checkAll('rsEncode produces codewords divisible by the generator', DEGREES, (d) => {
  const data = range(0, 20).map((i) => (i * 37 + 11) & 0xff);
  const word = [...data, ...rsEncode(data, d)];
  const bad = range(0, d - 1).filter((i) => evalPoly(word, alphaPow(i)) !== 0);
  return bad.length ? { ok: false, why: `syndrome ${bad.length} non-zero` } : true;
});

check('rsEncode returns exactly d parity codewords', DEGREES.every((d) => rsEncode([1, 2, 3], d).length === d));

// ===========================================================================
// 3. Capacity tables versus the geometry
// ===========================================================================
//
// The codeword totals are transcribed constants, and transcription is exactly
// where a hand-written encoder goes wrong. They can be cross-checked though:
// the modules a symbol has left over after every function pattern is drawn must
// be 8 * total, plus the 7 remainder bits that versions 2-6 carry.

/**
 * Which modules are function patterns, derived from the specification rather
 * than from qr.js. Used for masking, for the data walk, and as the yardstick
 * for the capacity tables.
 */
function functionMap(version) {
  const n = sizeOf(version);
  const used = Array.from({ length: n }, () => new Array(n).fill(false));
  const mark = (x, y) => {
    if (x >= 0 && y >= 0 && x < n && y < n) used[y][x] = true;
  };

  // Three finders, each with its separator: an 8x8 block in each corner
  // except the bottom-right.
  for (const [ox, oy] of [[0, 0], [n - 8, 0], [0, n - 8]]) {
    for (let dy = 0; dy < 8; dy++) for (let dx = 0; dx < 8; dx++) mark(ox + dx, oy + dy);
  }
  // Timing patterns, spanning the gap between the finders.
  for (let i = 8; i <= n - 9; i++) {
    mark(i, 6);
    mark(6, i);
  }
  // Versions 2-6 carry exactly one alignment pattern, in the bottom right.
  if (version >= 2) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(n - 7 + dx, n - 7 + dy);
  }
  // Format information, both copies, plus the module that is always dark.
  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) {
    mark(8, n - 1 - i);
    mark(n - 1 - i, 8);
  }
  return { n, used };
}

const remainderBits = (version) => (version === 1 ? 0 : 7);

checkAll('free module count matches the codeword total', VERSIONS, (v) => {
  const { n, used } = functionMap(v);
  let free = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!used[y][x]) free++;
  const want = LEVEL_M[v].total * 8 + remainderBits(v);
  return free === want ? true : { ok: false, why: `${free} free, expected ${want}` };
});

checkAll('data capacity equals total minus error correction', VERSIONS, (v) => {
  const { total, eccPerBlock, blocks } = LEVEL_M[v];
  return dataCapacity(v) === total - eccPerBlock * blocks && byteModeCapacity(v) === dataCapacity(v) - 2;
});

checkAll('blocks divide the data evenly at level M for versions 1-6', VERSIONS, (v) => {
  // Not true in general across the standard, but it is true here - so if a
  // future version is added and this trips, the uneven-block path in
  // buildCodewords has just been used for the first time and wants attention.
  const { blocks } = LEVEL_M[v];
  return dataCapacity(v) % blocks === 0;
});

checkAll('smallestVersion picks the tightest fit', VERSIONS, (v) => {
  const cap = byteModeCapacity(v);
  if (smallestVersion(cap) !== v) return { ok: false, why: `${cap} bytes chose v${smallestVersion(cap)}` };
  if (v < 6 && smallestVersion(cap + 1) !== v + 1) {
    return { ok: false, why: `${cap + 1} bytes chose v${smallestVersion(cap + 1)}` };
  }
  return true;
});
check('over-long input is refused rather than silently truncated', (() => {
  try {
    encodeQR('x'.repeat(byteModeCapacity(6) + 1));
    return false;
  } catch {
    return true;
  }
})());

// ===========================================================================
// 4. Mask definitions
// ===========================================================================
//
// Written here in the standard's own (row, column) terms, against qr.js's
// (x, y) ones, because swapping those two is an easy and near-invisible error:
// four of the eight masks are symmetric and would still look correct.

const SPEC_MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];

check('there are eight mask patterns', MASKS.length === 8);
checkAll('mask patterns match the specification', range(0, 7), (m) => {
  for (let row = 0; row < 41; row++) {
    for (let col = 0; col < 41; col++) {
      // qr.js takes (x, y) = (column, row).
      if (MASKS[m](col, row) !== SPEC_MASKS[m](row, col)) {
        return { ok: false, why: `differs at row ${row}, col ${col}` };
      }
    }
  }
  return true;
});

// ===========================================================================
// 5. Format information
// ===========================================================================

/** The 32 format bit strings from the standard, most significant bit first. */
const FORMAT_TABLE = {
  // level L, indicator 01
  '01': [
    '111011111000100', '111001011110011', '111110110101010', '111100010011101',
    '110011000101111', '110001100011000', '110110001000001', '110100101110110',
  ],
  // level M, indicator 00
  '00': [
    '101010000010010', '101000100100101', '101111001111100', '101101101001011',
    '100010111111001', '100000011001110', '100111110010111', '100101010100000',
  ],
  // level Q, indicator 11
  '11': [
    '011010101011111', '011000001101000', '011111100110001', '011101000000110',
    '010010010110100', '010000110000011', '010111011011010', '010101111101101',
  ],
  // level H, indicator 10
  '10': [
    '001011010001001', '001001110111110', '001110011100111', '001100111010000',
    '000011101100010', '000001001010101', '000110100001100', '000100000111011',
  ],
};

const bits15 = (v) => v.toString(2).padStart(15, '0');

checkAll(
  'format information matches all 32 published bit strings',
  Object.keys(FORMAT_TABLE).flatMap((lvl) => range(0, 7).map((m) => `${lvl}/${m}`)),
  (key) => {
    const [lvl, m] = key.split('/');
    const got = bits15(formatBits(parseInt(lvl, 2), Number(m)));
    const want = FORMAT_TABLE[lvl][Number(m)];
    return got === want ? true : { ok: false, why: `got ${got}, want ${want}` };
  },
);

check('level M uses format indicator 00', ECC_INDICATOR_M === 0b00);

const BCH_GENERATOR = 0b10100110111;
const FORMAT_MASK = 0b101010000010010;

/** Zero for any well-formed format block. What a scanner checks. */
function bchRemainder(fifteenBits) {
  let rem = fifteenBits;
  for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= BCH_GENERATOR << (i - 10);
  return rem;
}

check(
  'every published format string is a valid BCH codeword',
  Object.values(FORMAT_TABLE)
    .flat()
    .every((s) => bchRemainder(parseInt(s, 2) ^ FORMAT_MASK) === 0),
);

/**
 * Where the 15 format bits live, bit 0 first, written from the specification.
 * Copy one wraps the top-left finder: down column 8, then leftward along row 8,
 * stepping over the timing module at column 6. Copy two is split between the
 * top-right and bottom-left corners.
 */
function formatPositions(n) {
  const copy1 = [];
  const copy2 = [];
  for (let i = 0; i < 15; i++) {
    if (i < 6) copy1.push([8, i]);
    else if (i === 6) copy1.push([8, 7]);
    else if (i === 7) copy1.push([8, 8]);
    else if (i === 8) copy1.push([7, 8]);
    else copy1.push([14 - i, 8]);

    if (i < 8) copy2.push([n - 1 - i, 8]);
    else copy2.push([8, n - 15 + i]);
  }
  return { copy1, copy2 };
}

// The two copies together must cover the reserved format region exactly: no bit
// landing on a timing module, no reserved module left unwritten.
checkAll('format bits cover exactly the reserved format region', VERSIONS, (v) => {
  const n = sizeOf(v);
  const { copy1, copy2 } = formatPositions(n);
  const got = new Set([...copy1, ...copy2].map(([x, y]) => `${x},${y}`));
  const want = new Set();
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) want.add(`8,${i}`);
    if (i !== 6) want.add(`${i},8`);
  }
  for (let i = 0; i < 8; i++) want.add(`${n - 1 - i},8`);
  for (let i = 0; i < 7; i++) want.add(`8,${n - 1 - i}`); // n-8 is the always-dark module
  const missing = [...want].filter((k) => !got.has(k));
  const extra = [...got].filter((k) => !want.has(k));
  if (missing.length || extra.length) {
    return { ok: false, why: `missing ${missing.join(' ')} extra ${extra.join(' ')}` };
  }
  return true;
});

// ===========================================================================
// 6. Structure of a finished symbol
// ===========================================================================

function structuralProblems(sym) {
  const { size: n, modules, version } = sym;
  const at = (x, y) => modules[y * n + x];
  const bad = [];

  if (n !== sizeOf(version)) bad.push(`size ${n} wrong for v${version}`);

  // Finders: dark 7x7 ring, light ring inside it, dark 3x3 core. Plus the
  // light separator that stops the finder touching the data.
  for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const want = ring === 2 ? 0 : 1;
        if (at(ox + dx, oy + dy) !== want) bad.push(`finder@${ox},${oy} wrong at ${dx},${dy}`);
      }
    }
  }
  for (let i = 0; i < 8; i++) {
    if (at(7, i) !== 0 || at(i, 7) !== 0) bad.push('top-left separator not light');
    if (at(n - 8, i) !== 0 || at(n - 1 - i, 7) !== 0) bad.push('top-right separator not light');
    if (at(7, n - 1 - i) !== 0 || (i < 7 && at(i, n - 8) !== 0)) bad.push('bottom-left separator not light');
  }

  // Timing patterns must alternate, dark on even coordinates. Only checked
  // between the finders, since the finder edges are solid dark.
  for (let i = 6; i <= n - 7; i++) {
    const want = i % 2 === 0 ? 1 : 0;
    if (at(i, 6) !== want) bad.push(`horizontal timing broken at x=${i}`);
    if (at(6, i) !== want) bad.push(`vertical timing broken at y=${i}`);
  }

  // Alignment pattern: dark 5x5 ring, light ring, dark centre.
  if (version >= 2) {
    const c = n - 7;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const want = Math.max(Math.abs(dx), Math.abs(dy)) === 1 ? 0 : 1;
        if (at(c + dx, c + dy) !== want) bad.push(`alignment wrong at ${dx},${dy}`);
      }
    }
  }

  if (at(8, n - 8) !== 1) bad.push('the always-dark module is light');
  return bad;
}

// ===========================================================================
// 7. Decode it back, the way a scanner does
// ===========================================================================

/** Read the 15 bits of one format copy, bit 0 first. */
const readFormat = (at, positions) =>
  positions.reduce((acc, [x, y], i) => acc | (at(x, y) << i), 0);

function decode(text) {
  const sym = encodeQR(text);
  const { size: n, modules, version } = sym;
  const at = (x, y) => modules[y * n + x];

  const structural = structuralProblems(sym);
  if (structural.length) throw new Error(structural.slice(0, 2).join('; '));

  // --- format information, from the matrix, not from the encoder ----------
  const { copy1, copy2 } = formatPositions(n);
  const f1 = readFormat(at, copy1);
  const f2 = readFormat(at, copy2);
  if (f1 !== f2) throw new Error(`format copies disagree: ${bits15(f1)} vs ${bits15(f2)}`);
  if (bchRemainder(f1 ^ FORMAT_MASK) !== 0) throw new Error(`format fails BCH: ${bits15(f1)}`);
  const payloadBits = (f1 ^ FORMAT_MASK) >>> 10;
  const level = payloadBits >>> 3;
  const maskIndex = payloadBits & 0b111;
  if (level !== ECC_INDICATOR_M) throw new Error(`format says level ${level.toString(2)}, not M`);
  if (maskIndex !== sym.mask) throw new Error(`format says mask ${maskIndex}, encoder said ${sym.mask}`);

  // --- unmask, then walk the data ----------------------------------------
  const { used } = functionMap(version);
  const maskFn = SPEC_MASKS[maskIndex];
  const bits = [];
  let upward = true;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right = 5; // the vertical timing pattern is not a column
    for (let k = 0; k < n; k++) {
      const y = upward ? n - 1 - k : k;
      for (const x of [right, right - 1]) {
        if (used[y][x]) continue;
        bits.push(at(x, y) ^ (maskFn(y, x) ? 1 : 0));
      }
    }
    upward = !upward;
  }

  const { total, blocks, eccPerBlock } = LEVEL_M[version];
  if (bits.length !== total * 8 + remainderBits(version)) {
    throw new Error(`walked ${bits.length} modules, expected ${total * 8 + remainderBits(version)}`);
  }
  for (let i = total * 8; i < bits.length; i++) {
    if (bits[i] !== 0) throw new Error('remainder bits are not light');
  }

  const codewords = [];
  for (let i = 0; i < total * 8; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((acc, b) => (acc << 1) | b, 0));
  }

  // --- de-interleave ------------------------------------------------------
  const dataCount = total - eccPerBlock * blocks;
  const shortLen = Math.floor(dataCount / blocks);
  const longCount = dataCount % blocks;
  const lens = range(0, blocks - 1).map((i) => shortLen + (i >= blocks - longCount ? 1 : 0));
  const dataBlocks = lens.map(() => []);
  const eccBlocks = lens.map(() => []);
  let p = 0;
  for (let i = 0; i < Math.max(...lens); i++) {
    for (let b = 0; b < blocks; b++) if (i < lens[b]) dataBlocks[b].push(codewords[p++]);
  }
  for (let i = 0; i < eccPerBlock; i++) {
    for (let b = 0; b < blocks; b++) eccBlocks[b].push(codewords[p++]);
  }
  if (p !== codewords.length) throw new Error('de-interleaving did not consume every codeword');

  // Every block must be a genuine RS codeword. This is what buys the error
  // tolerance a scanner relies on; get the interleaving order wrong and the
  // syndromes light up even though the picture looks fine.
  for (let b = 0; b < blocks; b++) {
    const word = [...dataBlocks[b], ...eccBlocks[b]];
    for (let i = 0; i < eccPerBlock; i++) {
      if (evalPoly(word, alphaPow(i)) !== 0) throw new Error(`block ${b} fails syndrome ${i}`);
    }
  }

  // --- parse the data segment --------------------------------------------
  const data = dataBlocks.flat();
  let bitPos = 0;
  const take = (count) => {
    let v = 0;
    for (let i = 0; i < count; i++) {
      v = (v << 1) | ((data[bitPos >> 3] >>> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return v;
  };
  const mode = take(4);
  if (mode !== 0b0100) throw new Error(`mode is ${mode.toString(2)}, not byte mode`);
  const length = take(8);
  const bytes = new Uint8Array(range(1, length).map(() => take(8)));

  const termLen = Math.min(4, data.length * 8 - bitPos);
  if (take(termLen) !== 0) throw new Error('terminator is not zero');
  const align = (8 - (bitPos % 8)) % 8;
  if (align && take(align) !== 0) throw new Error('padding to the byte boundary is not zero');
  let padIndex = 0;
  while (bitPos < data.length * 8) {
    const want = padIndex % 2 === 0 ? 0xec : 0x11;
    const got = take(8);
    if (got !== want) throw new Error(`pad byte ${padIndex} is 0x${got.toString(16)}, want 0x${want.toString(16)}`);
    padIndex++;
  }

  return { text: new TextDecoder().decode(bytes), version, maskIndex, byteLength: length };
}

// --- realistic payloads ----------------------------------------------------

const NTFY_CASES = [
  'https://ntfy.sh/fg-a1b2c3d4',
  'https://ntfy.sh/focusguard-7f3k9m2q',
  'https://ntfy.sh/focusguard-study-alarm-2026-abcdefgh',
  `https://ntfy.sh/${'topic-'.repeat(5)}end`,
  `https://study.example.org:8443/${'x'.repeat(60)}`,
];

checkAll('realistic ntfy URLs survive a round trip', NTFY_CASES, (s) => {
  const got = decode(s);
  return got.text === s ? true : { ok: false, why: `decoded as ${JSON.stringify(got.text)}` };
});

// Every length from empty to the ceiling, so no capacity boundary or padding
// arrangement goes unexercised.
const lengths = range(0, byteModeCapacity(6));
const filler = (len) =>
  Array.from({ length: len }, (_, i) => String.fromCharCode(33 + ((i * 7 + len) % 94))).join('');

checkAll('every payload length from 0 to the ceiling round-trips', lengths, (len) => {
  const s = filler(len);
  const got = decode(s);
  if (got.text !== s) return { ok: false, why: `len ${len} decoded wrong` };
  if (got.version !== smallestVersion(len)) return { ok: false, why: `len ${len} used v${got.version}` };
  return true;
});

checkAll('multi-byte UTF-8 survives a round trip', ['topic-café', 'फोकस', 'aé€🚀z'], (s) => {
  const got = decode(s);
  const want = new TextEncoder().encode(s).length;
  if (got.byteLength !== want) return { ok: false, why: `counted ${got.byteLength} bytes, not ${want}` };
  return got.text === s ? true : { ok: false, why: `decoded as ${JSON.stringify(got.text)}` };
});

checkAll('each version is actually reachable and decodable', VERSIONS, (v) => {
  const got = decode(filler(byteModeCapacity(v)));
  return got.version === v ? true : { ok: false, why: `got v${got.version}` };
});

check('encoding is deterministic', (() => {
  const a = encodeQR(NTFY_CASES[0]);
  const b = encodeQR(NTFY_CASES[0]);
  return a.size === b.size && a.mask === b.mask && a.modules.every((m, i) => m === b.modules[i]);
})());

// encodeData and buildCodewords are also reachable directly; confirm the
// pipeline the decoder reversed is the one encodeQR actually runs.
checkAll('codeword counts are exactly the version capacity', VERSIONS, (v) => {
  const bytes = new TextEncoder().encode(filler(byteModeCapacity(v)));
  const data = encodeData(bytes, v);
  const all = buildCodewords(data, v);
  if (data.length !== dataCapacity(v)) return { ok: false, why: `${data.length} data codewords` };
  if (all.length !== LEVEL_M[v].total) return { ok: false, why: `${all.length} total codewords` };
  return true;
});

// ===========================================================================
// 8. SVG rendering
// ===========================================================================
//
// The quiet zone is the single most common reason a QR that looks right on
// screen will not scan, so it gets checked as carefully as the matrix.

const RECT = /M(\d+) (\d+)h(\d+)v(\d+)h-(\d+)z/g;

function svgRects(svg) {
  const out = [];
  for (const m of svg.path.matchAll(RECT)) {
    out.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) });
  }
  return out;
}

checkAll(
  'SVG geometry is consistent at every quiet zone and module size',
  [
    { text: NTFY_CASES[0], moduleSize: 6, quiet: 6 },
    { text: NTFY_CASES[2], moduleSize: 4, quiet: 4 },
    { text: NTFY_CASES[4], moduleSize: 3, quiet: 8 },
  ],
  (opts) => {
    const { text, moduleSize, quiet } = opts;
    const svg = qrToSvg(text, { moduleSize, quiet });
    const sym = encodeQR(text);
    const dim = (sym.size + quiet * 2) * moduleSize;

    if (svg.size !== sym.size) return { ok: false, why: 'size disagrees with the matrix' };
    if (svg.width !== dim || svg.height !== dim) return { ok: false, why: `${svg.width}x${svg.height}, want ${dim}` };
    if (svg.viewBox !== `0 0 ${dim} ${dim}`) return { ok: false, why: `viewBox ${svg.viewBox}` };

    const rects = svgRects(svg);
    const dark = sym.modules.reduce((a, b) => a + b, 0);
    if (rects.length !== dark) return { ok: false, why: `${rects.length} rects for ${dark} dark modules` };

    const lo = quiet * moduleSize;
    const hi = dim - quiet * moduleSize;
    for (const r of rects) {
      if (r.w !== moduleSize || r.h !== moduleSize) return { ok: false, why: 'rect is not one module' };
      if (r.x < lo || r.y < lo || r.x + r.w > hi || r.y + r.h > hi) {
        return { ok: false, why: `rect at ${r.x},${r.y} intrudes on the quiet zone` };
      }
      if (r.x % moduleSize || r.y % moduleSize) return { ok: false, why: 'rect is off the module grid' };
    }
    // And the rects must be exactly the dark modules, in the right places.
    const want = new Set();
    for (let y = 0; y < sym.size; y++) {
      for (let x = 0; x < sym.size; x++) {
        if (sym.modules[y * sym.size + x]) want.add(`${(x + quiet) * moduleSize},${(y + quiet) * moduleSize}`);
      }
    }
    for (const r of rects) if (!want.has(`${r.x},${r.y}`)) return { ok: false, why: 'rect is not a dark module' };
    return true;
  },
);

// The specification's floor is 4 modules. Scanned against a real decoder with
// camera noise, 4 was located ~99% of the time and 6 every time, so the shipped
// default is 6 - see tools/check_qr_scan.py, which prints that curve. Pinned
// here so it cannot quietly regress to the bare minimum.
check('the shipped quiet zone is 6 modules', (() => {
  const svg = qrToSvg(NTFY_CASES[0]);
  const sym = encodeQR(NTFY_CASES[0]);
  const moduleSize = 6;
  return (svg.width - sym.size * moduleSize) / 2 === 6 * moduleSize;
})());

// ---------------------------------------------------------------- report

console.log('qr encoder correctness\n' + '-'.repeat(72));
let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `\n          ${r.detail}` : ''}`);
  if (!r.ok) failed++;
}
console.log('-'.repeat(72));
console.log(`  ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

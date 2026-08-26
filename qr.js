/**
 * A QR encoder, written from scratch.
 *
 * Why not a library: MV3 forbids loading remote scripts, so a CDN is out, and
 * vendoring one would mean shipping a few thousand lines to encode one short
 * URL. This is the smallest thing that does the job correctly.
 *
 * Scope is deliberately narrow - byte mode, versions 1 to 6, which covers any
 * plausible ntfy URL with room to spare. Staying under version 7 also avoids
 * the version-information blocks entirely, and versions 2 to 6 have exactly one
 * alignment pattern at a known position.
 *
 * Everything here is derived rather than tabulated where that is practical, so
 * there are fewer transcribed constants to get wrong.
 */

// -------------------------------------------------------- GF(256) arithmetic
//
// QR uses the field GF(2^8) with primitive polynomial 0x11D. Building log and
// antilog tables once makes multiplication a lookup and an add.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d; // reduce by the primitive polynomial
  }
  // Duplicate the cycle so exponents up to 510 need no modulo.
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/**
 * Generator polynomial for `degree` error-correction codewords:
 * (x - a^0)(x - a^1)...(x - a^(degree-1)), coefficients high-order first.
 */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Remainder of `data` * x^degree divided by the generator - the ECC codewords. */
function rsEncode(data, degree) {
  const gen = rsGenerator(degree);
  const rem = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

// ------------------------------------------------------------ version tables
//
// These four numbers per version/level genuinely have to be transcribed from
// the standard; there is no formula for them. Kept to versions 1-6 at level M,
// which is the sweet spot of density and scan reliability for a short URL.
//
// [total codewords, ecc codewords per block, block count]

const LEVEL_M = {
  1: { total: 26, eccPerBlock: 10, blocks: 1 },
  2: { total: 44, eccPerBlock: 16, blocks: 1 },
  3: { total: 70, eccPerBlock: 26, blocks: 1 },
  4: { total: 100, eccPerBlock: 18, blocks: 2 },
  5: { total: 134, eccPerBlock: 24, blocks: 2 },
  6: { total: 172, eccPerBlock: 16, blocks: 4 },
};

const ECC_INDICATOR_M = 0b00; // level M's 2-bit value in the format information

const sizeOf = (version) => version * 4 + 17;

/** Data codeword capacity, i.e. everything that isn't error correction. */
function dataCapacity(version) {
  const v = LEVEL_M[version];
  return v.total - v.eccPerBlock * v.blocks;
}

/**
 * Byte mode overhead: 4 bits of mode indicator plus the character count.
 * The count field is 8 bits for versions 1-9.
 */
const byteModeCapacity = (version) => dataCapacity(version) - 2;

function smallestVersion(byteLength) {
  for (let v = 1; v <= 6; v++) {
    if (byteLength <= byteModeCapacity(v)) return v;
  }
  return 0; // caller decides what to do; nothing here should ever need it
}

// --------------------------------------------------------------- bit writing

class BitBuffer {
  constructor() {
    this.bits = [];
  }
  put(value, length) {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
  get length() {
    return this.bits.length;
  }
}

/** Mode indicator 0100, 8-bit length, then the raw bytes. */
function encodeData(bytes, version) {
  const buf = new BitBuffer();
  buf.put(0b0100, 4);
  buf.put(bytes.length, 8);
  for (const b of bytes) buf.put(b, 8);

  const capacityBits = dataCapacity(version) * 8;

  // Terminator: up to four zero bits, but never past the end.
  buf.put(0, Math.min(4, capacityBits - buf.length));
  // Pad to a byte boundary.
  while (buf.length % 8 !== 0) buf.bits.push(0);

  const codewords = [];
  for (let i = 0; i < buf.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | buf.bits[i + j];
    codewords.push(byte);
  }
  // Fill any remaining capacity with the specified alternating pad bytes.
  const PADS = [0xec, 0x11];
  for (let i = 0; codewords.length < dataCapacity(version); i++) {
    codewords.push(PADS[i % 2]);
  }
  return codewords;
}

/**
 * Split into blocks, error-correct each, then interleave. Interleaving is what
 * makes a QR code survive a smudge: a physically contiguous scratch damages one
 * codeword from many blocks rather than destroying one block outright.
 *
 * Where blocks are uneven, the standard puts the longer blocks last.
 */
function buildCodewords(data, version) {
  const { blocks, eccPerBlock } = LEVEL_M[version];
  const shortLen = Math.floor(data.length / blocks);
  const longCount = data.length % blocks;

  const dataBlocks = [];
  const eccBlocks = [];
  let at = 0;
  for (let i = 0; i < blocks; i++) {
    const len = shortLen + (i >= blocks - longCount ? 1 : 0);
    const block = data.slice(at, at + len);
    at += len;
    dataBlocks.push(block);
    eccBlocks.push(rsEncode(block, eccPerBlock));
  }

  const out = [];
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < eccPerBlock; i++) {
    for (const block of eccBlocks) out.push(block[i]);
  }
  return out;
}

// ----------------------------------------------------------- module placement

const LIGHT = 0;
const DARK = 1;

function blankMatrix(size) {
  return {
    size,
    // null means "not yet written", which is how the data walk knows where to go
    cells: Array.from({ length: size }, () => new Array(size).fill(null)),
    reserved: Array.from({ length: size }, () => new Array(size).fill(false)),
  };
}

function setFunction(m, x, y, value) {
  m.cells[y][x] = value;
  m.reserved[y][x] = true;
}

/** The three 7x7 corner squares a scanner uses to find and orient the code. */
function placeFinders(m) {
  const corners = [
    [0, 0],
    [m.size - 7, 0],
    [0, m.size - 7],
  ];
  for (const [ox, oy] of corners) {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const x = ox + dx;
        const y = oy + dy;
        if (x < 0 || y < 0 || x >= m.size || y >= m.size) continue;
        // Ring structure: dark 7x7 border, light gap, dark 3x3 core. The
        // surrounding separator (dx or dy of -1 or 7) is light.
        const inner = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const value = dx < 0 || dy < 0 || dx > 6 || dy > 6
          ? LIGHT
          : inner === 2 || inner > 3
            ? LIGHT
            : DARK;
        setFunction(m, x, y, value);
      }
    }
  }
}

/** Alternating row and column that lets a scanner measure module pitch. */
function placeTiming(m) {
  for (let i = 8; i < m.size - 8; i++) {
    const value = i % 2 === 0 ? DARK : LIGHT;
    setFunction(m, i, 6, value);
    setFunction(m, 6, i, value);
  }
}

/**
 * Versions 2-6 have exactly one 5x5 alignment pattern, centred at
 * (size-7, size-7). Version 1 has none.
 */
function placeAlignment(m, version) {
  if (version < 2) return;
  const c = m.size - 7;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      setFunction(m, c + dx, c + dy, ring === 1 ? LIGHT : DARK);
    }
  }
}

/** Always-dark module, plus the areas the format bits will occupy. */
function reserveFormat(m) {
  setFunction(m, 8, m.size - 8, DARK);
  for (let i = 0; i <= 8; i++) {
    if (m.cells[8][i] === null) setFunction(m, i, 8, LIGHT);
    if (m.cells[i][8] === null) setFunction(m, 8, i, LIGHT);
  }
  for (let i = 0; i < 8; i++) {
    if (m.cells[8][m.size - 1 - i] === null) setFunction(m, m.size - 1 - i, 8, LIGHT);
    if (m.cells[m.size - 1 - i][8] === null) setFunction(m, 8, m.size - 1 - i, LIGHT);
  }
}

/**
 * Walk the data in two-column strips from bottom-right to top-left, snaking
 * upward then downward, skipping anything already reserved.
 */
function placeData(m, codewords) {
  let bit = 0;
  const total = codewords.length * 8;
  const nextBit = () => {
    if (bit >= total) return LIGHT; // remainder bits are light
    const value = (codewords[bit >> 3] >>> (7 - (bit & 7))) & 1;
    bit++;
    return value;
  };

  let upward = true;
  for (let right = m.size - 1; right > 0; right -= 2) {
    // Column 6 is the vertical timing pattern; strips skip over it entirely.
    if (right === 6) right = 5;
    for (let i = 0; i < m.size; i++) {
      const y = upward ? m.size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (m.cells[y][x] !== null) continue;
        m.cells[y][x] = nextBit();
      }
    }
    upward = !upward;
  }
  return bit;
}

// ---------------------------------------------------------------- masking

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(m, maskIndex) {
  const fn = MASKS[maskIndex];
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (m.reserved[y][x]) continue;
      if (fn(x, y)) m.cells[y][x] ^= 1;
    }
  }
}

/**
 * The four penalty rules from the standard. Masking exists to avoid patterns
 * that confuse scanners - especially runs that mimic a finder pattern - so the
 * encoder tries all eight and keeps the least offensive.
 */
function penalty(m) {
  const n = m.size;
  const at = (x, y) => m.cells[y][x];
  let score = 0;

  // Rule 1: runs of five or more same-coloured modules in a row or column.
  for (let i = 0; i < n; i++) {
    for (const horizontal of [true, false]) {
      let run = 1;
      for (let j = 1; j < n; j++) {
        const prev = horizontal ? at(j - 1, i) : at(i, j - 1);
        const cur = horizontal ? at(j, i) : at(i, j);
        if (cur === prev) {
          run++;
        } else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      if (run >= 5) score += run - 2;
    }
  }

  // Rule 2: every 2x2 block of one colour.
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const v = at(x, y);
      if (v === at(x + 1, y) && v === at(x, y + 1) && v === at(x + 1, y + 1)) score += 3;
    }
  }

  // Rule 3: the 1:1:3:1:1 finder-like sequence with four light modules either
  // side, which is the pattern most likely to be mistaken for a finder.
  const NEEDLE = [DARK, LIGHT, DARK, DARK, DARK, LIGHT, DARK];
  const runMatches = (get, start) => {
    for (let k = 0; k < 7; k++) if (get(start + k) !== NEEDLE[k]) return false;
    return true;
  };
  const quietRun = (get, start, len) => {
    for (let k = 0; k < len; k++) {
      const v = get(start + k);
      if (v === undefined || v !== LIGHT) return false;
    }
    return true;
  };
  for (let i = 0; i < n; i++) {
    for (const horizontal of [true, false]) {
      const get = (j) => (j < 0 || j >= n ? undefined : horizontal ? at(j, i) : at(i, j));
      for (let j = 0; j + 7 <= n; j++) {
        if (!runMatches(get, j)) continue;
        if (quietRun(get, j - 4, 4) || quietRun(get, j + 7, 4)) score += 40;
      }
    }
  }

  // Rule 4: deviation from a 50/50 balance of dark and light.
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (at(x, y) === DARK) dark++;
  const percent = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

// ------------------------------------------------------- format information
//
// 15 bits: 5 bits of data (2 for ECC level, 3 for mask) protected by a BCH
// code, then XORed with a fixed pattern so an all-zero format is impossible.
// Computed rather than tabulated.

const FORMAT_GENERATOR = 0b10100110111; // 0x537
const FORMAT_XOR = 0b101010000010010; // 0x5412

export function formatBits(eccIndicator, maskIndex) {
  const data = (eccIndicator << 3) | maskIndex;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= FORMAT_GENERATOR << (i - 10);
  }
  return ((data << 10) | rem) ^ FORMAT_XOR;
}

function placeFormat(m, bits) {
  const n = m.size;
  // Bit 0 is the least significant. Two copies, so damage to one corner is
  // survivable.
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> i) & 1;

    // Copy one wraps the top-left finder: down column 8 for bits 0-7, then
    // leftward along row 8 for bits 8-14. Note the step from x=8 to x=7 to
    // x=5: column 6 is the vertical timing pattern and is not a format
    // position, so writing bit 8 there would break the timing pattern *and*
    // leave the two copies disagreeing.
    const a =
      i < 6 ? [8, i]
      : i === 6 ? [8, 7]
      : i === 7 ? [8, 8]
      : i === 8 ? [7, 8]
      : [14 - i, 8];
    m.cells[a[1]][a[0]] = bit;
    m.reserved[a[1]][a[0]] = true;

    // Copy two: split between bottom-left and top-right.
    const b = i < 8 ? [n - 1 - i, 8] : [8, n - 15 + i];
    m.cells[b[1]][b[0]] = bit;
    m.reserved[b[1]][b[0]] = true;
  }
}

// ------------------------------------------------------------------- public

/**
 * Encode `text` as a QR matrix.
 * Returns { size, modules } where modules is a size*size Uint8Array of 0/1,
 * row-major, without the quiet zone.
 */
export function encodeQR(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = smallestVersion(bytes.length);
  if (!version) {
    throw new Error(`too long for QR version 6 at level M: ${bytes.length} bytes`);
  }

  const data = encodeData(bytes, version);
  const codewords = buildCodewords(data, version);

  const build = (maskIndex) => {
    const m = blankMatrix(sizeOf(version));
    placeFinders(m);
    placeTiming(m);
    placeAlignment(m, version);
    reserveFormat(m);
    placeData(m, codewords);
    applyMask(m, maskIndex);
    placeFormat(m, formatBits(ECC_INDICATOR_M, maskIndex));
    return m;
  };

  let best = null;
  let bestScore = Infinity;
  let bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const m = build(mask);
    const score = penalty(m);
    if (score < bestScore) {
      bestScore = score;
      best = m;
      bestMask = mask;
    }
  }

  const modules = new Uint8Array(best.size * best.size);
  for (let y = 0; y < best.size; y++) {
    for (let x = 0; x < best.size; x++) modules[y * best.size + x] = best.cells[y][x];
  }
  return { size: best.size, modules, version, mask: bestMask };
}

/**
 * Render to SVG path data. One path of rectangles is far cheaper for the
 * browser than one element per module, and it scales cleanly.
 *
 * `quiet` is the mandatory light border. The specification's minimum is 4
 * modules, but measurement disagrees with the minimum: scanned against a real
 * decoder with camera-like sensor noise, a small symbol with a 4-module border
 * was located about 14 times in 16, and a 6-module border every time. The
 * failure is in *finding* the code, not reading it - the payload was provably
 * intact - so no amount of error correction helps. Six costs a few pixels and
 * removes the whole failure mode.
 */
export function qrToSvg(text, { moduleSize = 6, quiet = 6 } = {}) {
  const { size, modules } = encodeQR(text);
  const dim = (size + quiet * 2) * moduleSize;

  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      const px = (x + quiet) * moduleSize;
      const py = (y + quiet) * moduleSize;
      path += `M${px} ${py}h${moduleSize}v${moduleSize}h-${moduleSize}z`;
    }
  }

  return {
    width: dim,
    height: dim,
    viewBox: `0 0 ${dim} ${dim}`,
    path,
    size,
  };
}

// Exported for the test suite, which reverses the process to prove the output
// decodes back to the input.
export const _internals = {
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
};

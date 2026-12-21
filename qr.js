// A small QR code maker for the printed supply plan: text in, SVG out. No network, no library, so the link in
// the code is never sent anywhere. Byte mode, error correction M (still scans with some smudging), versions 1
// to 10, which holds a link of up to 213 characters.
const TOTAL = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346]; // codewords in each version
const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];          // correction codewords per block (level M)
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];                 // blocks (level M)
const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

// Arithmetic in GF(256), for the correction codewords.
const EXP = [], LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x > 255) x ^= 0x11d; }
const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);
function correction(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = [...gen, 0];
    gen.forEach((g, j) => { next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const rem = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rem[i]; if (f) gen.forEach((g, j) => { rem[i + j] ^= mul(g, f); }); }
  return rem.slice(data.length);
}

function codewords(bytes, v) {
  const nBlocks = BLOCKS[v], room = TOTAL[v] - ECC[v] * nBlocks;
  const bits = [];
  const add = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  add(4, 4); add(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) add(b, 8);
  add(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
  // Split into blocks (the later ones may be one longer), then take one codeword from each in turn.
  const short = Math.floor(room / nBlocks), longer = room % nBlocks, blocks = [];
  for (let i = 0, at = 0; i < nBlocks; i++) { const len = short + (i >= nBlocks - longer ? 1 : 0); blocks.push(data.slice(at, at + len)); at += len; }
  const ecc = blocks.map(b => correction(b, ECC[v])), out = [];
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ECC[v]; i++) for (const e of ecc) out.push(e[i]);
  return out;
}

const MASKS = [(r, c) => (r + c) % 2, r => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3,
  (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => (r * c) % 2 + (r * c) % 3,
  (r, c) => ((r * c) % 2 + (r * c) % 3) % 2, (r, c) => ((r + c) % 2 + (r * c) % 3) % 2];

// How hard a pattern is to scan (the standard's four rules); the mask with the lowest score is used.
function penalty(m) {
  const n = m.length; let p = 0, dark = 0;
  for (const get of [(a, b) => m[a][b], (a, b) => m[b][a]]) for (let a = 0; a < n; a++) {
    let line = '';
    for (let b = 0; b < n; b++) line += get(a, b);
    for (const run of line.match(/0+|1+/g)) if (run.length >= 5) p += run.length - 2;
    for (let i = 0; i + 11 <= n; i++) { const s = line.slice(i, i + 11); if (s === '10111010000' || s === '00001011101') p += 40; }
  }
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    dark += m[r][c];
    if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) p += 3;
  }
  return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}

// Rows of 0 and 1 (1 is dark), or null when the text is too long.
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  let v = 1;
  while (v <= 10 && bytes.length + (v < 10 ? 2 : 3) > TOTAL[v] - ECC[v] * BLOCKS[v]) v++;
  if (v > 10) return null;
  const n = 17 + 4 * v;
  const m = Array.from({ length: n }, () => Array(n).fill(null)); // null: still free for data
  const set = (r, c, on) => { if (r >= 0 && c >= 0 && r < n && c < n) m[r][c] = on ? 1 : 0; };
  for (const [r0, c0] of [[3, 3], [3, n - 4], [n - 4, 3]]) // the three corner squares
    for (let r = -4; r <= 4; r++) for (let c = -4; c <= 4; c++) { const d = Math.max(Math.abs(r), Math.abs(c)); set(r0 + r, c0 + c, d !== 2 && d !== 4); }
  for (const r0 of ALIGN[v]) for (const c0 of ALIGN[v]) {
    if ((r0 === 6 && (c0 === 6 || c0 === n - 7)) || (r0 === n - 7 && c0 === 6)) continue;
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(r0 + r, c0 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
  }
  for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  // Format (level and mask) beside the corner squares, and the version from 7 up.
  const format = (g, mask) => {
    let rem = mask; // level M is 00, so the five format bits are just the mask
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    const f = ((mask << 10) | rem) ^ 0x5412, bit = i => (f >> i) & 1;
    for (let i = 0; i < 6; i++) g[i][8] = bit(i);
    g[7][8] = bit(6); g[8][8] = bit(7); g[8][7] = bit(8);
    for (let i = 9; i < 15; i++) g[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) g[8][n - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) g[n - 15 + i][8] = bit(i);
    g[n - 8][8] = 1;
  };
  format(m, 0); // holds the space; written again with the chosen mask
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const bits = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = n - 11 + (i % 3), b = Math.floor(i / 3), on = (bits >> i) & 1; m[a][b] = on; m[b][a] = on; }
  }
  // Data goes in two columns at a time, up then down, from the bottom right.
  const cw = codewords(bytes, v), spots = [];
  let up = true;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++) for (const c of [right, right - 1]) { const r = up ? n - 1 - i : i; if (m[r][c] === null) spots.push([r, c]); }
    up = !up;
  }
  let best = null, low = Infinity;
  MASKS.forEach((f, k) => {
    const g = m.map(r => [...r]);
    spots.forEach(([r, c], i) => { const bit = i >> 3 < cw.length ? (cw[i >> 3] >> (7 - (i & 7))) & 1 : 0; g[r][c] = bit ^ (f(r, c) === 0 ? 1 : 0); });
    format(g, k);
    const p = penalty(g);
    if (p < low) { low = p; best = g; }
  });
  return best;
}

// The code as an SVG picture with its white border, or '' when the text is too long.
export function qrSvg(text) {
  const m = qrMatrix(text); if (!m) return '';
  const n = m.length + 8;
  let d = '';
  m.forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c + 4} ${r + 4}h1v1h-1z`; }));
  return `<svg viewBox="0 0 ${n} ${n}" role="img" aria-label="QR code for the live supply plan" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path fill="#000" d="${d}"/></svg>`;
}

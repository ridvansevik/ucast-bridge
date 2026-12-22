/**
 * QrCode — karekod üretici (ISO/IEC 18004; ek paket yok). Panel adresi gibi kısa yazılar için: bayt kipi,
 * M düzeyi hata düzeltme (%15 hasar), sürüm 1–10 (en fazla 213 bayt).
 */
const MAX_VERSION = 10;
// M düzeyi, sürüm 1…10: blok başına hata düzeltme baytı ve blok sayısı
const ECC_LEN = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

/** GF(256) çarpımı (0x11D) */
function mul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) z = ((z << 1) ^ ((z >>> 7) * 0x11D)) ^ (((y >>> i) & 1) * x);
    return z;
}

/** Reed–Solomon: verinin hata düzeltme baytları */
function ecc(data, degree) {
    const div = new Array(degree).fill(0);
    div[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < degree; j++) { div[j] = mul(div[j], root); if (j + 1 < degree) div[j] ^= div[j + 1]; }
        root = mul(root, 2);
    }
    const out = new Array(degree).fill(0);
    for (const b of data) {
        const f = b ^ out.shift();
        out.push(0);
        div.forEach((c, i) => { out[i] ^= mul(c, f); });
    }
    return out;
}

/** Sürümün veri + hata düzeltme için ayrılmış modül (bit) sayısı */
function rawBits(v) {
    let n = (16 * v + 128) * v + 64;
    if (v >= 2) { const a = Math.floor(v / 7) + 2; n -= (25 * a - 10) * a - 55; if (v >= 7) n -= 36; }
    return n;
}
const dataBytes = (v) => Math.floor(rawBits(v) / 8) - ECC_LEN[v - 1] * BLOCKS[v - 1];

function alignPositions(v) {
    if (v === 1) return [];
    const n = Math.floor(v / 7) + 2, size = v * 4 + 17;
    const step = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
    const out = [6];
    for (let p = size - 7; out.length < n; p -= step) out.splice(1, 0, p);
    return out;
}

const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
];

/** Maskenin okunurluk cezası (düşük olan iyi) */
function penalty(m) {
    const n = m.length;
    let score = 0, dark = 0;
    for (const get of [(a, b) => m[a][b], (a, b) => m[b][a]]) {
        for (let a = 0; a < n; a++) {
            let run = 1, bits = '';
            for (let b = 0; b < n; b++) {
                bits += get(a, b) ? '1' : '0';
                if (b && get(a, b) === get(a, b - 1)) { run++; if (run === 5) score += 3; else if (run > 5) score++; } else run = 1;
            }
            for (let i = 0; i + 11 <= n; i++) { const s = bits.substr(i, 11); if (s === '10111010000' || s === '00001011101') score += 40; }
        }
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        if (m[y][x]) dark++;
        if (x && y && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
    }
    return score + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}

/**
 * @param {string} text
 * @returns {boolean[][]} modüller (true = koyu), kenar boşluğu olmadan
 */
function encode(text) {
    const bytes = [...Buffer.from(String(text), 'utf8')];
    let v = 1;
    while (v <= MAX_VERSION && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > dataBytes(v) * 8) v++;
    if (v > MAX_VERSION) throw new Error('Karekod için yazı çok uzun.');

    // Veri: kip (0100) + uzunluk + baytlar + bitiş + dolgu
    let bits = '0100' + bytes.length.toString(2).padStart(v < 10 ? 8 : 16, '0') + bytes.map(b => b.toString(2).padStart(8, '0')).join('');
    const cap = dataBytes(v) * 8;
    bits += '0'.repeat(Math.min(4, cap - bits.length));
    bits += '0'.repeat((8 - bits.length % 8) % 8);
    const data = bits.match(/.{8}/g).map(b => parseInt(b, 2));
    for (let pad = 0xEC; data.length < cap / 8; pad ^= 0xEC ^ 0x11) data.push(pad);

    // Bloklara böl, hata düzeltmeyi ekle, iç içe geçir (kısa bloklar önce)
    const nb = BLOCKS[v - 1], el = ECC_LEN[v - 1], total = Math.floor(rawBits(v) / 8);
    const shortLen = Math.floor(total / nb) - el, shortCount = nb - total % nb;
    const blocks = [];
    for (let i = 0, k = 0; i < nb; i++) {
        const d = data.slice(k, k += shortLen + (i < shortCount ? 0 : 1));
        blocks.push({ d, e: ecc(d, el) });
    }
    const words = [];
    for (let i = 0; i <= shortLen; i++) for (const b of blocks) if (i < b.d.length) words.push(b.d[i]);
    for (let i = 0; i < el; i++) for (const b of blocks) words.push(b.e[i]);

    // Sabit desenler
    const n = v * 4 + 17;
    const m = Array.from({ length: n }, () => new Array(n).fill(false));
    const fixed = Array.from({ length: n }, () => new Array(n).fill(false));
    const set = (x, y, on) => { m[y][x] = !!on; fixed[y][x] = true; };
    for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {
        for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
            const x = cx + dx, y = cy + dy, r = Math.max(Math.abs(dx), Math.abs(dy));
            if (x >= 0 && x < n && y >= 0 && y < n) set(x, y, r !== 2 && r !== 4);
        }
    }
    const al = alignPositions(v), last = al.length - 1;
    al.forEach((cx, i) => al.forEach((cy, j) => {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
    const format = (mask) => {
        let rem = mask; // M düzeyi = 00
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        const f = ((mask << 10) | rem) ^ 0x5412, b = (i) => (f >>> i) & 1;
        for (let i = 0; i <= 5; i++) set(8, i, b(i));
        set(8, 7, b(6)); set(8, 8, b(7)); set(7, 8, b(8));
        for (let i = 9; i < 15; i++) set(14 - i, 8, b(i));
        for (let i = 0; i < 8; i++) set(n - 1 - i, 8, b(i));
        for (let i = 8; i < 15; i++) set(8, n - 15 + i, b(i));
        set(8, n - 8, 1);
    };
    format(0);
    if (v >= 7) {
        let rem = v;
        for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
        const b = (v << 12) | rem;
        for (let i = 0; i < 18; i++) { const x = n - 11 + i % 3, y = Math.floor(i / 3); set(x, y, (b >>> i) & 1); set(y, x, (b >>> i) & 1); }
    }

    // Veri: sağ alttan zikzak
    let k = 0;
    for (let right = n - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < n; vert++) for (let j = 0; j < 2; j++) {
            const x = right - j, y = ((right + 1) & 2) === 0 ? n - 1 - vert : vert;
            if (!fixed[y][x] && k < words.length * 8) { m[y][x] = !!((words[k >>> 3] >>> (7 - (k & 7))) & 1); k++; }
        }
    }

    const flip = (mask) => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && MASKS[mask](x, y)) m[y][x] = !m[y][x]; };
    let best = 0, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
        flip(mask); format(mask);
        const s = penalty(m);
        if (s < bestScore) { best = mask; bestScore = s; }
        flip(mask);
    }
    flip(best); format(best);
    return m;
}

/** SVG (4 modül beyaz kenar boşluğuyla: okuyucular için şart) */
function toSvg(text, quiet = 4) {
    const m = encode(text), s = m.length + quiet * 2;
    let d = '';
    m.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x + quiet} ${y + quiet}h1v1h-1z`; }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${s}v${s}H0z"/><path d="${d}"/></svg>`;
}

/**
 * Gri tonlu resim (PGM; FFmpeg doğrudan okur), en fazla `maxPx` kenarlı.
 * @returns {{ buffer: Buffer, size: number }}
 */
function toPgm(text, maxPx = 300, { quiet = 4, light = 235 } = {}) {
    const m = encode(text), n = m.length + quiet * 2;
    const px = Math.max(1, Math.floor(maxPx / n)), size = n * px;
    const img = Buffer.alloc(size * size, light);
    m.forEach((row, y) => row.forEach((on, x) => {
        if (on) for (let j = 0; j < px; j++) { const at = ((y + quiet) * px + j) * size + (x + quiet) * px; img.fill(0, at, at + px); }
    }));
    return { buffer: Buffer.concat([Buffer.from(`P5\n${size} ${size}\n255\n`), img]), size };
}

module.exports = { encode, toSvg, toPgm };

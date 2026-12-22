/**
 * Karekod üretici (src/QrCode.js). Buradaki özetler, gerçek bir okuyucuyla (OpenCV) çözülüp doğrulanmış
 * çıktılardandır; test, sonradan yapılan bir değişikliğin karekodu bozmadığını denetler.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { encode, toSvg, toPgm } = require('../src/QrCode');

const digest = (t) => crypto.createHash('sha256').update(encode(t).map(r => r.map(Number).join('')).join('\n')).digest('hex').slice(0, 16);

test('boyut: yazı uzadıkça sürüm büyür; çok uzun yazı reddedilir', () => {
    for (const [n, size] of [[14, 21], [15, 25], [42, 29], [62, 33], [106, 41], [122, 45], [213, 57]]) assert.strictEqual(encode('a'.repeat(n)).length, size, `${n} bayt`);
    assert.throws(() => encode('a'.repeat(214)), /çok uzun/);
});

test('köşe desenleri ve zamanlama çizgisi yerinde', () => {
    const m = encode('http://192.168.1.137:3000/#kumanda'), n = m.length;
    for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
        assert.ok(m[y][x] && m[y + 6][x + 6] && m[y + 3][x + 3]);
        assert.ok(!m[y + 1][x + 1]);
    }
    for (let i = 8; i < n - 8; i++) assert.strictEqual(m[6][i], i % 2 === 0);
});

test('okuyucuyla doğrulanmış çıktı değişmedi', () => {
    assert.deepStrictEqual(['http://192.168.1.137:3000/#kumanda', 'Çanakkale ığüşöç ₺', 'a'.repeat(150), 'b'.repeat(213)].map(digest), ['e352cf988c2d44bd', 'caa4598d63098221', '6d8c3c6944004fb6', '46d6fbbf45bceba1']);
});

test('SVG ve resim: beyaz kenar boşluğu var, istenen boyutu aşmaz', () => {
    const t = 'http://192.168.1.137:3000/#kumanda';
    assert.match(toSvg(t), /^<svg [^>]*viewBox="0 0 37 37"/);
    const { buffer, size } = toPgm(t, 264);
    assert.strictEqual(size, 259);
    const head = Buffer.from(`P5\n${size} ${size}\n255\n`);
    assert.ok(buffer.subarray(0, head.length).equals(head));
    const px = buffer.subarray(head.length);
    assert.strictEqual(px.length, size * size);
    assert.ok(px.subarray(0, size * 28).every(v => v === 235), 'üst 4 modül boş');
    assert.strictEqual(px[28 * size + 28], 0);
});

/**
 * Deprem izleyici (src/QuakeWatch.js): kaynaklar, hangi depremin haber verileceği, uyarı süresi. İnternete çıkılmaz.
 */
const test = require('node:test');
const assert = require('node:assert');
const { QuakeWatch, distanceKm, direction, placeName, parseAfad, parseEmsc, merge, relevant } = require('../src/QuakeWatch');

const T = Date.UTC(2026, 11, 22, 12, 0);
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
const afad = (id, ms, mag, lat = 40.2, lon = 25.9, location = 'Gökçeada (Çanakkale)') => ({ eventID: id, date: iso(ms), magnitude: String(mag), latitude: String(lat), longitude: String(lon), depth: '7.2', location });
const emsc = (id, ms, mag, lat = 40.2, lon = 25.9) => ({ properties: { unid: id, time: `${iso(ms)}Z`, mag, lat, lon, depth: 9 } });

function setup({ conf = {} } = {}) {
    const s = { now: T, afad: [], emsc: [], urls: [], logs: [] };
    s.q = new QuakeWatch({
        geo: async () => ({ name: 'Çanakkale', lat: 40.15, lon: 26.41, tz: 'Europe/Istanbul' }),
        config: { get: (k) => ({ ambientCity: 'Çanakkale', quakeMin: 3, ...conf })[k] },
        fetchJson: async (u) => {
            s.urls.push(u);
            const v = u.includes('afad') ? s.afad : s.emsc;
            if (v instanceof Error) throw v;
            return u.includes('afad') ? v : { features: v };
        },
        now: () => s.now,
        logger: { warn: (tag, m) => s.logs.push(m) }
    });
    return s;
}

test('uzaklık, yön, yer adı', () => {
    assert.ok(Math.abs(distanceKm(41.01, 28.98, 39.93, 32.86) - 350) < 6, 'İstanbul–Ankara ~350 km');
    assert.strictEqual(direction(40, 26, 41, 26), 'kuzeyde');
    assert.strictEqual(direction(40, 26, 40, 25), 'batıda');
    assert.strictEqual(direction(40, 26, 39, 27), 'güneydoğuda');
    assert.strictEqual(placeName('Merkez (Burdur)'), 'Burdur');
    assert.strictEqual(placeName('Harmancık (Bursa)'), 'Harmancık (Bursa)');
    assert.strictEqual(placeName('Ege Denizi - Kuşadası Körfezi - [19.34 km] Kuşadası (Aydın)'), 'Ege Denizi, Kuşadası (Aydın) açıkları');
    assert.strictEqual(placeName('Marmara Denizi - [09.23 km] Süleymanpaşa (Tekirdağ)'), 'Marmara Denizi, Süleymanpaşa (Tekirdağ) açıkları');
});

test('kaynaklar: AFAD saati UTC, eksik kayıt atlanır, aynı deprem bir kez (AFAD\'ınki)', () => {
    const a = parseAfad([afad('1', T, 4.1), { eventID: '2', date: iso(T), magnitude: '', latitude: '40', longitude: '26' }]);
    assert.strictEqual(a.length, 1);
    assert.strictEqual(a[0].time, T);
    const e = parseEmsc({ features: [emsc('x', T + 20000, 4.3, 40.3, 26.0), emsc('y', T - 600000, 3.2)] });
    assert.deepStrictEqual(merge(a, e).map(q => q.id), ['afad-1', 'emsc-y']);
    assert.throws(() => parseAfad({ hata: 1 }));
    assert.throws(() => parseEmsc({}));
});

test('hangi deprem: yakında küçük, uzakta yalnız büyük olan', () => {
    assert.ok(relevant(3, 100) && !relevant(2.9, 100));
    assert.ok(!relevant(4, 250) && relevant(4.6, 250));
    assert.ok(!relevant(5, 500) && relevant(5.6, 500));
    assert.ok(!relevant(7, 1200));
    assert.ok(!relevant(4.6, 250, 5), 'kullanıcının sınırı uzaktakinde de geçerli');
});

test('yeni deprem: uyarı çıkar, bir kez Günlük\'e yazılır, 30 dk sonra bilgi satırına iner', async () => {
    const s = setup();
    await s.q.poll();
    assert.strictEqual(s.q.alert(), null);
    s.now += 5 * MIN;
    s.afad = [afad('1', T + 2 * MIN, 4.6)];
    await s.q.poll(); await s.q.poll();
    assert.deepStrictEqual([s.q.alert().title, s.q.alert().detail], ['DEPREM 4,6', 'Gökçeada (Çanakkale)  ·  44 km batıda  ·  saat 15:02  ·  derinlik 7 km']);
    assert.strictEqual(s.logs.length, 1);
    assert.strictEqual(s.q.line(), '', 'büyük uyarı varken satırda tekrarlanmaz');
    // Büyüklük sonradan düzeltilir: aynı deprem, ikinci bildirim yok
    const key = s.q.alert().key;
    s.afad = [afad('1', T + 2 * MIN, 4.8)];
    await s.q.poll();
    assert.strictEqual(s.q.alert().title, 'DEPREM 4,8');
    assert.strictEqual(s.q.alert().key, key);
    assert.strictEqual(s.logs.length, 1);
    s.now = T + 33 * MIN;
    assert.strictEqual(s.q.alert(), null);
    assert.strictEqual(s.q.line(), 'Son deprem: 4,8 · Gökçeada (Çanakkale) · 44 km batıda · 15:02');
});

test('önce EMSC\'de, sonra AFAD\'da: tek bildirim, yer adı AFAD\'dan', async () => {
    const s = setup();
    await s.q.poll();
    s.now += 4 * MIN; s.emsc = [emsc('x', T + MIN, 4.2)];
    await s.q.poll();
    const first = s.q.alert();
    assert.match(first.detail, /^Merkez üssü/);
    s.now += 3 * MIN; s.afad = [afad('9', T + MIN + 5000, 4.4)];
    await s.q.poll();
    assert.strictEqual(s.q.alert().key, first.key);
    assert.match(s.q.alert().detail, /^Gökçeada/);
    assert.strictEqual(s.logs.length, 1);
});

test('geç yayımlanan deprem en az 10 dk görünür; sunucu açılırken bulunan eskisi uyarı olmaz', async () => {
    const s = setup();
    s.afad = [afad('eski', T - 60 * MIN, 3.5)];
    await s.q.poll();
    assert.strictEqual(s.q.alert(), null);
    assert.strictEqual(s.logs.length, 0);
    s.afad = [afad('gec', T - 40 * MIN, 3.6, 39.6, 26.4), ...s.afad];
    await s.q.poll();
    assert.strictEqual(s.q.alert().title, 'DEPREM 3,6');
    s.now += 11 * MIN;
    assert.strictEqual(s.q.alert(), null);
});

test('artçı, ana depremin uyarısını ekrandan silmez', async () => {
    const s = setup();
    await s.q.poll();
    s.now += 20 * MIN;
    s.afad = [afad('artci', T + 15 * MIN, 3.4), afad('ana', T + MIN, 5.6)];
    await s.q.poll();
    assert.strictEqual(s.q.alert().title, 'DEPREM 5,6');
    s.now = T + 100 * MIN;
    assert.strictEqual(s.q.alert().title, 'DEPREM 5,6', '5 ve üstü 2 saat');
});

test('bir kaynak kesikse öteki yeter; ikisi de kesikse liste kalır, bir kez yazılır', async () => {
    const s = setup();
    s.afad = new Error('HTTP 503'); s.emsc = [emsc('x', T - MIN, 4.2)];
    await s.q.poll();
    assert.strictEqual(s.q.alert().title, 'DEPREM 4,2');
    s.logs.length = 0;
    s.emsc = new Error('ağ yok');
    await s.q.poll(); await s.q.poll();
    assert.strictEqual(s.logs.length, 1);
    assert.ok(s.q.alert(), 'eldeki bilgi kalır');
});

test('kapalıysa ya da şehir yoksa internete çıkılmaz', async () => {
    for (const conf of [{ quakeAlert: false }, { ambientCity: '' }]) {
        const s = setup({ conf });
        await s.q.poll();
        assert.strictEqual(s.urls.length, 0);
        assert.strictEqual(s.q.alert(), null);
        assert.strictEqual(s.q.line(), '');
    }
});

/**
 * Boşta ekranın bilgi kaynakları (src/AmbientFeeds.js): namaz vakitleri, döviz / altın, maçlar.
 * İnternete çıkılmaz (sahte fetch).
 */
const test = require('node:test');
const assert = require('node:assert');
const { AmbientFeeds, prayerLine, duration, parseTcmb, marketLine, matchLines, wallClock } = require('../src/AmbientFeeds');

const times = { imsak: '06:42', gunes: '08:12', ogle: '13:09', ikindi: '15:35', aksam: '17:56', yatsi: '19:20' };
const at = (h, m) => new Date(2026, 11, 3, h, m, 0);

test('namaz: sıradaki vakit ve kalan süre; Ramazan\'da iftar / sahur', () => {
    assert.strictEqual(duration(72 * 60000), '1 sa 12 dk');
    assert.strictEqual(duration(60 * 60000), '1 sa');
    assert.strictEqual(duration(20 * 1000), '1 dk');
    assert.strictEqual(prayerLine({ times }, at(16, 44)), 'Akşam ezanına 1 sa 12 dk · 17:56');
    assert.strictEqual(prayerLine({ times }, at(7, 0)), 'Güneşin doğmasına 1 sa 12 dk · 08:12');
    assert.strictEqual(prayerLine({ times, ramadan: true }, at(16, 44)), 'İftara 1 sa 12 dk · 17:56');
    // Yatsıdan sonra: yarının imsakı
    assert.strictEqual(prayerLine({ times }, at(22, 42)), 'İmsaka 8 sa · 06:42');
    assert.strictEqual(prayerLine({ times, ramadan: true }, at(22, 42)), 'Sahura 8 sa · 06:42');
    assert.strictEqual(prayerLine(null, at(12, 0)), '');
});

test('döviz ve altın: TCMB listesi okunur, gram altın onstan hesaplanır', () => {
    const xml = `<Tarih_Date><Currency Kod="USD"><Unit>1</Unit><ForexBuying>50.7677</ForexBuying><ForexSelling>50.8592</ForexSelling></Currency>
        <Currency Kod="EUR"><ForexBuying>55.1</ForexBuying><ForexSelling>55.2401</ForexSelling></Currency></Tarih_Date>`;
    const r = parseTcmb(xml);
    assert.deepStrictEqual(r, { usd: 50.8592, eur: 55.2401 });
    assert.strictEqual(marketLine({ ...r, goldOunceUsd: 3726.04 }), 'Dolar 50,86 ₺  ·  Euro 55,24 ₺  ·  Gram altın 6.093 ₺');
    assert.strictEqual(marketLine({ usd: 50.8592 }), 'Dolar 50,86 ₺');
    assert.deepStrictEqual(parseTcmb('bozuk'), { usd: null, eur: null });
});

test('maçlar: son maç skoru ve sıradaki maçın günü (UTC → yerel)', () => {
    const now = new Date('2026-12-03T10:00:00Z');
    const last = { strHomeTeam: 'Galatasaray', strAwayTeam: 'Aston Villa', intHomeScore: '1', intAwayScore: '0', strTimestamp: '2026-11-24T17:45:00' };
    const next = { strHomeTeam: 'Galatasaray', strAwayTeam: 'Rizespor', strTimestamp: '2026-12-04T17:00:00' };
    const lines = matchLines(last, next, now);
    assert.strictEqual(lines[0], 'Son maç: Galatasaray 1–0 Aston Villa (24 Kasım)');
    const d = new Date('2026-12-04T17:00:00Z');
    const hh = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    assert.strictEqual(lines[1], `Sıradaki maç: Galatasaray – Rizespor · yarın ${hh}`);
    // Oynanmamış (skorsuz) son maç yazılmaz
    assert.deepStrictEqual(matchLines({ ...last, intHomeScore: null }, null, now), []);
});

function feeds(routes, opts = {}) {
    const urls = [];
    let now = new Date(2026, 11, 3, 16, 44).getTime();
    const handle = async (u) => {
        urls.push(u);
        for (const [pat, val] of routes) if (u.includes(pat)) { if (val instanceof Error) throw val; return typeof val === 'function' ? val(u) : val; }
        throw new Error(`beklenmeyen adres: ${u}`);
    };
    const f = new AmbientFeeds({ fetchJson: handle, fetchText: handle, now: () => now, logger: { warn() { } }, ...opts });
    return { f, urls, advance: (ms) => { now += ms; } };
}

test('namaz vakitleri günde bir sorulur (Diyanet yöntemi); internet yoksa boş', async () => {
    const { f, urls } = feeds([['aladhan', { data: { timings: { Fajr: '06:42', Sunrise: '08:12', Dhuhr: '13:09', Asr: '15:35', Maghrib: '17:56 (+03)', Isha: '19:20' }, date: { hijri: { month: { number: 9 } } } } }]]);
    const geo = { lat: 40.15, lon: 26.41 };
    assert.strictEqual(await f.prayer(geo), 'İftara 1 sa 12 dk · 17:56');
    await f.prayer(geo);
    assert.strictEqual(urls.length, 1, 'önbellekten');
    assert.match(urls[0], /timings\/03-12-2026\?latitude=40\.15&longitude=26\.41&method=13$/);

    const off = feeds([['aladhan', new Error('ağ yok')]]);
    assert.strictEqual(await off.f.prayer(geo), '');
    assert.strictEqual(await off.f.prayer(null), '');
});

test('bilgi satırı: piyasa ve takım; takım adı bir kez aranır; altın alınamazsa sadece kur', async () => {
    const { f, urls, advance } = feeds([
        ['tcmb', '<Currency Kod="USD"><ForexSelling>50.86</ForexSelling></Currency><Currency Kod="EUR"><ForexSelling>55.24</ForexSelling></Currency>'],
        ['gold-api', new Error('yok')],
        ['searchteams', { teams: [{ idTeam: '9', strSport: 'Basketball' }, { idTeam: '133804', strSport: 'Soccer' }] }],
        ['eventslast.php?id=133804', { results: [{ strHomeTeam: 'A', strAwayTeam: 'B', intHomeScore: '2', intAwayScore: '2', strTimestamp: '2026-11-30T17:00:00' }] }],
        ['eventsnext.php?id=133804', { events: null }]
    ]);
    const items = await f.items({ market: true, team: 'Galatasaray' });
    assert.deepStrictEqual(items, ['Dolar 50,86 ₺  ·  Euro 55,24 ₺', 'Son maç: A 2–2 B (30 Kasım)']);
    const n = urls.length;
    advance(31 * 60000);
    await f.items({ market: false, team: 'Galatasaray' });
    assert.strictEqual(urls.filter(u => u.includes('searchteams')).length, 1, 'takım numarası saklanır');
    assert.ok(urls.length > n, '30 dk sonra maçlar yenilenir');
    assert.deepStrictEqual(await f.items({ market: false, team: '' }), []);
});

test('namaz: saat şehrin saat dilimine göre okunur', () => {
    const t = wallClock(Date.UTC(2026, 11, 3, 19, 42), 'Europe/Istanbul');
    assert.deepStrictEqual([t.getDate(), t.getHours(), t.getMinutes()], [3, 22, 42]);
    const b = wallClock(Date.UTC(2026, 11, 3, 23, 30), 'Europe/Istanbul');
    assert.deepStrictEqual([b.getDate(), b.getHours()], [4, 2], 'gece yarısından sonra yeni gün');
    const f = wallClock(Date.UTC(2026, 11, 3, 19, 42), 'Geçersiz/Bölge');
    assert.strictEqual(f.getTime(), Date.UTC(2026, 11, 3, 19, 42), 'bilinmeyen bölge: makinenin saati');
});

test('namaz: yatsıdan sonra yarının imsakı (Ramazan\'ın ilk gecesi sahur)', async () => {
    const day = (imsak, month) => ({ data: { timings: { Fajr: imsak, Sunrise: '08:12', Dhuhr: '13:09', Asr: '15:35', Maghrib: '17:56', Isha: '19:20' }, date: { hijri: { month: { number: month } } } } });
    const { f, urls } = feeds([['aladhan', (u) => u.includes('/04-12-2026') ? day('06:43', 9) : day('06:42', 8)]]);
    const geo = { lat: 40.15, lon: 26.41, tz: 'Europe/Istanbul' };
    // İstanbul'da 22:42 (UTC 19:42); makinenin saat dilimi ne olursa olsun
    f.now = () => Date.UTC(2026, 11, 3, 19, 42);
    assert.strictEqual(await f.prayer(geo), 'Sahura 8 sa 1 dk · 06:43');
    assert.ok(urls.some((u) => u.includes('/03-12-2026')) && urls.some((u) => u.includes('/04-12-2026')));
    // Gece yarısından sonra bugünün imsakı
    f.now = () => Date.UTC(2026, 11, 3, 23, 30);
    assert.strictEqual(await f.prayer(geo), 'Sahura 4 sa 13 dk · 06:43');
});

test('başlayan maç "sıradaki" diye kalmaz: oynanırken "oynanıyor", bitince yazılmaz', () => {
    const next = { strHomeTeam: 'Fenerbahçe', strAwayTeam: 'Rizespor', strTimestamp: '2026-12-22T17:30:00' };
    const start = Date.UTC(2026, 11, 22, 17, 30);
    assert.match(matchLines(null, next, new Date(start - 3600000))[0], /^Sıradaki maç/);
    assert.match(matchLines(null, next, new Date(start + 3600000))[0], /^Maç oynanıyor: Fenerbahçe – Rizespor/);
    assert.deepStrictEqual(matchLines(null, next, new Date(start + 3 * 3600000)), []);
});

/**
 * Boşta ekranın bilgi kaynakları (src/AmbientFeeds.js): namaz vakitleri, döviz / altın, maçlar, radyo.
 * İnternete çıkılmaz (sahte fetch).
 */
const test = require('node:test');
const assert = require('node:assert');
const { AmbientFeeds, prayerLine, duration, parseTcmb, marketLine, matchLines, parseStreamTitle, matchTrtChannel, currentProgram, wallClock } = require('../src/AmbientFeeds');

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

test('radyo: çalan şarkı ICY bilgisinden', () => {
    assert.strictEqual(parseStreamTitle("StreamTitle='Sezen Aksu - Gülümse';StreamUrl='';"), 'Sezen Aksu - Gülümse');
    assert.strictEqual(parseStreamTitle("StreamTitle=' - ';"), '');
    assert.strictEqual(parseStreamTitle(''), '');
});

function feeds(routes, opts = {}) {
    const urls = [];
    let now = new Date(2026, 11, 3, 16, 44).getTime();
    const handle = async (u) => {
        urls.push(u);
        for (const [pat, val] of routes) if (u.includes(pat)) { if (val instanceof Error) throw val; return typeof val === 'function' ? val(u) : val; }
        throw new Error(`beklenmeyen adres: ${u}`);
    };
    const f = new AmbientFeeds({ fetchJson: handle, fetchText: handle, icyTitle: async () => 'Sanatçı - Şarkı', now: () => now, logger: { warn() { } }, ...opts });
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

test('radyo arama: sunucu cevap vermezse diğerine geçer; aynı adlı istasyonlar tekrarlanmaz', async () => {
    const list = [
        { name: 'Süper FM', url_resolved: 'http://a.example/super', codec: 'AAC', bitrate: 64 },
        { name: 'SÜPER FM', url_resolved: 'http://b.example/super', codec: 'MP3', bitrate: 128 },
        { name: 'Bozuk', url_resolved: 'ftp://x' },
        { name: '', url_resolved: 'http://c.example' }
    ];
    const { f, urls } = feeds([['de1.', new Error('kapalı')], ['fi1.', list]]);
    const st = await f.radioSearch('süper');
    assert.deepStrictEqual(st, [{ name: 'Süper FM', url: 'http://a.example/super', codec: 'AAC', bitrate: 64 }]);
    assert.strictEqual(new URL(urls[1]).searchParams.get('name'), 'süper');
    await f.radioSearch('');
    assert.strictEqual(new URL(urls[urls.length - 1]).searchParams.get('countrycode'), 'TR');
    assert.strictEqual(await f.nowPlaying('http://a.example/super'), 'Sanatçı - Şarkı');
});

const TRT = [
    { title: 'TRT Türkü', path: '/channel/trt-turku', url: 'https://rd-trtturku.medya.trt.com.tr/master.m3u8' },
    { title: 'Radyo 1', path: '/channel/radyo-1', url: 'https://trt.radyotvonline.net/trt_1.aac' },
    { title: 'TRT FM', path: '/channel/trt-fm', url: 'https://trt.radyotvonline.net/trt_fm.aac' }
];

test('TRT: radyo adresi kanala eşlenir (aynı sunucudakiler dosya adından ayrılır)', () => {
    assert.strictEqual(matchTrtChannel('https://rd-trtturku.medya.trt.com.tr/master_128.m3u8', TRT).title, 'TRT Türkü');
    assert.strictEqual(matchTrtChannel('https://trt.radyotvonline.net/trtfm', TRT).title, 'TRT FM');
    assert.strictEqual(matchTrtChannel('https://trt.radyotvonline.net/trt1', TRT).title, 'Radyo 1');
    assert.strictEqual(matchTrtChannel('https://trt.radyotvonline.net/trthaber', TRT), null);
    assert.strictEqual(matchTrtChannel('http://baska.example/yayin', TRT), null);
    assert.strictEqual(matchTrtChannel('bozuk', TRT), null);
});

test('TRT: yayın akışından şu anki program', () => {
    const detail = { epg: [{ epg: [
        { name: 'Türkü Diyarı', startTime: '2026-12-03T11:05:00.000Z', endTime: '2026-12-03T12:00:00.000Z' },
        { name: "Karadeniz'den", startTime: '2026-12-03T12:00:00.000Z', endTime: '2026-12-03T13:00:00.000Z' }
    ] }] };
    const s = new Date('2026-12-03T12:00:00.000Z'), e = new Date('2026-12-03T13:00:00.000Z');
    const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    assert.strictEqual(currentProgram(detail, new Date('2026-12-03T12:30:00Z')), `Karadeniz'den (${hm(s)}–${hm(e)})`);
    assert.strictEqual(currentProgram(detail, new Date('2026-12-03T14:30:00Z')), '');
    assert.strictEqual(currentProgram(null), '');
});

test('çalan: şarkı adı yoksa TRT istasyonunda program yazılır; diğerlerinde boş', async () => {
    const now = new Date('2026-12-03T12:30:00Z').getTime();
    const urls = [];
    const f = new AmbientFeeds({
        now: () => now, logger: { warn() { } }, icyTitle: async () => '',
        fetchJson: async (u) => {
            urls.push(u);
            if (u.endsWith('/channel/trt-turku-turk-halk-muzigi')) return { ...{ path: '/channel/trt-turku', audio: { url: TRT[0].url }, title: 'TRT Türkü' }, otherChannels: TRT.slice(1).map(c => ({ ...c, audio: { url: c.url } })) };
            if (u.endsWith('/channel/trt-fm')) return { epg: [{ epg: [{ name: 'TRT FM Tempo', startTime: '2026-12-03T12:00:00Z', endTime: '2026-12-03T13:00:00Z' }] }] };
            throw new Error('beklenmeyen ' + u);
        }
    });
    assert.match(await f.nowPlaying('https://trt.radyotvonline.net/trtfm'), /^TRT FM Tempo \(/);
    assert.strictEqual(await f.nowPlaying('http://super.example/yayin'), '');
    assert.ok(urls.every(u => u.startsWith('https://www.trtdinle.com/api/detail?path=')));
    // Şarkı adı veren yayında TRT'ye hiç sorulmaz
    const g = new AmbientFeeds({ now: () => now, logger: { warn() { } }, icyTitle: async () => 'Sanatçı - Şarkı', fetchJson: async () => { throw new Error('sorulmamalı'); } });
    assert.strictEqual(await g.nowPlaying('https://trt.radyotvonline.net/trtfm'), 'Sanatçı - Şarkı');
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

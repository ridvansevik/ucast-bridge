// İzleme istatistikleri ve TV rehberi (XMLTV) testleri
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { WatchStats, classify, dayKey } = require('../src/WatchStats');
const { Epg, parseXmltv, parseTime, normName } = require('../src/Epg');

// ── İzleme istatistikleri ──
test('classify: dizi, film, canlı ve web ayrımı', () => {
    assert.strictEqual(classify({ resumeKey: 'D:\\Diziler\\Dark\\Dark.S01E02.1080p.mkv', seekable: true, duration: 3000 }).kind, 'dizi');
    assert.strictEqual(classify({ resumeKey: 'D:\\Filmler\\Inception.2010.1080p.mkv', seekable: true, duration: 8000 }).kind, 'film');
    assert.strictEqual(classify({ title: 'TRT 1', sourceUrl: 'https://x.test/trt1.m3u8', recordable: true }).kind, 'canli');
    const web = classify({ title: 'Bir video', sourceUrl: 'https://www.youtube.com/watch?v=1', seekable: true, duration: 300 });
    assert.strictEqual(web.kind, 'web');
    assert.strictEqual(web.title, 'Bir video');
});

test('tick: oynarken sayar, duraklatınca ve film bitince saymaz', () => {
    let t = Date.UTC(2026, 10, 25, 18, 0, 0);
    const st = new WatchStats({ file: null, now: () => t });
    const pb = { title: 'Film', resumeKey: 'D:\\Film.mkv', startedAt: t, isPlaying: true, seekable: true, duration: 7200 };
    st.tick(pb, 0);
    t += 30000; assert.strictEqual(st.tick(pb, 30), 30);
    t += 30000; assert.strictEqual(st.tick({ ...pb, pausedAt: t }, 60), 0);
    t += 30000; assert.strictEqual(st.tick(pb, 60), 30);        // duraklatma süresi sayılmaz
    t += 30000; assert.strictEqual(st.tick(pb, 7200), 0);       // bitti
    assert.strictEqual(st.summary(7).total, 60);
});

test('tick: bilgisayar uyursa bir tick en fazla 60 sn, bir oynatma en fazla 8 saat', () => {
    let t = Date.UTC(2026, 10, 25, 10, 0, 0);
    const st = new WatchStats({ file: null, now: () => t });
    const pb = { title: 'Kanal', sourceUrl: 'https://x.test/a.m3u8', recordable: true, startedAt: t, isPlaying: true };
    st.tick(pb);
    t += 3600000; assert.strictEqual(st.tick(pb), 60);
    for (let i = 0; i < 600; i++) { t += 60000; st.tick(pb); }
    assert.strictEqual(st.last.total, 8 * 3600);
});

test('summary: günler, türler, en çok izlenenler ve seri', () => {
    const now = new Date(2026, 10, 25, 21, 0, 0).getTime();
    const st = new WatchStats({ file: null, now: () => now });
    const day = 86400000;
    st.add({ key: 'dizi|dark', title: 'Dark', kind: 'dizi' }, 3600, now);
    st.add({ key: 'dizi|dark', title: 'Dark', kind: 'dizi' }, 1800, now - day);
    st.add({ key: 'film|x', title: 'X', kind: 'film' }, 600, now - 2 * day);
    st.add({ key: 'web|y', title: 'Y', kind: 'web' }, 60, now - 10 * day);
    const s = st.summary(7);
    assert.strictEqual(s.perDay.length, 7);
    assert.strictEqual(s.perDay[6].date, dayKey(now));
    assert.strictEqual(s.total, 6000);
    assert.strictEqual(s.activeDays, 3);
    assert.deepStrictEqual(s.byKind, { dizi: 5400, film: 600, canli: 0, web: 0 });
    assert.deepStrictEqual(s.top[0], { title: 'Dark', kind: 'dizi', sec: 5400, days: 2 });
    assert.strictEqual(s.streak, 3);
    const all = st.summary(0);
    assert.strictEqual(all.total, 6060);
    assert.strictEqual(all.perDay.length, 11);                 // ilk kayıttan bugüne boş günler dahil
    st.reset();
    assert.strictEqual(st.summary(7).total, 0);
});

// ── TV rehberi ──
test('parseTime: saat dilimi farkı', () => {
    assert.strictEqual(parseTime('20261125203000 +0300'), Date.UTC(2026, 10, 25, 17, 30));
    assert.strictEqual(parseTime('20261125203000 -0130'), Date.UTC(2026, 10, 25, 22, 0));
    assert.ok(Number.isNaN(parseTime('dün akşam')));
});

test('normName: rehber ve liste adları eşleşir', () => {
    assert.strictEqual(normName('TRT 1 HD'), 'trt1');
    assert.strictEqual(normName('TRT1.tr'), 'trt1');
    assert.strictEqual(normName('SHOW TV [TR] (1080p)'), 'showtv');
    assert.strictEqual(normName('Habertürk'), 'haberturk');
});

const T0 = Date.UTC(2026, 10, 25, 17, 0);
const tm = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const XML = `<?xml version="1.0" encoding="UTF-8"?><tv>
<channel id="TRT1.tr"><display-name>TRT 1</display-name></channel>
<channel id="NOW.tr"><display-name>FOX</display-name></channel>
<channel id="Bos.tr"><display-name>Bos</display-name></channel>
<programme start="${tm(T0)}" stop="${tm(T0 + 3600e3)}" channel="TRT1.tr"><title>Haberler &amp; Hava</title><category>Haber</category></programme>
<programme start="${tm(T0 + 3600e3)}" stop="${tm(T0 + 7200e3)}" channel="TRT1.tr"><title><![CDATA[Dizi <1>]]></title></programme>
<programme start="${tm(T0)}" channel="NOW.tr"><title>Film</title></programme>
<programme start="${tm(T0 + 1800e3)}" stop="${tm(T0 + 5400e3)}" channel="NOW.tr"><title>Yarışma</title></programme>
<programme start="${tm(T0 - 30 * 86400e3)}" stop="${tm(T0 - 30 * 86400e3 + 3600e3)}" channel="TRT1.tr"><title>Eski</title></programme>
</tv>`;

test('parseXmltv: programlar, kaçış karakterleri, bitişsiz program, zaman aralığı', () => {
    const { channels, progs } = parseXmltv(XML, { from: T0 - 86400e3, to: T0 + 86400e3 });
    assert.strictEqual(channels.length, 3);
    assert.strictEqual(progs['TRT1.tr'].length, 2);            // 30 gün önceki elendi
    assert.strictEqual(progs['TRT1.tr'][0][2], 'Haberler & Hava');
    assert.strictEqual(progs['TRT1.tr'][0][3], 'Haber');
    assert.strictEqual(progs['TRT1.tr'][1][2], 'Dizi <1>');
    assert.strictEqual(progs['NOW.tr'][0][1], T0 + 1800e3);    // bitişi yok → sonrakinin başında biter
    assert.strictEqual(progs['Bos.tr'], undefined);
});

test('Epg: indirir (.gz), eşleştirir, şu an / sırada ve yayın akışı', async () => {
    let calls = 0;
    const gz = zlib.gzipSync(Buffer.from(XML));
    const fetchImpl = async () => { calls++; return { ok: true, status: 200, arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.length) }; };
    const epg = new Epg({ url: () => 'https://epg.test/tr.xml.gz', fetchImpl, cacheFile: null, now: () => T0 + 600e3 });
    assert.strictEqual(await epg.ensure({ wait: true }), true);
    assert.strictEqual(calls, 1);
    await epg.ensure();
    assert.strictEqual(calls, 1);                               // taze: tekrar indirmez
    const trt = epg.match({ name: 'TRT 1 HD' });
    assert.strictEqual(trt, 'TRT1.tr');
    assert.strictEqual(epg.match({ id: 'TRT1.tr', name: 'başka ad' }), 'TRT1.tr');
    assert.strictEqual(epg.match({ name: 'NOW' }), 'NOW.tr');   // eski adıyla (FOX) eşleşir
    assert.strictEqual(epg.match({ name: 'Bilinmeyen Kanal' }), null);
    const nn = epg.nowNext(trt);
    assert.strictEqual(nn.now.title, 'Haberler & Hava');
    assert.strictEqual(nn.now.category, 'Haber');
    assert.strictEqual(nn.next.title, 'Dizi <1>');
    assert.strictEqual(epg.schedule(trt).length, 2);
    assert.strictEqual(epg.status().channels, 2);
});

test('Epg: adres boşsa kapalı, hatalı dosyada anlaşılır hata', async () => {
    const off = new Epg({ url: () => '', fetchImpl: async () => { throw new Error('çağrılmamalı'); }, cacheFile: null });
    assert.strictEqual(await off.ensure({ wait: true }), false);
    assert.strictEqual(off.status().enabled, false);
    const bad = new Epg({ url: () => 'https://epg.test/x', cacheFile: null, fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('<html>hata</html>').buffer }) });
    await assert.rejects(bad.refresh(), { code: 'EPG_INVALID' });
    const down = new Epg({ url: () => 'https://epg.test/x', cacheFile: null, fetchImpl: async () => ({ ok: false, status: 404 }) });
    await assert.rejects(down.refresh(), { code: 'EPG_FAILED' });
});

/**
 * Zaman makinesi: yıla göre ayıklama, yayın akışı, kesintisiz kanal (src/TimeMachine*.js). İnternet, TV ve FFmpeg gerekmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { TimeMachineCatalog, Programme, classify, cleanTitle, hasYear } = require('../src/TimeMachineCatalog');
const { TimeMachine, clipArgs, cardArgs, readSegments, LEAD } = require('../src/TimeMachine');
const { PlaybackService } = require('../src/services/PlaybackService');

const quiet = { info() {}, warn() {}, success() {}, error() {}, debug() {} };
const v = (title, duration = 200, channel = 'TRT Arşiv', id = title) => ({ id, title, duration, channel });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sg-zaman-'));
const until = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('zaman aşımı'); await new Promise(r => setTimeout(r, 10)); } };

test('başlıktaki yıl: tam yıl ve sezon; başka sayının içindeki yıl sayılmaz', () => {
    assert.ok(hasYear('TV1 Reklam Kuşağı (03.11.1987)', 1987));
    assert.ok(!hasYear('Dizi 119871. sahne', 1987));
    assert.ok(!hasYear('Fenerbahçe (1986-87 sezonu)', 1987));
    assert.ok(hasYear('Fenerbahçe (1986-87 sezonu)', 1987, true));
    assert.ok(hasYear('Turk Gol 86 87', 1987, true));
});

test('türler: başlıktan ayrılır, o yıldan olmayan elenir', () => {
    const is = (title, dur, ch) => classify(v(title, dur, ch), 1987);
    assert.strictEqual(is('TV1 Reklam Kuşağı (15.10.1987)', 632, 'DDKR'), 'reklam');
    assert.strictEqual(is('TV1 Ana Haber Bülteni ve Spor Haberleri (01.12.1987)', 2577), 'haber');
    assert.strictEqual(is('Zeki Müren - Nasıl Geçti Habersiz 1987', 200), 'muzik');
    assert.strictEqual(is('Galatasaray - Beşiktaş: 2-2 (1986-87 sezonu)', 138, 'TRT SPOR Arşiv'), 'spor');
    assert.strictEqual(is('TRT UNUTULMAZ ÇİZGİ DİZİ HEMAN ( 1987 )', 85), 'cizgi');
    assert.strictEqual(is('Güzel ve Çirkin - Dizisi (TRT,1987) TAM BÖLÜM', 2917), 'dizi');
    assert.strictEqual(is('TRT UNUTULMAZ DİZİ - ŞÖHRET ( 1987 )', 106), 'arsiv');
    assert.strictEqual(is("İstanbul'da Kar Sonrası (1987) | TRT Arşiv", 125), 'arsiv');
    assert.strictEqual(is('Sezen Aksu - Sarı Odalar (Official Video)', 326), null);
    assert.strictEqual(is('1987 doğumlu futbolcular', 300), null);
    assert.strictEqual(is("Yapay zeka ile 1987 İstanbul'u", 300), null);
    assert.strictEqual(is('Show TV Reklam Kuşağı 1987', 300), null, 'Show TV 1987\'de yoktu');
    assert.strictEqual(is('Bir gün 1987', 300, 'Rastgele Kanal'), null);
    assert.strictEqual(cleanTitle("İstanbul'da Kar Sonrası (1987) | TRT Arşiv", 1987), "İstanbul'da Kar Sonrası");
});

test('program: türler dönüşümlü, liste bitince baştan, son gösterilenler sona', () => {
    const items = ['reklam', 'reklam', 'reklam', 'haber', 'muzik'].map((kind, i) => ({ id: `x${i}`, kind, title: kind, year: 1987 }));
    const p = new Programme(1987, { seen: new Set(['x0', 'x1']), random: () => 0 });
    assert.strictEqual(p.next(), null);
    p.add(items);
    const first = Array.from({ length: 5 }, () => p.next());
    assert.strictEqual(first.find(x => x.kind === 'reklam').id, 'x2');
    assert.strictEqual(new Set(first.map(x => x.id)).size, 5);
    assert.ok(p.next(), 'bitince yeniden başlar');
    p.remove('x3');
    for (let i = 0; i < 12; i++) assert.notStrictEqual(p.next().id, 'x3');
});

test('arşiv listesi: saklanır, yeniden aranmaz; hatalı arama saklanmaz', async () => {
    const file = path.join(tmp(), 'arsiv.json');
    let calls = 0;
    const search = async (q) => { calls++; return Array.from({ length: 5 }, (_, i) => v(`${q} reklam ${i} 1987`, 60, 'x', `${q}${i}`)); };
    const p = await new TimeMachineCatalog({ search, file, logger: quiet }).open(1987);
    await p.done;
    assert.ok(p.size > 10 && calls > 5);
    const again = new TimeMachineCatalog({ search, file, logger: quiet });
    const n = calls;
    assert.strictEqual((await again.open(1987)).size, p.size);
    assert.strictEqual(calls, n);
    const broken = new TimeMachineCatalog({ search: async () => { throw new Error('ağ yok'); }, logger: quiet });
    await assert.rejects(broken.open(1990), /ağ yok/);
    assert.deepStrictEqual(broken.data.years, {});
});

test('az video çıkan yılda komşu yıllara bakılır', async () => {
    const asked = [];
    const c = new TimeMachineCatalog({ logger: quiet, search: async (q) => { asked.push(q); return q === '1969 TRT Arşiv' ? [v('Ay yolculuğu (1969) | TRT Arşiv')] : []; } });
    const p = await c.open(1970);
    assert.strictEqual(p.next().year, 1969);
    assert.ok(asked.includes('1971 TRT Arşiv'));
});

test('FFmpeg: zaman damgası kaldığı yerden, uzun program kararır, sesi ayrı olan ayrı okunur', () => {
    const a = clipArgs({ video: 'https://v', audio: 'https://a', prefix: 'p1', offset: 12.4, play: 300, cut: true });
    assert.strictEqual(a[a.indexOf('-output_ts_offset') + 1], '22.400');
    assert.strictEqual(a.filter(x => x === '-readrate').length, 2);
    assert.ok(a.includes('1:a:0'));
    assert.match(a[a.indexOf('-vf') + 1], /drawgrid.*fade=t=out:st=299/);
    const b = clipArgs({ video: 'v.mp4', audio: null, prefix: 'p1', offset: 0, play: 10, crt: false, burst: false });
    assert.ok(!b.includes('-readrate') && b.includes('0:a:0') && !b.includes('-reconnect'));
    assert.doesNotMatch(b[b.indexOf('-vf') + 1], /drawgrid|fade/);
    assert.match(cardArgs({ prefix: 'p1', offset: 0, opening: true }).join(' '), /smptebars/);
    assert.deepStrictEqual(readSegments('#EXTM3U\n#EXTINF:2.000000,\np1_00000.ts\n#EXTINF:1.2,\r\nC:/x/p1_00001.ts\r\n'), [{ dur: 2, file: 'p1_00000.ts' }, { dur: 1.2, file: 'p1_00001.ts' }]);
});

/** Sahte FFmpeg: -t kadar 2 sn'lik parçayı hemen yazar. broken(prefix sayısı) → hata */
const rigs = [];
test.afterEach(() => { while (rigs.length) rigs.pop().stop(); });
function rig({ fail = () => false, duration = 20, hang = () => false } = {}) {
    const dir = tmp();
    const clock = { t: 1e6 };
    const kills = [], sent = [], resolved = [], offsets = [];
    let serial = 0;
    const spawn = (bin, args, { cwd }) => {
        const p = new EventEmitter();
        p.stderr = new EventEmitter();
        const list = args[args.length - 1], prefix = list.replace('.m3u8', '');
        const sec = Number(args[args.indexOf('-t') + 1]);
        const input = args[args.indexOf('-i') + 1];
        offsets.push(Number(args[args.indexOf('-output_ts_offset') + 1]) - 10);
        const broken = fail(input);
        let text = '#EXTM3U\n';
        if (!broken) for (let i = 0; i * 2 < sec; i++) { const d = Math.min(2, sec - i * 2); fs.writeFileSync(path.join(cwd, `${prefix}_${i}.ts`), 'x'); text += `#EXTINF:${d},\n${prefix}_${i}.ts\n`; }
        fs.writeFileSync(path.join(cwd, list), text);
        if (!hang(input)) setImmediate(() => p.emit('close', broken ? 1 : 0));
        return p;
    };
    const catalog = {
        seen: [], markSeen(id) { this.seen.push(id); },
        async open(year) {
            const p = new Programme(year, { random: () => 0 });
            if (year !== 1970) p.add(Array.from({ length: 6 }, (_, i) => ({ id: `${year}-${i}`, title: `V${i}`, kind: 'reklam', duration, year })));
            return p;
        }
    };
    const playback = new PlaybackService({ now: () => clock.t, logger: quiet });
    const tm = new TimeMachine({
        workDir: dir, catalog, playback, port: 3000, spawn, kill: (p) => { kills.push(p); }, logger: quiet, now: () => clock.t,
        fonts: () => { const f = path.join(dir, 'f.ttf'); fs.writeFileSync(f, ''); return { bold: f, regular: f }; },
        resolve: async (u) => { resolved.push(u); serial++; return { video: `v:${u}`, audio: null }; },
        tv: { play: async (ip, url) => { sent.push(url); }, localIpFor: () => '10.0.0.1' }
    });
    rigs.push(tm);
    const pass = (sec) => { for (let i = 0; i < sec; i++) { clock.t += 1000; tm.lastHit = clock.t; tm.tick(); } };
    return { tm, dir, clock, kills, sent, resolved, playback, catalog, offsets, pass };
}

test('kanal: TV\'ye bir kez gönderilir, parçalar gerçek zamanla ve boşluksuz yayınlanır', async () => {
    const r = rig();
    const st = await r.tm.start({ year: 1987, tvIp: '10.0.0.5' });
    assert.ok(st.active && st.year === 1987);
    assert.strictEqual(r.sent.length, 1);
    const src = r.tm.source(r.tm.token);
    // TV gibi: hazır olan parçaları sırayla alır
    let n = src.first();
    const read = () => { const got = []; for (let f; (f = src.get(n)); n++) { assert.ok(fs.existsSync(f)); got.push(n); } return got; };
    await until(() => r.tm.end > 30);
    assert.deepStrictEqual(read(), [0, 1, 2, 3], `yalnız ${LEAD} sn önden`);
    let last = 3;
    for (let i = 0; i < 40; i++) {
        r.pass(2);
        await until(() => r.tm.end - r.tm.head > 10);
        const list = read();
        assert.ok(list.length <= 2 && (!list.length || list[0] === last + 1), 'sıra atlamaz, gerçek zamandan hızlı gitmez');
        if (list.length) last = list[list.length - 1];
    }
    assert.strictEqual(r.sent.length, 1);
    // Her video bir öncekinin bittiği yerden damgalanır
    assert.ok(r.offsets.every((o, i) => i === 0 || o > r.offsets[i - 1]));
    assert.match(r.playback.current.title, /^1987 · V\d/);
    assert.strictEqual(src.get(0), null, 'eski parça silindi');
    assert.ok(src.first() >= last - LEAD / 2 - 1);
    assert.strictEqual(r.tm.source('99999'), null);
    r.tm.stop();
    assert.ok(!src.alive());
});

test('duraklatınca yayın bekler, kapanmaz; TV bırakınca kapanır', async () => {
    const r = rig();
    await r.tm.start({ year: 1987, tvIp: 'x' });
    await until(() => r.tm.end > 30);
    r.playback.pause();
    const head = r.tm.head;
    for (let i = 0; i < 120; i++) { r.clock.t += 1000; r.tm.tick(); }
    assert.strictEqual(r.tm.head, head);
    assert.ok(r.tm.active);
    r.playback.resume();
    r.tm.lastHit = r.clock.t;
    for (let i = 0; i < 50; i++) { r.clock.t += 1000; r.tm.tick(); }
    assert.ok(!r.tm.active);
    assert.strictEqual(r.playback.current, null);
});

test('sıradaki program ve yıl değişimi: TV\'ye komut gitmez, sıra numarası sürer', async () => {
    const r = rig({ duration: 100 });
    await r.tm.start({ year: 1987, tvIp: 'x' });
    await until(() => r.tm.end > 60);
    r.pass(12);
    const cur = r.tm.onAir(), next = r.tm.status().next[0].title;
    r.tm.skip();
    const src = r.tm.source(r.tm.token);
    let lastSent = src.first();
    while (src.get(lastSent + 1)) lastSent++;
    await until(() => r.tm.end - r.tm.head > 20);
    r.pass(14);
    assert.notStrictEqual(r.tm.onAir(), cur);
    assert.strictEqual(r.tm.onAir().title, next);
    assert.ok(src.get(lastSent + 1));
    await r.tm.start({ year: 1994, tvIp: 'x' });
    await until(() => r.tm.end - r.tm.head > 20);
    r.pass(20);
    assert.strictEqual(r.tm.status().year, 1994);
    assert.match(r.tm.onAir().id, /^1994/);
    assert.strictEqual(r.sent.length, 1);
    // Olmayan yıl: eski kanal sürer
    await assert.rejects(r.tm.start({ year: 1970, tvIp: 'x' }), /1970 yılından video bulunamadı/);
    assert.strictEqual(r.tm.status().year, 1994);
    assert.strictEqual(r.tm.status().changing, false);
    r.tm.stop();
});

test('açılmayan video atlanır ve unutulur; hiçbiri açılmazsa kanal nedenini söyler', async () => {
    const r = rig({ fail: (u) => /1987-[0-3]$/.test(u) });
    await r.tm.start({ year: 1987, tvIp: 'x' });
    await until(() => { r.pass(1); return r.catalog.seen.length >= 2; });
    assert.ok(r.catalog.seen.every(id => /-[45]$/.test(id)));
    r.tm.stop();
    const bad = rig({ fail: (u) => /^v:/.test(u) });
    await bad.tm.start({ year: 1987, tvIp: 'x' }).catch(() => { });
    await until(() => !bad.tm.active);
    assert.match(bad.tm.failure.message, /açılamadı|kalmadı/);
});

test('TV\'de başka bir şey açılınca ve durdurunca kapanır, FFmpeg öldürülür', async () => {
    const r = rig({ hang: (u) => /^v:/.test(u), duration: 100 });
    await r.tm.start({ year: 1987, tvIp: 'x' });
    await until(() => r.tm.end > 60);
    r.playback.start({ videoUrl: 'film', title: 'Film' });
    assert.ok(!r.tm.active);
    assert.strictEqual(r.kills.length, 1);
    assert.strictEqual(r.playback.current.title, 'Film', 'yeni yayına dokunulmaz');
});

test('video adresi gecikirse yayın tükenmez: ara kartı girer', async () => {
    const r = rig();
    const open = [];
    r.tm.resolve = () => new Promise(resolve => { open.push(() => resolve({ video: 'v:x', audio: null })); });
    await r.tm.start({ year: 1987, tvIp: 'x' });
    await until(() => { r.pass(1); return r.tm.end > 14; });
    assert.ok(r.tm.end - r.tm.head > 0 && r.tm.segs.every(s => !s.item));
    r.tm.resolve = async () => ({ video: 'v:x', audio: null });
    open.forEach(f => f());
    await until(() => r.tm.segs.some(s => s.item));
});

test('yıl sınırı', async () => {
    const r = rig();
    for (const y of [1900, 2030, 'abc', undefined]) await assert.rejects(r.tm.start({ year: y, tvIp: 'x' }), /arasında olmalı/);
    assert.throws(() => r.tm.skip(), /açık değil/);
});

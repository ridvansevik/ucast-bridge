/**
 * "Hangi yıl?" yarışması (src/YearGame.js). İnternet, TV ve FFmpeg gerekmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { YearGame, points, cleanName, questionArgs, insertArgs, ASK, CLIP } = require('../src/YearGame');
const { YearGameRoutes } = require('../src/routes/YearGameRoutes');
const { TimeMachineCatalog } = require('../src/TimeMachineCatalog');
const { PlaybackService } = require('../src/services/PlaybackService');

const quiet = { info() {}, warn() {}, success() {}, error() {}, debug() {} };
const tick = () => new Promise(r => setImmediate(r));

const v = (title) => ({ id: title, title, duration: 200, channel: 'TRT Arşiv' });
const rigs = [];
test.afterEach(() => { while (rigs.length) rigs.pop().stop(); });
/** Sahte FFmpeg: soru dosyasını da yayın parçalarını da hemen yazar. bad(sıra) → soru hazırlanamaz */
function rig({ bad = () => false, short = () => false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-yarisma-'));
    const clock = { t: 1e6 }, sent = [], kills = [], offsets = [], cards = [];
    let made = 0;
    const spawn = (bin, args, { cwd }) => {
        const p = new EventEmitter();
        p.stderr = new EventEmitter();
        const out = args[args.length - 1];
        if (out.endsWith('.mkv')) {
            const n = ++made;
            fs.writeFileSync(path.join(cwd, out), 'x');
            setImmediate(() => { p.stderr.emit('data', `frame=1 time=00:00:${short(n) ? '12.00' : `${CLIP}.00`} speed=9x`); p.emit('close', bad(n) ? 1 : 0); });
            return p;
        }
        const prefix = out.replace('.m3u8', ''), sec = Number(args[args.indexOf('-t') + 1]);
        offsets.push([Number(args[args.indexOf('-output_ts_offset') + 1]) - 10, sec]);
        if (args.includes('-filter_complex')) cards.push(fs.readdirSync(cwd).filter(f => f.startsWith(prefix + '_') && f.endsWith('.txt')).map(f => fs.readFileSync(path.join(cwd, f), 'utf8')));
        let text = '#EXTM3U\n';
        for (let i = 0; i * 2 < sec; i++) { fs.writeFileSync(path.join(cwd, `${prefix}_${i}.ts`), 'x'); text += `#EXTINF:${Math.min(2, sec - i * 2)},\n${prefix}_${i}.ts\n`; }
        fs.writeFileSync(path.join(cwd, out), text);
        setImmediate(() => p.emit('close', 0));
        return p;
    };
    const playback = new PlaybackService({ now: () => clock.t, logger: quiet });
    const game = new YearGame({
        workDir: dir, playback, port: 3000, spawn, kill: (p) => kills.push(p), logger: quiet, now: () => clock.t, random: () => 0.5, sleep: tick,
        fonts: () => { const f = path.join(dir, 'f.ttf'); fs.writeFileSync(f, ''); return { bold: f, regular: f }; },
        catalog: { seen: [], markSeen(id) { this.seen.push(id); }, async pick(year) { return [{ id: `v${year}`, title: `Görüntü ${year}`, duration: 300, year, kind: 'reklam' }]; } },
        resolve: async (u) => ({ video: `https://x/${u}`, audio: null }),
        tv: { play: async (ip, url) => { sent.push(url); }, localIpFor: () => '10.0.0.1', resolveIp: () => 'tv', sendKey: async () => { } }
    });
    rigs.push(game);
    /** Koşul sağlanana kadar saati ilerletir (TV okuyormuş gibi) */
    const run = async (cond, max = 60000) => {
        for (let i = 0; !cond(); i++) {
            if (i > max) throw new Error('koşul gerçekleşmedi');
            if (game.active && game.pb) { clock.t += 50; game.lastHit = clock.t; game.tick(); }
            await tick();
        }
    };
    const play = (o) => game.play({ k: game.key, ...o });
    return { game, clock, sent, kills, offsets, cards, playback, run, play, dir };
}

test('puan: tam yıl 1000, uzaklaştıkça azalır, tahminsiz 0', () => {
    assert.strictEqual(points(1987, 1987), 1000);
    assert.strictEqual(points(1986, 1987), points(1988, 1987));
    assert.ok(points(1986, 1987) > points(1980, 1987) && points(1980, 1987) > points(1970, 1987));
    assert.strictEqual(points(null, 1987), 0);
});

test('ad: simge, satır sonu ve fazlası atılır', () => {
    assert.strictEqual(cleanName('  Ayşe\n<b>🎉 '), 'Ayşe b');
    assert.strictEqual(cleanName('a'.repeat(40)).length, 14);
    assert.strictEqual(cleanName('🎉'), '');
    assert.strictEqual(cleanName(undefined), '');
});

test('FFmpeg: soru süresince yıl gizli, sonra görünür; hazır soru yeniden kodlanmadan eklenir', () => {
    const a = questionArgs({ video: 'https://v', audio: 'https://a', at: 40, name: 'q1' });
    const vf = a[a.indexOf('-vf') + 1];
    assert.match(vf, new RegExp(`q1_yil\\.txt[^,]*(?:,[^d])?.*?gte\\(t,${ASK}\\)`));
    assert.ok(!a.includes('-output_ts_offset') && a.includes('1:a:0') && a.filter(x => x === '-ss').length === 2);
    const b = insertArgs({ name: 'q1', prefix: 'p2', offset: 12 });
    assert.strictEqual(b[b.indexOf('-c') + 1], 'copy');
    assert.strictEqual(b[b.indexOf('-output_ts_offset') + 1], '22.000');
    assert.ok(!b.includes('libx264'));
});

test('oyun baştan sona: katıl, tahmin et, puanlan, kazanan, yeni oyun', async () => {
    const r = rig();
    await r.game.start({ tvIp: 'tv', count: 5 });
    assert.strictEqual(r.sent.length, 1);
    assert.match(r.sent[0], /\/yarisma\/\d+\/yayin\.ts$/);
    assert.throws(() => r.game.begin(), /Henüz katılan yok/);
    const ali = r.play({ action: 'join', name: 'Ali' }).me, ayse = r.play({ action: 'join', name: 'Ayşe' }).me;
    assert.strictEqual(r.play({ action: 'join', name: 'ali' }).me.name, 'ali 2');
    assert.strictEqual(r.play({ action: 'join', id: ali.id, name: 'Başka' }).me.name, 'Ali', 'sayfa yenilenince aynı oyuncu');
    await r.run(() => r.cards.some(c => c.join().includes('Ali')));
    r.play({ action: 'start', id: ayse.id });
    for (let no = 1; no <= 5; no++) {
        await r.run(() => r.play({ id: ali.id }).phase === 'guess' && r.play({ id: ali.id }).no === no);
        const g = r.play({ id: ali.id });
        assert.ok(g.left > ASK - 2 && g.left <= ASK);
        const year = r.game.current().year;
        assert.ok(!JSON.stringify(g).includes(String(year)), 'doğru yıl süre dolmadan gitmez');
        r.play({ action: 'guess', id: ali.id, year: 1970 });
        r.play({ action: 'guess', id: ali.id, year });      // fikrini değiştirdi
        if (no < 3) r.play({ action: 'guess', id: ayse.id, year: year + 1 });
        await r.run(() => r.play({ id: ali.id }).phase === 'result');
        assert.throws(() => r.play({ action: 'guess', id: ayse.id, year }), /Süre doldu/);
        const res = r.play({ id: ali.id });
        assert.strictEqual(res.year, year);
        assert.strictEqual(res.gained, 1000);
        assert.strictEqual(r.play({ id: ayse.id }).guess, no < 3 ? year + 1 : null);
    }
    await r.run(() => r.play({ id: ali.id }).phase === 'final');
    const end = r.play({ id: ali.id });
    assert.deepStrictEqual(end.players[0], { name: 'Ali', score: 5000, me: true });
    assert.ok(r.cards.some(c => c.includes('Ali') && c.includes('5000 puan')));
    // Yayın boşluksuz: her bölüm bir öncekinin bittiği yerden
    r.offsets.forEach(([o, sec], i) => { if (i) assert.ok(Math.abs(o - r.offsets[i - 1][0] - r.offsets[i - 1][1]) < 0.01, `bölüm ${i}`); });
    await r.run(() => r.play({ id: ali.id }).phase === 'lobby');
    assert.strictEqual(r.play({ id: ali.id }).players[0].score, 5000, 'yeni oyuna kadar puanlar durur');
    r.play({ action: 'start', id: ali.id });
    assert.strictEqual(r.play({ id: ali.id }).players[0].score, 0);
    assert.strictEqual(r.sent.length, 1);
});

test('TV\'nin payı erimez: soru ve puan kartları yetişir', async () => {
    const r = rig();
    await r.game.start({ tvIp: 'tv', count: 5 });
    const { me } = r.play({ action: 'join', name: 'A' });
    r.play({ action: 'start', id: me.id });
    let least = Infinity;
    await r.run(() => { least = Math.min(least, r.game.end - r.game.head); return r.play({ id: me.id }).phase === 'final'; });
    assert.ok(least > 2, `en az ${least} sn`);
});

test('açılmayan / kısa video atlanır; hiçbiri açılmazsa nedeniyle kapanır', async () => {
    const r = rig({ bad: (n) => n === 1, short: (n) => n === 2 });
    await r.game.start({ tvIp: 'tv', count: 5 });
    await r.run(() => r.game.game.ready.filter(Boolean).length === 5);
    assert.strictEqual(fs.readFileSync(path.join(r.game.dir, `${r.game.game.ready[0].name}_no.txt`), 'utf8'), 'SORU 1');
    const none = rig({ bad: () => true });
    await none.game.start({ tvIp: 'tv' }).catch(() => { });
    await none.run(() => !none.game.active);
    assert.match(none.game.failure.message, /video açılamadı/);
});

test('girişler: anahtar, ad, sınır, yıl; TV\'de başka şey açılınca kapanır', async () => {
    const r = rig();
    await assert.rejects(r.game.start({ tvIp: 'tv', count: 3 }), /Soru sayısı/);
    await r.game.start({ tvIp: 'tv' });
    await assert.rejects(r.game.start({ tvIp: 'tv' }), /zaten açık/);
    for (const k of [undefined, '', 'x', ['a']]) assert.throws(() => r.game.play({ k, action: 'join', name: 'A' }), /kapandı/);
    assert.throws(() => r.play({ action: 'join', name: ' ' }), /Bir ad yaz/);
    assert.throws(() => r.play({ action: 'guess', year: 1990 }), /katıl/);
    const { me } = r.play({ action: 'join', name: 'A' });
    assert.throws(() => r.play({ action: 'guess', id: me.id, year: 1990 }), /Süre doldu/);
    assert.throws(() => r.play({ action: 'guess', id: me.id, year: 'abc' }), /arasında/);
    for (let i = 0; i < 11; i++) r.play({ action: 'join', name: `P${i}` });
    assert.throws(() => r.play({ action: 'join', name: 'Fazla' }), /dolu/);
    assert.ok(!JSON.stringify(r.game.status()).includes('P1') && !JSON.stringify(r.game.status()).includes(r.game.key), 'health şifresiz: ad ve anahtar yok');
    r.playback.start({ videoUrl: 'film', title: 'Film' });
    assert.ok(!r.game.active);
    assert.strictEqual(r.playback.current.title, 'Film');
});

test('uçlar: telefon sayfası, oyun ucu, karekod', async () => {
    const express = require('express');
    const { AppContext } = require('../src/core/AppContext');
    const r = rig();
    const ctx = new AppContext({ logger: quiet, config: { get: () => undefined }, errors: {
        sendError: (res, status, error, extra = {}) => res.status(status).json({ success: false, error, ...extra }),
        handleError: (res, e) => res.status(e.status || 500).json({ success: false, error: e.message, code: e.code })
    } });
    ctx.register('yearGame', r.game); ctx.register('tv', r.game.tv); ctx.register('playback', r.playback);
    const app = express();
    app.use(express.json());
    new YearGameRoutes(ctx).mount(app);
    const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
    try {
        assert.match(await (await fetch(`${base}/oyun?k=x`)).text(), /oyun\.js/);
        assert.strictEqual((await fetch(`${base}/api/yeargame/qr.svg`)).status, 409);
        const st = await (await post('/api/yeargame/start', { count: 5 })).json();
        assert.match(st.yearGame.joinUrl, /^http:\/\/10\.0\.0\.1:3000\/oyun\?k=[0-9a-f]{16}$/);
        assert.match(await (await fetch(`${base}/api/yeargame/qr.svg`)).text(), /^<svg/);
        assert.strictEqual((await post('/api/yeargame/play', { k: 'yanlış' })).status, 404);
        const j = await (await post('/api/yeargame/play', { k: r.game.key, action: 'join', name: 'Can' })).json();
        assert.strictEqual(j.game.me.name, 'Can');
        assert.strictEqual((await fetch(`${base}/yarisma/999/yayin.ts`)).status, 404);
        assert.strictEqual((await (await post('/api/yeargame/stop')).json()).yearGame.active, false);
    } finally { server.close(); server.closeAllConnections(); }
});

test('panel şifresi: telefon yalnız oyuna ulaşır', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const list = eval(/const AUTH_FREE = (\[[\s\S]*?\]);/.exec(src)[1]);
    const free = (p) => list.some(re => re.test(p));
    for (const p of ['/oyun', '/oyun.js', '/api/yeargame/play', '/yarisma/3/yayin.ts']) assert.ok(free(p), p);
    for (const p of ['/api/yeargame', '/api/yeargame/start', '/api/yeargame/stop', '/api/yeargame/qr.svg']) assert.ok(!free(p), p);
});

test('soru videosu: listesi olmayan yılda en çok iki arama, komşu yıl gelmez, gösterilen sona', async () => {
    const asked = [];
    const c = new TimeMachineCatalog({ logger: quiet, random: () => 0, search: async (q) => { asked.push(q); return ['a', 'b'].map(x => ({ id: q + x, title: `TRT Arşiv reklam haber ${q} ${x}`, duration: 200, channel: 'TRT Arşiv' })); } });
    const list = await c.pick(1985);
    assert.strictEqual(asked.length, 2);
    assert.ok(list.length >= 2 && list.every(v => v.year === 1985));
    c.markSeen(list[0].id);
    assert.strictEqual((await c.pick(1985)).pop().id, list[0].id);
    // Şarkı yüklemesi ve derleme sorulmaz: görüntüsü o yıldan değildir
    const songs = new TimeMachineCatalog({ logger: quiet, search: async () => [v('Erkin Koray - Şarkı 1975 TRT Lyrics Video'), v('1975 TRT reklam kuşağı remastered'), v('TRT haber bülteni 1975')] });
    assert.deepStrictEqual((await songs.pick(1975)).map(x => x.kind), ['haber']);
    const off = new TimeMachineCatalog({ logger: quiet, search: async () => { throw new Error('ağ yok'); } });
    await assert.rejects(off.pick(1985), /ağ yok/);
});

// İnternetten altyazı (OpenSubtitles): parmak izi, sıralama, arama / indirme / kaydetme.
// İnternete çıkmaz: sahte fetch kullanılır, dosyalar geçici klasöre yazılır.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OpenSubtitles, osHash, rankResults, confident, langOrder, langOfFile } = require('../src/OpenSubtitles');

const SRT = '1\n00:00:01,000 --> 00:00:03,000\nMerhaba\n';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sg-subs-')); }

test('osHash: boyut + ilk/son 64 KB sözcük toplamı', async () => {
    const dir = tmpDir();
    try {
        const a = path.join(dir, 'a.mkv');
        fs.writeFileSync(a, Buffer.alloc(131072));
        assert.strictEqual(await osHash(a), '0000000000020000');
        const buf = Buffer.alloc(200000);
        buf.writeBigUInt64LE(5n, 0);                       // ilk 64 KB
        buf.writeBigUInt64LE(0xffffffffffffffffn, 200000 - 8); // son 64 KB: taşma 64 bitte kesilir
        const b = path.join(dir, 'b.mkv');
        fs.writeFileSync(b, buf);
        const expect = (200000n + 5n + 0xffffffffffffffffn) & ((1n << 64n) - 1n);
        assert.strictEqual(await osHash(b), expect.toString(16).padStart(16, '0'));
        const small = path.join(dir, 's.mkv');
        fs.writeFileSync(small, Buffer.alloc(1000));
        assert.strictEqual(await osHash(small), null);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const item = (id, a = {}) => ({ attributes: { language: 'tr', download_count: 100, files: [{ file_id: id, file_name: `f${id}.srt` }], ...a } });

test('rankResults: parmak izi önde, başka bölüm elenir, makine çevirisi geride', () => {
    const r = rankResults([
        item(1, { release: 'Dune.2021.1080p.WEB-DL.DDP5.1.x264-EVO', download_count: 5000 }),
        item(2, { release: 'Dune.2021.720p.BluRay', moviehash_match: true }),
        item(3, { release: 'Dune.2021.1080p.WEB-DL.DDP5.1.x264-EVO', machine_translated: true, download_count: 99999 }),
        item(4, { release: 'Dune 1984', feature_details: { year: 1984 } })
    ], { fileName: 'Dune.2021.1080p.WEB-DL.DDP5.1.x264-EVO.mkv', year: 2021 });
    assert.deepStrictEqual(r.map(x => x.fileId), [2, 1, 3, 4]);
    assert.ok(r[1].sim > 0.9);
    assert.ok(confident(r[0]) && confident(r[1]));
    assert.ok(!confident(r[2]), 'makine çevirisi kendiliğinden kullanılmaz');

    const ep = rankResults([
        item(10, { feature_details: { season_number: 1, episode_number: 3 } }),
        item(11, { feature_details: { season_number: 1, episode_number: 4 } }),
        item(10, { feature_details: { season_number: 1, episode_number: 3 }, moviehash_match: true })
    ], { fileName: 'x', season: 1, episode: 3 });
    assert.deepStrictEqual(ep.map(x => x.fileId), [10]);
    assert.strictEqual(ep[0].hashMatch, true, 'aynı altyazı iki kez gelirse parmak izi tutanı kalır');
});

test('langOrder / langOfFile', () => {
    assert.deepStrictEqual(langOrder('tr,en'), ['tr', 'en']);
    assert.deepStrictEqual(langOrder('xx'), ['tr']);
    assert.deepStrictEqual(langOrder(''), ['tr']);
    assert.strictEqual(langOfFile('C:\\F\\Dune.en.srt'), 'en');
    assert.strictEqual(langOfFile('/f/Dune.tr.os123.srt'), 'tr');
    assert.strictEqual(langOfFile('/f/Dune.Turkish.srt'), 'tr');
    assert.strictEqual(langOfFile('/f/Dune.srt'), null);
});

/** Sahte OpenSubtitles: istekleri kaydeder */
function fakeOs({ quota = false, loginOk = true } = {}) {
    const calls = [];
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        calls.push({ url: u, opts });
        if (u.hostname === 'dl.example') return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(u.searchParams.get('t') === 'b' ? SRT + '\n2\n00:00:04,000 --> 00:00:05,000\nB\n' : SRT) };
        if (opts.headers['Api-Key'] !== 'K'.repeat(32)) return json(401, { message: 'bad key' });
        const p = u.pathname.replace(/^\/api\/v1/, '');
        if (p === '/infos/formats') return json(200, { data: {} });
        if (p === '/login') {
            const b = JSON.parse(opts.body);
            return loginOk && b.password === 'pw' ? json(200, { token: 'TOK', base_url: 'api.opensubtitles.com', user: { allowed_downloads: 20 } }) : json(401, { message: 'no' });
        }
        if (p === '/subtitles') {
            if (u.searchParams.get('moviehash')) return json(200, { data: [item(7, { release: 'Some.Film.2020.1080p' })] });
            return json(200, { data: [item(8, { release: 'Some Film 2020 720p', download_count: 50000 }), item(9, { language: 'en' })] });
        }
        if (p === '/download') {
            if (quota) return json(406, { message: 'limit', reset_time: '5 saat' });
            const id = JSON.parse(opts.body).file_id;
            return json(200, { link: `https://dl.example/x.srt?t=${id === 8 ? 'b' : 'a'}`, remaining: 4, reset_time: '23 saat' });
        }
        return json(404, {});
    };
    return { calls, fetchImpl };
}

test('arama, indirme, videonun yanına kaydetme ve oturum', async () => {
    const dir = tmpDir();
    try {
        const video = path.join(dir, 'Some.Film.2020.1080p.mkv');
        fs.writeFileSync(video, Buffer.alloc(140000, 1));
        const f = fakeOs();
        let user = '', pass = '';
        const subs = new OpenSubtitles({ key: () => 'K'.repeat(32), user: () => user, pass: () => pass, fetchImpl: f.fetchImpl, fallbackDir: path.join(dir, 'fb') });

        const { items, parsed, hash } = await subs.search({ file: video, lang: 'tr' });
        assert.strictEqual(hash, true);
        assert.strictEqual(parsed.title, 'Some Film');
        assert.deepStrictEqual(items.map(i => i.fileId), [7, 8], 'İngilizce sonuç Türkçe aramada gösterilmez; parmak izi önde');
        const q = f.calls.find(c => c.url.searchParams.get('query'));
        assert.strictEqual(q.url.searchParams.get('query'), 'some film');
        assert.deepStrictEqual([...q.url.searchParams.keys()], [...q.url.searchParams.keys()].sort(), 'parametreler alfabetik');
        assert.strictEqual(q.opts.headers['User-Agent'], 'SunGateCast v1.0');
        assert.ok(!q.url.toString().includes(dir.replace(/\\/g, '/')) && !q.url.toString().includes(encodeURIComponent(dir)), 'dosya yolu gönderilmez');

        // Önbellek: ikinci arama istek yapmaz
        const n = f.calls.length;
        await subs.search({ file: video, lang: 'tr' });
        assert.strictEqual(f.calls.length, n);

        const got = await subs.download({ fileId: 7, file: video, lang: 'tr' });
        assert.strictEqual(got.path, path.join(dir, 'Some.Film.2020.1080p.tr.srt'));
        assert.strictEqual(fs.readFileSync(got.path, 'utf8'), SRT);
        assert.strictEqual(got.remaining, 4);
        // Aynı adda farklı altyazı: üzerine yazılmaz
        const got2 = await subs.download({ fileId: 8, file: video, lang: 'tr' });
        assert.strictEqual(path.basename(got2.path), 'Some.Film.2020.1080p.tr.os8.srt');
        assert.strictEqual(fs.readFileSync(got.path, 'utf8'), SRT);

        // Oturum: indirmede Bearer jeton
        user = 'ali'; pass = 'pw';
        await subs.download({ fileId: 7, file: video, lang: 'tr' });
        const dl = f.calls.filter(c => c.url.pathname.endsWith('/download')).pop();
        assert.strictEqual(dl.opts.headers.Authorization, 'Bearer TOK');
        assert.deepStrictEqual(await subs.check(), { loggedIn: true, allowed: 20 });
        pass = 'yanlis';
        await assert.rejects(subs.check(), { code: 'OS_BAD_LOGIN' });

        // autoFind: en iyi sonucu indirir
        user = ''; pass = '';
        const auto = await subs.autoFind(video, ['tr']);
        assert.strictEqual(auto.item.fileId, 7);
        assert.strictEqual(auto.confident, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hatalar: anahtar yok, yanlış anahtar, indirme hakkı doldu', async () => {
    const dir = tmpDir();
    try {
        const video = path.join(dir, 'Film.2020.mkv');
        fs.writeFileSync(video, Buffer.alloc(140000));
        await assert.rejects(new OpenSubtitles({ key: () => '' }).search({ file: video, lang: 'tr' }), { code: 'OS_NO_KEY' });
        const f = fakeOs({ quota: true });
        await assert.rejects(new OpenSubtitles({ key: () => 'X'.repeat(32), fetchImpl: f.fetchImpl }).check(), { code: 'OS_BAD_KEY' });
        const subs = new OpenSubtitles({ key: () => 'K'.repeat(32), fetchImpl: f.fetchImpl });
        await assert.rejects(subs.download({ fileId: 7, file: video, lang: 'tr' }), (e) => e.code === 'OS_QUOTA' && /5 saat/.test(e.message));
        await assert.rejects(subs.search({ file: video, lang: 'de' }), { code: 'BAD_INPUT' });
        await assert.rejects(subs.search({ file: path.join(dir, 'yok.mkv'), lang: 'tr' }), { code: 'FILE_NOT_FOUND' });
        assert.ok(!fs.readdirSync(dir).some(n => n.endsWith('.srt')), 'hata olunca dosya yazılmaz');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

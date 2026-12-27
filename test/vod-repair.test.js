/**
 * Film sitesi bir parçayı vermeyince (429) FFmpeg onu atlayıp boşluğu donmuş kareyle dolduruyordu: film ileri sıçrıyordu.
 * VodSession bunu FFmpeg'in "failed too many times, skipping" satırından yakalar, o noktadan bekleyip yeniden kodlatır.
 * Ayrıca film bitince Günlük'e yazılan özet.
 *
 * Gerçek FFmpeg ve yerel sahte site (aynı süreçte, 127.0.0.1) kullanılır; TV'ye hiçbir şey gönderilmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');
const TranscodeEngine = require('../src/TranscodeEngine');
const { VodSession } = require('../src/VodHls');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('özet: gönderilen süre, sarma, atlanan/kurtarılan parça, aracı, ses kaydırma, HDR', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vodsum-'));
    let relay = { waits: 2, recovered: 1, failed: 0 };
    const s = new VodSession({
        engine: new TranscodeEngine(), baseDir: base, duration: 100,
        data: { video: 'http://x/v.m3u8', audio: 'http://x/a.m3u8', audioOffset: -0.621, hdr: { transfer: 'pq', peak: 1000 } },
        relayStats: () => relay
    });
    try {
        assert.deepStrictEqual(s.summary(), []);                // TV henüz bir şey almadı: özet yok
        [0, 1, 2, 3, 16].forEach(i => s.stats.served.add(i));   // 16: son parça (96–100 sn)
        s.stats.seeks = 1;
        s.stats.skips = 2; s.stats.repaired = 1; s.stats.lost = 1;
        relay = { waits: 7, recovered: 5, failed: 1 };
        const lines = s.summary();
        assert.deepStrictEqual(lines, [
            "📋 Film özeti: TV'ye 0:28 gönderildi, TV 1 kez sardı.",
            '📋 Site 2 kez film parçası vermedi: 1 tanesi yeniden denenerek alındı, 1 tanesi atlandı.',
            '📋 Aracı siteyi 5 kez bekledi; 4 parça bekledikten sonra alındı, 1 parça alınamadı.',
            '📋 Ses ayrı listedeydi ve görüntüye göre 0.62 sn kaydırıldı.',
            '📋 HDR görüntü TV için SDR renklere çevrildi.'
        ]);
        // Sorunsuz film
        s.stats.skips = s.stats.repaired = s.stats.lost = 0;
        relay = { waits: 2, recovered: 1, failed: 0 };
        s.data = { video: 'http://x/v.m3u8' };
        assert.deepStrictEqual(s.summary().slice(1), ['📋 Atlanan parça olmadı.']);
    } finally { s.stop(); }
});

/**
 * Sahte site: v02.ts (8–12 sn), FFmpeg onu ilk kez atladıktan sonra da `blockMs` boyunca 429 döner. (Süre ilk istekten
 * sayılmaz: FFmpeg parçayı önden de ister ve sürüme göre asıl isteği 1,5 sn'den geç yapabiliyor.)
 * Görüntüde her 3 sn'de bir beyaz kare var; çıktıda hepsi yerinde mi bakılır.
 */
async function runFilm(blockMs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodrep-'));
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
        '-i', "color=black:s=160x90:r=25:d=30,geq=lum='if(eq(mod(N+50,75),0),235,16)':cb=128:cr=128",
        '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
        '-hls_segment_filename', path.join(dir, 'v%02d.ts'), path.join(dir, 'v.m3u8')]);
    let skippedAt = 0;
    const srv = http.createServer((q, res) => {
        const b = path.basename(q.url.split('?')[0]);
        if (b === 'v02.ts') {
            if (!skippedAt && s.stats.skips) skippedAt = Date.now();
            if (!skippedAt || Date.now() - skippedAt < blockMs) { res.writeHead(429); return res.end(); }
        }
        const f = path.join(dir, b);
        if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
        res.writeHead(200); fs.createReadStream(f).pipe(res);
    });
    await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const s = new VodSession({
        engine: new TranscodeEngine(), baseDir: out, duration: 30, repairWaitMs: [800, 800, 800],
        data: { video: `http://127.0.0.1:${srv.address().port}/v.m3u8`, isHls: true, encoder: 'libx264', height: 90, sourceFps: 25 }
    });
    try {
        const parts = [];
        for (let i = 0; i < s.count; i++) {
            const f = await s.segment(i);
            assert.ok(f, `${i}. parça hazırlanamadı`);
            parts.push(fs.readFileSync(f));
        }
        const all = path.join(dir, 'all.ts');
        fs.writeFileSync(all, Buffer.concat(parts));
        const lines = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', all]).toString().trim().split(/\r?\n/);
        // Beyaz karelerin zamanı: her karenin ortalama parlaklığı yerine kare sırası yeterli (25 kare/sn, sabit)
        const yavg = execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', all, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-']).toString();
        const values = [...yavg.matchAll(/YAVG=([\d.]+)/g)].map(m => Number(m[1]));
        const flashes = values.map((v, i) => (v > 128 ? Math.round(i / 25) : null)).filter(x => x !== null);
        return { flashes, frames: lines.length, stats: s.stats, summary: s.summary() };
    } finally {
        s.stop();
        srv.close();
        await new Promise(r => setTimeout(r, 1700));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('site parçayı bir süre vermezse film o noktadan yeniden hazırlanır, atlamaz', { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 120000 }, async () => {
    const r = await runFilm(500);
    // Beyaz kareler 1, 4, 7, ... 28. saniyede: hiçbiri eksik değil (eskiden 10. saniyedeki kayboluyordu)
    assert.deepStrictEqual(r.flashes, [1, 4, 7, 10, 13, 16, 19, 22, 25, 28]);
    assert.deepStrictEqual([r.stats.skips, r.stats.repaired, r.stats.lost], [1, 1, 0]);
    assert.match(r.summary.join('\n'), /1 tanesi yeniden denenerek alındı, 0 tanesi atlandı/);
});

test('site parçayı hiç vermezse 3 denemeden sonra atlanır, film sürer', { skip: !hasFfmpeg && 'FFmpeg yok', timeout: 120000 }, async () => {
    const r = await runFilm(Infinity);
    assert.ok(!r.flashes.includes(10), String(r.flashes));      // o parça yok
    assert.ok(r.flashes.includes(13) && r.flashes.includes(28), String(r.flashes)); // ama film sürdü
    assert.deepStrictEqual([r.stats.skips, r.stats.repaired, r.stats.lost], [1, 0, 1]);
});

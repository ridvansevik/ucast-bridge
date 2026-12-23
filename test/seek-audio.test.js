const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { parseSidx, remoteKeyframes } = require('../src/SegmentIndex');
const TranscodeEngine = require('../src/TranscodeEngine');
const { VodSession } = require('../src/VodHls');

const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
/** durs: parça süreleri (saniyede 1000 birim) */
function sidx(durs, { wide = false, sap = 0x90, nested = 0 } = {}) {
    const head = Buffer.alloc(wide ? 32 : 24);
    head[0] = wide ? 1 : 0;
    head.writeUInt32BE(1000, 8);
    head.writeUInt16BE(durs.length, head.length - 2);
    return box('sidx', Buffer.concat([head, ...durs.map(d => { const e = Buffer.alloc(12); e.writeUInt32BE(500); e[0] |= nested; e.writeUInt32BE(d, 4); e[8] = sap; return e; })]));
}
const head = Buffer.concat([box('ftyp', Buffer.alloc(20)), box('moov', Buffer.alloc(700))]);

test('sidx: parça başlangıçları okunur (32 ve 64 bit)', () => {
    for (const wide of [false, true]) {
        assert.deepEqual(parseSidx(Buffer.concat([head, sidx([5240, 5160, 6960], { wide }), box('moof', Buffer.alloc(9))])), { times: [0, 5.24, 10.4] });
    }
});

test('sidx: yoksa, iç içeyse, anahtar kareyle başlamıyorsa ya da bozuksa kullanılmaz; yarımsa kalanı istenir', () => {
    assert.equal(parseSidx(Buffer.concat([head, box('mdat', Buffer.alloc(50))])), null);
    assert.equal(parseSidx(Buffer.concat([head, sidx([5000], { nested: 0x80 })])), null);
    assert.equal(parseSidx(Buffer.concat([head, sidx([5000], { sap: 0 })])), null);
    assert.equal(parseSidx(box('sidx', Buffer.alloc(5))), null);
    assert.equal(parseSidx(Buffer.from('<html>erişim yok</html>')), null);
    const whole = Buffer.concat([head, sidx([5000, 5000])]);
    assert.deepEqual(parseSidx(whole.subarray(0, whole.length - 4)), { need: whole.length });
});

test('uzak dosya: uzun tablo ikinci istekle tamamlanır, hata sessizce geçilir', async () => {
    const file = Buffer.concat([head, sidx(Array(7000).fill(5000))]);
    const asked = [];
    const site = async (u, { headers }) => { const n = Number(/-(\d+)/.exec(headers.Range)[1]) + 1; asked.push(n); return new Response(file.subarray(0, n), { status: 206 }); };
    assert.equal((await remoteKeyframes('http://x', { fetchImpl: site })).length, 7000);
    assert.deepEqual(asked, [65536, file.length]);
    assert.equal(await remoteKeyframes('http://x', { fetchImpl: async () => new Response(file, { status: 200 }) }), null);
    assert.equal(await remoteKeyframes('http://x', { fetchImpl: async () => { throw new Error('koptu'); } }), null);
});

test('tek dosyada kopyalanırken ses de anahtar kareden başlar; dönüştürmede ve ayrı seste değişmez', () => {
    const has = (d) => new TranscodeEngine()._buildArgs({ video: 'a.mp4', startTime: 33, ...d }).includes('-noaccurate_seek');
    assert.equal(has({ videoCopy: true }), true);
    assert.equal(has({}), false);
    assert.equal(has({ videoCopy: true, audio: 'b.m4a' }), false);
    assert.equal(has({ videoCopy: true, startTime: 0 }), false);
});

const noFfmpeg = spawnSync('ffmpeg', ['-version']).status !== 0;
test('gerçek FFmpeg: 30 karelik filmde sarınca parçalar listeyle aynı, ses görüntüyle birlikte', { skip: noFfmpeg }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sar-')), file = path.join(dir, 'f.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30', '-f', 'lavfi', '-i', 'sine', '-t', '50',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '113', '-sc_threshold', '0', '-c:a', 'aac', file]);
    const keyframes = Array.from({ length: 14 }, (_, i) => Math.round(i * 113 / 30 * 1000) / 1000).filter(t => t < 50);
    const v = new VodSession({ engine: new TranscodeEngine(), data: { video: file, isFile: true, videoCopy: true, startTime: 0, encoder: 'cpu' }, baseDir: dir, duration: 50, keyframes });
    try {
        for (let i = 2; i < 5; i++) {
            const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration', '-of', 'json', await v.segment(i)]));
            const pick = (t) => streams.find(s => s.codec_type === t);
            assert.ok(Math.abs(Number(pick('video').duration) - (v.starts[i + 1] - v.starts[i])) < 0.1, `parça ${i} uzunluğu`);
            assert.ok(Math.abs(pick('audio').start_time - pick('video').start_time) < 0.1, `parça ${i} sesi`);
        }
    } finally { v.stop(); }
});

// Çok dilli yayın: ses dili seçimi (dublaj yerine orijinal) ve ayrı ses listesinin FFmpeg'e verilmesi
const test = require('node:test');
const assert = require('node:assert');
const HlsTools = require('../src/HlsTools');
const D = require('../tarayici-eklentisi/detect.js');
const TranscodeEngine = require('../src/TranscodeEngine');

const MASTER = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Türkçe",LANGUAGE="tr",DEFAULT=YES,AUTOSELECT=YES,URI="/nl.php?v=tr1"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="İngilizce",LANGUAGE="en",DEFAULT=NO,URI="/nl.php?v=en1"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Almanca",LANGUAGE="de",DEFAULT=NO,URI="/nl.php?v=de1"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Türkçe",LANGUAGE="tr",URI="subs/tr.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
    '/nm.php?v=720',
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"',
    '/nm.php?v=1080'
].join('\r\n');

test('parseRenditions/pickAudio: orijinal dil, istenen dil, varsayılan', () => {
    const r = HlsTools.parseRenditions(MASTER, 'https://cdn.x.com/a/b');
    const audios = r.filter(x => x.type === 'audio');
    assert.strictEqual(audios.length, 3);
    assert.strictEqual(audios[1].url, 'https://cdn.x.com/nl.php?v=en1');
    assert.strictEqual(r.filter(x => x.type === 'subtitles')[0].url, 'https://cdn.x.com/a/subs/tr.m3u8');
    assert.strictEqual(HlsTools.pickAudio(audios, 'orig').name, 'İngilizce');
    assert.strictEqual(HlsTools.pickAudio(audios, 'de').name, 'Almanca');
    assert.strictEqual(HlsTools.pickAudio(audios, 'deu').name, 'Almanca');
    assert.strictEqual(HlsTools.pickAudio(audios, '').name, 'Türkçe');
    assert.strictEqual(HlsTools.pickAudio(audios, 'ja').name, 'Türkçe');
    assert.strictEqual(HlsTools.pickAudio([], 'orig'), null);
});

test('eklenti parseMaster: ses dilleri ve alt listeler', () => {
    const m = D.parseMaster(MASTER, 'https://cdn.x.com/a/b');
    assert.deepStrictEqual(m.audios.map(a => [a.name, a.def]), [['Türkçe', true], ['İngilizce', false], ['Almanca', false]]);
    assert.deepStrictEqual(m.variants, ['https://cdn.x.com/nm.php?v=720', 'https://cdn.x.com/nm.php?v=1080']);
    assert.strictEqual(D.isTurkishAudio(m.audios[0]), true);
    assert.strictEqual(D.isTurkishAudio(m.audios[1]), false);
    assert.strictEqual(D.langCode('eng'), 'en');
});

test('langOfText: altyazı dili metinden', () => {
    const tr = 'Bu bir deneme. Ne yapıyorsun? Evet, ben buradayım. Hayır değil. Şimdi gidiyoruz, sen de gel. Bir şey söyle bana lütfen.';
    const en = 'What is that? You know it is the end of the world and you have to go to the city, it is what it is and that is all of it.';
    assert.strictEqual(D.langOfText(tr), 'Türkçe');
    assert.strictEqual(D.langOfText(en), 'İngilizce');
    assert.strictEqual(D.langOfText('kısa'), '');
});

test('FFmpeg: ayrı ses listesi ikinci giriş olarak, adı .m3u8 olmasa da HLS', () => {
    const e = new TranscodeEngine();
    const args = e._buildArgs({ video: 'https://cdn.x.com/nm.php?v=720', isHls: true, audio: 'https://cdn.x.com/nl.php?v=en1', audioIsHls: true, encoder: 'libx264', height: 720 });
    const j = args.join(' ');
    const second = args.lastIndexOf('-i');
    assert.strictEqual(args[second + 1], 'https://cdn.x.com/nl.php?v=en1');
    // Ses girişinin önünde de HLS ayarları var
    const before = args.slice(args.indexOf('-i') + 2, second);
    assert.ok(before.includes('-extension_picky') && before.includes('hls'), j);
    assert.match(j, /-map 0:v:0 -map 1:a:0/);
});

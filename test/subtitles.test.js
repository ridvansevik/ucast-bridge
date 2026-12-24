// Altyazı hazırlama (VTT/SRT/ASS, Türkçe kodlama) ve yerel dosya altyazı eşleştirme.
const test = require('node:test');
const assert = require('node:assert/strict');
const Sub = require('../src/SubtitlePrep');
const MediaInfo = require('../src/MediaInfo');
const TranscodeEngine = require('../src/TranscodeEngine');

test('STYLE/NOTE bloklu, etiketli VTT temiz SRT\'ye dönüşüyor (FFmpeg bunu hiç okuyamıyordu)', () => {
    const vtt = '\uFEFFWEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\nSTYLE\n::cue { color: yellow }\n\nNOTE not\n\n1\n00:01.000 --> 00:04.000 align:start position:10%\n<v Ali>Merhaba <c.yellow>dünya</c> &amp; <i>şğı</i></v>\n\n00:00:05.000 --> 00:00:08.000\n<00:00:05.500>İkinci <b>satır</b>\n';
    const r = Sub.convert(Buffer.from(vtt, 'utf8'));
    assert.equal(r.format, 'vtt');
    assert.equal(r.ext, '.srt');
    assert.equal(r.content, '1\n00:00:01,000 --> 00:00:04,000\nMerhaba dünya & <i>şğı</i>\n\n2\n00:00:05,000 --> 00:00:08,000\nİkinci <b>satır</b>\n');
});

test('Windows-1254 kodlu Türkçe SRT doğru okunuyor', () => {
    // "Çiçek şğı İ" Windows-1254 baytlarıyla
    const bytes = Buffer.from([0x31, 0x0a, ...Buffer.from('00:00:01,000 --> 00:00:04,000\n'), 0xC7, 0x69, 0xE7, 0x65, 0x6B, 0x20, 0xFE, 0xF0, 0xFD, 0x20, 0xDD, 0x0a]);
    const r = Sub.convert(bytes);
    assert.equal(r.encoding, 'windows-1254');
    assert.match(r.content, /Çiçek şğı İ/);
});

test('UTF-16, başlıksız VTT, Windows satır sonu ve bozuk satırlar', () => {
    const utf16 = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\nSelam\r\n', 'utf16le')]);
    assert.match(Sub.convert(utf16).content, /Selam/);
    const noHeader = Sub.convert(Buffer.from('00:00:01.000 --> 00:00:02.000\nBaşlıksız\n\n00:00:05.000 --> 00:00:03.000\nTers zaman\n'));
    assert.equal(noHeader.cues, 1);
});

test('ASS dosyası stilleri korunarak bırakılıyor; boş/HTML içerik reddediliyor', () => {
    const ass = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,{\\i1}Merhaba\n';
    const r = Sub.convert(Buffer.from(ass));
    assert.equal(r.ext, '.ass');
    assert.equal(r.content, ass);
    assert.throws(() => Sub.prepare(Buffer.from('<!DOCTYPE html><html>Giriş yapın</html>'), require('os').tmpdir()), /web sayfası/);
});

test('videonun yanındaki altyazı: aynı ad ve Türkçe etiketi önce', () => {
    const r = MediaInfo.rankSubtitles('Film.2024.1080p.mkv', ['Film.2024.1080p.srt', 'Film.2024.1080p.tr.vtt', 'Başka Film.srt', 'Film.2024.1080p.eng.srt', 'kapak.jpg']);
    assert.deepEqual(r.map(x => x.name), ['Film.2024.1080p.tr.vtt', 'Film.2024.1080p.srt', 'Film.2024.1080p.eng.srt', 'Başka Film.srt']);
    assert.equal(r[0].turkish, true);
});

test('ffprobe çıktısı ses dilleri ve gömülü altyazılara çevriliyor', () => {
    const info = MediaInfo.summarize({
        format: { duration: '5400.5' },
        streams: [
            { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 },
            { codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'tur' }, disposition: { default: 1 } },
            { codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng', title: 'Orijinal' } },
            { codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'tur' } },
            { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } }
        ]
    });
    assert.equal(info.duration, 5400);
    assert.deepEqual(info.audio.map(a => [a.index, a.langName, a.channels]), [[0, 'Türkçe', 6], [1, 'İngilizce', 2]]);
    assert.deepEqual(info.subtitles.map(s => [s.index, s.langName, s.image]), [[0, 'Türkçe', false], [1, 'İngilizce', true]]);
});

test('altyazı boyutu ve resim altyazı bindirme FFmpeg komutuna doğru giriyor', () => {
    assert.equal(TranscodeEngine.subtitleStyle('normal'), '');
    assert.match(TranscodeEngine.subtitleStyle('large'), /FontSize=20/);
    const args = new TranscodeEngine()._buildArgs({ video: 'C:/film.mkv', encoder: 'libx264', normalizeAudio: false, imageSubIndex: 1 });
    assert.equal(args.includes('-vf'), false);
    assert.match(args[args.indexOf('-filter_complex') + 1], /^\[0:v:0\]bwdif=[^;]+\[dv\];\[dv\]\[0:s:1\]overlay=eof_action=pass,cas=[^;]+,scale=.*\[vout\]$/);
    assert.equal(args[args.indexOf('[vout]') - 1], '-map');
});

test('altyazı görünümü: siyah kutu ve sarı yazı', () => {
    assert.match(TranscodeEngine.subtitleStyle('normal', 'box'), /BorderStyle=3/);
    assert.match(TranscodeEngine.subtitleStyle('large', 'yellow'), /FontSize=20,PrimaryColour=&H0000E6FF/);
    assert.equal(TranscodeEngine.subtitleStyle('normal', 'outline'), '');
});

test('ses kayması: artı sesi geciktirir, eksi öne alır', () => {
    assert.match(TranscodeEngine.audioFilter({ delay: 1.5 }), /^adelay=1500:all=1,/);
    assert.match(TranscodeEngine.audioFilter({ delay: -0.4 }), /^atrim=start=0\.400,asetpts=PTS-STARTPTS,/);
    assert.equal(TranscodeEngine.audioFilter({}), 'aresample=async=1');
});

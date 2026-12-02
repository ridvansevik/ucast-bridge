/**
 * DeviceProfile — TV'nin (UCast alıcısının) hangi görüntü biçimlerini açabildiği.
 *
 * Kutunun kesin bilinen sınırları src/MediaInfo.js'de yazılıdır (Sungate VIP Star Plus HD: H.264,
 * en fazla 1080p30, seviye 4.1). Denenmemiş biçimler (H.265, 1080p 60 kare) bu yüzden hep
 * dönüştürülür: işlemci çalışır, kalite düşer. "Cihaz testi" bu biçimlerde kısa test videoları açar,
 * kullanıcı TV'de görüntü gelip gelmediğini söyler; sonuç burada saklanır ve gönderirken kullanılır.
 *
 * Test videoları gerçek filmlerin gittiği yoldan gider (HLS, MPEG-TS parçaları): "açılıyor" denen
 * biçim gerçekte de aynı yoldan açılır. Saf modül: ağ, dosya ve TV yok.
 */

const DURATION_SEC = 12;

/**
 * Testler. İlki kontrol: TV'nin kesin açtığı biçim. O açılmazsa sorun biçimde değil bağlantıdadır.
 * @type {Array<{ id: string, label: string, detail: string, control?: boolean, video: { codec: string, fps: number, pixFmt: string, profile: string, level?: string } }>}
 */
const TESTS = [
    { id: 'base', label: 'H.264 1080p', detail: 'TV\'nin kesin açtığı biçim (kontrol)', control: true,
        video: { codec: 'libx264', fps: 25, pixFmt: 'yuv420p', profile: 'main', level: '4.0' } },
    // Maçlar: spor kanalları 50 kare (ya da geçmeli 50 alan) yayınlar; 25'e indirilince top ve kamera takılarak akar.
    // 720p50 kod çözücüye 1080p25'ten bile hafif gelir; 1080p 60 kareyi açamayan kutu bunu açabilir.
    { id: 'h264_50', label: 'H.264 720p 50 kare', detail: 'akıcı maç / spor yayını (canlı yayınlar 50 kare gider)',
        video: { codec: 'libx264', fps: 50, size: '1280x720', pixFmt: 'yuv420p', profile: 'main', level: '4.0' } },
    { id: 'h264_60', label: 'H.264 1080p 60 kare', detail: 'akıcı videolar (YouTube 60 kare, oyun, spor)',
        video: { codec: 'libx264', fps: 60, pixFmt: 'yuv420p', profile: 'high', level: '4.2' } },
    { id: 'hevc', label: 'H.265 (HEVC) 1080p', detail: 'yeni film dosyalarının çoğu',
        video: { codec: 'libx265', fps: 25, pixFmt: 'yuv420p', profile: 'main' } },
    { id: 'hevc10', label: 'H.265 10 bit 1080p', detail: 'yüksek kaliteli film dosyaları (10 bit)',
        video: { codec: 'libx265', fps: 25, pixFmt: 'yuv420p10le', profile: 'main10' } }
];

const TEST_IDS = TESTS.map(t => t.id);

/** Test videosunun FFmpeg argümanları (dir: çıktı klasörü, içine index.m3u8 + parçalar yazılır) */
function ffmpegArgs(test, dir, { index = 1, total = TESTS.length } = {}) {
    const v = test.video;
    const label = `SUNGATE TEST ${index}/${total}  ${test.label}`.replace(/[':\\%]/g, ' ');
    const args = ['-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `testsrc2=s=${v.size || '1920x1080'}:r=${v.fps}:d=${DURATION_SEC}`,
        '-f', 'lavfi', '-i', `sine=frequency=660:beep_factor=4:d=${DURATION_SEC}`,
        // Büyük yazı: TV'de hangi testin açıldığı uzaktan okunur
        '-vf', `drawbox=y=ih/2-90:w=iw:h=180:color=black@0.75:t=fill,drawtext=text='${label}':fontcolor=white:fontsize=64:x=(w-text_w)/2:y=(h-text_h)/2`,
        '-c:v', v.codec, '-preset', v.codec === 'libx264' ? 'veryfast' : 'ultrafast', '-pix_fmt', v.pixFmt, '-profile:v', v.profile];
    if (v.level) args.push('-level:v', v.level);
    if (v.codec === 'libx265') args.push('-x265-params', 'log-level=error');
    args.push('-g', String(v.fps * 2), '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_segment_filename', `${dir}/seg%03d.ts`, `${dir}/index.m3u8`);
    return args;
}

/**
 * Kaydedilecek profili temizler: sadece bilinen testler, değerler true/false.
 * @returns {{ device: string, testedAt: number, results: Object<string, boolean> } | null}
 */
function normalize(p) {
    if (p === null || p === undefined || p === '') return null;
    if (typeof p !== 'object' || Array.isArray(p)) throw new Error('Cihaz profili geçersiz.');
    const results = {};
    for (const id of TEST_IDS) {
        const r = p.results && p.results[id];
        if (r === true || r === false) results[id] = r;
    }
    if (!Object.keys(results).length) return null;
    return {
        device: String(p.device || '').replace(/[\r\n]/g, ' ').trim().slice(0, 80),
        testedAt: Number(p.testedAt) || 0,
        results
    };
}

/**
 * Profilden TV'nin açabildikleri. Kontrol testi başarısızsa (bağlantı sorunu) hiçbir şey açılmış sayılmaz.
 * smooth: canlı yayın 50/60 kare gidebilir (720p'de; fps60 varsa 1080p'de de)
 * @returns {{ hevc: boolean, hevc10: boolean, fps60: boolean, smooth: boolean }}
 */
function caps(profile) {
    const r = (profile && profile.results) || {};
    const ok = (id) => r.base !== false && r[id] === true;
    return { hevc: ok('hevc'), hevc10: ok('hevc') && ok('hevc10'), fps60: ok('h264_60'), smooth: ok('h264_50') || ok('h264_60') };
}

/**
 * Canlı yayın akıcı (50/60 kare) gönderilsin mi: 720p ve altında 720p50 testi yeter, üstünde 1080p60 gerekir.
 * @param {{ smooth?: boolean, fps60?: boolean }} c caps() sonucu  @param {number} height hedef yükseklik
 */
function smoothLive(c, height) {
    if (!c) return false;
    return Number(height) > 720 ? !!c.fps60 : !!(c.smooth || c.fps60);
}

module.exports = { TESTS, TEST_IDS, DURATION_SEC, ffmpegArgs, normalize, caps, smoothLive };

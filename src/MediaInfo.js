/**
 * MediaInfo — Yerel bir video dosyasının içini okur (ffprobe) ve yanındaki altyazıları bulur.
 *
 *  - Ses parçaları: dil, ad, kanal sayısı (ör. Türkçe dublaj / İngilizce orijinal)
 *  - Gömülü altyazılar: yazı tabanlı (SRT/ASS → çıkarılıp görüntüye yazılır) ya da
 *    resim tabanlı (Blu-ray PGS, DVD → görüntünün üstüne bindirilir)
 *  - Aynı klasördeki altyazı dosyaları: "Film.mkv" için "Film.srt", "Film.tr.srt", "Film.Turkish.vtt"…
 */

const fs = require('fs');
const HdrTonemap = require('./HdrTonemap');
const path = require('path');
const { execFile, spawn } = require('child_process');
const TranscodeEngine = require('./TranscodeEngine');
const MediaHeaders = require('./MediaHeaders');

const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const IMAGE_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

// Dil kodu → Türkçe ad (ffprobe çoğunlukla ISO 639-2 üç harfli kod verir)
const LANGS = {
    tur: 'Türkçe', tr: 'Türkçe', eng: 'İngilizce', en: 'İngilizce', ger: 'Almanca', deu: 'Almanca', de: 'Almanca',
    fre: 'Fransızca', fra: 'Fransızca', fr: 'Fransızca', spa: 'İspanyolca', es: 'İspanyolca', ita: 'İtalyanca', it: 'İtalyanca',
    rus: 'Rusça', ru: 'Rusça', ara: 'Arapça', ar: 'Arapça', jpn: 'Japonca', ja: 'Japonca', kor: 'Korece', ko: 'Korece',
    chi: 'Çince', zho: 'Çince', zh: 'Çince', por: 'Portekizce', pt: 'Portekizce', dut: 'Felemenkçe', nld: 'Felemenkçe',
    gre: 'Yunanca', ell: 'Yunanca', per: 'Farsça', fas: 'Farsça', hin: 'Hintçe', pol: 'Lehçe', swe: 'İsveççe',
    aze: 'Azerice', kur: 'Kürtçe', bul: 'Bulgarca', ron: 'Rumence', rum: 'Rumence', hun: 'Macarca', cze: 'Çekçe', ces: 'Çekçe'
};
const langName = (code) => LANGS[String(code || '').toLowerCase()] || (code && code !== 'und' ? String(code).toUpperCase() : '');

/** ffprobe JSON çıktısını sade parça listelerine çevirir (saf fonksiyon: test edilebilir) */
function summarize(probe) {
    const streams = (probe && probe.streams) || [];
    const audio = [], subtitles = [];
    let video = null;
    for (const s of streams) {
        const tags = s.tags || {}, disp = s.disposition || {};
        if (s.codec_type === 'video' && !video && !disp.attached_pic) {
            const [num, den] = String(s.avg_frame_rate || s.r_frame_rate || '0/1').split('/').map(Number);
            const side = s.side_data_list || [];
            const pick = (k) => (side.find(d => d[k] !== undefined) || {})[k];
            const ratio = (x) => { const [a, b] = String(x || '').split('/').map(Number); return b ? a / b : (Number(a) || 0); };
            video = {
                codec: s.codec_name, width: s.width || 0, height: s.height || 0,
                pixFmt: s.pix_fmt || '', profile: s.profile || '', level: Number(s.level) || 0,
                fps: den ? Math.round((num / den) * 1000) / 1000 : 0,
                // Telefonla dik çekilen videolarda görüntü yan kaydedilip "döndür" bilgisi eklenir
                rotation: Math.abs(Number(tags.rotate) || Number(pick('rotation')) || 0) % 360,
                // HDR: parlaklık eğrisi (smpte2084 = HDR10, arib-std-b67 = HLG), renk alanı, tepe parlaklık (nit)
                colorTransfer: s.color_transfer || '', colorPrimaries: s.color_primaries || '',
                maxCll: Number(pick('max_content')) || 0, masterPeak: Math.round(ratio(pick('max_luminance'))),
                dvProfile: pick('dv_profile') !== undefined ? Number(pick('dv_profile')) : null
            };
        } else if (s.codec_type === 'audio') {
            audio.push({
                index: audio.length, // FFmpeg'deki 0:a:N sırası
                lang: tags.language || '', langName: langName(tags.language), title: tags.title || '',
                codec: s.codec_name || '', channels: s.channels || 0, default: !!disp.default
            });
        } else if (s.codec_type === 'subtitle') {
            subtitles.push({
                index: subtitles.length, // FFmpeg'deki 0:s:N sırası
                lang: tags.language || '', langName: langName(tags.language), title: tags.title || '',
                codec: s.codec_name || '', image: IMAGE_SUB_CODECS.has(s.codec_name),
                supported: IMAGE_SUB_CODECS.has(s.codec_name) || TEXT_SUB_CODECS.has(s.codec_name),
                default: !!disp.default, forced: !!disp.forced
            });
        }
    }
    const duration = Math.floor(Number(probe && probe.format && probe.format.duration) || 0);
    // Film bölümleri (MKV/MP4 "chapter"): başlangıç noktası olarak listelenir
    const chapters = ((probe && probe.chapters) || [])
        .map((c, i) => ({ start: Math.max(0, Math.round(Number(c.start_time) || 0)), title: String((c.tags && c.tags.title) || '').trim() || `Bölüm ${i + 1}` }))
        .filter((c, i, arr) => i === 0 || c.start > arr[i - 1].start)
        .slice(0, 200);
    return { duration, video, audio, subtitles, chapters: chapters.length > 1 ? chapters : [] };
}

// TV'nin doğrudan açabildiği biçimler: 8 bit H.264, en fazla 1080p. Sungate VIP Star Plus HD'ye göre ayarlı;
// daha güçlü cihazlar da bunları açar (en güvenli ortak biçim), sadece gereğinden sık dönüştürme yapılmış olur.
const TV_AUDIO = new Set(['aac', 'mp3', 'ac3', 'mp2']);
const TV_CONTAINERS = new Set(['.mp4', '.m4v', '.mkv', '.ts', '.mov']);

/**
 * Yerel dosya TV'ye nasıl gitmeli? (saf fonksiyon: test edilebilir)
 *  - 'direct'    : dosya olduğu gibi (işlemci harcamaz, TV kendi sarar)
 *  - 'remux'     : görüntü kopyalanır, sadece ses çevrilir (birkaç % işlemci, kalite kaybı yok)
 *  - 'transcode' : görüntü yeniden kodlanır (altyazı yazmak veya TV'nin açamadığı biçim için)
 * @param {object} info - summarize() çıktısı
 * @param {{ ext: string, burnSubtitle: boolean, audioIndex?: number, startTime?: number, forceFfmpeg?: boolean }} o
 * @returns {{ mode: 'direct'|'remux'|'transcode', reason: string }}
 */
function planLocal(info, o) {
    const v = info && info.video;
    if (o.burnSubtitle) return { mode: 'transcode', reason: 'altyazı görüntüye yazılacak' };
    if (o.crop) return { mode: 'transcode', reason: 'siyah şeritler kırpılıyor' };
    if (o.forceTranscode) return { mode: 'transcode', reason: 'ayarlarda "her zaman dönüştür" seçili' };
    if (!v) return { mode: o.forceFfmpeg ? 'transcode' : 'direct', reason: 'görüntü bilgisi okunamadı' };
    const prof = String(v.profile).toLowerCase();
    // Cihaz testinde "açılıyor" denen biçimler (src/DeviceProfile.js); test yapılmadıysa hepsi kapalı
    const caps = o.caps || {};
    // Kutunun kod çözücüsü (Sunplus) en fazla 1080p30 / H.264 seviye 4.1 açar. 1080p50/60, 1920'den
    // geniş (2560x1080 gibi) ve seviye 4.2+ (genelde 16 referans kareli yüksek bit hızlı kopyalar)
    // dosyalar kutuda takılarak, bozuk karelerle veya siyah ekranla oynuyordu.
    // Cihaz testinde 1080p 60 kare açıldıysa 60 kareye ve seviye 4.2'ye (1080p60'ın seviyesi) izin verilir.
    const tooFast = (v.height || 0) > 720 && (v.fps || 0) > (caps.fps60 ? 61 : 31);
    const tooWide = (v.width || 0) > 1920;
    const tooHighLevel = (v.level || 0) > (caps.fps60 ? 42 : 41);
    const tenBit = /10/.test(prof) || /p10|p12/.test(v.pixFmt || '');
    const h264Ok = v.codec === 'h264' && /^yuvj?420p$/.test(v.pixFmt || 'yuv420p') && !/10|4:2:2|4:4:4/.test(prof) && !tooHighLevel;
    // H.265: sadece cihaz testinde açıldıysa (10 bit ayrıca denenir); 4:2:2 / 4:4:4 hiçbir zaman
    const hevcOk = v.codec === 'hevc' && caps.hevc && (!tenBit || caps.hevc10) && /^yuv420p(10le)?$/.test(v.pixFmt || 'yuv420p') && !/4:2:2|4:4:4|rext/.test(prof);
    const videoOk = (h264Ok || hevcOk) && (v.height || 0) <= 1088 && !tooFast && !tooWide;
    // Döndürme bilgisi kopyalamada kaybolur (TV dik videoyu yan gösterir); dönüştürmede FFmpeg düzeltir
    if (videoOk && v.rotation) return { mode: 'transcode', reason: 'dik çekilmiş video döndürülecek' };
    // HDR görüntü kopyalanırsa (TV HDR göstermez) renkler soluk ve gri görünür: renkleri çevrilerek gider
    if (videoOk && HdrTonemap.detect(v)) return { mode: 'transcode', reason: 'HDR görüntü: renkler TV için çevriliyor' };
    if (!videoOk) {
        const why = v.codec === 'hevc' && !caps.hevc ? 'H.265 (HEVC) görüntü; Ayarlar › Cihaz testi ile TV\'nin açıp açmadığı denenebilir'
            : v.codec === 'hevc' && tenBit && !caps.hevc10 ? 'H.265 10 bit görüntü'
            : v.codec !== 'h264' && v.codec !== 'hevc' ? `${String(v.codec).toUpperCase()} görüntü`
            : v.height > 1088 ? `${v.height}p (TV en fazla 1080p)`
            : tooWide ? `${v.width} piksel genişlik (TV en fazla 1920)`
            : tooFast ? `${v.height}p ${Math.round(v.fps)} kare (TV 1080p'de en fazla ${caps.fps60 ? 60 : 30} kare)`
            : tooHighLevel ? `H.264 seviye ${(v.level / 10).toFixed(1)} (TV en fazla ${caps.fps60 ? '4.2' : '4.1'})`
            : '10 bit / özel renk biçimi';
        return { mode: 'transcode', reason: `TV bu dosyayı açamayabilir: ${why}` };
    }
    const audio = info.audio[o.audioIndex ?? info.audio.findIndex(a => a.default)] || info.audio[0];
    const audioOk = !audio || TV_AUDIO.has(audio.codec);
    const simple = !o.forceFfmpeg && !(o.startTime > 0) && o.audioIndex === undefined;
    // MP4'ün film bilgisi (moov) dosyanın sonundaysa kutu ağ üzerinden açarken önce dosyanın sonuna
    // gitmek zorunda kalır: çok gecikir ya da hiç açamaz. Kopyalama bunu dert etmez (işlemci harcamaz).
    // H.265 cihaz testinde parça parça (MPEG-TS) yoldan denendi; dosyayı doğrudan (MKV/MP4) açması denenmedi
    if (simple && audioOk && v.codec !== 'hevc' && TV_CONTAINERS.has(String(o.ext).toLowerCase()) && !info.moovAtEnd) return { mode: 'direct', reason: 'TV dosyayı doğrudan açabilir' };
    return {
        mode: 'remux',
        reason: !audioOk ? `görüntü kopyalanıyor, ses (${String(audio.codec).toUpperCase()}) TV için çevriliyor`
            : simple && info.moovAtEnd ? 'MP4 bilgisi dosyanın sonunda (TV geç açar); görüntü yeniden kodlanmadan kopyalanıyor'
            : v.codec === 'hevc' ? 'H.265 görüntü yeniden kodlanmadan kopyalanıyor (cihaz testine göre TV açıyor)'
            : 'görüntü yeniden kodlanmadan kopyalanıyor'
    };
}

// Aynı dosya art arda incelenmesin (Dosya sekmesi seçince bir kez, gönderirken bir kez daha)
const probeCache = new Map();

async function probe(file) {
    let key = null;
    try { const st = await fs.promises.stat(file); key = `${file}|${st.size}|${st.mtimeMs}`; } catch (e) { }
    if (key && probeCache.has(key)) return probeCache.get(key);
    const info = await probeUncached(file);
    if (/\.(mp4|m4v|mov)$/i.test(file)) info.moovAtEnd = await moovAtEnd(file);
    if (key) {
        probeCache.set(key, info);
        while (probeCache.size > 50) probeCache.delete(probeCache.keys().next().value);
    }
    return info;
}

/** ffprobe hatasını kullanıcının anlayacağı cümleye çevirir (saf fonksiyon) */
function probeErrorText(stderr, err) {
    if (/moov atom not found/i.test(stderr)) return 'Dosya yarım indirilmiş görünüyor (MP4\'ün film bilgisi yok). Dosyayı yeniden indirin.';
    if (/Invalid data found|EBML header parsing failed|could not find codec parameters/i.test(stderr)) return 'Dosya bozuk veya yarım indirilmiş; video okunamıyor.';
    if (/Permission denied/i.test(stderr)) return 'Dosyaya erişim izni yok (başka bir program kullanıyor olabilir).';
    if (err && err.code === 'ENOENT') return 'ffprobe bulunamadı. FFmpeg kurulu olmalı.';
    if (err && err.killed) return 'Dosya incelenirken zaman aşımı oldu (ağ sürücüsü yavaş olabilir).';
    const line = String(stderr).split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop();
    return 'Dosya okunamadı (ffprobe)' + (line ? `: ${line.replace(/^\S+:\s*/, '').slice(0, 160)}` : '');
}

function probeUncached(file) {
    return new Promise((resolve, reject) => {
        execFile('ffprobe', ['-v', 'error', '-show_entries',
            'format=duration,format_name:stream=index,codec_type,codec_name,channels,width,height,pix_fmt,profile,level,avg_frame_rate,r_frame_rate,color_transfer,color_primaries:stream_tags=language,title,rotate:stream_side_data=rotation,max_content,max_luminance,dv_profile:stream_disposition=default,forced,attached_pic',
            '-show_chapters', '-of', 'json', file], { timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
            if (err) return reject(Object.assign(new Error(probeErrorText(String(stderr || ''), err)), { code: 'PROBE_FAILED' }));
            try { resolve(summarize(JSON.parse(stdout))); } catch (e) { reject(e); }
        });
    });
}

const norm = (s) => String(s).toLowerCase().normalize('NFC');
const TR_TAG = /(^|[._\- ])(tr|tur|turk|turkish|türkçe|turkce)($|[._\- ])/i;

/**
 * Videonun yanındaki altyazı dosyalarını bulur ve en uygun olanı işaretler (saf: dosya adlarıyla çalışır).
 * Sıralama: aynı ad + Türkçe etiketi > aynı ad > aynı adla başlayan > klasördeki diğerleri.
 * @param {string} videoName - "Film.2024.1080p.mkv"
 * @param {string[]} names - klasördeki dosya adları
 * @returns {{ name: string, score: number, turkish: boolean }[]}
 */
function rankSubtitles(videoName, names) {
    const base = norm(videoName.replace(/\.[^.]+$/, ''));
    const out = [];
    for (const n of names) {
        const ext = path.extname(n).toLowerCase();
        if (!SUB_EXTS.has(ext)) continue;
        const sb = norm(n.slice(0, -ext.length));
        const rest = sb.startsWith(base) ? sb.slice(base.length) : null;
        const turkish = TR_TAG.test(rest ?? sb);
        let score = 0;
        if (rest === '') score = 70;
        else if (rest !== null && /^[._\- ]/.test(rest)) score = 60;
        else score = 10;
        if (turkish) score += 15;
        out.push({ name: n, score, turkish });
    }
    return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'tr'));
}

async function nearbySubtitles(videoPath) {
    try {
        const dir = path.dirname(videoPath);
        const names = await fs.promises.readdir(dir);
        return rankSubtitles(path.basename(videoPath), names).slice(0, 30)
            .map(s => ({ ...s, path: path.join(dir, s.name), match: s.score >= 60 }));
    } catch (e) { return []; }
}

// Gömülü yazı altyazıları bir kez çıkarılır, sonra hafızadan verilir ("dakikaya git" her seferinde
// dosyanın tamamını yeniden okumasın). Anahtar: yol + değişme zamanı + parça.
const extractCache = new Map();

/**
 * Videonun içindeki yazı tabanlı altyazıyı çıkarır (büyük dosyada birkaç saniye sürer).
 * @returns {Promise<Buffer>} SRT ya da ASS içeriği
 */
async function extractTextSubtitle(file, index, codec) {
    const st = await fs.promises.stat(file);
    const key = `${file}|${st.mtimeMs}|${index}`;
    if (extractCache.has(key)) return extractCache.get(key);
    const fmt = codec === 'ass' || codec === 'ssa' ? 'ass' : 'srt';
    const buf = await new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-map', `0:s:${index}`, '-f', fmt, 'pipe:1'], { windowsHide: true });
        TranscodeEngine._activeProcesses.add(proc);
        const chunks = []; let size = 0, err = '';
        const timer = setTimeout(() => { TranscodeEngine.killTree(proc); reject(new Error('Altyazı çıkarma 3 dakikada bitmedi.')); }, 180000);
        proc.stdout.on('data', (c) => { size += c.length; if (size < 30 * 1048576) chunks.push(c); });
        proc.stderr.on('data', (c) => { err += c; if (err.length > 4000) err = err.slice(-4000); });
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            TranscodeEngine._activeProcesses.delete(proc);
            if (code === 0 && size) resolve(Buffer.concat(chunks));
            else reject(new Error(`Gömülü altyazı çıkarılamadı${err ? ': ' + err.trim().split('\n').pop() : ''}`));
        });
    });
    extractCache.set(key, buf);
    while (extractCache.size > 6) extractCache.delete(extractCache.keys().next().value);
    return buf;
}

/**
 * İnternetten gelen (YouTube vb.) görüntü TV'ye yeniden kodlanmadan gidebilir mi? (saf fonksiyon)
 * avc1.PPCCLL: PP profil, LL seviye (onaltılık). Kutu 8 bit H.264'ü seviye 4.1'e kadar,
 * 1080p'de 30 kareye kadar açar; 720p60 açılır.
 * @param {{ vcodec?: string, height?: number, fps?: number }} v
 */
/** @param {{ fps60?: boolean }} [caps] cihaz testi sonucu (1080p 60 kare açılıyorsa onlar da kopyalanır) */
function remoteCopyOk(v, caps = {}) {
    const m = /^avc1\.([0-9a-f]{2})[0-9a-f]{2}([0-9a-f]{2})$/i.exec(String((v && v.vcodec) || ''));
    if (!m) return false;
    const profile = parseInt(m[1], 16), level = parseInt(m[2], 16);
    if (![66, 77, 88, 100].includes(profile)) return false;   // Baseline, Main, Extended, High (10 bit değil)
    if (level > (caps.fps60 ? 42 : 41)) return false;
    const h = Number(v.height) || 0, fps = Number(v.fps) || 0;
    if (!h || h > 1088) return false;
    // 720p üstünde kare hızı bilinmiyorsa kopyalanmaz (1080p50 olabilir)
    if (h > 720 && !(fps > 0 && fps <= (caps.fps60 ? 61 : 31))) return false;
    return true;
}

/**
 * MP4/MOV'da film bilgisi (moov kutusu) görüntü verisinden (mdat) SONRA mı? Sadece kutu
 * başlıkları okunur (birkaç küçük okuma; dosyanın tamamı okunmaz).
 * @returns {Promise<boolean>}
 */
async function moovAtEnd(file) {
    let fh;
    try {
        fh = await fs.promises.open(file, 'r');
        const size = (await fh.stat()).size;
        const b = Buffer.alloc(16);
        let pos = 0;
        for (let n = 0; n < 64 && pos + 8 <= size; n++) {
            await fh.read(b, 0, 16, pos);
            let len = b.readUInt32BE(0);
            const type = b.toString('latin1', 4, 8);
            if (len === 1) len = Number(b.readBigUInt64BE(8));
            else if (len === 0) len = size - pos;
            if (type === 'moov') return false;
            if (type === 'mdat') return true;
            if (len < 8) return false;
            pos += len;
        }
        return false;
    } catch (e) {
        return false;
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

// ─── Anahtar kare (keyframe) zamanları ───
// Görüntü kopyalanarak (remux) gönderilen filmde parçalar ancak anahtar karelerden kesilebilir.
// TV'ye baştan tam liste verebilmek için hangi saniyelerde anahtar kare olduğunu bilmek gerekir.
// Dosyanın tamamı okunduğu için büyük filmde 5–30 sn sürer: dosya seçilince arka planda başlatılır,
// sonucu önbellekte tutulur.
const keyframeCache = new Map();

/** ffprobe paket listesinden (pts_time,flags) anahtar kare zamanlarını çıkarır (saf: test edilebilir) */
function parseKeyframes(text) {
    const out = [];
    for (const line of String(text).split(/\r?\n/)) {
        const [t, flags] = line.split(',');
        if (!flags || flags[0] !== 'K') continue;
        const n = Number(t);
        if (Number.isFinite(n)) out.push(Math.round(n * 1000) / 1000);
    }
    return out.sort((a, b) => a - b).filter((t, i, a) => i === 0 || t !== a[i - 1]);
}

/**
 * @param {string} file
 * @returns {Promise<number[]>} anahtar kare zamanları (sn, artan); okunamazsa boş dizi
 */
async function keyframes(file) {
    let key = file;
    try { const st = await fs.promises.stat(file); key = `${file}|${st.size}|${st.mtimeMs}`; } catch (e) { return []; }
    if (keyframeCache.has(key)) return keyframeCache.get(key);
    const job = new Promise((resolve) => {
        const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags',
            '-of', 'csv=p=0', file], { windowsHide: true });
        const chunks = [];
        const timer = setTimeout(() => { try { proc.kill(); } catch (e) { } }, 120000);
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.on('error', () => { clearTimeout(timer); resolve([]); });
        proc.on('close', () => { clearTimeout(timer); resolve(parseKeyframes(Buffer.concat(chunks).toString('utf8'))); });
    });
    keyframeCache.set(key, job);
    job.then((list) => { if (!list.length) keyframeCache.delete(key); }); // başarısızsa sonra yeniden denensin
    while (keyframeCache.size > 20) keyframeCache.delete(keyframeCache.keys().next().value);
    return job;
}

// Zaman çubuğundaki kare önizlemeleri (aynı dakika tekrar istenince FFmpeg çalışmasın)
const thumbCache = new Map();

/**
 * Videonun t. saniyesindeki kareyi küçük JPEG olarak verir (başlangıç noktasını seçerken önizleme).
 * @returns {Promise<Buffer>}
 */
async function thumbnail(file, t, { full = false } = {}) {
    const st = await fs.promises.stat(file);
    t = full ? Math.max(0, Math.round((Number(t) || 0) * 10) / 10) : Math.max(0, Math.floor(Number(t) || 0));
    const key = `${file}|${st.mtimeMs}|${t}`;
    if (!full && thumbCache.has(key)) return thumbCache.get(key);
    const buf = await new Promise((resolve, reject) => {
        // -ss girişten önce: anahtar kareye atlar, uzun filmde de yarım saniyede biter
        const proc = spawn('ffmpeg', ['-hide_banner', '-v', 'error', '-ss', String(t), '-i', file, '-map', '0:v:0', '-frames:v', '1',
            // full: "bu kareyi kaydet" — en fazla 1920 genişlikte, yüksek kalite (önizleme 320 px)
            '-vf', full ? "scale='min(1920,iw)':-2" : 'scale=320:-2', '-c:v', 'mjpeg', '-q:v', full ? '2' : '6', '-f', 'image2', 'pipe:1'], { windowsHide: true });
        TranscodeEngine._activeProcesses.add(proc);
        const chunks = []; let err = '';
        const timer = setTimeout(() => { TranscodeEngine.killTree(proc); reject(new Error('Kare alınamadı (zaman aşımı).')); }, 15000);
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err += c; if (err.length > 2000) err = err.slice(-2000); });
        proc.on('error', (e) => { clearTimeout(timer); TranscodeEngine._activeProcesses.delete(proc); reject(e); });
        proc.on('close', (code) => {
            clearTimeout(timer); TranscodeEngine._activeProcesses.delete(proc);
            const out = Buffer.concat(chunks);
            if (out.length) resolve(out); else reject(new Error(`Kare alınamadı${err ? ': ' + err.trim().split(/\r?\n/).pop() : ` (çıkış ${code})`}`));
        });
    });
    if (full) return buf; // büyük kareler önbelleğe alınmaz
    thumbCache.set(key, buf);
    while (thumbCache.size > 80) thumbCache.delete(thumbCache.keys().next().value);
    return buf;
}

/**
 * Uzak HLS listesinin format bilgisi (ffprobe format=<entries>) — FFmpeg'in kendisiyle okunur.
 * Okunamazsa boş nesne.
 */
// Aynı listenin süresi ve başlangıcı tek ffprobe ile okunur; sonuç kısa süre saklanır (film açılırken
// süre ve ses farkı ayrı ayrı soruluyordu: aynı liste iki kez açılıyordu)
const remoteCache = new Map();
const REMOTE_TTL_MS = 120000;

function remoteFormat(url, opts = {}) {
    const key = [url, opts.referer || '', opts.isHls !== false].join(' | ');
    const hit = remoteCache.get(key);
    if (hit && Date.now() - hit.at < REMOTE_TTL_MS) return hit.p;
    const p = probeRemoteFormat(url, opts);
    remoteCache.set(key, { p, at: Date.now() });
    // Okunamadıysa saklanmaz: bir sonraki deneme yeniden sorar
    p.then((f) => { if (!Object.keys(f).length && remoteCache.get(key) && remoteCache.get(key).p === p) remoteCache.delete(key); });
    while (remoteCache.size > 20) remoteCache.delete(remoteCache.keys().next().value);
    return p;
}

function probeRemoteFormat(url, { referer = '', isHls = true, timeoutMs = 15000 } = {}) {
    const base = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Accept': '*/*' };
    if (referer) { base.Referer = String(referer).replace(/[\r\n]/g, ''); try { base.Origin = new URL(referer).origin; } catch (e) { /* geçersiz */ } }
    const args = ['-v', 'error', '-headers', MediaHeaders.toFfmpeg(MediaHeaders.merge(base, url)), '-rw_timeout', '10000000'];
    if (isHls) args.push('-extension_picky', '0', '-http_persistent', '0', ...(/m3u8/i.test(url) ? [] : ['-f', 'hls']));
    args.push('-show_entries', 'format=duration,start_time', '-of', 'json', url);
    return new Promise((resolve) => {
        execFile('ffprobe', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
            if (err) return resolve({});
            try { resolve(JSON.parse(String(stdout)).format || {}); } catch (e) { resolve({}); }
        });
    });
}

const H264_PROFILE = { 'constrained baseline': 66, baseline: 66, main: 77, extended: 88, high: 100 };

/**
 * ffprobe'un görüntü bilgisinden yt-dlp biçiminde görüntü özeti (saf): { vcodec: 'avc1.64001F', height, fps, interlaced }.
 * H.264 değilse ya da profil bilinmiyorsa vcodec boş kalır (kopyalanmaz). interlaced: geçmeli (1080i) mi; bilinmiyorsa null.
 */
function videoFormatOf(st) {
    if (!st) return { vcodec: '', height: 0, fps: 0, interlaced: null };
    const rate = (s) => { const [n, d] = String(s || '').split('/').map(Number); return n > 0 && d > 0 ? n / d : 0; };
    const fps = Math.round((rate(st.avg_frame_rate) || rate(st.r_frame_rate)) * 100) / 100;
    const p = H264_PROFILE[String(st.profile || '').toLowerCase()];
    const lvl = Number(st.level);
    const hex = (n) => n.toString(16).toUpperCase().padStart(2, '0');
    const vcodec = st.codec_name === 'h264' && p && lvl > 0 && lvl < 256 ? `avc1.${hex(p)}00${hex(lvl)}` : '';
    const fo = String(st.field_order || '');
    const interlaced = ['tt', 'bb', 'tb', 'bt'].includes(fo) ? true : fo === 'progressive' ? false : null;
    return { vcodec, height: Number(st.height) || 0, fps: fps > 0 && fps < 1000 ? fps : 0, interlaced };
}

/**
 * Uzak HLS akışının görüntü biçimi, FFmpeg'in kendisiyle okunur (yt-dlp bazı canlı yayınlarda, ör. X, biçimi
 * bildirmiyor; o zaman görüntü H.264 olsa da hep yeniden kodlanıyordu). Okunamazsa boş özet.
 */
function remoteVideoFormat(url, { referer = '', timeoutMs = 12000, isHls = /m3u8/i.test(url) } = {}) {
    const base = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Accept': '*/*' };
    if (referer) { base.Referer = String(referer).replace(/[\r\n]/g, ''); try { base.Origin = new URL(referer).origin; } catch (e) { /* geçersiz */ } }
    const args = ['-v', 'error', '-headers', MediaHeaders.toFfmpeg(MediaHeaders.merge(base, url)), '-rw_timeout', '10000000',
        // (Düz TS akışında, ör. IPTV kanalı, 5 MB yerine 2 MB okunur: açılış uzamasın)
        ...(isHls ? ['-extension_picky', '0', '-http_persistent', '0', ...(/m3u8/i.test(url) ? [] : ['-f', 'hls'])] : ['-probesize', '2000000', '-analyzeduration', '3000000']),
        '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,level,height,avg_frame_rate,r_frame_rate,field_order', '-of', 'json', url];
    return new Promise((resolve) => {
        execFile('ffprobe', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
            if (err) return resolve(videoFormatOf(null));
            try { resolve(videoFormatOf((JSON.parse(String(stdout)).streams || [])[0])); } catch (e) { resolve(videoFormatOf(null)); }
        });
    });
}

/**
 * Uzak HLS listesinin toplam süresi (sn) — FFmpeg'in kendisiyle okunur (bazı siteler sunucunun
 * isteğini reddedip FFmpeg'inkini kabul ediyor). Canlı yayın / okunamazsa 0. Sadece liste ve ilk parça istenir.
 */
async function remoteDuration(url, opts = {}) {
    const d = Number((await remoteFormat(url, opts)).duration);
    return Number.isFinite(d) && d > 0 ? d : 0;
}

/** Uzak HLS listesinin ilk zaman damgası (sn); okunamazsa null */
async function remoteStart(url, opts = {}) {
    const v = (await remoteFormat(url, opts)).start_time;
    const s = Number(v);
    return v !== undefined && Number.isFinite(s) ? s : null;
}

/**
 * Ayrı görüntü ve ses listelerinin başlangıç farkı (sn, ses − görüntü). FFmpeg her girdiyi kendi başlangıcından
 * saydığı için bu fark kaybolur ve ses o kadar kayar; dönüştürmede ses girdisine geri eklenir (-itsoffset).
 * Fark çok küçükse (< 40 ms) ya da akla yatmayacak kadar büyükse (> 5 sn, liste hatası) 0.
 */
async function listStartGap(videoUrl, audioUrl, opts = {}) {
    const [v, a] = await Promise.all([remoteStart(videoUrl, opts), remoteStart(audioUrl, opts)]);
    if (v === null || a === null) return 0;
    const gap = Math.round((a - v) * 1000) / 1000;
    return Math.abs(gap) >= 0.04 && Math.abs(gap) <= 5 ? gap : 0;
}

/** Dosyanın HDR bilgisi (dönüştürmede renk çevirme için): { transfer, peak } ya da null */
function hdrOf(video) {
    const transfer = HdrTonemap.detect(video);
    return transfer ? { transfer, peak: HdrTonemap.peakOf(video) } : null;
}

module.exports = { probe, thumbnail, hdrOf, remoteDuration, remoteStart, listStartGap, probeErrorText, moovAtEnd, keyframes, parseKeyframes, remoteCopyOk, remoteVideoFormat, videoFormatOf, summarize, planLocal, rankSubtitles, nearbySubtitles, extractTextSubtitle, langName, SUB_EXTS };

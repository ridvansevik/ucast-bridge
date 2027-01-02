/**
 * TranscodeEngine — FFMPEG Canlı Transcoding Motoru
 * 
 * YouTube veya herhangi bir video akışını televizyonun rahatça
 * oynatabileceği formata (H.264 Main / AAC / 720p / 30fps)
 * gerçek zamanlı olarak dönüştürür.
 * 
 * İki çıktı modu desteklenir:
 *   1) Pipe Modu (pipe:1)  — Düşük gecikme, TV kumandası ÇALIŞMAZ
 *   2) HLS Modu (segments)  — ~6sn gecikme, TV kumandası ÇALIŞIR (pause/seek/stop)
 */

const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const Logger = require('./Logger');
const MediaHeaders = require('./MediaHeaders');
const { DENIED_RE } = require('./StreamCheck');
const HdrTonemap = require('./HdrTonemap');
const BlackBars = require('./BlackBars');
const { HlsRelay } = require('./HlsRelay');
const os = require('os');
const ConfigManager = require('./ConfigManager');
const MatchDetect = require('./MatchDetect');

const { killTree, traceFfmpeg } = require('./Processes');

class TranscodeEngine {
    static _activeProcesses = new Set();
    static _tempFiles = new Set();
    static _isExitHookRegistered = false;
    /**
     * Canlı yayın olayları ("canlı yayın takibi" dinler):
     *   'liveEnded' (data, reason)  kaynak bitti ('ended') ya da bütün yeniden denemeler tükendi ('failed')
     *   'liveRetry' (data, n)       kaynak koptu, n. kez yeniden bağlanılacak
     */
    static events = new (require('events').EventEmitter)();

    /** TV'nin şu an okuduğu canlı yayın bağlantısı (kaynağı değiştirilebilir) ya da null */
    static _liveSession = null;

    /**
     * Canlı yayın takibi: TV'nin okuduğu canlı yayın bağlantısında kaynağı değiştirir (TV'ye yeni komut gitmez).
     * Sadece iki yayın da aynı sabit kare boyutunda / hızında kodlanıyorsa: kutunun kod çözücüsü değişimi görmez.
     * @returns {boolean} değiştirildiyse true (değilse çağıran TV'ye normal komut gönderir)
     */
    static swapLive(data) {
        const s = TranscodeEngine._liveSession;
        if (!s || !data || !data.isLive || data.videoCopy) return false;
        const a = s.frame(), b = data.fixedFrame;
        if (!a || !b || a.w !== b.w || a.h !== b.h || (Number(a.fps) || 30) !== (Number(b.fps) || 30)) return false;
        return s.swap(data);
    }

    /**
     * Canlı yayın takibi: yayın bitince TV bağlantısı kapatılmasın mı? Takip yeni yayını ararken
     * { lines: [...] } döndürür; bağlantıda bekleme ekranı gösterilir, yeni yayın aynı bağlantıya geçer.
     * @type {null|(() => (null|{ lines: string[] }))}
     */
    static liveHold = null;

    /** Bekleme ekranını kapatır (takip bitti / vazgeçildi): TV yayının bittiğini görür. */
    static endLiveHold() {
        const s = TranscodeEngine._liveSession;
        return !!(s && s.release && s.release());
    }

    /** Bekleme ekranı yazısı: drawtext'i bozan karakterler atılır, satır uzunluğu sınırlanır */
    static slateText(t) {
        return String(t || '').replace(/'/g, '’').replace(/[\\'":;,%\[\]{}=\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    }

    /**
     * Bekleme ekranı: aynı kare boyutunda / hızında, sessiz, ortada yazılar. Kaynak FFmpeg'in kendi üreticisi (lavfi);
     * kodlama ayarları yayınla aynıdır (kutunun kod çözücüsü değişim görmez).
     */
    static slateData(d, info) {
        const ff = d.fixedFrame;
        const w = Number(ff.w), h = Number(ff.h), fps = Number(ff.fps) || 30;
        let font = null;
        try { font = require('./AmbientScreen').findFonts().regular; } catch (e) { font = null; }
        const lines = ((info && info.lines) || []).map(TranscodeEngine.slateText).filter(Boolean).slice(0, 3);
        const sizes = [Math.round(h / 12), Math.round(h / 20), Math.round(h / 26)];
        const ys = [-Math.round(h / 9), Math.round(h / 30), Math.round(h / 7)];
        const fontArg = font ? `fontfile='${String(font).replace(/\\/g, '/').replace(/:/g, '\\:')}':` : '';
        const texts = lines.map((t, i) => `drawtext=${fontArg}text='${t}':expansion=none:fontsize=${sizes[i]}:fontcolor=white@${i ? '0.75' : '0.95'}:x=(w-tw)/2:y=(h-th)/2+${ys[i]}`);
        const graph = `color=c=0x10151c:s=${w}x${h}:r=${fps}${texts.length ? ',' + texts.join(',') : ''}[out0];anullsrc=r=48000:cl=stereo[out1]`;
        return {
            ...d, video: graph, slate: true, isHls: false, audio: undefined, audioIndex: undefined, audioOffset: undefined,
            subtitle: null, imageSubIndex: undefined, hdr: null, videoCopy: false, startTime: 0, referer: undefined,
            sourceFps: fps, interlaced: false, smoothLive: false, audioDelay: 0, dialogBoost: false, audioChannels: 2,
            title: d.title
        };
    }

    static _emitLive(event, ...args) {
        try { TranscodeEngine.events.emit(event, ...args); } catch (e) { Logger.warn('FFMPEG', `Canlı yayın olayı işlenemedi: ${e.message}`); }
    }

    /** Donanım encoder'larının gerçekten çalışıp çalışmadığı (null = henüz test edilmedi) */
    static _encoderSupport = { nvenc: null, qsv: null };
    /** NVIDIA ekran kartıyla çözme + küçültme (NVDEC + scale_cuda): null = bilinmiyor, true/false */
    static _gpuDecode = null;
    /** NVIDIA kodlayıcının yeni nesil kalite ayarları (p5 + hq + uyarlamalı nicemleme) çalışıyor mu */
    static _nvencHq = null;
    /**
     * Film / dosyada NVIDIA kodlayıcı ayarları. Gerçek bir filmde ölçüldü (aynı bant tavanında): eski "fast" + sabit
     * bit hızına göre 720p'de +0.7 dB, 1080p'de +0.3 dB SSIM; 720p'de x264 veryfast'tan da iyi, işlemci ~1/4.
     * Bit hızı kalite hedefiyle (cq) belirlenir, tavanı yine maxrate'tir.
     */
    // (Tireli yazılış: FFmpeg 9 alt çizgiliyi tanımaz, 7 ikisini de tanır)
    static NVENC_HQ = ['-tune', 'hq', '-rc', 'vbr', '-cq', '23', '-spatial-aq', '1', '-temporal-aq', '1', '-rc-lookahead', '20'];
    static _ffmpegAvailable = null;

    // ── Maçlarda ara kare ekleme (FFmpeg 9.1+ fruc_vulkan, NVIDIA optik akış) ──
    /** Ara kare eklemeyi yapabilen FFmpeg: önce projedeki vendor/ffmpeg, yoksa sistemdeki */
    static FRUC_BIN = path.join(__dirname, '..', 'vendor', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    /** Vulkan aygıtı adıyla seçilir: varsayılan çoğu dizüstünde Intel karttır, optik akış yalnız NVIDIA'da var */
    static FRUC_DEVICE = 'NVIDIA';
    /** Optik akış ayarı: medium, RTX 3060'ta 720p 25→50'yi kodlamayla birlikte gerçek zamanın 1,5 katı hızda yaptı */
    static FRUC_PERF = 'medium';
    /** true: hazır, false: yok / çalışmadı, null: henüz denenmedi */
    static _fruc = null;
    /** Ara kare ekleyen FFmpeg'in yolu (bulunduysa) */
    static _frucBin = null;

    /** Bir FFmpeg'le küçük bir ara kare ekleme denemesi (filtre, Vulkan ve NVIDIA optik akış birlikte çalışıyor mu) */
    static _testFruc(bin) {
        return new Promise((resolve) => {
            let proc;
            try {
                proc = spawn(bin, ['-hide_banner', '-loglevel', 'error',
                    '-init_hw_device', `vulkan=fruc:${TranscodeEngine.FRUC_DEVICE}`, '-filter_hw_device', 'fruc',
                    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=0.4',
                    '-vf', TranscodeEngine.frucFilter('50'), '-f', 'null', '-'], { windowsHide: true });
            } catch (e) { return resolve(false); }
            const timer = setTimeout(() => { killTree(proc); resolve(false); }, 20000);
            proc.on('error', () => { clearTimeout(timer); resolve(false); });
            proc.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
        });
    }

    /** Ara kare eklemenin yapılabildiği FFmpeg'i bulur (sunucu açılışında, NVIDIA kart varsa) */
    static async probeFruc({ exists = fs.existsSync, test = TranscodeEngine._testFruc } = {}) {
        const candidates = [];
        if (exists(TranscodeEngine.FRUC_BIN)) candidates.push(TranscodeEngine.FRUC_BIN);
        candidates.push('ffmpeg');
        for (const bin of candidates) {
            if (await test(bin)) {
                TranscodeEngine._fruc = true;
                TranscodeEngine._frucBin = bin;
                Logger.info('FFMPEG', '⚽ Maçlarda ara kare eklenebilecek: 25/30 karelik canlı yayın ekran kartıyla 50/60 kareye çıkarılır.');
                return true;
            }
        }
        TranscodeEngine._fruc = false;
        return false;
    }

    /** Ara kare filtresi: kare ekran kartına çıkar, optik akışla ara kare üretilir, geri alınır */
    static frucFilter(fps) {
        return `format=nv12,hwupload,fruc_vulkan=fps=${fps}:perf=${TranscodeEngine.FRUC_PERF},hwdownload,format=nv12`;
    }

    /** Kaynak kare hızının iki katı (FFmpeg biçiminde); 23–31 kare dışında null */
    static frucFps(srcFps) {
        const f = Number(srcFps) || 0;
        if (!(f >= 23 && f <= 31)) return null;
        if (Math.abs(f - 24000 / 1001) < 0.01) return '48000/1001';
        if (Math.abs(f - 30000 / 1001) < 0.01) return '60000/1001';
        return String(Math.round(f) * 2);
    }

    /**
     * Bu yayına ara kare eklensin mi: akıcı canlı yayın (TV 720p 50 kareyi açıyor), kaynak progresif ve
     * 23–31 kare (geçmeli yayın zaten alan alan 50 kareye açılır, 50/60 karelik kaynak zaten akıcı),
     * ayar açık ve fruc hazır. Sabit kareli yayın takibi ve bekleme ekranı hariç.
     * @returns {string|null} çıkış kare hızı
     */
    static frucFor(data, o = {}) {
        const fps = TranscodeEngine.frucCapable(data, o);
        if (!fps) return null;
        const on = data.fruc !== undefined ? data.fruc : ConfigManager.get('liveFruc');
        return on === false ? null : fps;
    }

    /** frucCapable için _buildArgs'taki koşullar (akıcı canlı yayın, sabit kare, ekran kartıyla çözme) */
    static frucOpts(data, defaultHeight) {
        const smooth = !!data.smoothLive && !!data.isLive && !data.isFile && !data.vod;
        const ff = data.fixedFrame && !data.videoCopy && Number(data.fixedFrame.w) > 0 && Number(data.fixedFrame.h) > 0 ? data.fixedFrame : null;
        return { smooth, ff, gpu: TranscodeEngine.gpuDecodeFor(data, data.height || defaultHeight) };
    }

    /** Bu yayına ara kare eklenebilir mi (açık / kapalı olmasından bağımsız): çıkış kare hızı ya da null */
    static frucCapable(data, { smooth, ff, gpu } = {}) {
        if (TranscodeEngine._fruc !== true || !smooth || ff || gpu || !data || data.slate || data.videoCopy || data.audioOnly) return null;
        if (data.interlaced !== false) return null;
        return TranscodeEngine.frucFps(data.sourceFps);
    }

    /** Ara kare ekleyen FFmpeg yayında açılamadıysa: bu açılışta bir daha denenmez */
    static noteFrucFailure() {
        if (TranscodeEngine._fruc === false) return;
        TranscodeEngine._fruc = false;
        Logger.warn('FFMPEG', 'Ara kare ekleme yayında çalışmadı; maçlar ara kare eklenmeden gönderilecek.');
    }

    /** Argümanlara göre çalıştırılacak FFmpeg (ara kare ekleniyorsa onu yapabilen sürüm) */
    static binFor(args) {
        return TranscodeEngine._frucBin && args.some(a => typeof a === 'string' && a.includes('fruc_vulkan')) ? TranscodeEngine._frucBin : 'ffmpeg';
    }

    /**
     * Canlı yayına ortasından bağlanınca veya akışta küçük kopmalar olunca FFmpeg'in yazdığı,
     * görüntüyü etkilemeyen bilinen uyarılar. FFmpeg bu kareleri atlayıp ilk tam kareden
     * (1-2 sn içinde) devam eder; bunlar kullanıcıya "hata" olarak gösterilmemeli.
     */
    static HARMLESS_STDERR = [
        /non-existing (PPS|SPS) \d+ referenced/i,
        /decode_slice_header error/i,
        /no frame!/i,
        /co located POCs unavailable/i,
        /mmco: unref short failure/i,
        /Packet corrupt|corrupt (decoded )?frame/i,
        /Non-monotonous DTS|Queue input is backward in time/i,
        /error while decoding MB \d+ \d+/i,
        /concealing \d+ (DC|AC|MV) errors/i,
        /Last message repeated/i,
        /max delay reached|Discarding (ID3|data)/i,
        /Invalid timestamp|invalid dropping/i,
        /Skip \('#EXT-X-/i,
        /Opening '.*' for reading/i
    ];

    /** FFmpeg'in her açılışta yazdığı tanıtım satırları: günlüğe yazılmaz (kaynağın Stream satırları kalır) */
    static BANNER_STDERR = /^(ffmpeg version|built with|configuration:|lib(av|sw|postproc)\w*\s|Metadata:|Side data:|Press \[q\]|Stream mapping:|Stream #\S+ -> |cpb:|(title|service_name|service_provider|encoder|major_brand|minor_version|compatible_brands|handler_name|vendor_id|creation_time|DURATION|BPS|NUMBER_OF_\w+|_STATISTICS\w*|variant_bitrate)[\w-]*\s*:|\[lib\w+ @ \S+\] (using |profile |264 - |frame [IPB]:|mb [IPB]|kb\/s|i16|i8|i4|ref |Weighted|coded y|8x8 |consecutive ))/i;

    /**
     * FFmpeg stderr satırlarını sınıflandırır:
     *  - bilinen zararsız başlangıç uyarıları → tek bir bilgi satırı (bir kez)
     *  - gerçek hata → ilk seferinde HATA olarak günlüğe
     *  - geri kalanı → sadece DEBUG modunda
     * @param {string} label - günlükte görünecek iş adı ('Yayın' / 'HLS')
     */
    static _watchStderr(label) {
        let errorLogged = false, harmlessNoted = false, windowAt = 0, written = 0, speedAt = 0;
        return (chunk) => {
            const text = chunk.toString();
            for (const raw of text.split(/\r?\n/)) {
                const line = raw.trim();
                if (!line) continue;
                if (TranscodeEngine.HARMLESS_STDERR.some(re => re.test(line))) {
                    if (!harmlessNoted) {
                        harmlessNoted = true;
                        Logger.info('FFMPEG', `${label}: yayına ortasından bağlanıldı, ilk birkaç kare atlanıyor (normal, görüntüyü etkilemez).`);
                    }
                    continue;
                }
                // İlerleme satırı: dakikada bir. speed=1x'in altındaysa bilgisayar yayına yetişemiyordur (TV'de donma)
                if (/^(frame|size)=.*time=/.test(line)) {
                    if (Date.now() - speedAt > 60000) { speedAt = Date.now(); Logger.debug('FFMPEG', `${label} hızı: ${line.replace(/\s+/g, ' ').slice(0, 200)}`); }
                    continue;
                }
                if (TranscodeEngine.BANNER_STDERR.test(line)) continue;
                // Bozuk yayında FFmpeg saniyede yüzlerce satır yazar: günlüğe dakikada en fazla 40'ı
                if (Date.now() - windowAt > 60000) { windowAt = Date.now(); written = 0; }
                if (++written <= 40) Logger.debug('FFMPEG', `${label}: ${line.slice(0, 500)}`);
                else if (written === 41) Logger.debug('FFMPEG', `${label}: … (bu dakikanın kalan satırları yazılmıyor)`);
                if (!errorLogged && /\berror\b|Invalid data|Error opening|Connection refused|Server returned|Unable to|No such file|not found|Permission denied/i.test(line)) {
                    errorLogged = true;
                    Logger.error('FFMPEG', `${label} hatası: ${line.substring(0, 240)}`);
                }
            }
        };
    }

    /**
     * FFmpeg çıkış kodunu okunur hale getirir. Windows kodu işaretsiz verir:
     * 4294967291 aslında -5 (AVERROR(EIO) = giriş/çıkış hatası) demektir.
     */
    static _describeExit(code) {
        if (code === null || code === undefined) return 'sonlandırıldı';
        const signed = code > 0x7fffffff ? code - 0x100000000 : code;
        const known = {
            [-5]: 'kaynak açılamadı / okunamadı (G/Ç hatası)',
            [-2]: 'dosya veya adres bulunamadı',
            [-13]: 'erişim reddedildi',
            [-22]: 'geçersiz parametre veya desteklenmeyen biçim',
            [-110]: 'bağlantı zaman aşımı',
            [-138]: 'bağlantı zaman aşımı',      // Windows'ta ETIMEDOUT
            [-32]: 'TV bağlantıyı kapattı',
            [-1094995529]: 'veri bozuk veya biçim tanınmadı'
        };
        return known[signed] ? `${known[signed]}, kod ${signed}` : `kod ${signed}`;
    }

    static _describeSpawnError(err) {
        if (err && err.code === 'ENOENT') {
            return 'FFMPEG bulunamadı! ffmpeg kurulu ve sistem PATH değişkenine ekli olmalı (https://ffmpeg.org/download.html).';
        }
        return `FFMPEG başlatılamadı: ${err ? err.message : 'bilinmeyen hata'}`;
    }

    /**
     * Tek bir encoder'ı 1 karelik deneme kodlamasıyla test eder.
     * (ffmpeg -encoders listesi yetmez: nvenc listede olsa da NVIDIA kart yoksa çalışmaz.)
     * @returns {Promise<boolean>}
     */
    /**
     * NVIDIA ekran kartıyla çözme denemesi: küçük bir H.264 parçası ekran kartında çözülüp küçültülür
     * (-hwaccel cuda + scale_cuda + hwdownload). Kart, sürücü ya da FFmpeg desteği yoksa false.
     * @returns {Promise<boolean>}
     */
    static _testGpuDecode() {
        return new Promise((resolve) => {
            let enc, dec;
            try {
                enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240:r=25:d=0.4',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'h264', 'pipe:1'], { windowsHide: true });
                dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda',
                    '-f', 'h264', '-i', 'pipe:0', '-vf', 'scale_cuda=-2:120:format=nv12,hwdownload,format=nv12', '-f', 'null', '-'], { windowsHide: true });
            } catch (e) { return resolve(false); }
            enc.stdout.pipe(dec.stdin);
            dec.stdin.on('error', () => { });
            const timer = setTimeout(() => { killTree(enc); killTree(dec); resolve(false); }, 15000);
            enc.on('error', () => { clearTimeout(timer); resolve(false); });
            dec.on('error', () => { clearTimeout(timer); resolve(false); });
            dec.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
        });
    }

    /** Küçük dosya en çok bu yüksekliğe büyütülür (seçilen kalite daha düşükse ona) */
    static ENHANCE_HEIGHT = 720;

    /**
     * Netleştirme: Lanczos ölçekleme + AMD'nin uyarlamalı keskinleştirmesi (CAS). CAS kenarı zaten sert olan yeri az,
     * yumuşak yeri çok keskinleştirir; hale ve kum yapmaz. Yalnız parlaklığa uygulanır.
     *  - Kaynak hedeften küçükse önce kendi boyunda keskinleştirilir (büyütünce geri gelmeyen kenarlar). Kaynağın boyu
     *    internet videosunda ve canlı yayında bilinmez; buna FFmpeg karar verir (enable ifadesindeki h = gelen kare).
     *  - Sonra her boyda hafifçe keskinleştirilir (küçültmenin yumuşattığı ayrıntı).
     * 5 TRT kanalından alınan görüntüde, kodlama dahil VMAF (parantezde keskinlikle kandırılamayan NEG), 720p 2 Mbps:
     * 360p 76 → 84 (74 → 79), 480p 86 → 92 (84 → 87), 1080p 90 → 94 (88 → 90); 720p kaynakta NEG değişmez.
     * @returns {{ pre: string, flags: string, post: string }} ölçeklemeden önceki, ölçekleme içindeki ve sonraki parça
     */
    static enhanceParts(on, height) {
        if (!on) return { pre: '', flags: '', post: '' };
        const lim = (n) => Math.round(n * 0.95);
        // Genişliğe de bakılır: 1280×534 sinema filmi alçaktır ama küçük değildir
        return { pre: `cas=0.4:planes=1:enable=lt(h\\,${lim(height)})*lt(w\\,${lim(height * 16 / 9)}),`, flags: ':flags=lanczos', post: ',cas=0.2:planes=1' };
    }

    /** Ekran kartı 4K kareyi hedefin bu kadar katına indirir, son adımı işlemcinin süzgeçli küçültmesi yapar */
    static GPU_PRESCALE = 1.5;

    /**
     * Biçimi bilinen dosyada kareler ekran kartında kalsın mı (işlemciye filtre zincirinin başında inerler; çözücü
     * beklemediği için sadece -hwaccel cuda'dan ~%30 hızlı) ve 4K'da orada ön küçültmeden geçsin mi (pre)?
     * 4K karenin tamamını işlemciye indirip küçültmek ağırdır. Ama scale_cuda küçültürken yumuşatma süzgeci uygulamaz: 4K → 720p tek adımda ince
     * desenler bozulup titriyor, kodlayıcı da bu titremeye bit harcıyordu. Kart hedefin 1,5 katına indirir (bu
     * oranda bozulma az), gerisini işlemci yapar. Fotoğraf ayrıntılı 4K denemede 720p VMAF 88,6 → 90,8, veri yarısı.
     * Daha küçük kaynakta ön küçültme yapılmaz: 1080p → 720p'yi kart yapınca VMAF 74 → 67 düşüyordu.
     * Sadece kod çözücünün kesin açtığı biçimler (H.264 / HEVC / VP9, 4:2:0, 8 ya da 10 bit) ve film
     * (VOD) modu: hata olursa VodHls kodlayıcıyı işlemciyle yeniden başlatır.
     * @returns {{ fmt: string, pre: boolean }|null} fmt: ekran kartından alınan kare biçimi
     */
    static gpuDecodeFor(data, height) {
        const v = data && data.srcVideo;
        if (TranscodeEngine._gpuDecode !== true || !v || !data.isFile || !data.vod || data.videoCopy || data.noGpuDecode) return null;
        if (data.imageSubIndex !== undefined && data.imageSubIndex !== null && data.imageSubIndex !== '') return null;
        const pix = String(v.pixFmt || '');
        const ok = (v.codec === 'h264' && /^yuvj?420p$/.test(pix))
            || ((v.codec === 'hevc' || v.codec === 'vp9') && /^yuv420p(10le)?$/.test(pix));
        if (!ok) return null;
        if (!TranscodeEngine.gpuAutoDecode(data, height)) return null;
        // Siyah şerit kırpılacaksa kare kırpmadan önce daha büyük olmalı: ön küçültmeye yer kalmıyorsa yapılmaz
        const full = data.crop ? BlackBars.fitSize(data.crop, height, false).h / data.crop.box[3] : height;
        return { fmt: /10le$/.test(pix) ? 'p010le' : 'nv12', pre: Number(v.height) > full * TranscodeEngine.GPU_PRESCALE };
    }

    /**
     * Sadece çözme ekran kartında (-hwaccel cuda): çözülen kare işlemciye iner, filtreler değişmez. Çıkan görüntü
     * işlemciyle çözülenle birebir aynıdır; 1080p H.264'te işlemci yükü yarıya iner, ilk görüntü daha çabuk gelir.
     * Kartın açamadığı biçimde FFmpeg kendiliğinden işlemciyle çözer; bu yüzden biçimi bilinmeyen internet videosunda
     * ve canlı yayında da kullanılır. Kodlama işlemcideyse kart yalnız bunun için uyandırılmaz (açılış uzardı);
     * ağır biçim (HEVC / VP9) ve küçültülecek dosya hariç.
     */
    static gpuAutoDecode(data, height) {
        if (TranscodeEngine._gpuDecode !== true || !data || data.videoCopy || data.slate || data.audioOnly || data.noGpuDecode) return false;
        if (data.encoder === 'nvenc' && TranscodeEngine._encoderSupport.nvenc !== false) return true;
        const v = data.isFile && data.vod && data.srcVideo;
        return !!v && (v.codec === 'hevc' || v.codec === 'vp9' || (v.codec === 'h264' && Number(v.height) > height));
    }

    /** Ekran kartı kullanılamadığında (sürücü, bellek) FFmpeg'in yazdığı satırlar */
    static GPU_FAIL_RE = /Device (?:creation|setup) failed|CUDA_ERROR|cuvid\w+ .*failed|Cannot load nvcuvid|No device available for decoder/i;

    /**
     * Canlı yayının kaynağı bitti mi? Biten HLS yayınında liste #EXT-X-ENDLIST ile kapanır ve toplam süre
     * belli olur (canlıyken yoktur). Okunamazsa / süre yoksa false: kopma sayılır, yeniden bağlanılır.
     * @param {{ video: string, referer?: string, isHls?: boolean }} data
     * @returns {Promise<boolean>}
     */
    static liveSourceEnded(data) {
        const url = String((data && data.video) || '');
        // Sadece HLS listesi "bitti" diyebilir (#EXT-X-ENDLIST). Düz TS akışında (IPTV) ffprobe süreyi dosya boyutundan
        // tahmin edebilir: kopan kanal "bitti" sanılıp yeniden bağlanılmazdı.
        const hls = !!data.isHls || /m3u8/i.test(url);
        if (!/^https?:\/\//i.test(url) || !hls) return Promise.resolve(false);
        const hdr = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'Accept': '*/*' };
        if (data.referer && !HlsRelay.isRelayUrl(url)) {
            hdr.Referer = String(data.referer).replace(/[\r\n]/g, '');
            try { hdr.Origin = new URL(data.referer).origin; } catch (e) { /* geçersiz */ }
        }
        const args = ['-v', 'error', '-headers', MediaHeaders.toFfmpeg(HlsRelay.isRelayUrl(url) ? { 'User-Agent': hdr['User-Agent'] } : MediaHeaders.merge(hdr, url)), '-rw_timeout', '10000000'];
        args.push('-extension_picky', '0', ...(/m3u8/i.test(url) ? [] : ['-f', 'hls']));
        args.push('-show_entries', 'format=duration', '-of', 'csv=p=0', url);
        return new Promise((resolve) => {
            let proc;
            try { proc = spawn('ffprobe', args, { windowsHide: true }); } catch (e) { return resolve(false); }
            let out = '';
            const timer = setTimeout(() => { killTree(proc); resolve(false); }, 15000);
            proc.stdout.on('data', (c) => { out += c; });
            proc.on('error', () => { clearTimeout(timer); resolve(false); });
            proc.on('close', (code) => {
                clearTimeout(timer);
                const d = Number(String(out).trim());
                resolve(code === 0 && Number.isFinite(d) && d > 0);
            });
        });
    }

    static _testEncoder(codec, extra = []) {
        return new Promise((resolve) => {
            let proc;
            try {
                proc = spawn('ffmpeg', [
                    '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1',
                    '-frames:v', '1', '-c:v', codec, ...extra, '-f', 'null', '-'
                ], { windowsHide: true });
            } catch (e) {
                return resolve(false);
            }
            const timer = setTimeout(() => { killTree(proc); resolve(false); }, 10000);
            proc.on('error', (err) => {
                clearTimeout(timer);
                if (err.code === 'ENOENT') TranscodeEngine._ffmpegAvailable = false;
                resolve(false);
            });
            proc.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
        });
    }

    /** Sunucu açılışında donanım encoder desteğini arka planda tespit eder. */
    static async probeEncoders() {
        const libx = await TranscodeEngine._testEncoder('libx264');
        if (TranscodeEngine._ffmpegAvailable === false) {
            Logger.error('FFMPEG', TranscodeEngine._describeSpawnError({ code: 'ENOENT' }));
            return TranscodeEngine._encoderSupport;
        }
        TranscodeEngine._ffmpegAvailable = true;
        if (!libx) Logger.warn('FFMPEG', '⚠️ libx264 encoder testi başarısız. ffmpeg sürümünüz H.264 desteklemiyor olabilir.');

        const [nvenc, qsv] = await Promise.all([
            TranscodeEngine._testEncoder('h264_nvenc'),
            TranscodeEngine._testEncoder('h264_qsv')
        ]);
        TranscodeEngine._encoderSupport = { nvenc, qsv };
        // Eski kart / sürücü p1–p7 ön ayarlarını ya da zamansal uyarlamayı bilmeyebilir: o zaman eski ayar kalır
        TranscodeEngine._nvencHq = nvenc ? await TranscodeEngine._testEncoder('h264_nvenc', ['-preset', 'p5', ...TranscodeEngine.NVENC_HQ, '-b:v', '0']) : false;
        // NVIDIA kartı varsa çözme de denenir (kodlayıcı hangisi seçilirse seçilsin işe yarar)
        TranscodeEngine._gpuDecode = nvenc ? await TranscodeEngine._testGpuDecode() : false;
        if (TranscodeEngine._gpuDecode) Logger.info('FFMPEG', '🎮 Görüntüler ekran kartıyla çözülecek (işlemci daha az yorulur).');
        if (nvenc) await TranscodeEngine.probeFruc(); else TranscodeEngine._fruc = false;
        Logger.info('FFMPEG', `🔧 Encoder desteği → NVIDIA (nvenc): ${nvenc ? '✅' : '❌'}, Intel (qsv): ${qsv ? '✅' : '❌'}, CPU (libx264): ${libx ? '✅' : '❌'}`);
        return TranscodeEngine._encoderSupport;
    }

    /**
     * supportsReadRate cevabını sunucu açılırken arka planda öğrenir; böylece ilk yayında
     * FFmpeg'e sorulurken sunucu (10 sn'ye kadar) takılmaz.
     */
    static warmUp() {
        if (TranscodeEngine._readRate !== undefined) return Promise.resolve(TranscodeEngine._readRate);
        return new Promise((resolve) => {
            let out = '';
            let p;
            const done = (v) => { if (TranscodeEngine._readRate === undefined) TranscodeEngine._readRate = v; resolve(TranscodeEngine._readRate); };
            try { p = spawn('ffmpeg', ['-hide_banner', '-h', 'full'], { windowsHide: true }); } catch (e) { return resolve(undefined); }
            const timer = setTimeout(() => { killTree(p); resolve(undefined); }, 15000);
            p.stdout.on('data', (d) => { if (out.length < 16 * 1048576) out += d; });
            p.on('error', () => { clearTimeout(timer); resolve(undefined); }); // FFmpeg yoksa ilk yayında yine sorulur
            p.on('close', () => { clearTimeout(timer); if (out) done(/readrate_initial_burst/.test(out)); else resolve(undefined); });
        });
    }

    /** FFmpeg -readrate_initial_burst (6.1+) destekliyor mu? (bir kez sorulur) */
    static supportsReadRate() {
        if (TranscodeEngine._readRate === undefined) {
            try {
                const r = spawnSync('ffmpeg', ['-hide_banner', '-h', 'full'], { windowsHide: true, encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
                TranscodeEngine._readRate = /readrate_initial_burst/.test(r.stdout || '');
            } catch (e) { TranscodeEngine._readRate = false; }
        }
        return TranscodeEngine._readRate;
    }

    /** HDR → SDR filtre parçası; renk tablosu yazılamazsa null (renk çevrilmeden devam edilir) */
    static hdrFilter(hdr) {
        const transfer = hdr && hdr.transfer;
        if (transfer !== 'pq' && transfer !== 'hlg') return null;
        try {
            const lut = HdrTonemap.cubeFile(path.join(os.tmpdir(), 'sungate-hdr'), transfer, Number(hdr.peak) || 1000);
            Logger.info('FFMPEG', `HDR (${transfer === 'pq' ? 'HDR10' : 'HLG'}, ${Number(hdr.peak) || 1000} nit) görüntü: renkler SDR'ye çevriliyor.`);
            return HdrTonemap.filter(lut);
        } catch (e) {
            Logger.warn('FFMPEG', `HDR renk tablosu yazılamadı, renkler çevrilmeden gönderiliyor: ${e.message}`);
            return null;
        }
    }

    /** İstenen encoder çalışmıyorsa CPU'ya (libx264) düşer. */
    static resolveEncoder(requested) {
        if ((requested === 'nvenc' || requested === 'qsv') && TranscodeEngine._encoderSupport[requested] === false) {
            Logger.warn('FFMPEG', `⚠️ "${requested}" donanım encoder'ı bu bilgisayarda çalışmıyor, CPU (libx264) kullanılıyor.`);
            return 'libx264';
        }
        return requested;
    }

    static _registerExitHooks() {
        if (this._isExitHookRegistered) return;
        this._isExitHookRegistered = true;

        const cleanup = () => {
            for (const cp of this._activeProcesses) {
                killTree(cp, true);
            }
            this._activeProcesses.clear();

            for (const file of this._tempFiles) {
                try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch(e) {}
            }
            this._tempFiles.clear();
        };

        process.on('exit', cleanup);
        // Windows'ta konsol penceresi X ile kapatılınca SIGHUP gelir; ffmpeg'ler yetim kalmasın
        // Başka bir dinleyici (sunucunun kapanış kaydı: izleme geçmişi, istatistik) varsa çıkışı o yapar;
        // burada hemen çıkılırsa o kayıtlar yazılmadan süreç kapanıyordu.
        for (const sig of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
            process.on(sig, () => { cleanup(); if (process.listenerCount(sig) <= 1) process.exit(0); });
        }
    }

    /**
     * @param {object} [options] - FFMPEG ayarları
     * @param {string} [options.preset='veryfast'] - x264 kodlama hızı
     * @param {number} [options.height=720] - Hedef çözünürlük (piksel)
     * @param {number} [options.fps=30] - Hedef kare hızı
     * @param {string} [options.maxrate='2000k'] - Maksimum veri hızı (Kasıntıyı önler)
     * @param {string} [options.audioBitrate='192k'] - Ses veri hızı (FFmpeg'in AAC kodlayıcısı 128k'da tizleri yer yer kaybediyor)
     */
    constructor(options = {}) {
        TranscodeEngine._registerExitHooks();
        // veryfast: gerçek film denemesinde superfast'la aynı hız ve işlemciyle, %14–25 daha az veriyle biraz daha iyi görüntü
        this.preset = options.preset || 'veryfast';
        this.height = options.height || 720;
        this.fps = options.fps || 30;
        this.maxrate = options.maxrate || '2000k';
        this.audioBitrate = options.audioBitrate || '192k';
        this.bufsize = options.bufsize || '4000k';

        // HLS oturum bilgileri
        /** @private */
        this._hlsProcess = null;
        /** @private */
        this._hlsDir = require('./Paths').data('hls_output');
    }

    /**
     * Verilen video/ses akışları için FFMPEG argüman dizisini oluşturur.
     * @param {object} data - Proxy store verisi
     * @param {string|null} [hlsOutputDir] - HLS çıktı dizini (null ise pipe modu)
     * @returns {string[]} FFMPEG komut satırı argümanları
     * @private
     */
    /**
     * SRT/VTT altyazı yazı boyutu. FFmpeg'in varsayılanı (16) TV'de uzaktan küçük kalıyor.
     * @param {'small'|'normal'|'large'|'xlarge'} size
     */
    static subtitleStyle(size, look = 'outline') {
        const fontSize = { small: 14, normal: 16, large: 20, xlarge: 24 }[size] || 16;
        // Siyah kutu: yazının arkasına yarı saydam şerit (açık renkli sahnelerde en okunaklısı)
        if (look === 'box') return `:force_style='FontSize=${fontSize},BorderStyle=3,Outline=1,Shadow=0,OutlineColour=&H60000000,MarginV=24'`;
        // Sarı yazı, kalın siyah kenar (DVD/TV altyazısı gibi)
        if (look === 'yellow') return `:force_style='FontSize=${fontSize},PrimaryColour=&H0000E6FF,Outline=1.8,Shadow=0.6'`;
        if (fontSize === 16) return '';
        // Kalın kenar: açık renkli sahnelerde de okunsun
        return `:force_style='FontSize=${fontSize},Outline=1.6,Shadow=0.6'`;
    }

    /**
     * Ses filtresi zinciri.
     *  - Konuşmaları netleştir: 5.1/7.1'de konuşmalar orta kanaldadır; stereoya indirirken orta kanal
     *    öne alınır, efekt/müzik kanalları kısılır. Stereo kaynakta konuşma frekansları (2–4 kHz)
     *    hafifçe yükseltilir ve patlamalar ile fısıltılar arasındaki fark sıkıştırılır.
     *  - Ses dengeleme (ayarlardan): kanallar/filmler arası kısık-yüksek ses farkını azaltır.
     *    dynaudnorm canlı yayında gecikme yaratmaz; loudnorm'a göre çok daha hafiftir.
     */
    static audioFilter({ normalize = false, dialogBoost = false, channels = 0, delay = 0 } = {}) {
        const chain = [];
        // Ses kayması (sn): artı = ses daha geç (başa sessizlik), eksi = ses daha erken (baştan kırpılır)
        delay = Number(delay) || 0;
        if (delay > 0) chain.push(`adelay=${Math.round(delay * 1000)}:all=1`);
        else if (delay < 0) chain.push(`atrim=start=${(-delay).toFixed(3)}`, 'asetpts=PTS-STARTPTS');
        if (dialogBoost) {
            if (Number(channels) >= 6) {
                // Arka/yan kanallar adı ve sırası dosyaya göre değiştiği için sadece ön kanallar kullanılır
                chain.push('pan=stereo|FL=1.0*FC+0.45*FL|FR=1.0*FC+0.45*FR');
            }
            chain.push('equalizer=f=3000:t=q:w=1.2:g=4', 'acompressor=threshold=0.125:ratio=3:attack=15:release=250:makeup=2', 'alimiter=limit=0.95');
        }
        if (normalize) chain.push('dynaudnorm=f=250:g=15:p=0.9');
        chain.push('aresample=async=1');
        return chain.join(',');
    }

    _buildArgs(data, hlsOutputDir = null) {
        const args = [];

        const isHttp = (url) => url && (url.startsWith('http://') || url.startsWith('https://'));

        // Gerçek bir tarayıcı gibi davranmak için tam HTTP başlıkları
        const hdr = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': '*/*',
            'Accept-Language': 'en-US,en;q=0.9,tr;q=0.8',
            'Connection': 'keep-alive'
        };
        // Bazı siteler videoyu yalnızca kendi sayfalarından açılınca verir (yoksa 404/403): sayfa adresi referer olarak gönderilir.
        if (data.referer) {
            hdr.Referer = String(data.referer).replace(/[\r\n]/g, '');
            try { hdr.Origin = new URL(data.referer).origin; } catch (e) { }
        }
        // Tarayıcı eklentisinin bildirdiği gerçek başlıklar (oturum çerezi vb.) varsayılanların yerine geçer
        // Film aracısına (127.0.0.1/relay) sitenin Referer/Origin/çerezi gönderilmez: aracı siteye giderken kendisi ekler.
        // (Origin başlığı olan istek sunucunun "başka siteden gelen istek" korumasına takılıyordu.)
        const headersFor = (url) => (HlsRelay.isRelayUrl(url) ? { 'User-Agent': hdr['User-Agent'] } : MediaHeaders.merge(hdr, url));
        const browserHeaders = MediaHeaders.toFfmpeg(isHttp(data.video) ? headersFor(data.video) : hdr);

        // HLS'te (canlı ve film) -reconnect_streamed verilmez: uzunluk bildirmeyen sitede FFmpeg 9.x dosya bitince baştan
        // istiyor, sonsuz döngüye giriyor (ölçüm: 25 sn'de 6086 istek, hiç görüntü yok). Kopan parçada da bir faydası yok
        // (ölçüm: seçenekle ve seçeneksiz aynı kare sayısı). Düz akışta kopunca yeniden bağlanmayı sağlar, orada kalır.
        const reconnectStreamed = (isHls) => (isHls ? [] : ['-reconnect_streamed', '1']);
        // Eğer video bir ağ akışı ise kopmaları önlemek için reconnect ekle ve HTTP başlıklarını bas
        if (isHttp(data.video)) {
            args.push(
                '-headers', browserHeaders,
                '-rw_timeout', HlsRelay.isRelayUrl(data.video) ? '75000000' : '15000000', // 15 sn; film aracısında 75 sn (aracı bekleyip yeniden dener)
                '-reconnect', '1', 
                ...reconnectStreamed(data.isHls || data.video.includes('m3u8')),
                '-reconnect_delay_max', '5'
            );
            // Canlı yayın: sunucuya bağlanırken zaman aşımı olursa (X'in görüntü sunucusunda "Error -138") FFmpeg
            // kapanıp yeniden başlamasın, kendisi yeniden bağlansın
            if (data.isLive) args.push('-reconnect_on_network_error', '1');
            if (data.isHls || data.video.includes('m3u8')) {
                args.push('-extension_picky', '0', '-http_persistent', '0');
                // Canlı listede bir parça alınamazsa birkaç kez yeniden istenir (varsayılan 0: tek hatada akış biterdi)
                if (data.isLive) args.push('-seg_max_retry', '5');
            }
            // Adı .m3u8 olmayan, içerik tipi de belirsiz liste (ör. /stream?id=7): FFmpeg kendisi tanımaz
            if (data.isHls && !data.video.includes('m3u8')) args.push('-f', 'hls');
        }
        
        // Kaldığın yerden devam etme (Fast seek)
        if (data.startTime && Number(data.startTime) > 0) {
            args.push('-ss', String(data.startTime));
            // Kopyalanan görüntü istenen saniyeden önceki anahtar kareden başlar; ses de oradan başlasın. Yoksa FFmpeg
            // sesi tam saniyeye kırpar ve sarınca görüntü 0–5 sn sessiz oynar (ölçüm: 2,96 → 0 sn; mp4, mkv, HLS).
            if (data.videoCopy && !data.audio) args.push('-noaccurate_seek');
        }

        // Ekran kartı çözer. 4K dosyada kareler kartta kalır (ön küçültme de orada yapılır), diğerlerinde işlemciye iner
        const gpu = TranscodeEngine.gpuDecodeFor(data, data.height || this.height);
        if (gpu) args.push('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda');
        else if (TranscodeEngine.gpuAutoDecode(data, data.height || this.height)) args.push('-hwaccel', 'cuda');
        // Bekleme ekranı (canlı yayın takibi): FFmpeg'in kendi ürettiği görüntü, gerçek zaman hızında
        if (data.slate) args.push('-re', '-f', 'lavfi');
        args.push('-i', data.video);

        // Ses ayrı dosyadaysa (YouTube) onu da ekle ve map et
        if (data.audio) {
            if (data.startTime && Number(data.startTime) > 0) {
                args.push('-ss', String(data.startTime));
            }
            if (isHttp(data.audio)) {
                // Ses başka bir sunucudaysa o adrese ait çerez/Referer kullanılır
                args.push(
                    '-headers', MediaHeaders.toFfmpeg(headersFor(data.audio)),
                    '-rw_timeout', HlsRelay.isRelayUrl(data.audio) ? '75000000' : '15000000', // 15 sn; film aracısında 75 sn
                    '-reconnect', '1', 
                    ...reconnectStreamed(data.audioIsHls || data.audio.includes('m3u8')),
                    '-reconnect_delay_max', '5'
                );
            }
            // Sitenin ayrı ses listesi (çok dilli filmlerde seçilen dil): adı .m3u8 olmasa da HLS
            if (isHttp(data.audio) && (data.audioIsHls || data.audio.includes('m3u8'))) {
                args.push('-extension_picky', '0', '-http_persistent', '0');
                if (!data.audio.includes('m3u8')) args.push('-f', 'hls');
            }
            // Ayrı görüntü/ses listeleri farklı zamanda başlıyorsa (ör. görüntü 10.6, ses 10.0) FFmpeg her girdiyi kendi
            // başlangıcından sayar ve aradaki fark kaybolur: ses o kadar kayar. Fark ses girdisine geri eklenir.
            const aOff = Number(data.audioOffset);
            if (Number.isFinite(aOff) && aOff !== 0) args.push('-itsoffset', String(aOff));
            args.push('-i', data.audio, '-map', '0:v:0', '-map', '1:a:0');
        } else {
            // Ses ve görüntü tek dosyada.
            if (data.audioIndex !== undefined && data.audioIndex !== '') {
                args.push('-map', '0:v:0', '-map', `0:a:${data.audioIndex}?`);
            } else {
                // TV'den dil seçilemiyorsa veya varsayılan seçildiyse tüm sesleri al (TV hang'i önler)
                args.push('-map', '0:v:0', '-map', '0:a?');
            }
        }

        // ── Video Filtreleri ──
        const height = data.height || this.height;
        // Yerel dosyada küçük videoyu büyütme (1080p seçiliyken 720p film şişirilip bant genişliği
        // harcanmasın); 720p'den küçüğü netleştirme açıkken 720p'ye kadar büyütülür. Virgül filtre ayıracı olduğu için kaçışlı yazılır.
        // Geçmeli (interlaced) görüntü: uydu/IPTV yayınları çoğu zaman 1080i/576i'dir. Geçmeli kare
        // olduğu gibi küçültülünce hareketli sahnelerde "tarak" çizgileri oluşur. bwdif sadece
        // geçmeli işaretli kareleri işler (deint=1); progresif videoya dokunmaz, ek yükü yoktur.
        // Akıcı canlı yayın (maç): TV 50 kareyi açıyorsa (cihaz testi) geçmeli yayının her alanı ayrı kare olur
        // (1080i/576i 25 kare → 50 kare, send_field) ve 50/60 karelik kaynak yarıya indirilmez. Top, kamera
        // dönüşü ve yazılar takılmadan akar. Progresif karelere bwdif yine dokunmaz.
        // Alan alan açma sadece kaynağın geçmeli olduğu biliniyorsa (yayın başında okunur): filtre çıkış hızını iki katı
        // bildirir; progresif 50 karelik yayında bu 100 sayılıp kareler çoğaltılıyordu (50 → 60, takılma).
        const smooth = !!data.smoothLive && !!data.isLive && !data.isFile && !data.vod;
        const deint = `bwdif=mode=${smooth && data.interlaced === true ? 'send_field' : 'send_frame'}:parity=auto:deint=interlaced`;
        // Kare hızı: canlı yayında kaynağın kare hızı korunur (Türk kanalları 25 kare; 30'a zorlanınca
        // görüntü takılarak akıyordu). 50/60 kare kaynak ikiye bölünür (25/30): TV kutusu için hafif,
        // kare atlaması düzenli olduğu için akıcı. Kaynak hızı bilinmiyorsa -fpsmax ile 30'la sınırlanır
        // (akıcı canlı yayında 60).
        const srcFps = Number(data.sourceFps) || 0;
        // Sabit kare (canlı yayın takibi): her kaynak aynı boyuta sığdırılır (dikey yayın iki yanı siyah), kare hızı sabit.
        // Böylece aynı TV bağlantısında yayın değişince kutunun kod çözücüsü boyut / hız değişimi görmez.
        const ff = data.fixedFrame && !data.videoCopy && Number(data.fixedFrame.w) > 0 && Number(data.fixedFrame.h) > 0 ? data.fixedFrame : null;
        const fpsFilter = ff ? `,fps=${Number(ff.fps) || 30}` : srcFps > (smooth ? 61 : 31) ? `,fps=${Math.round((srcFps / 2) * 1000) / 1000}` : '';
        // Netleştirme (ayarlardan kapatılabilir). Açıkken küçük dosya da burada büyütülür: TV'nin kendi büyütmesi daha bulanık
        const enhance = !data.slate && (data.enhance !== undefined ? !!data.enhance : ConfigManager.get('pictureEnhance') !== false);
        const upTo = Math.min(Number(height) || 720, TranscodeEngine.ENHANCE_HEIGHT);
        const en = TranscodeEngine.enhanceParts(enhance, ff ? ff.h : data.isFile ? upTo : height);
        // Geniş film (2,39:1) genişliği 16:9 ekranı aşmayacak kadar büyür (dar = görüntünün en-boy oranı)
        const fileHeight = enhance ? `min(${height}\\,max(ih\\,2*trunc(${upTo}*min(1\\,16/9/dar)/2+0.01)))` : `min(${height}\\,ih)`;
        let vfFilter = ff
            ? `${deint}${fpsFilter},${en.pre}scale=${ff.w}:${ff.h}:force_original_aspect_ratio=decrease${en.flags}${en.post},pad=${ff.w}:${ff.h}:(ow-iw)/2:(oh-ih)/2,setsar=1`
            : `${deint}${fpsFilter},${en.pre}scale=-2:${data.isFile ? fileHeight : height}${en.flags}${en.post}`;
        // Ekran kartındaki kare önce işlemciye iner. 4K: ekran kartında hedefin 1,5 katına küçültülüp işlemciye alınır, son adım süzgeçli küçültmedir. Geçmeli
        // düzeltme en sonda (4K geçmeli olmaz): küçük karede daha ucuz. HDR'de renk tablosu 10 bit ister, 8 bite inilmez.
        const pre = (n) => Math.round(n * TranscodeEngine.GPU_PRESCALE / 2) * 2;
        const down = gpu && `hwdownload,format=${gpu.fmt}`;
        const to8 = data.hdr ? '' : ',format=yuv420p';
        if (gpu && !gpu.pre) vfFilter = `${down},${vfFilter}`;
        else if (gpu) vfFilter = `scale_cuda=-2:${pre(height)}:format=${gpu.fmt}:interp_algo=lanczos,${down},scale=-2:${height}${en.flags}${to8},${deint}${fpsFilter}${en.post}`;
        // Siyah şeritler kırpılır, kalan görüntü ekrana sığdırılır (src/BlackBars.js). Altyazı bundan sonra yazılır:
        // kesilen şeritte kalmaz. Ekran kartı, kırpılınca hedefin 1,5 katına denk gelecek kadar küçültür.
        if (data.crop && !ff) {
            let fit = BlackBars.fitSize(data.crop, height, !data.isFile);
            if (enhance && data.isFile) {
                const big = BlackBars.fitSize(data.crop, upTo, true);
                if (big.h > fit.h) fit = big;
            }
            // (Kırpılmış kare gerçekten büyüyorsa önceden de keskinleştirilir)
            const cen = TranscodeEngine.enhanceParts(enhance, fit.h);
            const cut = `${BlackBars.cropFilter(data.crop)},${gpu && gpu.pre ? '' : cen.pre}scale=${fit.w}:${fit.h}${cen.flags},setsar=1`;
            vfFilter = gpu && gpu.pre
                ? `scale_cuda=${pre(fit.w / data.crop.box[2])}:${pre(fit.h / data.crop.box[3])}:format=${gpu.fmt}:interp_algo=lanczos,${down},${cut}${to8},${deint}${fpsFilter}${cen.post}`
                : `${gpu ? `${down},` : ''}${deint}${fpsFilter},${cut}${cen.post}`;
        }
        // Maç: 25/30 karelik progresif yayına ekran kartıyla ara kare eklenir (küçültmeden sonra: daha az piksel)
        const frucFps = TranscodeEngine.frucFor(data, { smooth, ff, gpu });
        if (frucFps) {
            vfFilter += `,${TranscodeEngine.frucFilter(frucFps)}`;
            args.unshift('-init_hw_device', `vulkan=fruc:${TranscodeEngine.FRUC_DEVICE}`, '-filter_hw_device', 'fruc');
            Logger.info('FFMPEG', `⚽ Ara kare ekleniyor: ${Math.round(Number(data.sourceFps))} → ${Math.round(Number(data.sourceFps) * 2)} kare (ekran kartı).`);
        } else if (data.frucAuto) {
            // Maç algılama açık ama şu an maç yok: kareler sadece tekrarlanır. TV'ye giden kare hızı maç
            // başlayınca / bitince değişmez (kutunun kod çözücüsü yayın ortasında hız değişimini sevmiyor).
            const holdFps = TranscodeEngine.frucCapable(data, { smooth, ff, gpu });
            if (holdFps) vfFilter += `,fps=${holdFps}`;
        }
        // HDR → SDR: ölçeklemeden sonra (tablo 4K'da değil hedef boyutta uygulanır), altyazıdan önce
        // (altyazı renkleri bozulmasın). Tablo yazılamazsa renk çevrilmeden devam edilir.
        const hdrVf = !data.videoCopy && data.hdr && TranscodeEngine.hdrFilter(data.hdr);
        if (hdrVf) vfFilter += `,${hdrVf}`;
        if (data.subtitle) {
            // Altyazı dosya yolunu mutlak path'e çevir (FFmpeg göreceli yolları bazen bulamıyor)
            let subFilePath = data.subtitle;
            if (!path.isAbsolute(subFilePath)) {
                subFilePath = path.join(__dirname, '..', subFilePath);
            }
            
            // Dosyanın var olduğunu kontrol et
            if (!fs.existsSync(subFilePath)) {
                Logger.warn('FFMPEG', `⚠️ Altyazı dosyası bulunamadı, altyazısız devam ediliyor: ${subFilePath}`);
            } else {
                // Windows dosya yollarını FFmpeg subtitle filtresine uygun hale getir: C:\path -> C\:/path
                const safeSubPath = subFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
                
                // Altyazı zamanlaması = videonun özgün zamanı. Video ortasından (-ss ile) başlatılınca
                // FFmpeg zamanı 0'dan sayar; altyazı filtresine giderken zaman "başlangıç saniyesi"
                // kadar ileri alınır, filtreden sonra geri alınır. Böylece her altyazı türünde
                // (.srt/.vtt/.ass), hem sürekli akışta hem HLS'te doğru satır görünür.
                // Elle gecikme (subDelay > 0 = altyazı daha geç) aynı kaydırmadan düşülür.
                const delayNum = Number(data.subDelay) || 0;
                const offset = (Number(data.startTime) || 0) - delayNum;
                // Yazı boyutu (SRT/VTT). ASS dosyalarının kendi tasarımı bozulmasın diye onlara dokunulmaz.
                const subFilter = `subtitles='${safeSubPath}'` + (/\.ass$|\.ssa$/i.test(subFilePath) ? '' : TranscodeEngine.subtitleStyle(data.subSize, data.subStyle));
                if (offset !== 0) {
                    const fwd = offset > 0 ? `+${offset}` : `-${Math.abs(offset)}`;
                    const back = offset > 0 ? `-${offset}` : `+${Math.abs(offset)}`;
                    vfFilter += `,setpts=PTS${fwd}/TB,${subFilter},setpts=PTS${back}/TB`;
                    Logger.info('FFMPEG', `Altyazı eklendi (başlangıç ${Number(data.startTime) || 0} sn, gecikme ${delayNum} sn): ${subFilePath}`);
                } else {
                    vfFilter += `,${subFilter}`;
                    Logger.info('FFMPEG', `Altyazı eklendi: ${subFilePath}`);
                }
            }
        }

        // Resim tabanlı gömülü altyazı (Blu-ray PGS, DVD): altyazı karesi görüntünün üstüne bindirilir,
        // sonra ölçeklenir. Bunun için -vf yerine -filter_complex gerekir ve görüntü çıkışı [vout] olur.
        let videoFilterArgs = ['-vf', vfFilter];
        const imgSub = Number(data.imageSubIndex);
        if (data.imageSubIndex !== undefined && data.imageSubIndex !== null && Number.isInteger(imgSub) && imgSub >= 0 && !data.audio) {
            // Deinterlace altyazı bindirilmeden ÖNCE yapılır (yoksa altyazı harfleri bulanıklaşır)
            videoFilterArgs = ['-filter_complex', `[0:v:0]${deint}[dv];[dv][0:s:${imgSub}]overlay=eof_action=pass,${vfFilter.slice(deint.length + 1)}[vout]`];
            const vMap = args.indexOf('0:v:0');
            if (vMap !== -1 && args[vMap - 1] === '-map') args[vMap] = '[vout]';
            Logger.info('FFMPEG', `Gömülü resim altyazı bindiriliyor (parça ${imgSub + 1}).`);
        }
        // Sadece ses (X Spaces, radyo): TV görüntüsüz akışı açamaz; sesten hareketli dalga görüntüsü üretilir.
        // Ses ayrıca olduğu gibi (ses ayarlarıyla) gönderilir.
        if (data.audioOnly && !data.audio) {
            const h = ff ? ff.h : Math.min(Number(height) || 720, 720), w = ff ? ff.w : Math.round(h * 16 / 9 / 2) * 2;
            videoFilterArgs = ['-filter_complex', `[0:a:0]showwaves=s=${w}x${h}:mode=cline:rate=${ff ? (Number(ff.fps) || 30) : 25}:colors=0x1D9BF0,format=yuv420p[vout]`];
            const vMap = args.indexOf('0:v:0');
            if (vMap !== -1 && args[vMap - 1] === '-map') args[vMap] = '[vout]';
            const aMap = args.indexOf('0:a?');
            if (aMap !== -1) args[aMap] = '0:a:0';
            Logger.info('FFMPEG', 'Sadece ses: TV için ses dalgası görüntüsü oluşturuluyor.');
        }

        // TV uyumlu transcoding parametreleri
        const preset = data.preset || this.preset;
        const maxrate = data.maxrate || this.maxrate;
        const bufsize = data.bufsize || this.bufsize;
        
        // Donanım Hızlandırma Seçimi (Varsayılan: CPU)
        let vcodec = 'libx264';
        let hwPreset = preset;
        const encoder = TranscodeEngine.resolveEncoder(data.encoder);
        // NVIDIA: yeni nesil kalite ayarları, canlı yayında da. 5 videoda 720p 4 Mbps ölçümü: eski "fast" ayara göre
        // maçta VMAF 73,8 → 77,1; ilk görüntü daha geç değil (ikisinde de kartın açılışı ~1,7–2,1 sn).
        const nvHq = encoder === 'nvenc' && TranscodeEngine._nvencHq === true;

        if (encoder === 'nvenc') {
            vcodec = 'h264_nvenc';
            hwPreset = nvHq ? 'p5' : 'fast';
        } else if (encoder === 'qsv') {
            vcodec = 'h264_qsv';
            hwPreset = 'veryfast';
        }

        const safeTitle = (data.title || 'SunGate Video').replace(/["\\]/g, '');
        args.push('-metadata', `service_name=${safeTitle}`, '-metadata', `title=${safeTitle}`);

        if (data.videoCopy) {
            // Kopyalama (remux): TV'nin açabildiği H.264 görüntü olduğu gibi aktarılır. İşlemci neredeyse
            // hiç harcanmaz, kalite kaybı olmaz; dakikaya gitme / ses dili seçimi yine çalışır.
            args.push('-c:v', 'copy');
        } else {
            args.push('-c:v', vcodec, '-preset', hwPreset);
            if (nvHq) args.push(...TranscodeEngine.NVENC_HQ);
            // Kalite hedefi crf 19 (x264 varsayılanı 23), canlı yayında da. Bit hızı yine TV'nin tavanını (maxrate)
            // aşamaz. crf 23 tavanı dolduramıyordu: 720p 4 Mbps'de maç 2,9 Mbps'le 72,2 puan; crf 19 ile 4,2 Mbps,
            // 76,2 puan (5 video ortalaması 63,3 → 66,3). İşlemci yükü yalnız ~%5–10 artar.
            if (vcodec === 'libx264') args.push('-crf', '19');
            // -tune zerolatency kullanılmaz, canlı yayında da: B-kareleri ve ileri bakışı kapatıp aynı bit
            // hızında görüntüyü belirgin bozuyordu (5 videoda VMAF ölçümü, 720p 2 Mbps: maçta 59,6 → 66,4, dizide
            // 64,4 → 67,5). Bedeli ilk görüntüde ~0,4 sn gecikme. Kutu B-kareli H.264'ü zaten filmlerde açıyor.
            // Seviye 4.0: Sungate VIP Star HD Plus (Sunplus) kod çözücüsünün rahat açtığı üst sınır
            // (1080p30 / 720p60). Belirtilmezse kodlayıcı daha yüksek seviye ve fazla referans kare
            // seçebiliyor; kutu bu durumda bozuk kare veya siyah ekran gösteriyordu.
            args.push('-profile:v', 'main', '-level:v', '4.0', ...videoFilterArgs);
            // Kaynak kare hızı bilinmiyorsa (canlı yayın) 30'dan hızlısı 30'a indirilir; 24/25 korunur.
            // (-r 30 eskiden 25 karelik yayınları 30'a çevirip takılmaya yol açıyordu.)
            if (!fpsFilter) args.push('-fpsmax', String(smooth ? 60 : this.fps));
            // Kare hızından bağımsız: 2 saniyede bir anahtar kare (TV hızlı açılsın, kanal değişiminde
            // görüntü çabuk gelsin, HLS parçaları düzgün kesilsin)
            args.push('-force_key_frames', 'expr:gte(t,n_forced*2)');
            args.push('-maxrate', maxrate, '-bufsize', bufsize, '-pix_fmt', 'yuv420p');
            if (vcodec !== 'libx264') {
                // Donanım kodlayıcıları hedef bit hızı verilmezse kendi varsayılanını (2 Mbps) kullanır:
                // 1080p'de bulanık, 480p'de gereksiz yüksek. Tavanın %75'i hedeflenir.
                const kbps = parseInt(maxrate, 10) || 2000;
                // (NVIDIA yeni ayarında hedef kalite belirler: -b:v 0)
                args.push('-b:v', nvHq ? '0' : `${Math.round(kbps * 0.75)}k`);
                // NVIDIA: B-kare piramidi eski kutu kod çözücülerinde takılmaya yol açabiliyor
                if (vcodec === 'h264_nvenc') args.push('-b_ref_mode', 'disabled');
            }
        }

        args.push(
            '-c:a', 'aac',
            '-b:a', this.audioBitrate,
            // 48 kHz: uydu alıcılarının ses donanımı DVB standardı olan 48 kHz'te çalışır; 44.1 kHz
            // kutuda yeniden örneklenir ve uzun yayınlarda ses-görüntü kayması yapabilir.
            '-ar', '48000',
            '-ac', '2',
            // Ses dengeleme (ayarlardan): kanallar arası kısık/yüksek ses farkını azaltır.
            // dynaudnorm canlı yayında gecikme yaratmaz; loudnorm'a göre çok daha hafiftir.
            '-af', TranscodeEngine.audioFilter({
                normalize: data.normalizeAudio ?? ConfigManager.get('normalizeAudio'),
                dialogBoost: data.dialogBoost,
                channels: data.audioChannels,
                delay: data.audioDelay
            })
        );

        // ── Çıktı Formatı ──
        if (hlsOutputDir && typeof hlsOutputDir === 'object') {
            // VOD parça modu (film): TV'ye baştan tam liste verilir; FFmpeg istenen parçadan başlar.
            // Zaman damgası filmin gerçek saniyesine kaydırılır: sarınca TV'nin gördüğü zaman sürekli
            // kalır, "başa dönme"/donma olmaz. Parça sınırları listedeki sürelerle birebir aynıdır.
            const s = hlsOutputDir;
            // Kaynağı gerçek zamanın birkaç katı hızında oku: tüm film bir anda kodlanıp işlemciyi ve
            // diski boşa yormasın (TV sararsa zaten o noktadan yeniden başlanır). İlk 30 sn hızlı.
            if (s.readRate && TranscodeEngine.supportsReadRate()) {
                // Film sitesine doğrudan (aracısız) giden HLS: site "çok fazla istek" (429) deyince FFmpeg beklemeden
                // deneyip parçayı atlıyor. Başlangıç hızlı okuması ve okuma hızı düşürülür: siteye daha seyrek istek gider.
                const directHls = (data.isHls || data.audioIsHls) && [data.video, data.audio].some(u => isHttp(u) && !HlsRelay.isRelayUrl(u));
                const rate = directHls ? Math.min(Number(s.readRate), 2) : s.readRate;
                for (let i = args.length - 1; i >= 0; i--) {
                    if (args[i] === '-i') args.splice(i, 0, '-readrate', String(rate), '-readrate_initial_burst', directHls ? '10' : '30');
                }
            }
            args.push('-max_muxing_queue_size', '2048', '-output_ts_offset', String(s.offset || 0),
                '-f', 'segment', '-segment_format', 'mpegts');
            if (s.times && s.times.length) args.push('-segment_times', s.times.map(t => t.toFixed(3)).join(','));
            else args.push('-segment_time', String(s.segmentTime || 6));
            args.push('-segment_start_number', String(s.startNumber || 0),
                '-segment_list', s.list.replace(/\\/g, '/'), '-segment_list_type', 'csv',
                s.pattern.replace(/\\/g, '/'));
        } else if (hlsOutputDir) {
            // HLS Modu: TV kumandası çalışır (pause/seek/stop)
            const segPattern = path.join(hlsOutputDir, 'seg_%04d.ts').replace(/\\/g, '/');
            const playlistPath = path.join(hlsOutputDir, 'playlist.m3u8').replace(/\\/g, '/');
            if (data.isLive) {
                // CANLI yayın: kayan pencere (son ~6 parça). "event" listesi canlı yayında
                // TV oynatıcısının liste her yenilendiğinde BAŞA SARMASINA yol açıyordu.
                args.push(
                    '-f', 'hls',
                    '-hls_time', '4',
                    '-hls_list_size', '6',
                    '-hls_delete_threshold', '4',
                    '-hls_flags', 'delete_segments+temp_file+independent_segments+omit_endlist',
                    '-hls_segment_filename', segPattern,
                    playlistPath
                );
            } else {
                // Kayıtlı video (dosya, film): tüm parçalar listede kalır → kumandadan sarılabilir
                args.push(
                    '-f', 'hls',
                    '-hls_time', '6',
                    '-hls_list_size', '0',
                    '-hls_playlist_type', 'event',
                    '-hls_flags', 'temp_file+independent_segments',
                    '-hls_segment_filename', segPattern,
                    playlistPath
                );
            }
        } else {
            // Pipe Modu (mevcut): Düşük gecikme, TV kumandası çalışmaz
            args.push(
                '-c:s', 'dvdsub',
                '-f', 'mpegts',
                '-muxdelay', '0.1',
                'pipe:1'
            );
        }

        return args;
    }

    /**
     * FFMPEG işlemini başlatır ve HTTP response'a pipe eder (PIPE MODU).
     * TV bağlantıyı kestiğinde FFMPEG otomatik olarak sonlandırılır.
     */
    handleRequest(data, req, res) {
        Logger.info('FFMPEG', data.videoCopy
            ? 'Yayın TV\'ye aktarılıyor (görüntü kopyalanıyor, sadece ses çevriliyor)...'
            : data.smoothLive && data.isLive
                ? `Video TV için işleniyor (${data.height || this.height}p / ⚽ akıcı: 50-60 kare, geçmeli yayın alan alan / ${data.maxrate || this.maxrate})...`
                : `Video TV için işleniyor (${data.height || this.height}p / en fazla ${this.fps} kare / ${data.maxrate || this.maxrate})...`);

        // ── DLNA SEEK DESTEĞİ (FAKE FILE SIZE) ──
        let finalStartTime = Number(data.startTime) || 0;
        let currentData = { ...data, startTime: finalStartTime };
        
        // Altyazı: başlangıç dakikasına göre kaydırma _buildArgs içinde filtreyle yapılır; dosya
        // olduğu gibi kullanılır. (Eskiden her TV bağlantısında altyazı .vtt uzantılı bir kopyaya
        // yazılıyordu: gereksiz disk işi, .srt/.ass dosyaları da yanlış uzantıyla kopyalanıyordu.)
        const rangeSubPath = null;

        // TV HTTP Range (Sarma) isteği atsa bile 200 OK ile Canlı Yayın (Live Stream) gibi dönüyoruz.
        // Çünkü Pipe (FFMPEG) modunda anlık byte atlaması yapılamaz (yeni TS başlığı gerektiği için TV crash olur).
        res.status(200);
        // İsteğe bağlı olarak sonsuz stream olduğunu belirtmek için Content-Length göndermiyoruz.

        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('transferMode.dlna.org', 'Streaming');
        res.setHeader('contentFeatures.dlna.org', 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000');
        res.flushHeaders();

        // ── DLNA TV ZAMAN AŞIMI (TIMEOUT) HACK ──
        const nullPacket = Buffer.alloc(188, 0xFF);
        nullPacket[0] = 0x47;
        nullPacket[1] = 0x1F;
        nullPacket[2] = 0xFF;
        nullPacket[3] = 0x10;

        // ── KENDİNİ ONARAN AKIŞ ──
        // Canlı yayında kaynak kısa süre koparsa veya FFmpeg donarsa TV bağlantısını KAPATMA:
        // FFmpeg'i yeniden başlat, yeni çıktıyı aynı bağlantıya eklemeye devam et.
        const isLive = !!data.isLive;
        const MAX_RESTARTS = isLive ? 30 : 0;
        const STALL_MS = 25000;            // bu kadar süre veri gelmezse "dondu" say
        const HEALTHY_RESET_MS = 120000;   // 2 dk sorunsuz akış → yeniden deneme sayacı sıfırlanır

        // ── MAÇ ALGILAMA ──
        // Ara kare eklenebilen canlı yayında ayar açıksa ve yayın için ayrıca karar verilmemişse: ilk karar kanal
        // hafızasından / adından gelir, sonra TV'ye giden yayının sesinden düzenli örnek alınır (src/MatchDetect.js).
        // Karar değişince FFmpeg aynı TV bağlantısında yeniden başlatılır (kısa takılma).
        let sampler = null;
        if (isLive && currentData.fruc === undefined && ConfigManager.get('liveFruc') !== false && MatchDetect.available()
            && TranscodeEngine.frucCapable(currentData, TranscodeEngine.frucOpts(currentData, this.height))) {
            const key = MatchDetect.channelKey(currentData);
            const init = MatchDetect.initialVerdict(currentData);
            const decider = new MatchDetect.MatchDecider({ initial: init.match });
            currentData = { ...currentData, fruc: init.match, frucAuto: true };
            Logger.info('FFMPEG', `⚽ Maç algılama açık — ilk karar: ${init.match ? 'maç (ara kare açık)' : 'maç değil'} (${init.why}).`);
            sampler = new MatchDetect.StreamSampler({
                onResult: (p) => {
                    if (closed || holding || !currentData.frucAuto) return;
                    MatchDetect.memory().note(key, p);
                    Logger.debug('FFMPEG', `Maç olasılığı: ${p.toFixed(2)}`);
                    const change = decider.push(p);
                    if (change === null) return;
                    currentData = { ...currentData, fruc: change, startTime: 0 };
                    ffmpegArgs = this._buildArgs(currentData);
                    Logger.info('FFMPEG', change ? '⚽ Maç algılandı (seyirci ve spiker sesi): ara kare açılıyor.' : '📺 Yayın artık maç değil: ara kare kapatılıyor.');
                    if (current) { swapping = true; killTree(current); }
                }
            });
        }

        let ffmpegArgs = this._buildArgs(currentData);
        let current = null;          // çalışan FFmpeg
        let currentHasOutput = false; // çalışan FFmpeg veri üretmeye başladı mı?
        let closed = false;
        let restarts = 0;
        let lastDataAt = Date.now();
        let startedAt = Date.now();
        let restartTimer = null;
        let waitingDrain = false;    // TV okumayı yavaşlattı (duraklatıldı/arabellek dolu): bu donma sayılmaz
        let swapping = false;        // canlı yayın takibi: kaynak değişiyor (yeniden deneme sayılmaz)
        let holding = false;         // canlı yayın takibi: yayın bitti, yenisi aranırken bekleme ekranı gösteriliyor
        let holdSince = 0;
        const HOLD_MAX_MS = 35 * 60000; // takip en fazla 30 dk arar; bekleme ekranı bundan uzun açık kalmaz
        let procBytes = 0;           // çalışan FFmpeg'in yazdığı bayt (TS paket hizası için)

        // Boş TS paketleri SADECE hiçbir FFmpeg çıktı yazmıyorken gönderilir
        // (ilk açılışta veya iki FFmpeg arasında). Akışın ortasına eklenirse 188 baytlık
        // paket hizası bozulur ve TV görüntüyü kaybeder.
        const keepAlive = setInterval(() => {
            // TV okumuyorsa (arabelleği dolu) üst üste yazılıp bellek şişmesin
            if (!closed && !currentHasOutput && !res.writableNeedDrain) res.write(nullPacket);
        }, 1000);

        const cleanupSubtitle = () => {
            if (rangeSubPath && fs.existsSync(rangeSubPath)) {
                try { fs.unlinkSync(rangeSubPath); } catch (e) { }
                TranscodeEngine._tempFiles.delete(rangeSubPath);
            }
        };

        const finish = () => {
            if (closed) return;
            closed = true;
            clearInterval(keepAlive);
            clearInterval(watchdog);
            clearTimeout(restartTimer);
            if (sampler) sampler.stop();
            if (current) killTree(current);
            cleanupSubtitle();
            if (TranscodeEngine._liveSession === session) TranscodeEngine._liveSession = null;
            try { res.end(); } catch (e) { }
        };

        // Canlı yayın takibi: TV bu bağlantıyı okurken kaynak değiştirilebilir (TV'ye yeni komut gitmez,
        // bilgi çubuğu açılmaz). Sadece aynı sabit kare boyutunda kodlanan yayınlar arasında (swapLive bakar).
        const session = isLive ? {
            frame: () => currentData.fixedFrame || null,
            swap: (nd) => {
                if (closed) return false;
                holding = false;
                currentData = { ...nd, startTime: 0 };
                ffmpegArgs = this._buildArgs(currentData);
                restarts = 0;
                Logger.info('FFMPEG', '🔀 Canlı yayın aynı TV bağlantısında değiştiriliyor…');
                if (current) { swapping = true; killTree(current); } else { clearTimeout(restartTimer); start(); }
                return true;
            },
            release: () => {
                if (closed || !holding) return false;
                Logger.info('FFMPEG', '⏹️ Canlı yayın takibi bitti; bekleme ekranı kapatıldı.');
                finish();
                return true;
            }
        } : null;

        // Yayın bitti: takip yenisini arıyorsa bağlantı kapatılmaz, bekleme ekranına geçilir
        const enterHold = () => {
            if (closed || !session || !currentData.fixedFrame || currentData.slate || typeof TranscodeEngine.liveHold !== 'function') return false;
            let info = null;
            try { info = TranscodeEngine.liveHold(); } catch (e) { info = null; }
            if (!info) return false;
            holding = true;
            holdSince = Date.now();
            restarts = 0;
            currentData = TranscodeEngine.slateData(currentData, info);
            ffmpegArgs = this._buildArgs(currentData);
            Logger.info('FFMPEG', '⏳ Sıradaki yayın aranırken TV\'de bekleme ekranı gösteriliyor (bağlantı açık).');
            clearTimeout(restartTimer);
            start();
            return true;
        };
        if (session) TranscodeEngine._liveSession = session;

        const start = () => {
            if (closed) return;
            const proc = spawn(TranscodeEngine.binFor(ffmpegArgs), ffmpegArgs, { windowsHide: true });
            let produced = false;
            current = proc;
            currentHasOutput = false;
            procBytes = 0;
            startedAt = Date.now();
            lastDataAt = Date.now();
            TranscodeEngine._activeProcesses.add(proc);
            traceFfmpeg('Yayın', proc, ffmpegArgs);

            // ffmpeg bulunamazsa / başlatılamazsa sunucu çökmesin, TV bağlantısı kapatılsın
            proc.on('error', (err) => {
                TranscodeEngine._activeProcesses.delete(proc);
                Logger.error('FFMPEG', TranscodeEngine._describeSpawnError(err));
                finish();
            });

            proc.stdout.on('data', (chunk) => {
                if (closed) return;
                currentHasOutput = true;
                produced = true;
                procBytes += chunk.length;
                lastDataAt = Date.now();
                if (sampler) sampler.feed(chunk);
                if (restarts && Date.now() - startedAt > HEALTHY_RESET_MS) restarts = 0;
                // TV yavaş okuyorsa FFmpeg'i beklet (bellek şişmesin)
                if (!res.write(chunk)) {
                    proc.stdout.pause();
                    waitingDrain = true;
                    res.once('drain', () => { waitingDrain = false; lastDataAt = Date.now(); proc.stdout.resume(); });
                }
            });

            proc.stderr.on('data', TranscodeEngine._watchStderr(restarts ? `Yayın (yeniden bağlantı ${restarts})` : 'Yayın'));
            let denied = false; // site adresi reddetti (süresi dolmuş): yeniden bağlanmadan önce yenisi alınır
            let gone = false;   // canlı: adres yok olmuş olabilir (yayıncı yeniden bağlanınca X yeni adres verebiliyor)
            let gpuFailed = false; // ekran kartı bu yayında çözemedi: sonraki bağlantıda işlemciyle çözülür
            proc.stderr.on('data', (c) => {
                const s = String(c);
                if (DENIED_RE.test(s)) denied = true;
                if (isLive && /(?:HTTP error|Server returned) 404\b/i.test(s)) gone = true;
                if (TranscodeEngine.GPU_FAIL_RE.test(s)) gpuFailed = true;
            });

            proc.on('close', (code) => {
                TranscodeEngine._activeProcesses.delete(proc);
                if (current === proc) { current = null; currentHasOutput = false; }
                if (closed) return;
                // Durdurulan FFmpeg yarım bir TS paketi bırakmış olabilir: 188 bayta tamamlanır ki sonraki
                // çıktının paket hizası bozulmasın (TV ilk 0x47 baytında yeniden yakalar)
                const rem = procBytes % 188;
                if (rem) { try { res.write(Buffer.alloc(188 - rem, 0xFF)); } catch (e) { /* bağlantı kapanıyor */ } }
                procBytes = 0;
                if (swapping) { swapping = false; clearTimeout(restartTimer); start(); return; }
                // Ara kare ekleyen FFmpeg hiç görüntü veremeden kapandıysa: ara karesiz yeniden başlanır
                if (!produced && code !== 0 && TranscodeEngine.binFor(ffmpegArgs) !== 'ffmpeg') {
                    TranscodeEngine.noteFrucFailure();
                    ffmpegArgs = this._buildArgs(currentData);
                }
                if (gpuFailed && !currentData.noGpuDecode && ffmpegArgs.includes('-hwaccel')) {
                    Logger.warn('FFMPEG', '🎮 Ekran kartı bu yayını çözemedi; işlemciyle devam ediliyor.');
                    currentData = { ...currentData, noGpuDecode: true };
                    ffmpegArgs = this._buildArgs(currentData);
                    if (!produced && !isLive) { start(); return; }
                }
                // Bekleme ekranı kendiliğinden kapandı (beklenmez): bağlantı biter
                if (holding) { Logger.warn('FFMPEG', `Bekleme ekranı kapandı (${TranscodeEngine._describeExit(code)}).`); finish(); return; }

                if (restarts < MAX_RESTARTS) {
                    // Önce takip haber alır (yenisini aramaya başlar), sonra bağlantı ya bekleme ekranına geçer ya da biter
                    const endLive = () => {
                        TranscodeEngine._emitLive('liveEnded', currentData, 'ended');
                        if (enterHold()) return;
                        Logger.info('FFMPEG', '🏁 Canlı yayın sona erdi; TV\'ye gönderim bitirildi.');
                        finish();
                    };
                    const retry = () => {
                        restarts++;
                        const delay = Math.min(1000 * restarts, 5000);
                        Logger.warn('FFMPEG', `Kaynak koptu (${TranscodeEngine._describeExit(code)}). TV bağlantısı açık tutuluyor, ${delay / 1000} sn sonra yeniden bağlanılıyor (deneme ${restarts}/${MAX_RESTARTS}).`);
                        // Hatayla kopan yayın da bu arada bitmiş olabilir: liste kayda dönüşmüşse yeniden bağlanmak yayını
                        // en baştan oynatırdı. Kopunca değil tam bağlanmadan önce sorulur: liste beklerken de dönüşebiliyor.
                        const asked = currentData;
                        restartTimer = setTimeout(async () => {
                            const ended = await Promise.race([TranscodeEngine.liveSourceEnded(asked), new Promise((r) => setTimeout(r, 4000, false))]);
                            if (closed || current || currentData.video !== asked.video) return; // bu arada TV kapattı ya da takip yeni yayına geçti
                            if (ended) return endLive();
                            if ((denied ? restarts % 5 === 1 : gone && restarts % 5 === 3) && typeof currentData.refresh === 'function') {
                                const old = currentData.video;
                                const next = await currentData.refresh().catch(() => null);
                                if (closed || current || currentData.video !== asked.video) return;
                                if (next && next.ended) return endLive();
                                if (next && next.video && currentData.video === old) {
                                    currentData = { ...currentData, ...next };
                                    ffmpegArgs = this._buildArgs(currentData);
                                    Logger.info('FFMPEG', '🔑 Yayın adresi yenilendi.');
                                }
                            }
                            start();
                        }, delay);
                        TranscodeEngine._emitLive('liveRetry', currentData, restarts);
                    };
                    // Temiz kapanış: yayın bitmiş olabilir. X'te yayın bitince liste baştan sona kayda dönüşüyor;
                    // yeniden bağlanmak biten yayını EN BAŞTAN oynatıyordu (30 kez). Bittiyse gönderim biter.
                    if (code === 0) {
                        TranscodeEngine.liveSourceEnded(currentData).then((ended) => {
                            if (closed) return;
                            if (!ended) return retry();
                            endLive();
                        });
                        return;
                    }
                    retry();
                    return;
                }
                if (code !== 0 && code !== 255 && code !== null) {
                    Logger.error('FFMPEG', `İşlem beklenmedik şekilde kapandı (${TranscodeEngine._describeExit(code)})${isLive ? ` — ${MAX_RESTARTS} yeniden deneme de başarısız oldu` : ''}.`);
                }
                if (isLive) {
                    TranscodeEngine._emitLive('liveEnded', currentData, 'failed');
                    if (enterHold()) return;
                }
                finish();
            });
        };

        // Donma bekçisi: canlı yayında FFmpeg çalıştığı halde uzun süre veri üretmiyorsa yeniden başlat
        const watchdog = setInterval(() => {
            // TV duraklatıldığında/arabelleği dolduğunda FFmpeg bilerek bekletilir: yeniden başlatılmaz
            if (holding && !closed && Date.now() - holdSince > HOLD_MAX_MS) {
                Logger.warn('FFMPEG', 'Bekleme ekranı çok uzun açık kaldı; bağlantı kapatılıyor.');
                finish();
                return;
            }
            if (closed || !isLive || !current || waitingDrain) return;
            if (Date.now() - lastDataAt > STALL_MS && Date.now() - startedAt > STALL_MS) {
                Logger.warn('FFMPEG', `Yayın ${Math.round(STALL_MS / 1000)} sn'dir veri üretmiyor (dondu). FFmpeg yeniden başlatılıyor…`);
                killTree(current); // 'close' olayı yeniden başlatmayı yapar
                lastDataAt = Date.now();
            }
        }, 5000);

        res.on('close', () => {
            if (closed) return;
            Logger.warn('FFMPEG', 'TV yayını kesti veya izleme kapatıldı. Transcoder durduruluyor.');
            finish();
        });

        start();
    }

    // ═══════════════════════════════════════════════════════════════
    // HLS MODU — TV kumandası çalışır (pause/seek/stop)
    // ═══════════════════════════════════════════════════════════════

    /**
     * HLS yayınını başlatır. FFMPEG videoyu segmentlere keser.
     * @param {object} data - Proxy store verisi
     * @returns {Promise<string>} HLS dizin yolu (ilk segment hazır olduğunda resolve olur)
     */
    startHls(data) {
        // Varolan HLS oturumunu temizle
        this.stopHls();

        // HLS dizinini oluştur / temizle
        if (fs.existsSync(this._hlsDir)) {
            const oldFiles = fs.readdirSync(this._hlsDir);
            for (const f of oldFiles) {
                try { fs.unlinkSync(path.join(this._hlsDir, f)); } catch(e) {}
            }
        } else {
            fs.mkdirSync(this._hlsDir, { recursive: true });
        }

        Logger.info('FFMPEG', `🎬 HLS yayını başlatılıyor (${data.height || this.height}p / ${this.fps}fps)...`);

        const ffmpegArgs = this._buildArgs(data, this._hlsDir);
        // Bu oturumun sürecini yerel değişkende tut: eski sürecin geç gelen 'close'
        // olayı yeni süreci (this._hlsProcess) silmesin.
        const proc = spawn(TranscodeEngine.binFor(ffmpegArgs), ffmpegArgs, { windowsHide: true });
        this._hlsProcess = proc;
        TranscodeEngine._activeProcesses.add(proc);
        traceFfmpeg('HLS', proc, ffmpegArgs);

        let spawnError = null;
        proc.on('error', (err) => {
            spawnError = err;
            TranscodeEngine._activeProcesses.delete(proc);
            if (this._hlsProcess === proc) this._hlsProcess = null;
            Logger.error('FFMPEG', TranscodeEngine._describeSpawnError(err));
        });

        // Hata loglama
        proc.stderr.on('data', TranscodeEngine._watchStderr('HLS'));

        proc.on('close', (code) => {
            TranscodeEngine._activeProcesses.delete(proc);
            if (code !== 0 && code !== 255 && code !== null) {
                Logger.error('FFMPEG', `HLS işlemi kapandı (${TranscodeEngine._describeExit(code)}).`);
            } else {
                Logger.info('FFMPEG', 'HLS yayını sonlandı.');
            }
            // Sadece hâlâ aktif oturum bu süreçse sıfırla
            if (this._hlsProcess === proc) this._hlsProcess = null;
        });

        // İlk segment hazır olana kadar bekle
        return new Promise((resolve, reject) => {
            const playlistPath = path.join(this._hlsDir, 'playlist.m3u8');

            const timeout = setTimeout(() => {
                clearInterval(checkInterval);
                Logger.error('FFMPEG', 'HLS: İlk segment 30sn içinde oluşturulamadı!');
                if (this._hlsProcess === proc) this.stopHls();
                reject(new Error('HLS zaman aşımı: İlk segment oluşturulamadı.'));
            }, 30000);

            proc.on('error', (err) => {
                clearInterval(checkInterval);
                clearTimeout(timeout);
                reject(new Error(TranscodeEngine._describeSpawnError(err)));
            });
            if (spawnError) {
                clearTimeout(timeout);
                return reject(new Error(TranscodeEngine._describeSpawnError(spawnError)));
            }

            const playlistReady = () => {
                try { return fs.readFileSync(playlistPath, 'utf-8').includes('.ts'); }
                catch (e) { return false; } // henüz yok veya yazılıyor
            };

            const checkInterval = setInterval(() => {
                if (!playlistReady()) return;
                clearInterval(checkInterval);
                clearTimeout(timeout);
                Logger.success('FFMPEG', '✅ HLS yayını hazır! İlk segment oluşturuldu.');
                resolve(this._hlsDir);
            }, 50);

            proc.on('close', (code) => {
                clearInterval(checkInterval);
                clearTimeout(timeout);
                // Çok kısa videolarda FFmpeg ilk kontrolden önce işini bitirip kapanabilir: liste
                // hazırsa başarı say. Değilse mutlaka reddet; eskiden 0/255 koduyla kapanınca
                // söz (promise) hiç sonuçlanmıyor, "Gönder" isteği sonsuza kadar asılı kalıyordu.
                // (Zaten sonuçlanmış bir sözde bu çağrılar etkisizdir.)
                if (code === 0 && playlistReady()) return resolve(this._hlsDir);
                reject(new Error(code === 0 || code === 255 || code === null
                    ? 'HLS yayını ilk parça hazırlanamadan durdu.'
                    : `HLS FFMPEG beklenmedik çıkış: ${TranscodeEngine._describeExit(code)}`));
            });
        });
    }

    /**
     * Çalışan HLS yayınını durdurur ve segment dosyalarını temizler.
     */
    stopHls() {
        if (this._hlsProcess) {
            Logger.info('FFMPEG', '⏹ HLS yayını durduruluyor...');
            killTree(this._hlsProcess);
            this._hlsProcess = null;
        }
        if (fs.existsSync(this._hlsDir)) {
            try {
                const files = fs.readdirSync(this._hlsDir);
                for (const f of files) {
                    try { fs.unlinkSync(path.join(this._hlsDir, f)); } catch(e) {}
                }
                if (files.length > 0) Logger.info('FFMPEG', `🧹 ${files.length} HLS segment dosyası temizlendi.`);
            } catch(e) {}
        }
    }

    /** HLS yayınının çalışıp çalışmadığını kontrol eder. */
    isHlsRunning() {
        return this._hlsProcess !== null;
    }

    /** HLS dizin yolunu döndürür. */
    getHlsDir() {
        return this._hlsDir;
    }
}

// Kayıt modülü de süreçleri alt süreçleriyle birlikte kapatabilsin
TranscodeEngine.killTree = killTree;

module.exports = TranscodeEngine;
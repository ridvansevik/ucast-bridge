/**
 * CastPipeline — gönderme hattı: CastService.normalize'ın hazırladığı isteği TV'de oynayan videoya çevirir.
 *
 * Adımlar (deliver):
 *   1. Hedef TV, girdi kontrolü (link yok / dosya yok)
 *   2. Altyazı: indir / oku / videonun içinden çıkar, FFmpeg'e uygun hale getir   prepareSubtitles
 *   3. Kaynak türü: yt-dlp sitesi mi, taranacak web sayfası mı, doğrudan video mu  classify
 *   4. Uzun sürerse TV'ye bekleme ekranı                                            loadingScreen
 *   5. Kaynağı TV'nin açabileceği adrese çevir (src/services/sources/)             source.resolve(job)
 *   6. TV'ye gönder (uzun adres /down/ ile kısaltılır)                              sendToTv
 *   7. Oynatma durumunu başlat (kaldığın yer, dakikaya git, kayıt, altyazı hizalama) startPlayback
 *
 * Eskiden bu ~600 satırlık hat server.js'de tek bir /api/cast işleyicisiydi. Bağımlılıkların hepsi
 * dışarıdan verilir; testte sahteleri takılır (ağ, FFmpeg, TV yok).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { castError } = require('./sources/SourceResolver');

// Film bu sürede hazır olursa bekleme ekranı hiç gönderilmez
const LOADING_AFTER_MS = 1500;
const BROADCAST = '255.255.255.255';
const isUrl = (u) => /^[a-z][a-z0-9+.-]*:\/\//i.test(u);
const hasValue = (v) => !(v === undefined || v === null || v === '');

class CastPipeline {
    /**
     * @param {{
     *   tv: object, playback: object, vod: object, sources: { media: object, page: object, direct: object },
     *   mediaExtractor: object, videoSniffer: object, config: object, logger: object, port: number|string,
     *   qualityParams: Function, localFileUrl: Function,
     *   MediaHeaders: object, MediaInfo: object, SubtitlePrep: object, SubSync: object,
     *   workDir: string,          geçici altyazı dosyalarının klasörü
     *   loadingVideo?: string,    TV'ye gösterilen bekleme videosu
     *   downCache: Map<string,string>,  uzun adresler (/down/:token)
     *   youtubeSubs?: object,     YouTube altyazısı (YouTubeSubtitleService)
     *   afterPlay?: () => void,   video açıldı (slayt gösterisini durdur…)
     *   fetch?: Function, sleep?: (ms: number) => Promise<void>, now?: () => number
     * }} env
     */
    constructor(env) {
        this.env = {
            fetch: (...a) => fetch(...a),
            sleep: (ms) => new Promise(r => setTimeout(r, ms)),
            now: () => Date.now(),
            afterPlay: () => {},
            loadingVideo: null,
            loadingAfterMs: LOADING_AFTER_MS,
            ...env
        };
    }

    /** @param {object} request CastService.normalize çıktısı @returns {Promise<object>} /api/cast cevabı */
    async deliver(request) {
        const { tv, logger: Logger, config: ConfigManager, qualityParams } = this.env;
        let { videoUrl, subSize, subDelay, startTime, title, tvIp, useFfmpeg } = request;
        const { subtitleUrl, subtitleTrack, subStyle, dialogBoost, audioDelay, audioIndex, encoder, duration, quality, preset, referer, mode, streamType,
            audioLang, audioUrl, subRate, crop, fromBrowser, browserHeaders, resumedFrom, castRequest, seamless } = request;
        let { subtitleData } = request;
        this.applyBrowserHeaders(browserHeaders);

        // Hedef TV: verilen adres kaydedilir; yoksa son kullanılan / ayarlardaki; o da yoksa ağda aranır
        tvIp = await tv.chooseTarget(tvIp);
        this.validate(videoUrl);
        this.cleanupTempSubtitles();

        const isLocalFile = !isUrl(videoUrl);
        // YouTube: altyazı seçilmediyse ayarlardaki dilde YouTube'un kendi altyazısı (ayar açıksa)
        const ytSub = !isLocalFile && !subtitleUrl && !hasValue(subtitleTrack) && !subtitleData ? await this.youtubeSubtitle(videoUrl) : null;
        if (ytSub) subtitleData = ytSub.srt;
        const subs = await this.prepareSubtitles({ videoUrl, isLocalFile, subtitleUrl, subtitleTrack, subtitleData, referer, subRate });
        // Altyazı görüntüye yazılacaksa FFmpeg şart (TV'ye doğrudan verilen videoya altyazı eklenemez)
        if ((subs.path || subs.imageSubIndex !== undefined) && !useFfmpeg) useFfmpeg = true;
        // Altyazı boyutu (TV uzaktan izlendiği için varsayılan biraz büyük)
        if (!['small', 'normal', 'large', 'xlarge'].includes(subSize)) subSize = ConfigManager.get('subtitleSize') || 'large';
        subDelay = Math.max(-600, Math.min(600, Number(subDelay) || 0));

        // Çözünürlüğe göre bitrate ayarları
        const { targetHeight, maxrate, bufsize } = qualityParams(quality);
        Logger.info('SERVER', `🎬 Video bağlantısı alındı: ${videoUrl}`);
        Logger.trace?.('debug', 'SERVER', `Gönderim ayarları: ${JSON.stringify({ mode, quality, encoder, useFfmpeg, preset, startTime, streamType, crop, altyazi: !!(subtitleUrl || subtitleData), baslik: title })}`);
        const localIp = tv.localIpFor(tvIp);
        videoUrl = this.tvReachableUrl(videoUrl, localIp);

        let { isMediaSite, shouldSniff } = await this.classify(videoUrl, streamType);
        // Kesintisiz geçişte (canlı yayın takibi) TV'ye bekleme ekranı gönderilmez: TV açık yayında kalır
        const loading = seamless ? null : await this.loadingScreen({ videoUrl, mode, useFfmpeg, startTime, shouldSniff, tvIp, localIp });
        // Web sayfası: bota göndermeden önce yt-dlp'ye sor (tanırsa birkaç saniyede çözer)
        const preStreams = shouldSniff ? await this.preResolve(videoUrl, { referer, targetHeight }) : null;
        if (preStreams) { isMediaSite = true; shouldSniff = false; }

        // ── Kaynağı TV'nin açabileceği adrese çevir (src/services/sources/) ──
        const job = {
            videoUrl, title, duration, startTime, referer, streamType, audioUrl, audioLang, audioIndex, useFfmpeg, mode, encoder, preset,
            targetHeight, maxrate, bufsize, localSubtitlePath: subs.path, imageSubIndex: subs.imageSubIndex, subSize, subStyle, subDelay,
            dialogBoost, audioDelay, cropMode: crop || ConfigManager.get('blackBars') || 'auto', cropped: false, fromBrowser, localIp, preStreams, isLocalFile, seamless: !!seamless, swapped: false,
            // Kayıt için: canlı yayının asıl adresi (TV'ye giden yerel adres değil). Sadece canlıysa dolar.
            seekable: false, vodStarted: null, recordSource: null, recordReferer: referer, syncSource: null, localPlan: null, localInfo: null
        };
        let loadingSentAt = 0;
        try { await this.pickSource(isMediaSite, shouldSniff).resolve(job); } finally { if (loading) loadingSentAt = await loading.end(); }
        ({ videoUrl, title, startTime } = job);

        Logger.info('SERVER', `📺 Hedef TV IP: ${tvIp || 'Otomatik Yayın (Broadcast)'}`);
        if (job.swapped) {
            // TV zaten bu bilgisayarın canlı yayın bağlantısını okuyor: kaynak o bağlantıda değişti, komut gerekmez
            Logger.success('SERVER', "✅ Yayın TV'ye yeni komut gönderilmeden değiştirildi (aynı bağlantı).");
        } else {
            await this.sendToTv({ tvIp, videoUrl, title, localIp, loadingSentAt, vodStarted: job.vodStarted });
        }

        const warnings = [...subs.warnings];
        if (!tvIp || tvIp === BROADCAST) {
            warnings.push('TV adresi bilinmediği için komut ağdaki tüm cihazlara gönderildi. Ayarlar\'dan TV IP adresini kaydedin.');
        }
        if (crop === 'fill' && !job.cropped) warnings.push('Ekranı doldur: bu videoda kesilecek şerit bulunamadı ya da ölçülemedi, görüntü olduğu gibi gönderildi.');
        this.env.afterPlay(); // video açıldıysa slayt gösterisi TV'yi ele geçirmeye devam etmesin
        this.startPlayback({ job, tvIp, resumedFrom, castRequest, localSubtitlePath: subs.path, subRate });

        return {
            success: true,
            message: 'Video TV\'ye gönderildi ve oynatılıyor!',
            videoUrl,
            device: tvIp === BROADCAST ? 'Ağdaki Tüm TV\'ler (Broadcast)' : tvIp,
            playback: this.env.playback.view(),
            warnings,
            youtubeSubtitle: ytSub ? { lang: ytSub.lang, kind: ytSub.kind, label: ytSub.label } : undefined,
            // UDP tek yönlüdür: TV'nin komutu aldığını doğrulayamayız
            note: 'Komut TV\'ye iletildi. 15 saniye içinde TV\'de görüntü gelmezse Günlük\'e bakın.'
        };
    }

    /** Tarayıcı eklentisi: sunucu o alan adlarına giderken tarayıcının başlıklarını (çerez/Referer) kullanır */
    applyBrowserHeaders(headers) {
        if (!headers) return;
        const n = this.env.MediaHeaders.set(headers);
        if (n) this.env.logger.info('SERVER', `🍪 Tarayıcıdan ${n} alan adı için başlık alındı (çerez/Referer).`);
    }

    /** @throws {AppError} MISSING_INPUT, FILE_NOT_FOUND */
    validate(videoUrl) {
        if (!videoUrl) {
            throw castError(400, 'Video linki girilmedi.', { code: 'MISSING_INPUT', hint: 'Bir video linki (http/https) veya yerel dosya seçin.' });
        }
        // Link değilse (C:\\...\\film.mkv gibi) dosya gerçekten var olmalı
        if (!isUrl(videoUrl) && !fs.existsSync(videoUrl)) {
            throw castError(404, 'Seçilen dosya bulunamadı.', { code: 'FILE_NOT_FOUND', hint: 'Dosya taşınmış veya silinmiş olabilir. Dosyayı yeniden seçin.', detail: videoUrl });
        }
    }

    /** YouTube altyazısı (ayar kapalıysa, YouTube değilse ya da bulunamazsa null; hata gönderimi durdurmaz) */
    async youtubeSubtitle(videoUrl) {
        const yt = this.env.youtubeSubs;
        if (!yt || !yt.wants(videoUrl)) return null;
        try {
            const r = await yt.find(videoUrl);
            if (r) this.env.logger.info('YTSUB', `💬 YouTube altyazısı eklendi: ${r.label}`);
            else this.env.logger.info('YTSUB', 'Bu video için ayarlardaki dilde YouTube altyazısı bulunamadı.');
            return r;
        } catch (e) {
            this.env.logger.warn('YTSUB', `YouTube altyazısı alınamadı: ${e.message}`);
            return null;
        }
    }

    /** Eski geçici altyazı dosyalarını siler (disk şişmesin) */
    cleanupTempSubtitles() {
        try {
            const dir = this.env.workDir;
            fs.mkdirSync(dir, { recursive: true });
            const tempFiles = fs.readdirSync(dir).filter(f => f.startsWith('temp_subtitle_') || f.startsWith('temp_sub_range_'));
            for (const tf of tempFiles) {
                try { fs.unlinkSync(path.join(dir, tf)); } catch (e) { }
            }
            if (tempFiles.length > 0) this.env.logger.info('SERVER', `🧹 ${tempFiles.length} eski temp altyazı dosyası temizlendi.`);
        } catch (e) { }
    }

    /**
     * Altyazı: tarayıcının yakaladığı metin, gömülü parça, internetten veya diskten dosya. FFmpeg'e uygun
     * hale getirilir (kodlama, VTT stilleri, yanlış uzantı; bkz. src/SubtitlePrep.js). Olmazsa altyazısız
     * devam edilir ve uyarı döner.
     * @returns {Promise<{ path: string|null, imageSubIndex: number|undefined, warnings: string[] }>}
     *   imageSubIndex: resim tabanlı gömülü altyazı (PGS/DVD), görüntüye bindirilir
     */
    async prepareSubtitles({ videoUrl, isLocalFile, subtitleUrl, subtitleTrack, subtitleData, referer, subRate = 1 }) {
        const { logger: Logger, MediaInfo, MediaHeaders, SubtitlePrep, SubSync } = this.env;
        const out = { path: null, imageSubIndex: undefined, warnings: [] };
        const subTrack = hasValue(subtitleTrack) ? Number(subtitleTrack) : null;
        if (!(subtitleUrl || subTrack !== null || subtitleData)) return out;
        try {
            let buf;
            if (subtitleData && subTrack === null) {
                Logger.info('SERVER', '💬 Tarayıcının yakaladığı altyazı kullanılıyor.');
                buf = Buffer.from(subtitleData, 'utf8');
            } else if (subTrack !== null) {
                if (!isLocalFile || !Number.isInteger(subTrack) || subTrack < 0) throw new Error('Gömülü altyazı sadece bilgisayardaki dosyalarda seçilebilir.');
                const info = await MediaInfo.probe(videoUrl);
                const track = info.subtitles[subTrack];
                if (!track) throw new Error(`Videoda ${subTrack + 1}. altyazı parçası yok.`);
                if (track.image) {
                    out.imageSubIndex = subTrack;
                    Logger.info('SERVER', `💬 Gömülü resim altyazı (${track.codec}${track.langName ? ', ' + track.langName : ''}) görüntüye bindirilecek.`);
                } else {
                    Logger.info('SERVER', `💬 Gömülü altyazı çıkarılıyor (${track.codec}${track.langName ? ', ' + track.langName : ''})…`);
                    buf = await MediaInfo.extractTextSubtitle(videoUrl, subTrack, track.codec);
                }
            } else if (/^https?:/i.test(subtitleUrl)) {
                Logger.info('SERVER', '📥 Harici altyazı indiriliyor (Hotlink Bypass)...');
                let origin = '';
                try { origin = new URL(referer || subtitleUrl).origin; } catch (e) { }
                // Yanıt vermeyen altyazı sunucusu göndermeyi sonsuza kadar bekletmesin
                const subRes = await this.env.fetch(subtitleUrl, {
                    headers: MediaHeaders.merge({
                        'Referer': referer || subtitleUrl, 'Origin': origin, 'Accept': '*/*',
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                    }, subtitleUrl),
                    signal: AbortSignal.timeout(15000)
                });
                if (!subRes.ok) throw new Error(`altyazı sunucusu HTTP ${subRes.status} döndürdü`);
                // Metin olarak değil bayt olarak al: kodlamayı (UTF-8 / Windows-1254) kendimiz çözüyoruz
                buf = Buffer.from(await subRes.arrayBuffer());
            } else {
                if (!fs.existsSync(subtitleUrl)) throw new Error('altyazı dosyası bulunamadı: ' + subtitleUrl);
                if (fs.statSync(subtitleUrl).size > 20 * 1048576) throw new Error('altyazı dosyası çok büyük (20 MB üstü).');
                buf = fs.readFileSync(subtitleUrl);
            }
            if (buf) {
                if (buf.length > 30 * 1048576) throw new Error('altyazı çok büyük.');
                const prep = SubtitlePrep.prepare(buf, this.env.workDir);
                out.path = prep.path;
                if (subRate !== 1) {
                    SubSync.rescaleFile(out.path, subRate);
                    Logger.info('SERVER', `💬 Altyazı hızı ×${subRate.toFixed(4)} ayarlandı (kare hızı farkı).`);
                }
                Logger.success('SERVER', `✅ Altyazı hazır: ${prep.cues} satır (${prep.format.toUpperCase()}, ${prep.encoding})`);
            }
        } catch (e) {
            Logger.warn('SERVER', `⚠️ Altyazı eklenemedi, altyazısız devam ediliyor: ${e.message}`);
            out.warnings.push(`Altyazı eklenemedi: ${e.message}`);
        }
        return out;
    }

    /**
     * TV "localhost" adresine ulaşamaz (o adres TV'nin kendisidir). Arayüz localhost'tan açıldığında
     * gelen linkleri (örn. torrent akışı) bilgisayarın ağ adresine çevirir.
     */
    tvReachableUrl(videoUrl, localIp) {
        try {
            const u = new URL(videoUrl);
            if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname)) {
                u.hostname = localIp;
                this.env.logger.info('SERVER', `🔁 localhost linki TV için yerel IP'ye çevrildi: ${u}`);
                return u.toString();
            }
        } catch (e) { /* URL değil (yerel dosya yolu) */ }
        return videoUrl;
    }

    /** yt-dlp sitesi mi, görünmez tarayıcıyla taranacak sayfa mı? */
    async classify(videoUrl, streamType) {
        const isMediaSite = this.env.mediaExtractor.supports(videoUrl);
        // Akış türü bilinen (hls/dash/file) linkler bota gönderilmez; "page" ise mutlaka taranır
        const shouldSniff = streamType === 'page' || (!isMediaSite
            && !['hls', 'dash', 'file'].includes(streamType)
            && !videoUrl.includes('/api/torrent/stream/')
            && await this.env.videoSniffer.needsSniffing(videoUrl));
        return { isMediaSite, shouldSniff };
    }

    /**
     * Bekleme ekranını gerekince gönderir. Gönderilirse asıl komut 4 sn bekletilir (sendToTv); bilgisayardaki film
     * çoğu zaman 1 sn dolayında hazır olduğundan ekran hemen değil, hazırlık loadingAfterMs'yi aşınca çıkar.
     * Web sayfası taraması her zaman uzun sürer: orada hemen gönderilir.
     * @returns {Promise<{ end: () => Promise<number> }>} end(): hazırlık bitti → ekranın gönderildiği an (gönderilmediyse 0)
     */
    async loadingScreen(o) {
        if (o.shouldSniff) { const at = await this.showLoading(o); return { end: async () => at }; }
        let sent = Promise.resolve(0);
        const timer = setTimeout(() => { sent = this.showLoading(o); }, this.env.loadingAfterMs);
        return { end: () => { clearTimeout(timer); return sent; } };
    }

    /**
     * İşlem zaman alacaksa (HLS dönüştürme, sayfa tarama) TV'ye bekleme ekranı gönderir.
     * Canlı görünen uzak yayınlar (m3u8, uzantısız IPTV) anında hazır olur → bekleme ekranı gereksiz
     * (ayrıca bekleme ekranı ile asıl komut üst üste gelince TV ikincisini yok sayıyordu).
     * @returns {Promise<number>} gönderildiği an (gönderilmediyse 0)
     */
    async showLoading({ videoUrl, mode, useFfmpeg, startTime, shouldSniff, tvIp, localIp }) {
        const looksLive = /^https?:\/\//i.test(videoUrl) && !/\.(mp4|m4v|mkv|avi|mov|webm|wmv|flv|mpg|mpeg)(\?|$)/i.test(videoUrl);
        const willWait = (mode === 'hls' && (useFfmpeg || startTime > 0) && !looksLive) || shouldSniff;
        const file = this.env.loadingVideo;
        if (!willWait || !file || !fs.existsSync(file)) return 0;
        this.env.logger.info('SERVER', '⏳ TV bekleme ekranına geçiriliyor...');
        try {
            await this.env.tv.play(tvIp, this.env.localFileUrl(localIp, file), 'SunGate Cast - Yükleniyor...');
            return this.env.now();
        } catch (e) { return 0; }
    }

    /**
     * yt-dlp 1800'den fazla siteyi tanır (haber/video siteleri, Vimeo, Dailymotion, Instagram…).
     * Tanırsa akışları döndürür; tanımazsa null (görünmez tarayıcı devreye girer).
     */
    async preResolve(videoUrl, { referer, targetHeight }) {
        const { mediaExtractor, logger: Logger } = this.env;
        if (!/^https?:\/\//i.test(videoUrl) || !fs.existsSync(mediaExtractor.ytDlpPath)) return null;
        try {
            const streams = await mediaExtractor.resolve(videoUrl, { referer, timeoutMs: 40000, maxHeight: targetHeight });
            Logger.success('SERVER', '✅ Sayfa yt-dlp ile çözüldü (bot gerekmedi).');
            return streams;
        } catch (e) {
            const why = String((e && (e.stderr || e.message)) || '').split('\n').find(l => /ERROR/.test(l)) || 'tanınmadı';
            Logger.info('SERVER', `yt-dlp bu sayfayı çözemedi (${why.slice(0, 140)}); görünmez tarayıcı deneniyor…`);
            return null;
        }
    }

    /** YouTube/Twitch… (yt-dlp) → web sayfası (görünmez tarayıcı) → doğrudan video / HLS / dosya */
    pickSource(isMediaSite, shouldSniff) {
        const s = this.env.sources;
        return isMediaSite ? s.media : shouldSniff ? s.page : s.direct;
    }

    /** UCast 700 karakterden uzun adresi taşıyamaz: TV adresi /down/<token>'dan okur. Gerekmiyorsa null */
    shortUrl(videoUrl, localIp) {
        if (videoUrl.length <= 700) return null;
        const { downCache, port, logger } = this.env;
        const token = crypto.createHash('md5').update(videoUrl).digest('hex');
        downCache.set(token, JSON.stringify({ url: videoUrl }));
        // Önbellek sınırsız büyümesin: en fazla 50 kayıt tut
        while (downCache.size > 50) downCache.delete(downCache.keys().next().value);
        const downUrl = `http://${localIp}:${port}/down/${token}`;
        logger.info('SERVER', `🔗 Video URL'si 700 karakteri aşıyor (${videoUrl.length} bayt). UCast /down/ yönlendirmesi devrede: ${downUrl}`);
        return downUrl;
    }

    async sendToTv({ tvIp, videoUrl, title, localIp, loadingSentAt, vodStarted }) {
        const downUrl = this.shortUrl(videoUrl, localIp);
        // Bekleme ekranı az önce gönderildiyse TV onu açmakla meşgul; asıl komutu yok saymasın diye bekle
        const sinceLoading = loadingSentAt ? this.env.now() - loadingSentAt : Infinity;
        if (sinceLoading < 4000) await this.env.sleep(4000 - sinceLoading);
        // Film VOD olarak gitmiyorsa önceki filmin kodlayıcısı boşa çalışmasın
        if (!vodStarted) this.env.vod.stop();
        // Dinamik şifreleme ile videoyu TV'ye fırlat (UDP 9098)
        await this.env.tv.play(tvIp, videoUrl, title || 'SunGate Video', { downUrl });
        this.env.logger.success('SERVER', '✅ Video başarıyla TV\'ye gönderildi!');
    }

    /** Oynatma durumunu başlatır. Önceki filmin konumu 'ended' olayıyla kaydedilir, intro bilgisi 'started' ile eklenir. */
    startPlayback({ job, tvIp, resumedFrom, castRequest, localSubtitlePath, subRate }) {
        const { videoUrl, title, duration, startTime, seekable, vodStarted, recordSource, recordReferer, syncSource, localPlan } = job;
        const src = typeof castRequest.videoUrl === 'string' ? castRequest.videoUrl : null;
        this.env.playback.start({
            videoUrl,
            // "Kaldığın yer" anahtarı: gönderilen özgün adres / dosya yolu (TV adresi değil)
            resumeKey: seekable ? src : null,
            // Gönderilen özgün adres (canlı yayınlarda da): YouTube yansıtma "bu benim videom mu" diye bakar
            sourceUrl: src,
            resumedFrom,
            title: title || 'SunGate Video',
            tvIp: tvIp || BROADCAST,
            // Canlı yayınsa kaydedilebilir (arayüz "Kaydet" düğmesini gösterir)
            recordable: !!recordSource,
            // Canlı değilse istenen dakikaya atlanabilir (arayüz "Dakikaya git" kutusunu gösterir)
            seekable,
            // Yerel dosya nasıl gönderildi (doğrudan / kopyalama / dönüştürme) ve neden
            delivery: localPlan || undefined,
            // Siyah şerit seçimi ve gerçekten kırpıldı mı (kumandadaki "Görüntü" seçimi)
            picture: { crop: job.cropMode, cropped: job.cropped },
            startOffset: startTime,           // videonun kaçıncı saniyesinden başlatıldı
            duration: Number(duration) > 0 ? Math.floor(Number(duration)) : 0, // biliniyorsa toplam süre (sn)
            vodId: vodStarted ? vodStarted.id : undefined, // TV kendi kumandasıyla sararsa konum düzeltilir
            // Seçili ses dili / altyazı (kumandadaki "Ses / altyazı değiştir" mevcut seçimi göstersin)
            tracks: {
                audioIndex: castRequest.audioIndex === undefined || castRequest.audioIndex === '' ? null : Number(castRequest.audioIndex),
                subtitleUrl: typeof castRequest.subtitleUrl === 'string' && castRequest.subtitleUrl ? castRequest.subtitleUrl : null,
                subtitleTrack: hasValue(castRequest.subtitleTrack) ? Number(castRequest.subtitleTrack) : null
            }
        }, {
            lastCast: seekable ? { ...castRequest, tvIp } : null,
            // Otomatik altyazı hizalaması: kayıtlı (sarılabilen) video + yazı altyazısı + bilinen ses kaynağı
            subSync: seekable && localSubtitlePath && syncSource
                ? { ...syncSource, subtitle: localSubtitlePath, rate: subRate, duration: Number(duration) || 0 }
                : null,
            recordSource: recordSource ? { url: recordSource, referer: recordReferer, title: title || 'Kayıt' } : null,
            // Kulaklıkla dinle: dönüştürülen videoda FFmpeg'in okuduğu kaynak, doğrudan gidende dosyanın / adresin kendisi
            audioSource: seekable ? (syncSource || (src ? {
                input: src, referer: /^https?:\/\//i.test(recordReferer || '') ? recordReferer : undefined,
                audioIndex: hasValue(castRequest.audioIndex) ? Number(castRequest.audioIndex) : undefined
            } : null)) : null
        });
    }
}

module.exports = { CastPipeline };

/**
 * Doğrudan video: HLS (.m3u8), DASH (.mpd), MP4 / MKV linki, IPTV akışı veya bilgisayardaki dosya.
 *
 * Karar sırası:
 *   1. Uzak HLS ise ana liste incelenir: TV'ye uygun tek kalite, canlı mı, ayrı ses dili.
 *   2. Yerel dosyanın içine bakılır: doğrudan → kopyalama (görüntü aynen) → dönüştürme, en ucuzu.
 *   3. FFmpeg gerekiyorsa: film VOD (sarılabilir), değilse HLS veya sürekli akış (pipe).
 *      Gerekmiyorsa: dosya doğrudan, HLS köprüden, diğer link olduğu gibi gider.
 */
const fs = require('fs');
const path = require('path');
const { SourceResolver, castError, STATIC_STREAM_ID } = require('./SourceResolver');

const FILE_EXT = /\.(mp4|m4v|mkv|avi|mov|webm|wmv|flv|mpg|mpeg)(\?|$)/i;
const hasValue = (v) => !(v === undefined || v === null || v === '');

class DirectSource extends SourceResolver {
    /**
     * İnternetteki HLS yayını (IPTV kanalı, film listesi) görüntüsü yeniden kodlanmadan gidebilir mi?
     * Ana listedeki CODECS / RESOLUTION / FRAME-RATE bilgisine bakılır; bilinmiyorsa dönüştürülür.
     * @param {object|null} hlsInfo - HlsTools.resolve sonucu
     * @param {boolean} blocked - yerel dosya veya altyazı yazılacaksa kopyalama yok
     */
    hlsCopyOk(hlsInfo, blocked) {
        if (blocked || !hlsInfo || !hlsInfo.chosen) return false;
        const c = hlsInfo.chosen;
        const vcodec = (String(c.codecs || '').match(/avc1\.[0-9a-f]{6}/i) || [''])[0];
        const ok = this.env.MediaInfo.remoteCopyOk({ vcodec, height: c.height, fps: c.fps }, this.env.deviceCaps ? this.env.deviceCaps() : {});
        if (ok) this.env.logger.info('SERVER', `🎞️ Yayın görüntüsü kopyalanacak (${vcodec}, ${c.height}p${c.fps ? ' ' + c.fps + ' kare' : ''}): yeniden kodlama yok, işlemci boşta.`);
        return ok;
    }

    async resolve(job) {
        const { transcodeEngine, proxyManager, hlsBridge, config: ConfigManager, logger: Logger, port: PORT,
            explainError, explainedError, qualityParams, localFileUrl, fmtClock, isPrivateHost, HlsTools, MediaInfo } = this.env;
        const { referer, localIp, streamType, audioLang, audioIndex, mode, encoder, preset, dialogBoost, audioDelay, fromBrowser,
            localSubtitlePath, imageSubIndex, subSize, subStyle, subDelay, title } = job;
        let { videoUrl, useFfmpeg, audioUrl, startTime, duration, targetHeight, maxrate, bufsize, isLocalFile } = job;
        let crop = null, localInfo = null, localPlan = null, vodStarted = null, syncSource = null;

        // ── HLS (.m3u8) ise: TV'ye uygun tek kaliteyi seç, canlı mı öğren ──
        const isRemote = /^https?:\/\//i.test(videoUrl);
        let hlsInfo = null;
        // (Ev ağındaki yayınlar zaten düz HTTP ve küçük; onlara dokunma)
        // streamType=hls: eklenti içeriğe bakarak HLS olduğunu anladı (adı .m3u8 ile bitmese de)
        const looksHls = /\.m3u8(\?|$)/i.test(videoUrl.split('#')[0]) || streamType === 'hls';
        if (isRemote && looksHls && !isPrivateHost(new URL(videoUrl).hostname)) {
            try {
                hlsInfo = await HlsTools.resolve(videoUrl, { maxHeight: targetHeight, referer, audioLang });
                const q = hlsInfo.chosen ? `${hlsInfo.chosen.height || '?'}p (${hlsInfo.variantCount} seçenekten)` : 'tek kalite';
                Logger.info('SERVER', `📡 HLS yayını: ${hlsInfo.isLive ? 'CANLI' : 'kayıtlı'}, ${q}, kaynak listede ${hlsInfo.segmentCount} parça`);
                // Ses ayrı listede: eklentide seçilen (listede varsa) ya da istenen dile göre seçilen
                if (hlsInfo.audios.length) {
                    const picked = hlsInfo.audios.find(a => a.url === audioUrl);
                    if (picked) { hlsInfo.audioUrl = picked.url; hlsInfo.audioName = picked.name; }
                    audioUrl = hlsInfo.audioUrl || '';
                    Logger.info('SERVER', `🔊 Ses: ${hlsInfo.audioName || 'varsayılan'} (${hlsInfo.audios.map(a => a.name).join(', ')})`);
                    // Görüntü listesinde ses yok; sesi ayrıca katmak için FFmpeg şart
                    useFfmpeg = true;
                } else audioUrl = '';
            } catch (e) {
                // Kaynağa hiç ulaşılamıyorsa (adres yok, HTTP hata, zaman aşımı) TV'ye boşuna komut gönderme:
                // aksi halde arayüz "Gönderildi" der, FFmpeg/TV ise sessizce başarısız olur.
                const info = explainError(e, 'cast');
                // Eklentiden (tarayıcıda oynayan videodan) gelen listede ön kontrolün 403 alması, oynatmanın
                // da başarısız olacağı anlamına gelmez: bazı siteler bu kontrol isteğini reddedip FFmpeg'in
                // isteğini kabul ediyor. Bu durumda durma, FFmpeg'e bırak; gerçekten açılmazsa o söyler.
                if (fromBrowser && /HTTP 403/.test(String(e.message))) {
                    Logger.warn('SERVER', 'HLS ön kontrolü reddedildi (HTTP 403); yayın doğrudan FFmpeg ile açılacak.');
                    useFfmpeg = true;
                } else if (info.code !== 'UNKNOWN') {
                    Logger.error('SERVER', `Yayın kaynağına ulaşılamadı: ${info.message} (${videoUrl})`);
                    throw castError(502, `Yayın kaynağına ulaşılamadı: ${info.message}`, {
                        code: info.code,
                        hint: `${info.hint} Kanalın adresi değişmiş olabilir; güncel bir link deneyin.`,
                        detail: `${videoUrl}\n${info.detail}`
                    });
                }
                Logger.warn('SERVER', `HLS listesi incelenemedi (${e.message}); link olduğu gibi kullanılacak.`);
            }
        }
        // Ayrı ses listesi sadece HLS yayınlarında anlamlı
        if (!hlsInfo && !(looksHls && isRemote)) audioUrl = '';
        else if (!hlsInfo && audioUrl) Logger.info('SERVER', '🔊 Seçilen ses dili ayrı listeden eklenecek.');
        // Liste incelenemedi (site sunucuyu reddetti) ve tarayıcı süre bildirmedi: süreyi FFmpeg'le listeden oku.
        // Film listelerinde toplam süre yazar, canlı yayında yazmaz. Bu olmadan film "canlı yayın" sanılıp sarılamayan,
        // sesi görüntüden önce gelebilen sürekli akışla gönderiliyordu.
        if (!hlsInfo && isRemote && looksHls && !(Number(duration) > 0) && MediaInfo.remoteDuration) {
            // Ayrı ses listesinin başlangıcı aynı anda okunmaya başlar (aşağıda fark hesaplanırken hazır olur)
            if (audioUrl && MediaInfo.listStartGap) MediaInfo.listStartGap(videoUrl, audioUrl, { referer }).catch(() => { });
            const d = await MediaInfo.remoteDuration(videoUrl, { referer, isHls: true });
            if (d > 0) {
                duration = d;
                Logger.info('SERVER', `🎞️ Sürenin listeden okunduğu film: ${fmtClock(d)} (canlı yayın değil, her yere sarılabilir).`);
            }
        }
        // Canlı mı? HLS incelemesi söylüyorsa onu kullan; değilse dosya uzantısı olmayan uzak akışları (IPTV .ts) canlı say
        const isLive = hlsInfo ? hlsInfo.isLive
            : streamType === 'file' ? false
            // Liste incelenemedi ama tarayıcı videonun süresini bildirdi: film/dizi, canlı değil
            : looksHls && Number(duration) > 0 ? false
            : isRemote && !FILE_EXT.test(videoUrl);
        if (isLive && isRemote) job.recordSource = videoUrl; // henüz TV adresine çevrilmedi: asıl yayın
        job.seekable = !isLive;
        if (startTime > 0 && isLive) {
            Logger.info('SERVER', 'Canlı yayında başlangıç dakikası yok sayıldı.');
            startTime = 0;
        } else if (startTime > 0 && !useFfmpeg) {
            // TV'ye doğrudan verilen dosyada başlangıç noktası seçilemez; bunu ancak FFmpeg yapabilir
            useFfmpeg = true;
            Logger.info('SERVER', `⏩ ${Math.floor(startTime / 60)}. dakikadan başlatmak için FFmpeg kullanılacak.`);
        }
        // ── Yerel dosya: içine bakıp TV'ye en ucuz yoldan gönder ──
        // Doğrudan (dosya olduğu gibi) → kopyalama (görüntü aynen, ses çevrilir) → dönüştürme.
        // Eskiden ya hep doğrudan gidiyordu (TV'nin açamadığı HEVC/10 bit/4K dosyada siyah ekran,
        // DTS/E-AC3 seste sessiz film) ya da hep baştan kodlanıyordu (işlemci yükü, kalite kaybı).
        if (!isRemote && fs.existsSync(videoUrl)) {
            isLocalFile = true;
            try { localInfo = await MediaInfo.probe(videoUrl); } catch (e) {
                // Yarım inmiş / bozuk dosya TV'de sessizce açılmıyordu: kullanıcıya hemen söyle
                if (/yarım indirilmiş|bozuk/.test(e.message)) {
                    throw castError(422, e.message, { code: 'FILE_BROKEN', hint: 'Bu dosya TV\'de de açılmaz. İndirme tamamlanmamış olabilir; dosyanın boyutunu kontrol edip yeniden indirin.' });
                }
                Logger.warn('SERVER', `Dosya incelenemedi (${e.message}); varsayılan yolla gönderiliyor.`);
            }
            if (localInfo && !(Number(duration) > 0)) duration = localInfo.duration;
            if (localInfo && localInfo.video) crop = await this.cropFor(job, videoUrl, { duration: Number(duration) });
            localPlan = MediaInfo.planLocal(localInfo, {
                crop: !!crop,
                ext: path.extname(videoUrl),
                burnSubtitle: !!(localSubtitlePath || imageSubIndex !== undefined),
                audioIndex: hasValue(audioIndex) ? Number(audioIndex) : undefined,
                startTime,
                // Ayarlar › Bilgisayardaki dosyalar: doğrudan / parça parça / her zaman dönüştür
                // (Konuşma netleştirme sesi işlemeyi gerektirir → doğrudan değil, kopyalama)
                forceFfmpeg: ConfigManager.localMode() !== 'direct' || dialogBoost || !!audioDelay,
                forceTranscode: ConfigManager.localMode() === 'transcode',
                caps: this.env.deviceCaps ? this.env.deviceCaps() : {}   // cihaz testi (H.265, 60 kare)
            });
            // Dosyalar için ayrı kalite (yerel ağda bant genişliği derdi yok; kutu 1080p açar)
            if (ConfigManager.get('localQuality')) ({ targetHeight, maxrate, bufsize } = qualityParams(ConfigManager.get('localQuality')));
            useFfmpeg = localPlan.mode !== 'direct';
            Logger.info('SERVER', `🎞️ Yerel dosya: ${{ direct: 'doğrudan akış', remux: 'kopyalama (remux)', transcode: 'dönüştürme' }[localPlan.mode]} — ${localPlan.reason}`);
        }
        if (startTime > 0 && Number(duration) > 0 && startTime >= Number(duration) - 5) {
            throw castError(400, 'Başlangıç dakikası videonun süresinden uzun.', {
                code: 'BAD_INPUT', hint: `Video ${fmtClock(Number(duration))} uzunluğunda. Daha küçük bir dakika yazın.`
            });
        }
        // DASH (.mpd) yayınları TV doğrudan açamaz → her zaman FFmpeg ile dönüştür
        if ((streamType === 'dash' || /\.mpd(\?|$)/i.test(videoUrl)) && !useFfmpeg) {
            useFfmpeg = true;
            Logger.info('SERVER', 'DASH (.mpd) yayını: TV doğrudan açamadığı için FFmpeg ile dönüştürülecek.');
        }

        // İnternetteki film: yalnız "Ekranı doldur" seçilince bakılır. Film siteleri fazla isteği reddediyor (429);
        // her filmde beş ayrı yerden okumak oynatmayı bozabilirdi.
        if (isRemote && !isLive && job.cropMode === 'fill') {
            if (!(Number(duration) > 0)) duration = (hlsInfo && hlsInfo.duration) || (MediaInfo.remoteDuration ? await MediaInfo.remoteDuration(videoUrl, { referer, isHls: looksHls }) : 0);
            crop = await this.cropFor(job, hlsInfo ? hlsInfo.variantUrl : videoUrl, { duration: Number(duration), key: `${videoUrl}|${targetHeight}`, referer });
            if (crop) useFfmpeg = true;
        }

        if (useFfmpeg) {
            const proxyData = {
                type: 'generic_ffmpeg',
                // Ana liste yerine seçilen tek kaliteyi ver: FFmpeg aksi halde TÜM kaliteleri birden indirir
                video: hlsInfo ? hlsInfo.variantUrl : videoUrl,
                // Adı .m3u8 olmayan liste: FFmpeg'e HLS olduğu açıkça söylenir
                isHls: !!hlsInfo || streamType === 'hls',
                // Seçilen dildeki ayrı ses listesi (çok dilli HLS)
                audio: audioUrl || undefined,
                audioIsHls: !!audioUrl,
                isLive,
                subtitle: localSubtitlePath, imageSubIndex, subSize, subStyle,
                // Yerel dosya: görüntü kopyalanacak mı, kaynak kare hızı (filmler 24 kare; 30'a zorlanmasın)
                videoCopy: !!(localPlan && localPlan.mode === 'remux') || this.hlsCopyOk(hlsInfo, localPlan || localSubtitlePath || imageSubIndex !== undefined || crop),
                crop,
                isFile: !!localPlan,
                // (Canlı HLS'te ana listenin FRAME-RATE bilgisi: 50 karelik kanal 30'a düzensiz değil 25'e düzenli iner)
                sourceFps: (localInfo && localInfo.video && localInfo.video.fps) || (hlsInfo && hlsInfo.chosen && Number(hlsInfo.chosen.fps)) || 0,
                // Maç / spor: TV 50 kareyi açıyorsa canlı yayın akıcı gider (cihaz testi)
                smoothLive: this.smoothLive(isLive, targetHeight),
                // HDR dosya: renkler TV'nin anladığı SDR'ye çevrilir (src/HdrTonemap.js)
                hdr: (localInfo && this.env.MediaInfo.hdrOf) ? this.env.MediaInfo.hdrOf(localInfo.video) : null,
                // Dosyanın görüntü biçimi: 4K / HEVC ekran kartıyla çözülebilir (TranscodeEngine.gpuDecodeFor)
                srcVideo: localInfo && localInfo.video ? { codec: localInfo.video.codec, pixFmt: localInfo.video.pixFmt, height: localInfo.video.height } : null,
                dialogBoost,
                audioDelay,
                // Seçilen ses parçasının kanal sayısı (5.1'de konuşma orta kanaldan alınır)
                audioChannels: (() => {
                    const a = localInfo && localInfo.audio;
                    if (!a || !a.length) return 0;
                    const i = !hasValue(audioIndex) ? a.findIndex(x => x.default) : Number(audioIndex);
                    return (a[i] || a[0]).channels || 0;
                })(),
                subDelay,
                encoder,
                audioIndex,
                startTime,
                duration,
                height: targetHeight,
                preset, maxrate, bufsize,
                referer,
                title: title || 'SunGate Video'
            };
            await this.probeLive(proxyData);
            // Ayrı görüntü/ses listeleri farklı anda başlıyorsa (ör. görüntü 10.6, ses 10.0 sn) ses o kadar kayar: fark ölçülür
            if (!isLive && isRemote && proxyData.audio && proxyData.audioIsHls && this.env.MediaInfo.listStartGap) {
                const gap = await this.env.MediaInfo.listStartGap(proxyData.video, proxyData.audio, { referer });
                if (gap) {
                    proxyData.audioOffset = gap;
                    Logger.info('SERVER', `🔊 Ses listesi görüntüden ${Math.abs(gap).toFixed(2)} sn farklı başlıyor; ses buna göre kaydırıldı.`);
                }
            }
            // Film / dizi sitesinin HLS'i: FFmpeg siteye aracı üzerinden gider. Site "çok fazla istek" (429)
            // derse aracı bekleyip yeniden dener; FFmpeg kendi başına beklemeden deneyip parçayı atlıyordu.
            // Sunucunun ön kontrolü siteye ulaşamadıysa (çoğu zaman Cloudflare 403) aracı da ulaşamaz: FFmpeg doğrudan gider
            if (!isLive && isRemote && hlsInfo && this.env.hlsRelay) {
                if (proxyData.isHls) proxyData.video = this.env.hlsRelay.wrap(proxyData.video, { referer, title });
                if (proxyData.audio && proxyData.audioIsHls && /^https?:\/\//i.test(proxyData.audio)) proxyData.audio = this.env.hlsRelay.wrap(proxyData.audio, { referer, title });
            }
            syncSource = {
                input: proxyData.video, audio: proxyData.audio, audioOffset: proxyData.audioOffset, referer: proxyData.referer, isHls: proxyData.isHls,
                audioIndex: hasValue(audioIndex) ? Number(audioIndex) : undefined
            };

            // ── Film (canlı değil, süresi belli): baştan tam liste, her yere sarılabilir ──
            // Pipe modunda film sarılamıyordu; eski HLS modunda liste büyüdükçe TV başa sarıyordu.
            const vodDuration = Number(duration) > 0 ? Number(duration) : ((hlsInfo && hlsInfo.duration) || 0);
            if (!isLive && vodDuration > 30) {
                job.startTime = startTime;
                vodStarted = await this.tryVod(job, proxyData, vodDuration, { localPath: isLocalFile ? videoUrl : null, fallbackNote: 'eski yöntemle gönderiliyor' });
                if (vodStarted) {
                    videoUrl = job.videoUrl;
                    startTime = job.startTime;
                    if (!(Number(duration) > 0)) duration = vodDuration;
                }
            }
            // Canlı yayında HLS çıktısı TV'de başa sarmaya yol açıyor; sürekli akış (pipe) kullan.
            // HLS sadece kayıtlı videolarda (ileri/geri sarma işe yarar) kullanılır.
            if (vodStarted) {
                Logger.success('SERVER', `✅ Film (VOD) linki oluşturuldu: ${videoUrl}`);
            } else if (mode === 'hls' && !isLive) {
                Logger.info('SERVER', '🛠️ FFMPEG HLS motoruna devrediliyor (Kumanda Destekli)...');
                // HLS moduna geçerken eski Pipe proxy'yi temizle
                // (TV eski stream.ts'e istek atarsa boşa FFMPEG başlatılmasın)
                proxyManager.remove(STATIC_STREAM_ID);
                try {
                    await transcodeEngine.startHls(proxyData);
                    videoUrl = `http://${localIp}:${PORT}/hls/playlist.m3u8`;
                    Logger.success('SERVER', `✅ HLS Proxy linki oluşturuldu: ${videoUrl}`);
                } catch (e) {
                    throw explainedError(e, 'cast', 'FFMPEG');
                }
            } else {
                if (mode === 'hls' && isLive) Logger.info('SERVER', 'ℹ️ Canlı yayın: HLS yerine sürekli akış (pipe) kullanılıyor (TV başa sarmasın diye).');
                Logger.info('SERVER', '🛠️ FFMPEG Pipe motoruna devrediliyor (Düşük Gecikme)...');
                // Mevcut HLS varsa durdur ki sistem yorulmasın
                transcodeEngine.stopHls();
                videoUrl = this.pipeUrl(proxyData, localIp);
                Logger.success('SERVER', `✅ FFMPEG Pipe linki oluşturuldu: ${videoUrl}`);
            }
        } else if (fs.existsSync(videoUrl)) {
            // FFmpeg kullanılmıyorsa ve yerel dosyaysa Direct Stream URL oluştur
            Logger.info('SERVER', '⚡ Doğrudan akış (Direct Stream) kullanılıyor...');
            videoUrl = localFileUrl(localIp, videoUrl);
            Logger.success('SERVER', `✅ Doğrudan Akış linki oluşturuldu: ${videoUrl}`);
        } else if (hlsInfo) {
            // FFmpeg'siz HLS: TV'ye küçük, düz HTTP bir liste ver (köprü)
            const id = hlsBridge.create({ variantUrl: hlsInfo.variantUrl, referer, isLive: hlsInfo.isLive, title: title || 'Yayın' });
            // Canlı → kesintisiz TS akışı (TV'nin canlı liste takibi bozuk, başa sarıyor)
            // Kayıtlı → küçük HTTP liste (sarılabilsin)
            const useRelay = hlsInfo.isLive && hlsInfo.canRelay;
            videoUrl = `http://${localIp}:${PORT}/live/${id}/${useRelay ? 'stream.ts' : 'index.m3u8'}`;
            Logger.success('SERVER', `✅ ${useRelay ? 'Sürekli canlı akış' : 'HLS köprüsü'} hazır (FFmpeg'siz): ${videoUrl}`);
        } else {
            Logger.info('SERVER', '⚡ Harici URL, doğrudan gönderiliyor...');
        }

        Object.assign(job, { videoUrl, useFfmpeg, audioUrl, startTime, duration, isLocalFile, localInfo, localPlan, vodStarted, syncSource });
    }
}

module.exports = { DirectSource };

/**
 * ApiError — Kullanıcı dostu hata cevapları.
 *
 * Her hata cevabı aynı biçimdedir:
 *   {
 *     success: false,
 *     error:  "Ne oldu (kısa, anlaşılır)",
 *     hint:   "Ne yapmalısın (çözüm önerisi)",
 *     code:   "MAKINE_OKUR_KOD",
 *     detail: "Teknik detay (asıl hata mesajı)"
 *   }
 * Arayüz bunları ayrı ayrı gösterir.
 */

const Logger = require('./Logger');

/**
 * Bilinen teknik hataları anlaşılır açıklamaya çevirir.
 * @param {any} err - Yakalanan hata
 * @param {string} [context] - Hangi işlem sırasında oldu ('cast', 'ytdlp', 'm3u', 'torrent', 'tv', 'files', 'dvb')
 * @returns {{ message: string, hint: string, code: string, detail: string }}
 */
function explainError(err, context = '') {
    const raw = err instanceof Error ? err.message : String(err ?? 'Bilinmeyen hata');
    const stderr = err && typeof err.stderr === 'string' ? err.stderr : '';
    const causeCode = err && (err.code || (err.cause && err.cause.code));
    const text = `${raw}\n${stderr}`;
    const detail = [raw, stderr.trim()].filter(Boolean).join('\n').slice(0, 2000);

    const out = (code, message, hint) => ({ code, message, hint, detail });

    // ── Dosya gezgini (ENOENT burada "klasör yok" demektir, ffmpeg değil) ──
    if (context === 'files') {
        if (causeCode === 'ENOENT' || causeCode === 'ENOTDIR') {
            return out('FILE_NOT_FOUND', 'Klasör bulunamadı.', 'Klasör silinmiş veya taşınmış olabilir. "Bu Bilgisayar"a dönüp yeniden seçin.');
        }
        if (causeCode === 'EPERM' || causeCode === 'EACCES') {
            return out('FILE_PERMISSION', 'Bu klasöre erişim izni yok.', 'Windows bu klasörü korumaya almış. Başka bir klasör seçin.');
        }
        if (causeCode === 'EBUSY' || causeCode === 'ENODEV') {
            return out('DRIVE_NOT_READY', 'Sürücü hazır değil.', 'CD/USB sürücüsü takılı değil veya meşgul.');
        }
    }

    // ── Görünmez tarayıcı (Puppeteer) kurulu değil ──
    if (/Could not find (Chrome|Chromium|expected browser)|Browser was not found|Failed to launch the browser process/i.test(text)) {
        return out('BROWSER_MISSING', 'Sayfadan video aramak için gereken görünmez tarayıcı bulunamadı.',
            'Proje klasöründe komut penceresi açıp "npx puppeteer browsers install chrome" çalıştırın. Ya da videonun doğrudan .m3u8/.mp4 linkini kullanın.');
    }

    // ── Eksik programlar ──
    if (causeCode === 'ENOENT' ||/FFMPEG bulunamadı|spawn ffmpeg ENOENT/i.test(text)) {
        if (context === 'ytdlp' || /yt-dlp/i.test(text)) {
            return out('YTDLP_MISSING', 'yt-dlp programı bulunamadı.',
                'SunGate uygulamasını Baslat dosyasıyla yeniden açın: yt-dlp eksikse kendisi indirir. Elle kurmak için: https://github.com/yt-dlp/yt-dlp/releases (dosyayı proje klasörüne koyun).');
        }
        return out('FFMPEG_MISSING', 'FFmpeg bulunamadı.',
            'SunGate uygulamasını Baslat dosyasıyla yeniden açın: FFmpeg eksikse kurmayı teklif eder. Elle kurduysanız PATH ayarına ekli olmalı. Ayarlar > Sistem Durumu ekranından kontrol edebilirsiniz.');
    }

    // ── yt-dlp ──
    if (context === 'ytdlp') {
        if (/Sign in to confirm|not a bot/i.test(text)) {
            return out('YTDLP_BOT_CHECK', 'YouTube bot doğrulaması istedi.',
                'Islemler.bat › "YouTube motorunu güncelle" ile yt-dlp\'yi güncelleyin. Sorun sürerse bir süre bekleyip tekrar deneyin.');
        }
        if (/Video unavailable|Private video|has been removed|This live event will begin/i.test(text)) {
            return out('YTDLP_UNAVAILABLE', 'Video erişilebilir değil (silinmiş, gizli veya henüz başlamamış).',
                'Linki tarayıcıda açıp videonun izlenebildiğini kontrol edin.');
        }
        if (/Unsupported URL/i.test(text)) {
            return out('YTDLP_UNSUPPORTED', 'Bu link yt-dlp tarafından desteklenmiyor.',
                'Doğrudan .m3u8 veya .mp4 linki deneyin.');
        }
        if (err && err.killed) {
            return out('YTDLP_TIMEOUT', 'Video linki 60 saniyede çözülemedi.',
                'İnternet bağlantınızı kontrol edin veya Islemler.bat › "YouTube motorunu güncelle" ile yt-dlp\'yi güncelleyin.');
        }
        return out('YTDLP_FAILED', 'Video linki çözülemedi.',
            'Site kodlarını değiştirmiş olabilir: Islemler.bat › "YouTube motorunu güncelle" ile yt-dlp\'yi güncelleyip tekrar deneyin.');
    }

    // ── Ağ hataları ──
    if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') {
        return out('DNS_FAILED', 'Sunucu adı çözülemedi (adres bulunamadı).',
            'Linkin doğru yazıldığını ve bilgisayarın internete bağlı olduğunu kontrol edin.');
    }
    if (causeCode === 'ECONNREFUSED') {
        return out('CONN_REFUSED', 'Karşı taraf bağlantıyı reddetti.',
            context === 'tv' || context === 'dvb'
                ? 'TV açık mı ve IP adresi doğru mu? Ayarlar > TV IP adresini kontrol edin.'
                : 'Sunucu kapalı olabilir veya port yanlış.');
    }
    if (causeCode === 'EHOSTUNREACH' || causeCode === 'ENETUNREACH') {
        return out('HOST_UNREACHABLE', 'Hedef cihaza ağ üzerinden ulaşılamıyor.',
            'Bilgisayar ve TV aynı modeme (Wi-Fi/kablo) bağlı olmalı. TV IP adresini kontrol edin.');
    }
    if (causeCode === 'ETIMEDOUT' || causeCode === 'UND_ERR_CONNECT_TIMEOUT' || err?.name === 'TimeoutError' || err?.name === 'AbortError' || /zaman aşımı|timed? ?out/i.test(raw)) {
        if (context === 'torrent') {
            return out('TORRENT_TIMEOUT', 'Torrent bilgisi 30 saniyede alınamadı.',
                'Bu torrent\'i paylaşan (seeder) kimse olmayabilir. Başka bir kaynak deneyin.');
        }
        if (/HLS/i.test(raw)) {
            return out('HLS_TIMEOUT', 'Video dönüştürme 30 saniyede başlamadı.',
                'Kaynak link çalışmıyor olabilir. Günlükte FFMPEG hatasına bakın; Ayarlar\'dan Yayın Modu\'nu "Pipe" yapıp tekrar deneyin.');
        }
        return out('TIMEOUT', 'İstek zaman aşımına uğradı.',
            'Karşı sunucu yanıt vermiyor. Bağlantınızı kontrol edip tekrar deneyin.');
    }
    if (/fetch failed/i.test(raw)) {
        return out('NETWORK_ERROR', 'Kaynağa bağlanılamadı.',
            'Link doğru mu ve bilgisayar internete bağlı mı? Site bu bilgisayardan erişimi engelliyor olabilir.');
    }
    if (/^HTTP (\d{3})/.test(raw)) {
        const status = Number(raw.match(/^HTTP (\d{3})/)[1]);
        if (status === 403 || status === 401) {
            return out('HTTP_FORBIDDEN', `Kaynak erişimi reddetti (HTTP ${status}).`,
                'Link süreli/kişiye özel olabilir. Sayfadan linki yeniden kopyalayın.');
        }
        if (status === 404) {
            return out('HTTP_NOT_FOUND', 'Kaynak bulunamadı (HTTP 404).', 'Link eskimiş veya yanlış olabilir.');
        }
        return out('HTTP_ERROR', `Kaynak sunucu hata döndürdü (HTTP ${status}).`, 'Bir süre sonra tekrar deneyin.');
    }

    // ── Bağlama özel ──
    if (causeCode === 'M3U_INVALID') {
        return out('M3U_INVALID', 'Bu link bir M3U kanal listesi değil.',
            'Link .m3u/.m3u8 liste dosyasını göstermeli. Tek bir yayın linkiyse "Gönder" sekmesine yapıştırın.');
    }
    if (context === 'torrent') {
        if (/iptal edildi/i.test(raw)) {
            return out('TORRENT_CANCELLED', 'Torrent iptal edildi.', 'Başka bir torrent başlatıldığı için önceki durduruldu.');
        }
        if (/Invalid torrent|invalid magnet|parse/i.test(raw)) {
            return out('TORRENT_INVALID', 'Magnet linki geçersiz.', 'Link "magnet:?xt=urn:btih:" ile başlamalı.');
        }
    }
    if (context === 'files' && /EPERM|EACCES|izniniz/i.test(text)) {
        return out('FILE_PERMISSION', 'Bu klasöre erişim izni yok.', 'Başka bir klasör seçin.');
    }
    if (context === 'tv' && /UDP/i.test(raw)) {
        return out('UDP_FAILED', 'Komut TV\'ye gönderilemedi.',
            'Ağ bağlantınızı kontrol edin. Windows Güvenlik Duvarı Node.js\'i engelliyor olabilir.');
    }

    return out('UNKNOWN', raw.split('\n')[0].slice(0, 300) || 'Beklenmeyen bir hata oluştu.',
        'Ayrıntı için sağ üstteki "Günlük" düğmesine tıklayın.');
}

/**
 * Standart hata cevabı gönderir.
 * @param {import('express').Response} res
 * @param {number} status - HTTP durum kodu
 * @param {string} message - Ne oldu
 * @param {{ hint?: string, code?: string, detail?: string }} [extra]
 */
function sendError(res, status, message, extra = {}) {
    if (res.headersSent) return;
    if (res.locals) res.locals.sgError = `${extra.code || 'ERROR'}: ${message}`; // istek kaydına (src/Diagnostics.js)
    res.status(status).json({
        success: false,
        error: message,
        hint: extra.hint || '',
        code: extra.code || 'ERROR',
        detail: extra.detail || ''
    });
}

/**
 * Yakalanan hatayı açıklayıp günlüğe yazar ve cevap olarak gönderir.
 * @param {import('express').Response} res
 * @param {any} err
 * @param {string} context
 * @param {string} [logModule='SERVER']
 * @param {number} [status=500]
 */
function handleError(res, err, context, logModule = 'SERVER', status = 500) {
    const info = explainError(err, context);
    Logger.error(logModule, `${info.message}${info.detail && info.detail !== info.message ? ` (${info.detail.split('\n')[0]})` : ''}`);
    if (err instanceof Error && err.stack) Logger.trace('error', logModule, `(${context}) ${err.stack}`);
    sendError(res, status, info.message, info);
}

module.exports = { explainError, sendError, handleError };

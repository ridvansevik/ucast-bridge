const Logger = require('./Logger');
const HeavyJobs = require('./HeavyJobs');

class M3uParser {
    /**
     * M3U metnini kanallara çevirir (HeavyJobs büyük listede bunu ayrı iş parçacığında çağırır).
     * @returns {{ channels: object[] } | { invalid: true, html: boolean }}
     */
    static parse(data) {
        if (!/#EXTM3U|#EXTINF/i.test(data.slice(0, 5000))) return { invalid: true, html: /<html/i.test(data.slice(0, 2000)) };
        const parsed = require('iptv-playlist-parser').parse(data); // açılışı yavaşlatmasın: ilk listede yüklenir
        return {
            channels: parsed.items.map(item => ({
                name: item.name || 'İsimsiz Kanal',
                logo: item.tvg?.logo || null,
                tvgId: item.tvg?.id || undefined,
                group: item.group?.title || 'Diğer',
                url: item.url
            }))
        };
    }

    /**
     * Verilen URL'den M3U dosyasını indirir ve kanalları JSON olarak döndürür.
     * @param {string} url M3U dosyasının URL'si
     * @returns {Promise<Array>} Kanal listesi
     */
    /** Son indirilen listeler (5 dk): aynı listeyi tekrar açmak anında olur */
    static _cache = new Map();
    static CACHE_MS = 5 * 60 * 1000;

    static async fetchAndParse(url) {
        const cached = M3uParser._cache.get(url);
        if (cached && Date.now() - cached.at < M3uParser.CACHE_MS) {
            Logger.info('M3U', `Liste önbellekten verildi (${cached.channels.length} kanal): ${url}`);
            return cached.channels;
        }
        Logger.info('M3U', `Liste indiriliyor: ${url}`);

        try {
            // Node.js 18+ Native Fetch kullanımı (Timeout, Redirect, User-Agent dahil)
            const response = await fetch(url, {
                redirect: 'follow', // Yönlendirmeleri (301/302) otomatik takip eder, sonsuz döngü limitini kendi korur
                signal: AbortSignal.timeout(15000), // 15 Saniye timeout sınırı (Sunucu yanıt vermezse kilitlenmeyi önler)
                headers: {
                    // IPTV sunucularının bloklamaması için popüler bir tarayıcı User-Agent'ı
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                }
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText}`);
            }

            // Büyük liste ayrı iş parçacığında çözülür: TV'ye giden yayın beklemesin
            const { channels, invalid, html } = await HeavyJobs.run('m3u', new Uint8Array(await response.arrayBuffer()));

            // HTML sayfası veya boş dosya gelmişse anlaşılır hata ver
            if (invalid) {
                const err = new Error('İndirilen dosya bir M3U listesi değil' + (html ? ' (web sayfası geldi)' : ''));
                err.code = 'M3U_INVALID';
                throw err;
            }

            Logger.success('M3U', `Toplam ${channels.length} kanal başarıyla ayrıştırıldı.`);
            M3uParser._cache.set(url, { at: Date.now(), channels });
            // En fazla 10 liste tut (büyük listeler bellek yemesin)
            while (M3uParser._cache.size > 10) M3uParser._cache.delete(M3uParser._cache.keys().next().value);
            return channels;

        } catch (error) {
            // Asıl hatayı koru (HTTP 404, ENOTFOUND, zaman aşımı...): ApiError anlaşılır mesaja çevirir
            throw error;
        }
    }
}

module.exports = M3uParser;

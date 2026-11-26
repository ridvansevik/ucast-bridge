/**
 * YouTubeSubtitleService — YouTube videosu TV'ye gönderilirken ayarlardaki dilde altyazıyı bulur.
 *
 * Altyazı listesi yt-dlp'den gelir (extractor.subtitleInfo), metin YouTube'dan json3 olarak indirilip
 * SRT'ye çevrilir (src/YouTubeSubtitles.js). Sıra: gerçek altyazı → orijinal dildeki otomatik
 * altyazı → otomatik çeviri. Bulunamazsa null döner, video altyazısız gider.
 *
 * Ayarlar: 'youtubeSubtitles' (açık / kapalı, varsayılan kapalı: altyazı görüntüye yazıldığı için
 * video dönüştürülür, işlemci daha çok çalışır), dil sırası 'subtitleLang' ('tr', 'tr,en'…).
 */
const { youtubeId } = require('../YouTubeUrl');
const { candidates, json3ToSrt } = require('../YouTubeSubtitles');

const CACHE_MS = 30 * 60 * 1000;
const MISS_CACHE_MS = 5 * 60 * 1000;   // bulunamadıysa (ör. YouTube geçici olarak reddetti) daha kısa
const MAX_TRIES = 3;
const LANG_NAMES = { tr: 'Türkçe', en: 'İngilizce' };

class YouTubeSubtitleService {
    /**
     * @param {{
     *   extractor: { subtitleInfo(url: string): Promise<object> },
     *   config: { get(k: string): any },
     *   fetchImpl?: typeof fetch, now?: () => number, logger?: object
     * }} deps
     */
    constructor({ extractor, config, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), logger = console }) {
        Object.assign(this, { extractor, config, fetchImpl, now, logger });
        this.cache = new Map();
    }

    enabled() { return this.config.get('youtubeSubtitles') === true; }

    langs() {
        return String(this.config.get('subtitleLang') || 'tr').split(',').map(s => s.trim()).filter(s => /^[a-z]{2,3}$/.test(s));
    }

    /** YouTube videosu ve ayar açıksa altyazı aranır */
    wants(videoUrl) { return this.enabled() && !!youtubeId(videoUrl); }

    /**
     * @returns {Promise<{ srt: string, lang: string, kind: string, label: string } | null>}
     */
    async find(videoUrl) {
        const id = youtubeId(videoUrl);
        if (!id || !this.enabled()) return null;
        const langs = this.langs();
        if (!langs.length) return null;
        const key = `${id}|${langs.join(',')}`;
        const hit = this.cache.get(key);
        if (hit && this.now() - hit.at < (hit.value ? CACHE_MS : MISS_CACHE_MS)) return hit.value;

        const info = await this.extractor.subtitleInfo(`https://www.youtube.com/watch?v=${id}`);
        let value = null;
        for (const c of candidates(info, langs).slice(0, MAX_TRIES)) {
            try {
                const r = await this.fetchImpl(c.url, { signal: AbortSignal.timeout(15000) });
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                const srt = json3ToSrt(await r.json());
                if (!srt) throw new Error('boş altyazı');
                value = { srt, lang: c.lang, kind: c.kind, label: YouTubeSubtitleService.label(c) };
                break;
            } catch (e) {
                this.logger.warn('YTSUB', `${c.lang} (${c.kind}) altyazı alınamadı: ${e.message}`);
            }
        }
        this.cache.set(key, { at: this.now(), value });
        if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value);
        return value;
    }

    /** "Türkçe", "İngilizce (otomatik)", "Türkçe (otomatik çeviri)" */
    static label({ lang, kind }) {
        const name = LANG_NAMES[lang] || lang;
        return kind === 'manual' ? name : kind === 'auto' ? `${name} (otomatik)` : `${name} (otomatik çeviri)`;
    }
}

module.exports = { YouTubeSubtitleService };

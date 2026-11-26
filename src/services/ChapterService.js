/**
 * ChapterService — oynatılan videonun bölümleri (chapters), oynarken panelde "bölüme git" için.
 *
 *   Bilgisayardaki dosya   MKV/MP4 içindeki bölümler (ffprobe, src/MediaInfo.js)
 *   YouTube                yt-dlp'nin verdiği bölümler (video açıklamasındaki zaman damgaları dahil)
 *
 * attach(pb) oynatma başlayınca bölümleri bulur ve pb.chapters'a yazar ([{ start, title }], en az 2
 * bölüm yoksa []). Bulunamazsa ya da hata olursa sessizce geçilir; panel bölüm listesini göstermez.
 */
const { youtubeId } = require('../YouTubeUrl');

const isUrl = (u) => /^[a-z][a-z0-9+.-]*:\/\//i.test(String(u || ''));
const MAX_CHAPTERS = 200;
const MEMO_MAX = 30;

/**
 * Bölüm listesini sadeleştirir: { start_time | start, title } → { start (sn, tam), title }, sıralı,
 * aynı saniyede başlayanlardan ilki. 2'den az bölüm anlamsızdır → [].
 */
function normalizeChapters(list) {
    const out = (Array.isArray(list) ? list : [])
        .map((c, i) => ({
            start: Math.max(0, Math.round(Number(c && (c.start_time ?? c.start)) || 0)),
            title: String((c && c.title) || '').replace(/\s+/g, ' ').trim().slice(0, 120) || `Bölüm ${i + 1}`
        }))
        .sort((a, b) => a.start - b.start)
        .filter((c, i, arr) => i === 0 || c.start > arr[i - 1].start)
        .slice(0, MAX_CHAPTERS);
    return out.length > 1 ? out : [];
}

class ChapterService {
    /**
     * @param {{
     *   playback: { current: object|null },
     *   probe: (file: string) => Promise<{ chapters?: object[] }>,
     *   extractor: { chapters(url: string): Promise<object[]> },
     *   exists?: (file: string) => boolean,
     *   logger?: object
     * }} deps
     */
    constructor({ playback, probe, extractor, exists = () => true, logger = console }) {
        Object.assign(this, { playback, probe, extractor, exists, logger });
        this.memo = new Map();   // aynı video yeniden başlayınca (dakikaya git) bölümler hemen hazır
    }

    /** Bölümlerin ham listesi (kaynağa göre) */
    async load(pb) {
        const key = pb.resumeKey;
        if (key && !isUrl(key) && this.exists(key)) return (await this.probe(key)).chapters || [];
        const id = youtubeId(pb.sourceUrl) || youtubeId(pb.videoUrl) || youtubeId(key);
        if (id) return this.extractor.chapters(`https://www.youtube.com/watch?v=${id}`);
        return [];
    }

    /** Oynatma başladı: bölümleri bulup oynatmaya ekler */
    async attach(pb) {
        if (!pb || !pb.seekable) return;
        const key = pb.resumeKey || pb.sourceUrl || pb.videoUrl;
        if (key && this.memo.has(key)) { pb.chapters = this.memo.get(key); return; }
        let chapters;
        try {
            chapters = normalizeChapters(await this.load(pb));
        } catch (e) {
            this.logger.warn('CHAPTER', `Bölüm listesi alınamadı: ${e.message}`);
            return;
        }
        if (key) {
            this.memo.set(key, chapters);
            if (this.memo.size > MEMO_MAX) this.memo.delete(this.memo.keys().next().value);
        }
        if (this.playback.current !== pb) return;   // arada başka video açıldı
        pb.chapters = chapters;
        if (chapters.length) this.logger.info('CHAPTER', `📑 ${chapters.length} bölüm bulundu: ${pb.title}`);
    }
}

module.exports = { ChapterService, normalizeChapters };

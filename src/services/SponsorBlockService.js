/**
 * SponsorBlockService — YouTube videolarında sponsor / tanıtım / "abone olun" kısımlarını atlar.
 *
 * Bölümler topluluk veritabanı SponsorBlock'tan gelir (https://github.com/ajayyy/SponsorBlock,
 * API: https://wiki.sponsor.ajay.app/w/API_Docs). Gizlilik için video kimliği gönderilmez:
 * kimliğin SHA-256 özetinin ilk 4 karakteri gönderilir, gelen listeden doğru video burada seçilir.
 *
 *   attach(pb)   oynatma başlayınca: YouTube videosuysa bölümleri getirir (pb.sponsor)
 *   tick()       her sn: ayar açıksa ve oynatma bir bölüme girdiyse sonuna sarar (dakikaya git ile)
 *
 * Ayar: config 'sponsorBlock' (varsayılan açık). Bölüm bulunamaz ya da ağ hatası olursa sessizce geçilir.
 */
const crypto = require('crypto');

const API = 'https://sponsor.ajay.app/api/skipSegments/';
/** Atlanan türler: sponsor, kanalın kendi tanıtımı, "abone olun / beğenin" hatırlatması */
const CATEGORIES = ['sponsor', 'selfpromo', 'interaction'];
const MIN_SEGMENT_SEC = 3;    // çok kısa bölüm için video yeniden başlatılmaz
const CACHE_MAX = 100;

/** YouTube adresinden 11 karakterlik video kimliği (değilse null) */
function youtubeId(url) {
    let u;
    try { u = new URL(String(url || '')); } catch (e) { return null; }
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        id = u.searchParams.get('v');
        const m = /^\/(?:shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname);
        if (!id && m) id = m[1];
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/** API cevabından bu videonun atlanacak bölümleri: [{ start, end, category }] sıralı */
function pickSegments(list, id) {
    const entry = (Array.isArray(list) ? list : []).find(v => v && v.videoID === id);
    if (!entry || !Array.isArray(entry.segments)) return [];
    return entry.segments
        .filter(s => s && (s.actionType || 'skip') === 'skip' && CATEGORIES.includes(s.category) && Array.isArray(s.segment))
        .map(s => ({ start: Number(s.segment[0]), end: Number(s.segment[1]), category: s.category }))
        .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end - s.start >= MIN_SEGMENT_SEC)
        .sort((a, b) => a.start - b.start);
}

class SponsorBlockService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   config: { get(k: string): any },
     *   seek: { seek(body: object): Promise<object> },
     *   fetchImpl?: typeof fetch,
     *   timers?: { setInterval: Function, clearInterval: Function },
     *   logger?: object
     * }} deps
     */
    constructor({ playback, config, seek, fetchImpl = (...a) => fetch(...a), timers = { setInterval, clearInterval }, logger = console }) {
        Object.assign(this, { playback, config, seek, fetchImpl, timers, logger });
        this.cache = new Map();
        this.busy = false;
        this._timer = null;
    }

    enabled() { return this.config.get('sponsorBlock') !== false; }

    start(intervalMs = 1000) {
        if (this._timer) return;
        this._timer = this.timers.setInterval(() => { this.tick().catch(e => this.logger.warn('SPONSOR', `Atlanamadı: ${e.message}`)); }, intervalMs);
        if (this._timer && this._timer.unref) this._timer.unref();
    }

    stop() {
        if (this._timer) this.timers.clearInterval(this._timer);
        this._timer = null;
    }

    /** Bir videonun bölümleri (önbellekli). Ağ hatasında [] döner ve önbelleğe alınmaz. */
    async segments(id) {
        if (this.cache.has(id)) return this.cache.get(id);
        const prefix = crypto.createHash('sha256').update(id).digest('hex').slice(0, 4);
        const url = `${API}${prefix}?categories=${encodeURIComponent(JSON.stringify(CATEGORIES))}`;
        let list = [];
        try {
            const r = await this.fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
            if (r.status === 404) list = [];            // bu özetle başlayan hiçbir videoda bölüm yok
            else if (!r.ok) throw new Error(`HTTP ${r.status}`);
            else list = await r.json();
        } catch (e) {
            this.logger.warn('SPONSOR', `Bölümler alınamadı: ${e.message}`);
            return [];
        }
        const segs = pickSegments(list, id);
        this.cache.set(id, segs);
        if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        return segs;
    }

    /** YouTube videosu başladıysa bölümleri oynatmaya ekler */
    async attach(pb) {
        if (!pb || !pb.seekable || !this.enabled()) return;
        const id = youtubeId(pb.sourceUrl);
        if (!id) return;
        const segs = await this.segments(id);
        if (this.playback.current !== pb) return;   // arada başka video açıldı
        pb.sponsor = segs;
        if (segs.length) this.logger.info('SPONSOR', `🧩 ${segs.length} atlanacak bölüm bulundu: ${pb.title}`);
    }

    /** Oynatma bir bölüme girdiyse sonuna sarar (her bölüm bir kez) */
    async tick() {
        const pb = this.playback.current;
        if (this.busy || !pb || !pb.isPlaying || !Array.isArray(pb.sponsor) || !pb.sponsor.length || !this.enabled()) return;
        const pos = this.playback.position(pb);
        const done = pb.sponsorDone || (pb.sponsorDone = []);
        const i = pb.sponsor.findIndex((s, k) => !done.includes(k) && pos >= s.start && pos < s.end - 2);
        if (i === -1) return;
        done.push(i);
        const seg = pb.sponsor[i];
        this.busy = true;
        try {
            this.logger.info('SPONSOR', `⏭️ ${seg.category} atlanıyor (${Math.round(seg.start)}–${Math.round(seg.end)} sn): ${pb.title}`);
            await this.seek.seek({ seconds: Math.ceil(seg.end) });
        } finally { this.busy = false; }
    }
}

module.exports = { SponsorBlockService, youtubeId, pickSegments, CATEGORIES };

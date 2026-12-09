/**
 * YouTubePlaylistService — YouTube oynatma listesi / Mix linki açılınca listenin kalanı izleme sırasına girer.
 *
 * YouTube'da bir şarkının "Mix"inden (watch?v=…&list=RD…) ya da bir oynatma listesinden kopyalanan link
 * yalnız o videoyu açar; liste okunmazsa şarkı bitince sıradakine geçilmez. Burada liste yt-dlp ile
 * (indirmeden) okunur, çalan videodan sonrakiler QueueService'e eklenir; geçişi sıra yapar.
 *
 *   onStarted(pb)   playback 'started' olayında çağrılır:
 *                   - listeli YouTube linki → listenin kalanı sıraya (önceki listeden kalanların yerine);
 *                     yalnız liste linkinde (playlist?list=…) ilk video çalar, ikinciden itibaren sıraya
 *                   - sıradan açılan liste şarkısı, listeden son şarkıysa ve liste bir Mix ise (RD…) Mix o
 *                     şarkıdan devam ettirilir (çalınanlar tekrar edilmez); YouTube'daki gibi sonsuz akar
 *                   - sıradan açılmayan başka bir yayın → listeden kalanlar sıradan çıkar
 *   tick()          her 5 sn: sıradaki liste şarkısı bitime 60 sn kala önceden hazırlanır (warm), geçiş hızlansın
 */
const { youtubeId, youtubeListId } = require('../YouTubeUrl');

const WATCH = (id) => `https://www.youtube.com/watch?v=${id}`;
/** YouTube'un kendi ürettiği, şarkıya göre uzayan listeler (Mix / radyo): RD… */
const isMix = (listId) => /^RD/.test(String(listId || ''));
const MAX_SEEN = 1000;

class YouTubePlaylistService {
    /**
     * @param {{
     *   playback: { current: object|null, position?: (pb: object) => number },
     *   queue: { items: object[], setPlaylist(listId: string, entries: object[]): number, dropPlaylist(): number },
     *   fetchList: (url: string) => Promise<Array<{ id: string, title: string }>>,
     *   warm?: (videoUrl: string) => any,    sıradaki şarkının akış adreslerini önceden çöz
     *   warmBeforeSec?: number, enabled?: () => boolean, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { enabled: () => true, warm: null, warmBeforeSec: 60, logger: console, ...deps });
        /** Sıraya konan liste: { listId, seen: Set<videoId> } (Mix devamında tekrar edilmesin) */
        this.active = null;
        this.warmed = null;
        this.refilling = false;
    }

    /** Sırada listeden gelen kaç video kaldı (şu an açılan, henüz sıradan çıkmamış olsa da sayılmaz) */
    left(pb) { return this.queue.items.filter(x => x.from && !(pb && x.videoUrl === pb.sourceUrl)).length; }

    /** @returns {Promise<number|null>} sıraya eklenen video sayısı (eklenmediyse null) */
    async onStarted(pb, { fromQueue = false } = {}) {
        const src = pb && typeof pb.sourceUrl === 'string' ? pb.sourceUrl : '';
        const listId = youtubeListId(src);
        const vid = youtubeId(src);
        if (listId && this.enabled()) return this.queueList(pb, listId, vid, src);
        if (fromQueue) return this.continueMix(pb, vid);
        // Elle başka bir şey açıldı: önceki listenin kalanı onun ardından çalmasın
        if (pb && !pb.ambient) { this.queue.dropPlaylist(); this.active = null; }
        return null;
    }

    /** Liste linki: listenin (çalan videodan sonraki) kalanı sıraya */
    async queueList(pb, listId, vid, src) {
        // Yalnız liste linki: ilk video şimdi çalıyor (yt-dlp --playlist-items 1), liste baştan okunur
        const url = vid ? `${WATCH(vid)}&list=${encodeURIComponent(listId)}` : src;
        const entries = await this.read(url);
        if (!entries || !this.stillPlaying(pb)) return null;
        let rest;
        if (vid) {
            const at = entries.findIndex(e => e.id === vid);
            rest = (at === -1 ? entries : entries.slice(at + 1)).filter(e => e.id !== vid);
        } else rest = entries.slice(1);
        this.active = { listId, seen: new Set([vid || (entries[0] && entries[0].id), ...rest.map(e => e.id)].filter(Boolean)) };
        return this.queue.setPlaylist(listId, rest.map(e => ({ videoUrl: WATCH(e.id), title: e.title })));
    }

    /** Mix'in son şarkısı sıradan açıldı: Mix bu şarkıdan devam ettirilir */
    async continueMix(pb, vid) {
        const a = this.active;
        if (!a || !vid || !isMix(a.listId) || !a.seen.has(vid) || this.left(pb) > 0 || this.refilling || !this.enabled()) return null;
        this.refilling = true;
        try {
            const entries = await this.read(`${WATCH(vid)}&list=${encodeURIComponent(a.listId)}`);
            if (!entries || !this.stillPlaying(pb) || this.active !== a) return null;
            const fresh = entries.filter(e => !a.seen.has(e.id));
            if (!fresh.length) { this.logger.info('QUEUE', 'Mix\'te çalınmamış şarkı kalmadı.'); return 0; }
            for (const e of fresh) a.seen.add(e.id);
            if (a.seen.size > MAX_SEEN) a.seen = new Set([...a.seen].slice(-MAX_SEEN));
            this.logger.info('QUEUE', `🔁 Mix devam ediyor: ${fresh.length} yeni şarkı.`);
            return this.queue.setPlaylist(a.listId, fresh.map(e => ({ videoUrl: WATCH(e.id), title: e.title })));
        } finally { this.refilling = false; }
    }

    async read(url) {
        try {
            return await this.fetchList(url);
        } catch (e) {
            this.logger.warn('QUEUE', `YouTube oynatma listesi okunamadı (yalnız bu video çalacak): ${e.message}`);
            return null;
        }
    }

    /** Liste okunurken başka bir şey açılmadıysa */
    stillPlaying(pb) {
        return !!this.playback.current && this.playback.current.startedAt === pb.startedAt;
    }

    /** Sıradaki liste şarkısını bitime yakın önceden hazırlar (her çalan için bir kez) */
    tick() {
        const pb = this.playback.current;
        const next = this.queue.items[0];
        if (!this.warm || !pb || !next || !next.from || !pb.duration || !pb.seekable || this.warmed === pb.startedAt) return false;
        if (!this.playback.position || this.playback.position(pb) < pb.duration - this.warmBeforeSec) return false;
        this.warmed = pb.startedAt;
        Promise.resolve().then(() => this.warm(next.videoUrl)).catch(() => {});
        return true;
    }

    start(intervalMs = 5000) {
        if (this._timer) return;
        this._timer = setInterval(() => { try { this.tick(); } catch (e) { this.logger.warn('QUEUE', e.message); } }, intervalMs);
        if (this._timer.unref) this._timer.unref();
    }
}

module.exports = { YouTubePlaylistService, isMix };

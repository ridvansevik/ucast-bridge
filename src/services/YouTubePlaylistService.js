/**
 * YouTubePlaylistService — YouTube oynatma listesi / Mix linki açılınca listenin kalanı izleme sırasına girer.
 *
 * YouTube'da bir şarkının "Mix"inden (watch?v=…&list=RD…) ya da bir oynatma listesinden kopyalanan link
 * yalnız o videoyu açar; liste okunmazsa şarkı bitince sıradakine geçilmez. Burada liste yt-dlp ile
 * (indirmeden) okunur, çalan videodan sonrakiler QueueService'e eklenir; geçişi sıra yapar.
 *
 *   onStarted(pb)   playback 'started' olayında çağrılır:
 *                   - listeli YouTube linki → listenin kalanı sıraya (önceki listeden kalanların yerine)
 *                   - sıradan açılmayan başka bir yayın → listeden kalanlar sıradan çıkar
 */
const { youtubeId, youtubeListId } = require('../YouTubeUrl');

const WATCH = (id) => `https://www.youtube.com/watch?v=${id}`;

class YouTubePlaylistService {
    /**
     * @param {{
     *   playback: { current: object|null },
     *   queue: { setPlaylist(listId: string, entries: object[]): number, dropPlaylist(): number },
     *   fetchList: (url: string) => Promise<Array<{ id: string, title: string }>>,
     *   enabled?: () => boolean, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, { enabled: () => true, logger: console, ...deps });
    }

    /** @returns {Promise<number|null>} sıraya eklenen video sayısı (liste yoksa null) */
    async onStarted(pb, { fromQueue = false } = {}) {
        const src = pb && typeof pb.sourceUrl === 'string' ? pb.sourceUrl : '';
        const listId = youtubeListId(src);
        const vid = youtubeId(src);
        if (!listId || !vid || !this.enabled()) {
            // Elle başka bir şey açıldı: önceki listenin kalanı onun ardından çalmasın
            if (!fromQueue && pb && !pb.ambient) this.queue.dropPlaylist();
            return null;
        }
        let entries;
        try {
            entries = await this.fetchList(`${WATCH(vid)}&list=${encodeURIComponent(listId)}`);
        } catch (e) {
            this.logger.warn('QUEUE', `YouTube oynatma listesi okunamadı (yalnız bu video çalacak): ${e.message}`);
            return null;
        }
        // Liste okunurken başka bir şey açıldıysa bu listeyi sıraya koyma
        if (!this.playback.current || this.playback.current.startedAt !== pb.startedAt) return null;
        const at = entries.findIndex(e => e.id === vid);
        const rest = (at === -1 ? entries : entries.slice(at + 1)).filter(e => e.id !== vid);
        return this.queue.setPlaylist(listId, rest.map(e => ({ videoUrl: WATCH(e.id), title: e.title })));
    }
}

module.exports = { YouTubePlaylistService };

/**
 * QueueService — izleme sırası: video bitince sıradaki kendiliğinden açılır.
 *
 * Panelden link (YouTube, film sitesi, .m3u8…) ya da bilgisayardaki dosya sıraya eklenir. Sıra
 * sunucuda tutulur (queue.json), bütün cihazlarda aynıdır; her değişiklikte sürüm artar.
 *
 *   tick()        her 5 sn: oynayan video bittiyse (konum tahmini, kapanış jeneriği biliniyorsa o)
 *                 20 sn geri sayım başlar, sonunda sıranın ilki açılır ve sıradan çıkar
 *   playNext(id)  sıradakini (ya da seçileni) hemen açar
 *   cancel()      geri sayımı iptal eder (sıra olduğu gibi kalır)
 *
 * YouTube oynatma listesi / Mix linki açılınca listenin kalanı sıraya eklenir (setPlaylist; kayıtlarda
 * from: liste kimliği). Bunlar arasında geri sayım kısadır (listCountdownMs); sıradan değil de elle
 * başka bir şey açılınca listeden gelenler sıradan çıkar (dropPlaylist).
 *
 * Sırada video varsa klasördeki "otomatik sonraki bölüm" yerine sıra kullanılır (AutoNextService
 * buna bakar). Video sonu belli değilse (canlı yayın, süresi bilinmeyen) kendiliğinden geçilmez;
 * panelden "Sıradakini aç" ile geçilir.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AppError } = require('../core/AppError');
const { EndWatch } = require('./EndWatch');

const MAX_ITEMS = 200;
const isWebUrl = (u) => /^https?:\/\/\S+$/i.test(u);
/** Önceki gönderimden yeni videoya taşınan ayarlar (dosyaya özgü olanlar: ses/altyazı seçimi taşınmaz) */
const CARRY = ['tvIp', 'quality', 'encoder', 'preset', 'mode', 'useFfmpeg', 'subSize', 'subStyle', 'dialogBoost', 'crop'];

/** Bağlantıdan / dosya yolundan okunur bir başlık */
function titleFor(videoUrl) {
    if (!isWebUrl(videoUrl)) return path.basename(videoUrl).replace(/\.[^.]+$/, '') || videoUrl;
    try {
        const u = new URL(videoUrl);
        const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
        return (u.hostname.replace(/^www\./, '') + (last && !/^watch$/i.test(last) ? ` · ${last.replace(/\.[^.]+$/, '')}` : '')).slice(0, 120);
    } catch (e) { return videoUrl.slice(0, 120); }
}

class QueueService {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   cast: { cast(body: object): Promise<object> },
     *   file?: string|null,                      null: diske yazılmaz (test)
     *   exists?: (p: string) => boolean,
     *   sleepUntilEnd?: () => boolean,           "bu bölüm bitince kapat" seçiliyse geçilmez
     *   titleOf?: (url: string) => (Promise<string>|null),  linkin gerçek adı (YouTube…; bilinmiyorsa null)
     *   now?: () => number, timers?: { setInterval: Function, clearInterval: Function },
     *   countdownMs?: number, listCountdownMs?: number, logger?: object
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            file: null, exists: (p) => fs.existsSync(p), sleepUntilEnd: () => false, titleOf: () => null,
            now: () => Date.now(), timers: { setInterval, clearInterval }, countdownMs: 20000, listCountdownMs: 5000, logger: console,
            ...deps
        });
        this.items = [];
        this.version = 0;
        /** @type {{ startedAt: number, dueAt: number }|null} */
        this.pending = null;
        this.handled = null;      // bu oynatma için karar verildi (iptal / açıldı)
        this.busy = false;
        this._timer = null;
        this.end = new EndWatch({ now: () => this.now() });
        this.load();
    }

    load() {
        if (!this.file) return;
        try {
            if (!fs.existsSync(this.file)) return;
            const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            this.items = (Array.isArray(data.items) ? data.items : [])
                .filter(x => x && typeof x.videoUrl === 'string' && x.id)
                .map(x => ({
                    id: String(x.id), videoUrl: x.videoUrl, title: String(x.title || titleFor(x.videoUrl)), addedAt: Number(x.addedAt) || 0,
                    ...(typeof x.from === 'string' && x.from ? { from: x.from } : {})
                }))
                .slice(0, MAX_ITEMS);
            this.version = Number(data.version) || 0;
        } catch (e) {
            this.logger.warn('QUEUE', `queue.json okunamadı, boş sırayla devam ediliyor: ${e.message}`);
        }
    }

    save() {
        this.version++;
        if (!this.file) return;
        try {
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ version: this.version, items: this.items }, null, 2));
            fs.renameSync(tmp, this.file);
        } catch (e) {
            this.logger.warn('QUEUE', `queue.json yazılamadı: ${e.message}`);
        }
    }

    list() { return { items: this.items.map(x => ({ ...x })), version: this.version }; }
    size() { return this.items.length; }

    /** Sıranın sonuna ekler. @returns eklenen kayıt */
    add({ videoUrl, title } = {}) {
        const v = typeof videoUrl === 'string' ? videoUrl.trim() : '';
        if (!v || v.length > 4000) throw new AppError('BAD_INPUT', 'Video linki ya da dosya yolu gerekli.', { status: 400 });
        if (!isWebUrl(v)) {
            if (!path.isAbsolute(v) || !this.exists(v)) {
                throw new AppError('BAD_INPUT', 'Bu bir video linki ya da bilgisayardaki bir dosya değil.', { status: 400, hint: 'http:// ya da https:// ile başlayan bir link yapıştırın veya Dosyalar\'dan bir video seçin.' });
            }
        }
        if (this.items.length >= MAX_ITEMS) throw new AppError('QUEUE_FULL', `Sırada en fazla ${MAX_ITEMS} video olabilir.`, { status: 409 });
        const given = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        const item = { id: crypto.randomBytes(6).toString('hex'), videoUrl: v, title: given || titleFor(v), addedAt: this.now() };
        this.items.push(item);
        this.save();
        if (!given && isWebUrl(v)) this.lookupTitle(item);
        this.logger.info('QUEUE', `➕ Sıraya eklendi (${this.items.length}. sırada): ${item.title}`);
        return item;
    }

    /** Ad verilmemiş linkin gerçek adı arka planda bulunur (bulunamazsa linkten çıkan ad kalır) */
    lookupTitle(item) {
        let job;
        try { job = this.titleOf(item.videoUrl); } catch (e) { job = null; }
        if (!job) return null;
        return Promise.resolve(job).then((t) => {
            const name = String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160);
            if (!name || !this.items.includes(item) || name === item.title) return;
            item.title = name;
            this.save();
        }).catch((e) => this.logger.warn('QUEUE', `Video adı alınamadı: ${e.message}`));
    }

    _index(id) {
        const i = this.items.findIndex(x => x.id === String(id));
        if (i === -1) throw new AppError('NOT_FOUND', 'Bu video sırada yok (başka cihazdan çıkarılmış olabilir).', { status: 404 });
        return i;
    }

    remove(id) {
        const [item] = this.items.splice(this._index(id), 1);
        this.save();
        return item;
    }

    /** Sırada yerini değiştirir (to: yeni sıra numarası, 0 = en başa) */
    move(id, to) {
        const i = this._index(id);
        const j = Math.max(0, Math.min(this.items.length - 1, Math.round(Number(to)) || 0));
        if (i !== j) {
            const [item] = this.items.splice(i, 1);
            this.items.splice(j, 0, item);
            this.save();
        }
        return this.list();
    }

    /**
     * Oynatma listesinin kalanını sıraya koyar: önceki listeden kalanlar çıkar, yenileri sona eklenir
     * (elle eklenenler yerinde kalır). @returns eklenen sayı
     */
    setPlaylist(listId, entries) {
        const before = this.items.length;
        this.items = this.items.filter(x => !x.from);
        const room = MAX_ITEMS - this.items.length;
        const add = (entries || []).filter(e => e && isWebUrl(e.videoUrl)).slice(0, Math.max(0, room)).map(e => ({
            id: crypto.randomBytes(6).toString('hex'), videoUrl: e.videoUrl,
            title: String(e.title || '').replace(/\s+/g, ' ').trim().slice(0, 160) || titleFor(e.videoUrl),
            addedAt: this.now(), from: String(listId)
        }));
        this.items.push(...add);
        if (add.length || this.items.length !== before) this.save();
        if (add.length) this.logger.info('QUEUE', `📃 Oynatma listesindeki ${add.length} video sıraya eklendi; şarkı / video bitince sıradaki açılacak.`);
        return add.length;
    }

    /** Oynatma listesinden gelenleri sıradan çıkarır (elle eklenenler kalır). @returns çıkarılan sayı */
    dropPlaylist() {
        const before = this.items.length;
        this.items = this.items.filter(x => !x.from);
        const n = before - this.items.length;
        if (n) {
            if (!this.items.length) this.pending = null;
            this.save();
            this.logger.info('QUEUE', `Oynatma listesinden kalan ${n} video sıradan çıkarıldı (başka bir şey açıldı).`);
        }
        return n;
    }

    clear() {
        if (!this.items.length) return;
        this.items = [];
        this.pending = null;
        this.save();
    }

    start(intervalMs = 5000) {
        if (this._timer) return;
        this._timer = this.timers.setInterval(() => { this.tick().catch(e => this.logger.warn('QUEUE', e.message)); }, intervalMs);
        if (this._timer && this._timer.unref) this._timer.unref();
    }

    stop() {
        if (this._timer) this.timers.clearInterval(this._timer);
        this._timer = null;
    }

    /** Arayüz için geri sayım { inSec, name } (yoksa null) */
    countdown(pb) {
        const p = this.pending && pb && this.pending.startedAt === pb.startedAt && this.items[0] ? this.pending : null;
        return p ? { inSec: Math.max(0, Math.ceil((p.dueAt - this.now()) / 1000)), name: this.items[0].title, queue: true } : null;
    }

    async tick() {
        const pb = this.playback.current;
        if (!pb || !this.items.length || this.busy || this.sleepUntilEnd()) { this.pending = null; return; }
        if (this.handled === pb.startedAt) return;
        if (this.pending && this.pending.startedAt === pb.startedAt) {
            if (this.now() >= this.pending.dueAt) {
                this.handled = pb.startedAt;
                this.pending = null;
                await this.playNext().catch(e => this.logger.error('QUEUE', `Sıradaki video açılamadı: ${e.message}`));
            }
            return;
        }
        if (!pb.isPlaying || !pb.seekable || !pb.duration) return;
        const pos = this.playback.position(pb);
        // Kapanış jeneriği biliniyorsa jenerikte; yoksa sona varıp birkaç sn geçince (VOD'da konum süreyi geçmez)
        const credits = pb.credits && pb.credits > pb.duration * 0.6;
        if (!this.end.reached(pb, pos, credits ? pb.credits : pb.duration, credits ? 0 : 5)) return;
        const wait = this.items[0].from ? this.listCountdownMs : this.countdownMs;
        this.pending = { startedAt: pb.startedAt, dueAt: this.now() + wait };
        this.logger.info('QUEUE', `⏭️ ${wait / 1000} sn sonra sıradaki açılacak: ${this.items[0].title}`);
    }

    cancel() {
        if (!this.pending) return false;
        this.handled = this.pending.startedAt;
        this.pending = null;
        this.logger.info('QUEUE', 'Sıradaki videonun açılması iptal edildi.');
        return true;
    }

    /**
     * Sıradakini (id verilirse o videoyu) TV'de açar ve sıradan çıkarır. Açılamazsa sırada kalır.
     * @returns {Promise<{ item: object, result: object }>}
     */
    async playNext(id) {
        if (!this.items.length) throw new AppError('QUEUE_EMPTY', 'Sırada video yok.', { status: 409 });
        const item = id !== undefined ? this.items[this._index(id)] : this.items[0];
        const last = this.playback.lastCast || {};
        const body = { videoUrl: item.videoUrl, title: item.title, resume: true };
        for (const k of CARRY) if (last[k] !== undefined) body[k] = last[k];
        this.busy = true;
        this.pending = null;
        try {
            const result = await this.cast.cast(body);
            const i = this.items.findIndex(x => x.id === item.id);
            if (i !== -1) { this.items.splice(i, 1); this.save(); }
            this.logger.success('QUEUE', `▶️ Sıradaki açıldı: ${item.title}${this.items.length ? ` (sırada ${this.items.length} video kaldı)` : ''}`);
            return { item, result };
        } finally { this.busy = false; }
    }
}

module.exports = { QueueService, titleFor };

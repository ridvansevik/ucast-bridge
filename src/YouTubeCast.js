/**
 * YouTubeCast — YouTube uygulamasındaki "Yansıt" (Cast) düğmesinde SunGate'in görünmesi.
 *
 * Akıllı TV'lerin YouTube uygulamasında listelendiği yöntem (DIAL + YouTube "Lounge"):
 * açık kaynak yt-cast-receiver kütüphanesi ağda "SunGate" adında bir YouTube TV'si yayınlar.
 * Telefondaki YouTube'da yansıt düğmesine basıp SunGate seçilince video kimliği buraya gelir;
 * video, panelden link yapıştırılmış gibi /api/cast ile (yt-dlp → FFmpeg) TV'ye gönderilir.
 * Duraklat / devam / ileri sar / ses / durdur telefondaki YouTube'dan yönetilir.
 *
 * Kütüphane ESM ve büyük olduğu için ana node_modules'a değil vendor/ytcr altına kurulur;
 * yoksa özellik sessizce kapalı kalır (sunucunun geri kalanı etkilenmez).
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const Logger = require('./Logger');
const { EndWatch } = require('./services/EndWatch');

const VENDOR = path.join(__dirname, '..', 'vendor', 'ytcr', 'node_modules', 'yt-cast-receiver', 'dist', 'index.js');
const STORE_FILE = require('./Paths').data('ytcast.json');

/** Kütüphaneyi bul: önce vendor/ytcr, sonra normal node_modules */
async function loadLib() {
    if (fs.existsSync(VENDOR)) return import(pathToFileURL(VENDOR).href);
    return import('yt-cast-receiver');
}

const YT_URL = (id) => `https://www.youtube.com/watch?v=${id}`;

/**
 * TV'nin ses seviyesi bilinemez (UCast okumaya izin vermiyor). Telefondaki kaydırıcının
 * değişimi kadar "ses +/−" tuşu gönderilir: YouTube kaydırıcısında ~5 birim ≈ 1 tuş.
 */
function volumeSteps(from, to) {
    const d = Math.round((to - from) / 5);
    return { key: d > 0 ? 'volume_up' : 'volume_down', count: Math.min(10, Math.abs(d)) };
}

class YouTubeCast {
    /**
     * @param {{ port: number, dialPort?: number, name?: string,
     *           getPlayback: () => object|null, positionOf: (pb: object) => number,
     *           handlers?: Record<string, (body: object) => Promise<object>> }} opts
     *   handlers: uç yerine doğrudan çağrılacak hizmetler ('/api/cast', '/api/seek'); verilmeyen uçlar HTTP ile çağrılır
     */
    constructor(opts) {
        this.opts = opts;
        this.receiver = null;
        this.player = null;
        this.status = { enabled: false, running: false, error: '', senders: [], videoId: null, title: '', available: null };
        this.pairing = { code: '', at: 0 };
        this._watch = null;
        this.end = new EndWatch({ graceMs: 3000 });
    }

    async api(pathname, body) {
        const direct = this.opts.handlers && this.opts.handlers[pathname];
        if (direct) return direct(body || {});
        const r = await fetch(`http://127.0.0.1:${this.opts.port}${pathname}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}), signal: AbortSignal.timeout(180000)
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data.success === false) throw new Error(data.error || `HTTP ${r.status}`);
        return data;
    }

    /** Şu an TV'de oynayan, YouTube yansıtmasıyla açılmış video mu? */
    ours() {
        const pb = this.opts.getPlayback();
        if (!pb || !this.player || !this.player.currentId) return null;
        const url = YT_URL(this.player.currentId);
        return pb.sourceUrl === url || pb.resumeKey === url ? pb : null;
    }

    async start() {
        if (this.receiver) return true;
        let lib;
        try {
            lib = await loadLib();
            this.status.available = true;
        } catch (e) {
            this.status.available = false;
            this.status.error = 'yt-cast-receiver kurulu değil (Islemler.bat › YouTube "Yansıt" bileşenini kur).';
            Logger.warn('YTCAST', this.status.error);
            return false;
        }
        const { default: YouTubeCastReceiver, Player, Constants, DataStore } = lib;
        const self = this;

        // Kimlik (pid, ekran kimliği) dosyada saklanır: her açılışta YouTube'da yeni bir "SunGate" çıkmasın
        class FileStore extends DataStore {
            read() { try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch { return {}; } }
            async set(key, value) {
                const d = this.read(); d[key] = value;
                try { fs.writeFileSync(STORE_FILE + '.tmp', JSON.stringify(d)); fs.renameSync(STORE_FILE + '.tmp', STORE_FILE); } catch (e) { }
            }
            async get(key) { const v = this.read()[key]; return v === undefined ? null : v; }
        }

        class SunGatePlayer extends Player {
            constructor() { super(); this.currentId = null; this.volume = { level: 50, muted: false }; this.duration = 0; }

            async doPlay(video, position) {
                this.currentId = video.id;
                self.status.videoId = video.id;
                const start = Math.floor(Number(position) || 0);
                Logger.info('YTCAST', `▶️ YouTube'dan yansıtma: ${video.id}${start > 1 ? ` (${start}. sn)` : ''}`);
                try {
                    const r = await self.api('/api/cast', { videoUrl: YT_URL(video.id), startTime: start > 1 ? start : 0, resume: false });
                    const pb = r.playback || {};
                    this.duration = pb.duration || 0;
                    self.status.title = pb.title || '';
                    return true;
                } catch (e) {
                    Logger.error('YTCAST', `YouTube videosu TV'ye gönderilemedi: ${e.message}`);
                    self.status.error = e.message;
                    return false;
                }
            }
            async doPause() { await self.api('/api/remote', { command: 'pause' }).catch(() => {}); return true; }
            async doResume() { await self.api('/api/remote', { command: 'play' }).catch(() => {}); return true; }
            async doStop() {
                const mine = !!self.ours();
                this.currentId = null; self.status.videoId = null; self.status.title = '';
                if (mine) await self.api('/api/remote', { command: 'stop' }).catch(() => {});
                return true;
            }
            async doSeek(position) {
                if (!self.ours()) return false;
                try { await self.api('/api/seek', { seconds: Math.floor(position) }); return true; }
                catch (e) { Logger.warn('YTCAST', `İleri/geri sarılamadı: ${e.message}`); return false; }
            }
            async doSetVolume(v) {
                const prev = this.volume;
                if (v.muted !== prev.muted) await self.api('/api/remote', { command: 'mute' }).catch(() => {});
                else if (v.level !== prev.level) {
                    const s = volumeSteps(prev.level, v.level);
                    for (let i = 0; i < s.count; i++) {
                        await self.api('/api/remote', { command: s.key }).catch(() => {});
                        await new Promise(r => setTimeout(r, 120));
                    }
                }
                this.volume = { level: v.level, muted: v.muted };
                return true;
            }
            async doGetVolume() { return this.volume; }
            async doGetPosition() { const pb = self.ours(); return pb ? self.opts.positionOf(pb) : 0; }
            async doGetDuration() { const pb = self.ours(); return (pb && pb.duration) || this.duration || 0; }
        }

        this.player = new SunGatePlayer();
        this.receiver = new YouTubeCastReceiver(this.player, {
            dial: { port: this.opts.dialPort || 8009 },
            device: { name: this.opts.name || 'SunGate', screenName: `YouTube on ${this.opts.name || 'SunGate'}`, brand: 'SunGate Cast', model: 'UCast' },
            app: { mutePolicy: Constants.MUTE_POLICIES.PRESERVE_VOLUME_LEVEL, enableAutoplayOnConnect: true },
            dataStore: new FileStore(),
            logLevel: Constants.LOG_LEVELS.WARN
        });
        this.receiver.on('senderConnect', (s) => {
            Logger.success('YTCAST', `📱 YouTube bağlandı: ${s.name || s.device?.name || 'telefon'}`);
            this.refreshSenders();
        });
        this.receiver.on('senderDisconnect', (s) => {
            Logger.info('YTCAST', `YouTube bağlantısı kapandı: ${s.name || 'telefon'}`);
            this.refreshSenders();
        });
        this.receiver.on('error', (e) => { this.status.error = e.message; Logger.warn('YTCAST', `Hata: ${e.message}`); });
        try {
            // Ağ / güvenlik duvarı sorununda sonsuza kadar beklemesin
            await Promise.race([
                this.receiver.start(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('20 sn içinde başlamadı (güvenlik duvarı 8009 portunu engelliyor olabilir)')), 20000).unref())
            ]);
        } catch (e) {
            this.status.error = `Başlatılamadı: ${e.message}`;
            Logger.error('YTCAST', this.status.error);
            this.receiver = null;
            return false;
        }
        this.status.running = true;
        this.status.error = '';
        Logger.success('YTCAST', `📺 YouTube yansıtma açık: telefonda YouTube → yansıt düğmesi → "${this.opts.name || 'SunGate'}"`);

        // Video bitince sıradakine geç (YouTube'un otomatik oynatması / oynatma listesi);
        // panelden başka bir şey açıldıysa YouTube'a "durdu" bildir.
        const { PLAYER_STATUSES } = Constants;
        this._watch = setInterval(async () => {
            const p = this.player;
            if (!p || !p.currentId) return;
            const st = p.status;
            const pb = this.ours();
            if (!pb) {
                if (st === PLAYER_STATUSES.PLAYING || st === PLAYER_STATUSES.PAUSED) {
                    p.currentId = null; this.status.videoId = null;
                    await p.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
                }
                return;
            }
            const dur = pb.duration || p.duration;
            // VOD'da konum tahmini süreyi geçmez: sona varınca birkaç sn beklenir (EndWatch)
            if (st === PLAYER_STATUSES.PLAYING && dur > 0 && this.end.reached(pb, this.opts.positionOf(pb), dur, 3)) {
                Logger.info('YTCAST', '⏭️ Video bitti, YouTube sırasındaki sonrakine geçiliyor.');
                await p.pause().catch(() => {});
                await p.next().catch(() => {});
            }
        }, 3000);
        if (this._watch.unref) this._watch.unref();
        return true;
    }

    refreshSenders() {
        try {
            this.status.senders = (this.receiver.getConnectedSenders() || []).map(s => s.name || (s.device && s.device.name) || 'YouTube');
        } catch { this.status.senders = []; }
    }

    async stop() {
        clearInterval(this._watch); this._watch = null;
        this.stopPairing();
        if (this.receiver) { try { await this.receiver.stop(); } catch (e) { } }
        this.receiver = null; this.player = null;
        this.status.running = false; this.status.senders = [];
    }

    /** "TV koduyla bağla": YouTube → Ayarlar → TV'de izle → TV koduyla bağla (keşif çalışmazsa) */
    startPairing() {
        if (!this.receiver) return false;
        if (this._pairing) return true;
        const svc = this.receiver.getPairingCodeRequestService();
        svc.on('response', (code) => { this.pairing = { code: String(code).replace(/(\d{3})(?=\d)/g, '$1 '), at: Date.now() }; });
        svc.on('error', (e) => { this.pairing = { code: '', at: 0, error: e.message }; this._pairing = null; });
        svc.start();
        this._pairing = svc;
        // 10 dk sonra kendiliğinden dur (kod her 5 dk değişir)
        setTimeout(() => this.stopPairing(), 10 * 60000).unref?.();
        return true;
    }

    stopPairing() {
        if (this._pairing) { try { this._pairing.stop(); } catch (e) { } }
        this._pairing = null;
    }

    view() {
        if (this.receiver) this.refreshSenders();
        return { ...this.status, pairing: this._pairing ? this.pairing : null };
    }
}

module.exports = YouTubeCast;
module.exports.volumeSteps = volumeSteps;

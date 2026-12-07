/**
 * TvPresence — TV gerçekten izliyor mu?
 *
 * TV kendi kumandasıyla kapatılınca sunucuya haber gelmez: oynatma kaydı "oynuyor" kalır, izleme
 * istatistikleri saymaya devam eder, "sonraki bölüm" kapalı TV'ye gönderilir. Bu hizmet iki işarete bakar:
 *   • Yayını TV sunucudan çekiyorsa (FFmpeg, parça parça film, aktarıcı): TV'nin adresinden gelen istekler.
 *     Açık bağlantı yoksa ve bir süredir istek gelmiyorsa TV yayını çekmeyi bırakmıştır.
 *   • TV'nin ağa her birkaç saniyede attığı "açığım" sinyali (UCast beacon). Bu oynatma sırasında görülmüş
 *     ve sonra kesilmişse TV kapanmıştır. (Sinyal hiç gelmiyorsa — ör. güvenlik duvarı — kullanılmaz.)
 *
 * TV yoksa oynatma DURAKLATILMIŞ sayılır (konum TV'nin gittiği ana sabitlenir, istatistik saymaz);
 * TV yayını yeniden çekmeye başlarsa kendiliğinden devam eder. Uzun süre (stopMs) dönmezse oynatma
 * 'tv-off' nedeniyle biter ve bilgisayardaki işler (FFmpeg vb.) durdurulur.
 *
 * Kumandadan / panelden duraklatılmış oynatmaya dokunulmaz (sadece kendi duraklattığını sürdürür).
 */
const BROADCAST = '255.255.255.255';

const normIp = (a) => String(a || '').replace(/^::ffff:/i, '');

class TvPresence {
    /**
     * @param {{
     *   playback: import('./PlaybackService').PlaybackService,
     *   devices?: () => Array<{ ip: string, lastSeen?: number }>,
     *   resolveIp?: () => string,
     *   onGone?: (pb: object) => void,
     *   now?: () => number, logger?: object,
     *   idleMs?: number, beaconStaleMs?: number, stopMs?: number
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            devices: () => [], resolveIp: () => '', onGone: null, now: () => Date.now(), logger: console,
            idleMs: 120000,          // sunucudan yayın çeken TV bu kadar istek atmazsa yok sayılır
            beaconStaleMs: 90000,    // "açığım" sinyali bu kadar gelmezse TV kapalı sayılır
            stopMs: 30 * 60000       // TV bu kadar dönmezse oynatma biter
        }, deps);
        /** ip → { open, last } */
        this.ips = new Map();
        /** oynatma kaydı → { served, away, autoPaused } */
        this.state = new WeakMap();
    }

    /** Express ara katmanı: her isteğin kaynağı ve açık bağlantı sayısı (uzun süren canlı yayın bağlantısı dahil) */
    track(req, res) {
        const ip = normIp(req.socket && req.socket.remoteAddress);
        if (!ip) return;
        let r = this.ips.get(ip);
        if (!r) {
            if (this.ips.size > 200) this.ips.clear(); // ev ağında olmaz; yine de sınırsız büyümesin
            r = { open: 0, last: 0 };
            this.ips.set(ip, r);
        }
        r.open++;
        r.last = this.now();
        let done = false;
        res.on('close', () => {
            if (done) return;
            done = true;
            r.open = Math.max(0, r.open - 1);
            r.last = this.now();
        });
    }

    _tvIp(pb) {
        const ip = normIp(pb.tvIp);
        if (ip && ip !== BROADCAST) return ip;
        try { return normIp(this.resolveIp()); } catch (e) { return ''; }
    }

    /**
     * TV ne zamandan beri yok? null: TV izliyor ya da bilinmiyor.
     * @returns {null|{ since: number, why: 'idle'|'beacon' }}
     */
    away(pb) {
        const now = this.now();
        const ip = this._tvIp(pb);
        if (!ip) return null;
        const st = this._st(pb);
        const r = this.ips.get(ip);
        // Bu oynatmada TV sunucudan bir şey istedi mi? (doğrudan internetten oynatılan yayında istemez)
        if (r && (r.open > 0 || r.last >= pb.startedAt)) st.served = true;
        let res = null;
        if (st.served && r && r.open === 0) {
            const last = Math.max(r.last, pb.startedAt || 0);
            if (now - last > this.idleMs) res = { since: last, why: 'idle' };
        }
        let dev = null;
        try { dev = (this.devices() || []).find((d) => d && normIp(d.ip) === ip); } catch (e) { dev = null; }
        const seen = dev && Number(dev.lastSeen);
        // Sinyal bu oynatma sırasında görülmüş ve kesilmiş olmalı (hiç gelmiyorsa bir şey söylemez)
        if (seen && seen >= (pb.startedAt || 0) && now - seen > this.beaconStaleMs) {
            if (!res || seen < res.since) res = { since: seen, why: 'beacon' };
        }
        // TV hâlâ bağlıysa (canlı yayın bağlantısı açık) sinyal tek başına yetmez
        if (res && res.why === 'beacon' && r && r.open > 0) return null;
        return res;
    }

    _st(pb) {
        let s = this.state.get(pb);
        if (!s) { s = { served: false, away: null, autoPaused: false }; this.state.set(pb, s); }
        return s;
    }

    /** Düzenli çağrılır (15 sn): duraklatır / sürdürür / bitirir */
    check() {
        const pb = this.playback.current;
        if (!pb) return null;
        const st = this._st(pb);
        const a = this.away(pb);
        const now = this.now();
        if (a) {
            if (!st.away) {
                st.away = a;
                const min = Math.round((now - a.since) / 60000);
                this.logger.info('PRESENCE', a.why === 'beacon'
                    ? `📴 TV'den ${min || 1} dakikadır sinyal gelmiyor (kapanmış görünüyor); oynatma duraklatıldı sayılıyor.`
                    : `📴 TV ${min || 1} dakikadır yayını çekmiyor (kapanmış ya da durdurulmuş); oynatma duraklatıldı sayılıyor.`);
            }
            pb.tvAway = a.why; // panel "TV kapalı görünüyor" yazar
            if (pb.isPlaying) {
                this.playback.pause(a.since);
                st.autoPaused = true;
            }
            // Panelden / kumandadan duraklatılmış oynatma sadece TV gerçekten kapandıysa (sinyal yok) biter
            if (now - st.away.since >= this.stopMs && (st.autoPaused || a.why === 'beacon')) {
                this.logger.info('PRESENCE', `⏹️ TV ${Math.round(this.stopMs / 60000)} dakikadır yok; oynatma bitti sayıldı.`);
                if (typeof this.onGone === 'function') {
                    try { this.onGone(pb); } catch (e) { this.logger.warn('PRESENCE', e.message); }
                }
                if (this.playback.current === pb) this.playback.stop('tv-off');
                return 'gone';
            }
            return 'away';
        }
        if (st.away) {
            st.away = null;
            delete pb.tvAway;
            if (st.autoPaused && !pb.isPlaying) {
                this.playback.resume();
                this.logger.info('PRESENCE', '📺 TV yayını yeniden çekiyor; oynatma sürüyor.');
            }
            st.autoPaused = false;
        }
        return 'on';
    }

    start(ms = 15000) {
        if (this._iv) return;
        this._iv = setInterval(() => {
            try { this.check(); } catch (e) { this.logger.warn('PRESENCE', e.message); }
        }, ms);
        if (this._iv.unref) this._iv.unref();
    }
}

module.exports = { TvPresence, normIp };

/**
 * TvService — Sungate TV kutusuyla konuşmanın tek kapısı.
 *
 * Sorumlulukları:
 *   • Hangi TV'ye gidileceği: istekte verilen → son kullanılan / keşfedilen → ayarlardaki
 *     ("son kullanılan TV" eskiden global.LAST_TV_IP'deydi; artık bu sınıfın durumu)
 *   • Keşif (UCast beacon, UDP 8998) ve cihaz bilgisi (komut portu, uydu kanal portu)
 *   • Komutlar: video / müzik / resim / M3U oynatma, kumanda tuşu, ham şifreli paket
 *
 * Protokolün kendisi (şifreleme, paket biçimi, UDP) "taşıyıcı"dadır; bugün src/NetworkUtils.js.
 * Taşıyıcı dışarıdan verilir: testte sahte taşıyıcıyla TV'ye hiçbir şey gitmez, ileride başka bir
 * taşıyıcı (ör. HTTP /api/connet) aynı arayüzle takılabilir. Arayüz ve paket biçimi:
 * docs/TV_Protokolu.md (telefon uygulaması mobil/.../Ucast.java aynı sözleşmeyi uygular).
 *
 * Taşıyıcı arayüzü (NetworkUtils'in statik fonksiyonları):
 *   castToTV(ip, url, title, port, downUrl) · castMusicToTV(ip, url, title) · castImageToTV(ip, url, title)
 *   castM3uToTV(ip, url, title) · sendKeyToTV(ip, key) · sendRawPayload(ip, payload, port)
 *   discoverTVs(ms) · getDiscoveredDevices() · resolveTvPort(ip) · getLocalIp(ip) · IR_COMMANDS
 *   onDevice(fn) (isteğe bağlı)
 */
const { AppError } = require('../core/AppError');

const BROADCAST = '255.255.255.255';
const isBroadcast = (ip) => !ip || ip === BROADCAST;

class TvService {
    /**
     * @param {{ transport: object, config: { get(k: string): any, update?(o: object): object }, logger?: object }} deps
     */
    constructor({ transport, config, logger = console }) {
        if (!transport) throw new TypeError('TvService: transport gerekli');
        this.transport = transport;
        this.config = config;
        this.logger = logger;
        this._lastIp = '';
        // Yeni görülen TV: henüz bir TV seçilmemişse o kullanılır
        if (typeof transport.onDevice === 'function') {
            this._unsubscribe = transport.onDevice((dev) => { if (isBroadcast(this._lastIp) && dev && dev.ip) this._lastIp = dev.ip; });
        }
    }

    static get BROADCAST() { return BROADCAST; }

    /** Son kullanılan / keşfedilen TV (boş olabilir) */
    get lastIp() { return this._lastIp; }
    set lastIp(ip) { this._lastIp = typeof ip === 'string' ? ip.trim() : ''; }

    /**
     * Komutun gideceği TV: istekte verilen → son kullanılan → ayarlardaki → fallback.
     * @param {string} [requested]
     * @param {{ fallback?: string }} [opts] '255.255.255.255' verilirse ağın tamamına gönderilir
     */
    resolveIp(requested, { fallback = '' } = {}) {
        const ip = typeof requested === 'string' ? requested.trim() : '';
        return ip || this._lastIp || this.config.get('defaultTvIp') || fallback;
    }

    /**
     * Video gönderirken hedef TV'yi seçer ve hatırlar:
     *   • adres verilmişse ayarlara kaydedilir (bu bilgisayarın kendi adresi 127.x hariç)
     *   • hiç adres yoksa ağda 2 sn TV aranır; bulunursa kaydedilir, bulunmazsa boş/broadcast döner
     *     (taşıyıcı bu durumda ağdaki tüm adreslere gönderir)
     * @throws {AppError} BAD_TV_IP — adres geçersizse
     */
    async chooseTarget(requested) {
        let ip = typeof requested === 'string' ? requested.trim() : '';
        if (!ip) {
            ip = this._lastIp || this.config.get('defaultTvIp') || '';
        } else if (!isBroadcast(ip)) {
            if (/^127\./.test(ip)) {
                // Kaydedilirse sonraki tüm gönderimler TV yerine bilgisayara gider
                this.logger.warn('SERVER', `TV adresi ${ip} bu bilgisayarın kendisi; ayarlara kaydedilmedi.`);
            } else {
                try { this.config.update({ defaultTvIp: ip }); } catch (e) {
                    throw new AppError('BAD_TV_IP', `Geçersiz TV adresi: ${ip}`, { hint: 'TV adresi 192.168.1.52 gibi bir IPv4 adresi olmalı.' });
                }
                this._lastIp = ip;
            }
        }
        if (isBroadcast(ip)) {
            this.logger.info('SERVER', '🔍 Hedef TV IP belirtilmemiş. Ağda UCast TV aranıyor (UDP 8998)...');
            const found = await this.discover(2000);
            if (found.length) {
                const dev = found[0];
                ip = dev.ip;
                this._lastIp = ip;
                try { this.config.update({ defaultTvIp: ip }); } catch (e) { /* kaydedilemese de kullanılır */ }
                this.logger.success ? this.logger.success('SERVER', `🎯 TV bulundu ve kaydedildi: ${ip} (${dev.name || 'SunGate'})`) : this.logger.info('SERVER', `TV bulundu: ${ip}`);
            } else {
                this.logger.warn('SERVER', '⚠️ TV bulunamadı! UDP Kör Atış (Sweep) yöntemine dönülüyor...');
            }
        }
        return ip;
    }

    // ─── Keşif ve cihaz bilgisi ───
    /** Şimdiye kadar görülen cihazlar */
    devices() { return this.transport.getDiscoveredDevices(); }
    /** Bir TV'nin beacon bilgisi (komut portu, uydu kanal portu…) ya da null */
    device(ip) { return this.devices().find(d => d.ip === ip) || null; }
    /** Ağda açık TV'leri arar (son 30 sn'de sinyal verenler) */
    async discover(timeoutMs = 3000) { return (await this.transport.discoverTVs(timeoutMs)) || []; }
    /** TV'nin komut portu (beacon'dan; yoksa 9098) */
    portOf(ip) { return this.transport.resolveTvPort(ip); }
    /** Bu bilgisayarın, TV ile aynı ağdaki adresi (TV'nin bize bağlanacağı adres) */
    localIpFor(ip) { return this.transport.getLocalIp(ip && !isBroadcast(ip) ? ip : null); }

    // ─── Kumanda ───
    commands() { return Object.keys(this.transport.IR_COMMANDS); }
    hasCommand(key) { return Object.prototype.hasOwnProperty.call(this.transport.IR_COMMANDS, key); }

    /** @throws {AppError} UNKNOWN_COMMAND */
    assertCommand(key) {
        if (!this.hasCommand(key)) throw new AppError('UNKNOWN_COMMAND', `Bilinmeyen kumanda komutu: ${String(key).slice(0, 40)}`, { hint: 'Geçerli komutların listesi: /api/remote/commands' });
    }

    /** @throws {AppError} UNKNOWN_COMMAND */
    sendKey(ip, key) {
        this.assertCommand(key);
        return this.transport.sendKeyToTV(ip, key);
    }

    // ─── Oynatma komutları ───
    /** Video oynat. Çok uzun adresler (> 700 karakter) için downUrl kısa yönlendirme adresidir. */
    play(ip, url, title = 'SunGate Video', { downUrl = null, port = null } = {}) {
        return this.transport.castToTV(ip, url, title, port, downUrl);
    }
    playMusic(ip, url, title) { return this.transport.castMusicToTV(ip, url, title); }
    showImage(ip, url, title) { return this.transport.castImageToTV(ip, url, title); }
    sendPlaylist(ip, url, title) { return this.transport.castM3uToTV(ip, url, title); }
    /** Hazır şifrelenmiş paket (uydu kanal komutları gibi özel durumlar) */
    sendRaw(ip, payload, port = null) { return this.transport.sendRawPayload(ip, payload, port); }

    dispose() { if (this._unsubscribe) this._unsubscribe(); }
}

module.exports = { TvService };

/**
 * GuestAccess — misafir modu: panel şifresini bilmeyen telefon, TV'deki karekodu okutunca yalnız küçük bir
 * kumandaya (/misafir) ulaşır: duraklat, ses ve (izin varsa) favori kanallar.
 *
 * Yalnız panel şifresi açıkken anlamlıdır; şifresiz panelde ağdaki herkes zaten tam yetkilidir.
 *  - Karekoddaki adres bir anahtar taşır (/misafir?k=…). Okutan telefona 24 saatlik imzalı oturum verilir.
 *  - "Yenile" anahtarı değiştirir: eski karekod da açık misafir oturumları da geçersiz olur.
 * Kayıt: veri/misafir.json
 */
const fs = require('fs');
const crypto = require('crypto');

const SESSION_MS = 24 * 3600 * 1000;
/** Misafirin basabildiği tuşlar */
const KEYS = ['play', 'pause', 'volume_up', 'volume_down', 'mute'];
const CHANNEL_KEYS = ['channel_up', 'channel_down'];

const same = (a, b) => {
    const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class GuestAccess {
    /** @param {{ file: string, pinEnabled: () => boolean, now?: () => number }} deps */
    constructor({ file, pinEnabled, now = Date.now }) {
        Object.assign(this, { file, pinEnabled, now, on: false, channels: true, key: '' });
        try {
            const d = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (typeof d.key === 'string' && d.key.length >= 20) Object.assign(this, { on: d.on === true, channels: d.channels !== false, key: d.key });
        } catch (e) { /* dosya yok: kapalı */ }
    }

    get active() { return this.on && !!this.key && this.pinEnabled(); }

    /** @param {{ on?: boolean, channels?: boolean, reset?: boolean }} o */
    set({ on, channels, reset } = {}) {
        const next = {
            on: typeof on === 'boolean' ? on : this.on,
            channels: typeof channels === 'boolean' ? channels : this.channels,
            key: reset === true || !this.key ? crypto.randomBytes(16).toString('base64url') : this.key
        };
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
        fs.renameSync(tmp, this.file);
        Object.assign(this, next);
        return this.view();
    }

    view() { return { on: this.on, channels: this.channels, active: this.active }; }

    url(ip, port) { return `http://${ip}:${port}/misafir?k=${this.key}`; }
    checkKey(k) { return this.active && typeof k === 'string' && same(k, this.key); }

    _sign(text) { return crypto.createHmac('sha256', this.key).update(text).digest('base64url').slice(0, 32); }

    /** Karekodu okutan telefonun oturumu: "bitiş.imza" */
    issue() {
        const exp = String(this.now() + SESSION_MS);
        return `${exp}.${this._sign('oturum:' + exp)}`;
    }
    cookieHeader() { return `sg_guest=${this.issue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}`; }

    /** İstek geçerli bir misafirden mi? */
    ok(req) {
        if (!this.active) return false;
        const m = /(?:^|;\s*)sg_guest=(\d{1,16})\.([\w-]{32})(?:;|$)/.exec((req.headers && req.headers.cookie) || '');
        return !!m && Number(m[1]) > this.now() && same(m[2], this._sign('oturum:' + m[1]));
    }

    /** Misafirin ulaşabildiği uçlar; bunun dışındaki her adres kapalıdır */
    static allows(path) { return /^\/api\/guest\/(state|key|channel)$/.test(path); }

    canPress(command) { return KEYS.includes(command) || (this.channels && CHANNEL_KEYS.includes(command)); }

    /** Kanalın kimliği: adresi (içinde IPTV şifresi olabilir) misafire verilmez */
    channelId(url) { return this._sign('kanal:' + url).slice(0, 16); }
}

module.exports = { GuestAccess };

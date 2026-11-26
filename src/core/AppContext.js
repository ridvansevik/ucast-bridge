/**
 * AppContext — uygulamanın paylaşılan hizmetlerini tutan kap (basit bağımlılık enjeksiyonu).
 *
 * server.js her şeyi tek dosyada global değişkenlerle tutuyordu. Yeni modüller global'e
 * dokunmaz: ihtiyaç duydukları hizmeti bu kaptan ister. Böylece
 *   • bir modül test edilirken sahte hizmet verilebilir (ör. sahte ayarlar, sahte rehber),
 *   • ileride aynı hizmetler HTTP olmadan da kullanılabilir (ör. komut satırı, başka bir arayüz).
 *
 * Kullanım:
 *   const ctx = new AppContext({ config: ConfigManager, logger: Logger, errors: { sendError, handleError, contextOf } });
 *   ctx.register('epg', new Epg({...}));
 *   ctx.get('epg').nowNext(...)
 */
class AppContext {
    /**
     * @param {{ config: { get(key: string): any }, logger: object, errors: { sendError: Function, handleError: Function, contextOf?: Function } }} deps
     */
    constructor({ config, logger, errors }) {
        if (!config || typeof config.get !== 'function') throw new TypeError('AppContext: config.get gerekli');
        if (!errors || typeof errors.sendError !== 'function' || typeof errors.handleError !== 'function') throw new TypeError('AppContext: errors.sendError / handleError gerekli');
        this.config = config;
        this.logger = logger || console;
        this.errors = { contextOf: () => '', ...errors };
        this.services = new Map();
    }

    /** Hizmeti adıyla kaydeder ve geri döndürür (aynı adı iki kez kaydetmek hatadır) */
    register(name, service) {
        if (this.services.has(name)) throw new Error(`AppContext: "${name}" zaten kayıtlı`);
        this.services.set(name, service);
        return service;
    }

    /** Kayıtlı hizmet; yoksa hata (yanlış yazılmış adlar sessizce undefined dönmesin) */
    get(name) {
        if (!this.services.has(name)) throw new Error(`AppContext: "${name}" hizmeti kayıtlı değil`);
        return this.services.get(name);
    }

    has(name) { return this.services.has(name); }
}

module.exports = { AppContext };

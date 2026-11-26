/**
 * RouteModule — bir konunun API uçlarını bir arada tutan temel sınıf.
 *
 * Her konu (IPTV, Xtream, TV rehberi…) bu sınıftan türeyen bir sınıftır:
 *
 *   class OrnekRoutes extends RouteModule {
 *       routes(r) {
 *           r.get('/api/ornek', this.handle(async (req, res) => {
 *               res.json({ success: true, deger: this.ctx.get('ornek').oku() });
 *           }));
 *       }
 *   }
 *   new OrnekRoutes(ctx).mount(app);
 *
 * • İstek işleyicileri sadece HTTP işini yapar (girdi kontrolü + cevap); asıl iş hizmet sınıflarındadır.
 * • handle() async işleyicilerdeki beklenmeyen hataları yakalar ve anlaşılır JSON hatasına çevirir
 *   (Express 4 reddedilen Promise'leri kendisi yakalamaz; eskiden her uç try/catch yazıyordu).
 * • mount() uçları ayrı bir Router'a koyar; server.js'de eski yerine eklendiği için ara katmanların
 *   (güvenlik, şifre, gövde ayrıştırma) sırası değişmez.
 */
const express = require('express');
const { AppError } = require('./AppError');

class RouteModule {
    /** @param {import('./AppContext').AppContext} ctx */
    constructor(ctx) {
        if (new.target === RouteModule) throw new TypeError('RouteModule doğrudan kullanılmaz; türetin.');
        this.ctx = ctx;
    }

    /** Alt sınıf uçlarını burada tanımlar. @param {import('express').Router} router */
    routes(router) { // eslint-disable-line no-unused-vars
        throw new Error(`${this.constructor.name}.routes() yazılmamış`);
    }

    /** Uçları bir Router'a koyup uygulamaya bağlar */
    mount(app) {
        const router = express.Router();
        this.routes(router);
        app.use(router);
        return router;
    }

    /** Async işleyici sarmalayıcı: hata → handleError (veya alt sınıfın onError'u) */
    handle(fn) {
        return (req, res, next) => {
            Promise.resolve()
                .then(() => fn.call(this, req, res, next))
                .catch((err) => this.onError(err, req, res));
        };
    }

    /**
     * Varsayılan hata cevabı: AppError olduğu gibi (durum + kod + ipucu), diğerleri genel hata yolundan.
     * Alt sınıflar kendi hata türleri için geçersiz kılabilir.
     */
    onError(err, req, res) {
        if (AppError.is(err)) return this.fail(res, err.status, err.message, { code: err.code, hint: err.hint, detail: err.detail });
        this.ctx.errors.handleError(res, err, req ? this.ctx.errors.contextOf(req) : '');
    }

    /** Kısayol: anlaşılır hata cevabı */
    fail(res, status, message, extra) {
        return this.ctx.errors.sendError(res, status, message, extra);
    }
}

module.exports = { RouteModule };

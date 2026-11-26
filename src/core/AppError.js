/**
 * AppError — kullanıcıya gösterilecek, beklenen hatalar (yanlış girdi, bulunamadı, çakışma…).
 *
 * Hizmetler HTTP bilmez ama "bu 400'lük bir hata" diyebilmelidir. AppError HTTP durumunu,
 * makinece okunur kodu ve kullanıcıya ipucunu taşır; RouteModule bunu olduğu gibi JSON'a çevirir.
 * Beklenmeyen hatalar (Error) ise genel hata yolundan (handleError) geçer.
 *
 *   throw new AppError('BAD_INPUT', 'Süre 0 ile 600 dakika arasında olmalı.');
 *   throw new AppError('SLEEP_NO_END', 'Şu an sonu belli bir video oynatılmıyor.', { status: 409, hint: '…' });
 */
class AppError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     * @param {{ status?: number, hint?: string, detail?: string }} [opts]
     */
    constructor(code, message, { status = 400, hint, detail } = {}) {
        super(message);
        this.name = 'AppError';
        this.code = code;
        this.status = status;
        if (hint) this.hint = hint;
        if (detail) this.detail = detail;
    }

    /** AppError ya da aynı biçimde (status + code) işaretlenmiş hata mı? */
    static is(err) {
        return !!err && (err instanceof AppError || (Number.isInteger(err.status) && err.status >= 400 && err.status < 600 && typeof err.code === 'string'));
    }
}

module.exports = { AppError };

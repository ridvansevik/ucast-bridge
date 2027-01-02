/**
 * JsonGzip — büyük API cevaplarını sıkıştırarak gönderir (15 bin kanallık liste: 2,3 MB → 0,2 MB).
 *
 * Yalnız res.json ile giden büyük cevaplar; küçükler ve yayın (HLS, TS, dosya) olduğu gibi kalır.
 * Aynı bilgisayardaki tarayıcıya sıkıştırılmaz: ağ beklemesi yok, işlemciye boşuna yük olur.
 */
const zlib = require('zlib');

const MIN_CHARS = 16 * 1024;
const LOOPBACK = /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/;

function jsonGzip({ minChars = MIN_CHARS, isLocal = (req) => LOOPBACK.test(req.socket.remoteAddress || '') } = {}) {
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'POST') return next();
        if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '') || isLocal(req)) return next();
        const plain = res.json;
        res.json = function (value) {
            res.json = plain;
            const text = JSON.stringify(value);
            const send = (body) => {
                if (!res.get('Content-Type')) res.set('Content-Type', 'application/json; charset=utf-8');
                return res.send(body);
            };
            if (text === undefined || text.length < minChars || res.get('Content-Encoding')) return text === undefined ? plain.call(res, value) : send(text);
            // Seviye 1: bu metinde 6 ile neredeyse aynı boyut, yarı sürede; sıkıştırma ana iş parçacığını bekletmez
            zlib.gzip(text, { level: 1 }, (err, buf) => {
                if (res.headersSent || res.destroyed) return;
                if (err) return send(text);
                res.set('Content-Encoding', 'gzip');
                res.vary('Accept-Encoding');
                send(buf);
            });
            return res;
        };
        next();
    };
}

module.exports = { jsonGzip };

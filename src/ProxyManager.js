/**
 * ProxyManager — Proxy Store ve Route Yöneticisi
 * 
 * TV'nin devasa YouTube/FFMPEG linklerini açamaması sorununu çözer.
 * Kısa proxy linkleri oluşturur ve Express route'unu yönetir.
 * UCast standart /video/:id ve /proxy/:id rotalarını destekler.
 * Transcoding gerektiğinde TranscodeEngine'e devreder.
 */

const https = require('https');
const http = require('http');
const Logger = require('./Logger');
const MediaHeaders = require('./MediaHeaders');

class ProxyManager {
    /**
     * @param {import('./TranscodeEngine')} transcodeEngine - FFMPEG transcoding motoru
     */
    constructor(transcodeEngine) {
        /** @private */
        this._store = Object.create(null);
        /** @private */
        this._transcodeEngine = transcodeEngine;
    }

    /**
     * Yeni bir proxy kaydı oluşturur ve benzersiz ID döner.
     * @param {string} [ext='.mp4'] - Dosya uzantısı
     * @returns {string} Benzersiz proxy ID'si (Örn: '1717200000000.mp4')
     */
    createId(ext = '.mp4') {
        return Date.now().toString() + ext;
    }

    /**
     * Proxy store'a veri ekler.
     * @param {string} id - Proxy ID
     * @param {object|string} data - Akış verisi
     */
    store(id, data) {
        this._store[id] = data;
    }

    /**
     * Proxy store'dan veri siler.
     * @param {string} id - Proxy ID
     */
    remove(id) {
        delete this._store[id];
    }

    /**
     * Proxy store'dan veri okur.
     * @param {string} id - Proxy ID
     * @returns {object|string|undefined}
     */
    get(id) {
        return this._store[id];
    }

    /**
     * Verinin FFMPEG transcoding gerektirip gerektirmediğini kontrol eder.
     * @param {object|string} data
     * @returns {boolean}
     * @private
     */
    _needsTranscoding(data) {
        return typeof data === 'object'
            && (data.type === 'youtube' || data.type === 'generic_ffmpeg');
    }

    /**
     * Express uygulamasına `/proxy/:id` ve `/video/:id` route'larını kaydeder.
     * @param {import('express').Application} app - Express uygulaması
     */
    registerRoute(app) {
        const handleRequest = (req, res) => {
            let id = req.params.id;
            let data = this.get(id);

            // Eğer .mp4 veya uzantısız haliyle kayıtlıysa bul
            if (!data && id.endsWith('.mp4')) {
                data = this.get(id.replace(/\.mp4$/, ''));
            } else if (!data) {
                data = this.get(id + '.mp4');
            }

            if (!data) {
                return res.status(404).send('Video bağlantısı zaman aşımına uğradı veya bulunamadı.');
            }

            // Transcoding gerekiyorsa FFMPEG motoruna devret
            if (this._needsTranscoding(data)) {
                this._transcodeEngine.handleRequest(data, req, res);
                return;
            }

            // Doğrudan proxy (HTTPS/HTTP pipe)
            const targetUrl = typeof data === 'string' ? data : data.video;
            this._pipeStream(targetUrl, req, res);
        };

        app.get('/proxy/:id', handleRequest);
        app.get('/video/:id', handleRequest);
    }

    /**
     * Hedef URL'den gelen veriyi doğrudan TV'ye pipe eder.
     * @param {string} targetUrl - Kaynak video URL'si
     * @param {import('http').IncomingMessage} req
     * @param {import('http').ServerResponse} res
     * @private
     */
    _pipeStream(targetUrl, req, res) {
        const options = {
            // Tarayıcı eklentisinin bildirdiği gerçek başlıklar (oturum çerezi vb.) varsa eklenir
            headers: MediaHeaders.merge({
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            }, targetUrl)
        };

        // TV ileri/geri sarma isteyebilir (Range header)
        if (req.headers.range) {
            options.headers['Range'] = req.headers.range;
        }

        const protocol = targetUrl.startsWith('https') ? https : http;

        const upstreamReq = protocol.get(targetUrl, options, (streamRes) => {
            // DLNA ve UCast uyumluluk başlıkları
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('transferMode.dlna.org', 'Streaming');
            res.writeHead(streamRes.statusCode, streamRes.headers);
            streamRes.on('error', () => res.destroy());
            streamRes.pipe(res);
        });
        upstreamReq.on('error', (e) => {
            Logger.error('PROXY', `Kaynağa bağlanılamadı: ${e.message}`);
            // Başlıklar gönderildiyse artık hata kodu yazılamaz; bağlantıyı kapat
            if (res.headersSent) res.destroy();
            else res.status(502).send('Kaynağa bağlanılamadı');
        });
        // TV bağlantıyı kesince kaynaktan indirmeyi de bırak
        res.on('close', () => upstreamReq.destroy());
    }
}

module.exports = ProxyManager;

const os = require('os');
const path = require('path');
const fs = require('fs');
const Logger = require('./Logger');

// İndirilen parçaların tutulduğu geçici klasör
const TORRENT_TMP_DIR = path.join(os.tmpdir(), 'sungate-torrent');

// Uzantıya göre MIME tipi (TV'nin oynatıcıyı doğru seçmesi için)
const MIME_TYPES = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.avi': 'video/x-msvideo',
    '.mov': 'video/quicktime',
    '.wmv': 'video/x-ms-wmv',
    '.flv': 'video/x-flv',
    '.ts': 'video/mp2t',
    '.mpg': 'video/mpeg',
    '.mpeg': 'video/mpeg'
};

const VIDEO_EXTS = new Set(Object.keys(MIME_TYPES));

class TorrentEngine {
    constructor() {
        this.activeEngine = null;
        this.activeFile = null;
        this.metadata = null;
        /** @private Her start() çağrısının kimliği; eski zamanlayıcılar yenisine dokunmasın */
        this._session = 0;
        /** @private Bekleyen start() promise'ini sonuçlandırmak için */
        this._pendingReject = null;

        // Önceki çalıştırmalardan kalan indirmeleri temizle (disk dolmasın)
        TorrentEngine.cleanTempDir();
    }

    /** Geçici torrent klasörünü tamamen siler. */
    static cleanTempDir() {
        try {
            if (fs.existsSync(TORRENT_TMP_DIR)) {
                fs.rmSync(TORRENT_TMP_DIR, { recursive: true, force: true });
                Logger.info('TORRENT', `🧹 Eski torrent önbelleği temizlendi: ${TORRENT_TMP_DIR}`);
            }
        } catch (e) {
            Logger.warn('TORRENT', `Torrent önbelleği temizlenemedi: ${e.message}`);
        }
    }

    /** Dosya adına göre Content-Type döndürür. */
    static getMimeType(fileName) {
        return MIME_TYPES[path.extname(fileName || '').toLowerCase()] || 'application/octet-stream';
    }

    /**
     * Magnet linkini alır ve torrent-stream motorunu başlatır.
     * @param {string} magnetURI
     * @returns {Promise<Object>} İndirme bilgileri (başlık, boyut vb.)
     */
    start(magnetURI) {
        return new Promise((resolve, reject) => {
            this.stop(); // Önceki açık olanı kapat (bekleyen isteği de iptal eder)

            const session = ++this._session;
            let settled = false;
            const finish = (fn, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (this._pendingReject === rejectThis) this._pendingReject = null;
                fn(value);
            };
            const rejectThis = (err) => finish(reject, err);
            this._pendingReject = rejectThis;

            // 30 saniye içinde hazır olmazsa timeout ver (sadece BU oturum için)
            const timer = setTimeout(() => {
                if (session !== this._session || this.metadata) return;
                rejectThis(new Error('Torrent metadata alımı zaman aşımına uğradı. Magnet linkinde yeterli seeder olmayabilir.'));
                this.stop();
            }, 30000);

            Logger.info('TORRENT', `🧲 Torrent motoru başlatılıyor...`);

            let engine;
            try {
                // Açılışta değil, ilk torrentte yüklenir (açılışı ≈0,2 sn uzatıyordu)
                engine = require('torrent-stream')(magnetURI, {
                    connections: 100, // Eş sayısı
                    uploads: 10,
                    path: TORRENT_TMP_DIR, // Geçici dizin
                    trackers: [
                        'udp://tracker.opentrackr.org:1337/announce',
                        'udp://open.stealth.si:80/announce',
                        'udp://tracker.torrent.eu.org:451/announce',
                        'udp://exodus.desync.com:6969/announce',
                        'udp://open.demonii.com:1337/announce'
                    ]
                });
            } catch (err) {
                return rejectThis(err);
            }
            this.activeEngine = engine;

            engine.on('error', (err) => {
                Logger.error('TORRENT', `Torrent motoru hatası: ${err.message}`);
                if (session === this._session && !this.metadata) {
                    rejectThis(err);
                    this.stop();
                }
            });

            // Motor hazır olduğunda (metadata çekildiğinde)
            engine.on('ready', () => {
                if (session !== this._session) return; // Bu arada başka torrent başlatıldı

                Logger.success('TORRENT', '✅ Torrent verisi alındı. Dosyalar taranıyor...');

                if (!engine.files || engine.files.length === 0) {
                    rejectThis(new Error('Torrent içinde dosya bulunamadı.'));
                    return this.stop();
                }

                // Önce video dosyaları arasından en büyüğünü seç (yoksa herhangi bir en büyük dosya)
                const videos = engine.files.filter(f => VIDEO_EXTS.has(path.extname(f.name).toLowerCase()));
                const candidates = videos.length > 0 ? videos : engine.files;
                const largestFile = candidates.reduce((a, b) => (b.length > a.length ? b : a));

                // Diğer dosyaları indirme (sadece filmi çek)
                engine.files.forEach(f => { if (f !== largestFile) f.deselect(); });

                this.activeFile = largestFile;
                this.activeFile.select();

                this.metadata = {
                    infoHash: engine.infoHash,
                    title: this.activeFile.name,
                    length: this.activeFile.length,
                    mimeType: TorrentEngine.getMimeType(this.activeFile.name)
                };

                Logger.success('TORRENT', `🎬 Seçilen dosya: ${this.metadata.title} (${(this.metadata.length / 1024 / 1024).toFixed(2)} MB)`);
                finish(resolve, this.metadata);
            });
        });
    }

    /**
     * İstek atılan infoHash geçerliyse dosya objesini döner
     */
    getFile(infoHash) {
        if (this.metadata && this.metadata.infoHash === infoHash) {
            return this.activeFile;
        }
        return null;
    }

    /**
     * Torrent'in anlık indirme durumunu döner
     */
    getStatus() {
        if (!this.activeEngine) return null;

        return {
            infoHash: this.metadata?.infoHash,
            downloadSpeed: this.activeEngine.swarm.downloadSpeed(), // byte/s
            downloaded: this.activeEngine.swarm.downloaded, // toplam byte
            length: this.metadata ? this.metadata.length : 0,
            peers: this.activeEngine.swarm.wires.length
        };
    }

    /**
     * Aktif torrent'i durdurur, indirilen parçaları diskten siler
     */
    stop() {
        // Hâlâ metadata bekleyen bir start() varsa sonuçlandır (HTTP isteği asılı kalmasın)
        if (this._pendingReject) {
            const rejectPending = this._pendingReject;
            this._pendingReject = null;
            rejectPending(new Error('Torrent iptal edildi (yeni bir torrent başlatıldı veya durduruldu).'));
        }

        if (this.activeEngine) {
            Logger.info('TORRENT', '🛑 Aktif torrent durduruluyor...');
            const engine = this.activeEngine;
            this.activeEngine = null;
            this.activeFile = null;
            this.metadata = null;
            // remove(): indirilen parçaları siler, destroy(): bağlantıları kapatır
            try {
                engine.remove(() => {
                    engine.destroy(() => {});
                });
            } catch (e) {
                try { engine.destroy(() => {}); } catch (e2) {}
            }
        }
    }
}

module.exports = TorrentEngine;

const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');

// 1 & 2: Optimizasyon - Array yerine Set ve fonksiyon dışı statik tanımlama
// Sunucunun TV'ye sunabildiği tüm video türleri (server.js STREAMABLE_EXTS ile uyumlu)
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.avi', '.ts', '.mov', '.wmv', '.flv', '.webm', '.mpg', '.mpeg']);
const ALLOWED_SUB_EXTS = new Set(['.srt', '.vtt', '.ass']);

// 6: Merkezi filtreleme fonksiyonu
const isHiddenOrSystem = (name) => {
    return name.startsWith('$') || name.startsWith('.') || name === 'System Volume Information';
};

// 7 & 8: Doğal sıralama: "Bölüm 2", "Bölüm 10"dan önce gelir; Türkçe harfler (ç, ğ, ı, ö, ş, ü)
// alfabedeki yerinde sıralanır. Collator bir kez oluşturulur (her karşılaştırmada değil).
const collator = new Intl.Collator('tr', { numeric: true, sensitivity: 'base' });
const fastSort = (a, b) => collator.compare(a.name, b.name);

class FileBrowser {
    /**
     * Windows bilgisayarlardaki erişilebilir disk sürücülerini bulur (C:\, D:\ vb.)
     * @returns {Promise<string[]>} Sürücü yolları dizisi
     */
    static async getDrives() {
        const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ';

        // 3: Promise.all ve filter kombinasyonu
        const checks = letters.split('').map(async (letter) => {
            const drive = `${letter}:\\`;
            try {
                // 4: Windows'da access yerine opendir/readdir daha kesindir ancak access daha performanslıdır.
                // CD-ROM gibi medyasız sürücülerin access'i geçip sonradan hata vermemesi için basit bir okuma denemesi daha sağlıklıdır.
                const dir = await fs.promises.opendir(drive);
                await dir.close();
                return drive;
            } catch (e) {
                return null;
            }
        });

        const results = await Promise.all(checks);
        return results.filter(drive => drive !== null);
    }

    /**
     * Verilen dizindeki dosyaları ve klasörleri listeler.
     * Güvenlik ve temizlik için sistem dosyalarını gizler ve sadece medyaları gösterir.
     * @param {string} dirPath Okunacak dizin yolu
     * @returns {Promise<Array>} Dosya ve klasör listesi
     */
    static async listDirectory(dirPath) {
        try {
            Logger.info('BROWSER', `Klasör okunuyor: ${dirPath}`);
            const items = await fs.promises.readdir(dirPath, { withFileTypes: true });

            // 8: Klasörler ve dosyalar ayrı ayrı toplanır (Sıralama maliyetini düşürmek için)
            const directories = [];
            const files = [];

            for (const item of items) {
                // 9: Symlink / Reparse Point kontrolü (Sonsuz döngüyü engeller)
                if (item.isSymbolicLink()) continue;

                // 6: Gizli / Sistem dosyası kontrolü
                if (isHiddenOrSystem(item.name)) continue;

                const fullPath = path.join(dirPath, item.name);

                // 5: withFileTypes (Dirent) kullanıldığı için ekstra stat atılmaz, çok hızlıdır.
                if (item.isDirectory()) {
                    directories.push({
                        name: item.name,
                        path: fullPath,
                        type: 'directory'
                    });
                } else if (item.isFile()) {
                    const ext = path.extname(item.name).toLowerCase();
                    // 2: includes() yerine çok daha hızlı olan Set.has()
                    if (ALLOWED_VIDEO_EXTS.has(ext)) {
                        files.push({
                            name: item.name,
                            path: fullPath,
                            type: 'video',
                            ext: ext
                        });
                    } else if (ALLOWED_SUB_EXTS.has(ext)) {
                        files.push({
                            name: item.name,
                            path: fullPath,
                            type: 'subtitle',
                            ext: ext
                        });
                    }
                }
            }

            // 7 & 8: Dosya ve klasörleri kendi içlerinde sıralayıp birleştir (önce klasörler).
            directories.sort(fastSort);
            files.sort(fastSort);

            return [...directories, ...files];
        } catch (error) {
            // Asıl hatayı (ENOENT/EPERM vb.) koru: ApiError bunu anlaşılır mesaja çevirir
            throw error;
        }
    }
}

module.exports = FileBrowser;

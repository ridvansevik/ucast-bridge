/**
 * LocalNet — bilgisayarın ağ kartları, kısa süreli bellekle.
 *
 * Windows'ta os.networkInterfaces() ≈8 ms sürer ve o sırada sunucu başka iş yapamaz; panel durumu
 * sordukça birkaç kez çağrılıyordu. Ağ değişince (uyanma, Wi-Fi) liste en geç 3 sn içinde yenilenir.
 */
const os = require('os');

const TTL_MS = 3000;
let cached = null, at = 0, source = null;

/** os.networkInterfaces() ile aynı biçim; dönen nesne değiştirilmemeli */
function interfaces() {
    const now = performance.now();
    // source: testler işlevi değiştirince eski liste kullanılmasın
    if (!cached || now - at > TTL_MS || source !== os.networkInterfaces) {
        source = os.networkInterfaces;
        cached = os.networkInterfaces();
        at = now;
    }
    return cached;
}

module.exports = { interfaces };

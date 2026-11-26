/**
 * Crypto — UCast Dinamik XOR & Obfuscation Şifreleme Motoru
 * 
 * ═══════════════════════════════════════════════════════════════════
 * TERSİNE MÜHENDİSLİK ANALİZİ (libnative_lib.so / UCast APK)
 * ═══════════════════════════════════════════════════════════════════
 * 
 * 1. Orijinal Android C++ kütüphanesi (libnative_lib.so) içindeki
 *    `U_Cast_ENcode_Buf` ve `U_Cast_Decode_Buf` fonksiyonları ARM64 
 *    ve ARMv7 assembly düzeyinde tersine mühendislikle çözüldü.
 * 
 * 2. Algoritmanın Çalışma Mantığı:
 *    - Şifreleme (ENCODE):
 *      a) 11 karakter uzunluğunda rastgele bir alfanümerik anahtar üretilir.
 *      b) Düz metin JSON baytları bu 11 baytlık anahtar ile döngüsel XOR'lanır:
 *         cipher[i] = plain[i] ^ key[i % 11]
 *      c) XOR'lanmış baytlar Base64 formatına çevrilir.
 *      d) Üretilen 11 baytlık anahtar Base64 metninin SONUNA eklenir.
 *      e) Byte Swapping (Obfuscation):
 *         - str[0] ile str[len - 1] yer değiştirilir.
 *         - str[2] ile str[len - 3] yer değiştirilir.
 *      f) Başına "json=" öneki eklenerek TV'ye gönderilir.
 * 
 *    - Şifre Çözme (DECODE):
 *      a) "json=" öneki kaldırılır.
 *      b) Byte Swapping tersine çevrilir:
 *         - str[0] <-> str[len - 1]
 *         - str[2] <-> str[len - 3]
 *      c) Son 11 karakter dinamik XOR anahtarı olarak ayrılır.
 *      d) Kalan baştaki metin Base64 decode edilir.
 *      e) Base64 çözülmüş baytlar anahtar ile XOR'lanarak orijinal JSON elde edilir.
 * 
 * ═══════════════════════════════════════════════════════════════════
 */

const nodeCrypto = require('crypto');
class Crypto {
    static CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

    /**
     * Rastgele 11 karakterlik ASCII/Alfanümerik XOR anahtarı üretir.
     * @returns {string} 11 karakterlik anahtar
     */
    static generateKey() {
        let key = '';
        const len = Crypto.CHARSET.length;
        for (let i = 0; i < 11; i++) {
            key += Crypto.CHARSET.charAt(nodeCrypto.randomInt(len));
        }
        return key;
    }

    /**
     * UCast protokolü için çift swap obfuscation uygular.
     * str[0] <-> str[len - 1]
     * str[2] <-> str[len - 3]
     * @param {string} str 
     * @returns {string}
     */
    static swapBytes(str) {
        if (!str || str.length < 4) return str;
        const arr = str.split('');
        const len = arr.length;

        // Swap 0 and len - 1
        const t0 = arr[0];
        arr[0] = arr[len - 1];
        arr[len - 1] = t0;

        // Swap 2 and len - 3
        const t2 = arr[2];
        arr[2] = arr[len - 3];
        arr[len - 3] = t2;

        return arr.join('');
    }

    /**
     * Herhangi bir JSON metnini SunGate TV'nin anlayacağı UCast formatında şifreler.
     * @param {string} jsonStr - Şifrelenecek JSON metni
     * @param {string} [customKey] - İsteğe bağlı özel 11 bayt anahtar (test amaçlı)
     * @returns {string} Şifreli payload ("json=" + swapped(b64 + key))
     */
    static encrypt(jsonStr, customKey = null) {
        if (typeof jsonStr !== 'string') {
            jsonStr = JSON.stringify(jsonStr);
        }

        const key = (customKey && customKey.length === 11) ? customKey : Crypto.generateKey();
        // UTF-8 baytlarına çevir (ş, ğ, ı, – gibi karakterler tek bayta sığmaz)
        const plainBytes = Buffer.from(jsonStr, 'utf8');
        const cipherBytes = Buffer.alloc(plainBytes.length);

        for (let i = 0; i < plainBytes.length; i++) {
            cipherBytes[i] = plainBytes[i] ^ key.charCodeAt(i % 11);
        }

        const b64 = cipherBytes.toString('base64');
        const rawPayload = b64 + key;
        const obfuscated = Crypto.swapBytes(rawPayload);

        return 'json=' + obfuscated;
    }

    /**
     * TV'den veya ağdan gelen UCast şifreli payload'u çözer.
     * @param {string} payload - "json=..." formatında şifreli payload
     * @returns {string} Çözülmüş orijinal JSON metni
     */
    static decrypt(payload) {
        if (!payload || typeof payload !== 'string') return '';

        let s = payload.trim();
        if (s.startsWith('json=')) {
            s = s.slice(5);
        }

        if (s.length < 15) return '';

        // Obfuscation swap'ını geri al (simetrik işlem)
        const unswapped = Crypto.swapBytes(s);

        // Son 11 bayt dinamik XOR anahtarıdır
        const key = unswapped.slice(-11);
        const b64 = unswapped.slice(0, -11);

        try {
            const cipherBytes = Buffer.from(b64, 'base64');
            const plainBytes = Buffer.alloc(cipherBytes.length);

            for (let i = 0; i < cipherBytes.length; i++) {
                plainBytes[i] = cipherBytes[i] ^ key.charCodeAt(i % 11);
            }

            // TV (Android) metni UTF-8 bayt olarak şifreler; Türkçe karakterler için UTF-8 çöz
            return plainBytes.toString('utf8');
        } catch (e) {
            return '';
        }
    }

    /**
     * Şifreleme motorunun doğruluğunu sınar (Self-Test).
     * Hem round-trip testi hem de gerçek TV yakalama paketiyle doğrular.
     * @returns {boolean}
     */
    static selfTest() {
        // 1. Gerçek yakalanmış TV beacon paketi doğrulama testi
        const realCaptured = 'json=RxQaMBQ9SXBzKCRWa0EyGCsfFWR9YHkWGHMPPRk5OCM8Fg4WY1doSWZzPw1EW0YlW2JSemh0fhZBQTgdelFoYnViDQ0MZUFgW2h9biFAVUA0W2JaNw==444QyXkJZLT';
        const decodedBeacon = Crypto.decrypt(realCaptured);

        if (!decodedBeacon.includes('dvb_ucast_512M') || !decodedBeacon.includes('9098')) {
            console.error('[CRYPTO SELF-TEST] ❌ Gerçek TV beacon çözme testi başarısız!');
            console.error('  Çözülen:', decodedBeacon);
            return false;
        }

        // 2. Roundtrip testi
        const sample = JSON.stringify({
            url: "http://192.168.1.50:3000/video/sample.mp4",
            name: "Test Yayını – Şampiyonlar Ligi ğüçöİ",
            len: 41,
            type: "video",
            use: "play"
        });

        const enc = Crypto.encrypt(sample);
        const dec = Crypto.decrypt(enc);

        if (dec !== sample) {
            console.error('[CRYPTO SELF-TEST] ❌ Round-trip testi başarısız!');
            return false;
        }

        return true;
    }

    /**
     * TV'ye video oynatma komutu oluşturur.
     * @param {string} videoUrl - Oynatılacak videonun URL'si
     * @param {string} [title='SunGate Video'] - Video başlığı
     * @returns {string} Şifreli payload
     */
    static buildPlayPayload(videoUrl, title = 'SunGate Video') {
        if (!videoUrl || typeof videoUrl !== 'string') {
            throw new Error('Crypto.buildPlayPayload: videoUrl boş veya geçersiz!');
        }

        const json = JSON.stringify({
            url: videoUrl,
            name: title,
            len: videoUrl.length,
            type: "video",
            use: "play"
        });
        return Crypto.encrypt(json);
    }

    /**
     * TV'ye uzun video URL'leri (> 700 karakter) için UCast "/down/" yönlendirme komutu oluşturur.
     * WebPlayActivity.java (satır 785): new SendToUcastBean(str, "down", title, "video")
     * @param {string} downUrl - TV'nin HTTP GET yapacağı yerel /down/<token> URL'si
     * @param {string} [title='SunGate Video'] - Video başlığı
     * @returns {string} Şifreli payload
     */
    static buildDownPayload(downUrl, title = 'SunGate Video') {
        if (!downUrl || typeof downUrl !== 'string') {
            throw new Error('Crypto.buildDownPayload: downUrl boş veya geçersiz!');
        }

        const json = JSON.stringify({
            url: downUrl,
            name: title,
            len: downUrl.length,
            type: "video",
            use: "down"
        });
        return Crypto.encrypt(json);
    }

    /**
     * TV'ye müzik/ses oynatma komutu oluşturur.
     * @param {string} audioUrl - Oynatılacak sesin URL'si
     * @param {string} [title='SunGate Audio'] - Ses başlığı
     * @returns {string} Şifreli payload
     */
    static buildMusicPayload(audioUrl, title = 'SunGate Audio') {
        if (!audioUrl || typeof audioUrl !== 'string') throw new Error('Crypto.buildMusicPayload: audioUrl geçersiz!');
        return Crypto.encrypt(JSON.stringify({
            url: audioUrl,
            name: title,
            len: audioUrl.length,
            type: "music",
            use: "play"
        }));
    }

    /**
     * TV'ye resim gösterme komutu oluşturur.
     * UCast protokolünde resim tipi "imag" olarak tanımlıdır.
     * @param {string} imageUrl - Gösterilecek resmin URL'si
     * @param {string} [title='SunGate Image'] - Resim başlığı
     * @returns {string} Şifreli payload
     */
    static buildImagePayload(imageUrl, title = 'SunGate Image') {
        if (!imageUrl || typeof imageUrl !== 'string') throw new Error('Crypto.buildImagePayload: imageUrl geçersiz!');
        return Crypto.encrypt(JSON.stringify({
            url: imageUrl,
            name: title,
            len: imageUrl.length,
            type: "imag",
            use: "play"
        }));
    }

    /**
     * TV'ye IPTV M3U listesi indirme komutu oluşturur.
     * @param {string} m3uUrl - M3U dosyasının URL'si
     * @param {string} [title='SunGate IPTV'] - Liste başlığı
     * @returns {string} Şifreli payload
     */
    static buildM3uPayload(m3uUrl, title = 'SunGate IPTV') {
        if (!m3uUrl || typeof m3uUrl !== 'string') throw new Error('Crypto.buildM3uPayload: m3uUrl geçersiz!');
        return Crypto.encrypt(JSON.stringify({
            url: m3uUrl,
            name: title,
            len: m3uUrl.length,
            type: "m3u",
            use: "down"
        }));
    }

    /**
     * TV'ye kumanda tuşu (IR) komutu oluşturur.
     * @param {string} irCommand - IR komutu yolu (örn: "/api/ir/pause")
     * @returns {string} Şifreli payload
     */
    static buildKeyPayload(irCommand) {
        if (!irCommand || typeof irCommand !== 'string') {
            throw new Error('Crypto.buildKeyPayload: irCommand boş veya geçersiz!');
        }

        const json = JSON.stringify({
            url: irCommand,
            name: "",
            len: irCommand.length,
            type: "key",
            use: "post"
        });
        return Crypto.encrypt(json);
    }
}

module.exports = Crypto;

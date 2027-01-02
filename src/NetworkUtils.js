/**
 * NetworkUtils — Ağ Yardımcıları ve SunGate/UCast Cihaz Yönetimi (UDP)
 * 
 * Bilgisayarın yerel IP adresini bulmak, ağdaki SunGate (UCast) cihazlarını
 * UDP Port 8998 beacon dinleyicisi ile otomatik keşfetmek ve TV'ye
 * dinamik şifrelenmiş UCast komutları (oynatma, IR kumanda vb.) göndermek için kullanılır.
 */

const os = require('os');
const LocalNet = require('./LocalNet');
const dgram = require('dgram');
const Logger = require('./Logger');
const Crypto = require('./Crypto');

class NetworkUtils {
    static TV_PORT = 9098;       // Varsayılan SunGate komut portu (s_port)
    static BEACON_PORT = 8998;   // SunGate/UCast periyodik yayın portu (k3.a.f6825e)

    /** @type {Map<string, { ip: string, name: string, s_port: number, uuid: string, version: string, lastSeen: number }>} */
    static discoveredDevices = new Map();

    /** @type {dgram.Socket|null} */
    static _beaconSocket = null;

    /** Yeni cihaz bulununca çağrılacaklar (bkz. onDevice) */
    static deviceListeners = new Set();

    /**
     * Ağda yeni bir TV görülünce haber verir.
     * @param {(dev: { ip: string, name: string, s_port: number }) => void} fn
     * @returns {() => void} aboneliği bırakır
     */
    static onDevice(fn) {
        NetworkUtils.deviceListeners.add(fn);
        return () => NetworkUtils.deviceListeners.delete(fn);
    }

    /**
     * UCast uygulamasının RemoteFragment.java dosyasından çıkarılmış
     * tüm IR (Infra-Red) kumanda komutları.
     */
    static IR_COMMANDS = {
        // ▶ Oynatma Kontrolleri
        play:           '/api/ir/play',
        pause:          '/api/ir/pause',
        stop:           '/api/ir/stop',
        fast_forward:   '/api/ir/fast_forward',
        rewind:         '/api/ir/rewind',
        next:           '/api/ir/next',
        previous:       '/api/ir/previous',
        record:         '/api/ir/record',

        // 🔊 Ses Kontrolleri
        volume_up:      '/api/ir/volumn_up',    // TV firmware'deki yazım hatası korundu
        volume_down:    '/api/ir/volumn_down',
        mute:           '/api/ir/mute',

        // 📺 Kanal Kontrolleri
        channel_up:     '/api/ir/channel_up',
        channel_down:   '/api/ir/channel_down',

        // 🎮 Yön Tuşları
        up:             '/api/ir/up',
        down:           '/api/ir/down',
        left:           '/api/ir/left',
        right:          '/api/ir/right',
        enter:          '/api/ir/enter',

        // ⚙ Sistem Tuşları
        menu:           '/api/ir/menu',
        exit:           '/api/ir/exit',
        back:           '/api/ir/return',
        info:           '/api/ir/info',
        power:          '/api/ir/power',
        source:         '/api/ir/source',
        epg:            '/api/ir/epg',
        fav:            '/api/ir/fav',
        dev:            '/api/ir/dev',
        subtitle:       '/api/ir/subtitle',
        audio:          '/api/ir/audio',
        tv_radio:       '/api/ir/tv_radio',
        repeat:         '/api/ir/repeat',
        pageup:         '/api/ir/pageup',
        pagedown:       '/api/ir/pagedown',

        // 🔢 Numara Tuşları
        num0:           '/api/ir/zero',
        num1:           '/api/ir/one',
        num2:           '/api/ir/two',
        num3:           '/api/ir/three',
        num4:           '/api/ir/four',
        num5:           '/api/ir/five',
        num6:           '/api/ir/six',
        num7:           '/api/ir/seven',
        num8:           '/api/ir/eight',
        num9:           '/api/ir/nine',

        // 🎨 Renk Tuşları
        red:            '/api/ir/red',
        green:          '/api/ir/green',
        yellow:         '/api/ir/yellow',
        blue:           '/api/ir/blue',
    };

    /**
     * TV'nin portunu belirler (Varsayılan 9098 veya cihazdan gelen s_port).
     * @param {string} tvIp 
     * @param {number|null} explicitPort 
     * @returns {number}
     */
    static resolveTvPort(tvIp, explicitPort = null) {
        if (explicitPort && Number.isInteger(explicitPort) && explicitPort > 0) {
            return explicitPort;
        }
        if (tvIp && NetworkUtils.discoveredDevices.has(tvIp)) {
            const dev = NetworkUtils.discoveredDevices.get(tvIp);
            if (dev && dev.s_port) return dev.s_port;
        }
        return NetworkUtils.TV_PORT;
    }

    /**
     * UCast 8998 Beacon dinleyicisini arka planda başlatır.
     * TV açık olduğu sürece ağa her 2-3 saniyede bir attığı kalp atışını yakalar.
     */
    static startBeaconListener() {
        if (NetworkUtils._beaconSocket) return;

        try {
            const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

            socket.on('message', (msg, rinfo) => {
                const rawStr = msg.toString();
                if (!rawStr.includes('json=')) return;

                const decrypted = Crypto.decrypt(rawStr);
                if (!decrypted || !decrypted.includes('{')) return;

                try {
                    const data = JSON.parse(decrypted);
                    const devInfo = {
                        ip: rinfo.address,
                        name: data.name || 'UCast TV',
                        s_port: data.s_port || 9098,
                        // Orijinal UCast (k3/a.java): uydu kanal komutları bu porta gider.
                        // 0/yoksa cihaz uydu kanal listesini ağ üzerinden paylaşmıyor demektir.
                        dvb_s_port: Number(data.dvb_s_port) || 0,
                        appstore: Number(data.appstore) || 0,
                        uuid: data.uuid || '',
                        version: data.version || '2.0',
                        lastSeen: Date.now()
                    };

                    const isNew = !NetworkUtils.discoveredDevices.has(rinfo.address);
                    NetworkUtils.discoveredDevices.set(rinfo.address, devInfo);

                    if (isNew) {
                        Logger.success('NETWORK', `🎯 Yeni UCast cihazı keşfedildi: ${devInfo.name} (${devInfo.ip}:${devInfo.s_port})`);
                        // Hangi TV'nin kullanılacağına TvService karar verir (eskiden global.LAST_TV_IP yazılırdı)
                        for (const fn of NetworkUtils.deviceListeners) {
                            try { fn(devInfo); } catch (e) { Logger.debug('NETWORK', `Cihaz dinleyicisi hatası: ${e.message}`); }
                        }
                    }
                } catch (e) {
                    // JSON ayrıştırma hatası, yoksay
                }
            });

            socket.on('error', (err) => {
                Logger.debug('NETWORK', `Beacon dinleyici uyarısı: ${err.message}`);
            });

            socket.bind(NetworkUtils.BEACON_PORT, '0.0.0.0', () => {
                Logger.info('NETWORK', `📡 UCast Beacon Dinleyicisi aktif (UDP Port ${NetworkUtils.BEACON_PORT})`);
            });

            NetworkUtils._beaconSocket = socket;
        } catch (e) {
            Logger.warn('NETWORK', `Beacon dinleyici başlatılamadı: ${e.message}`);
        }
    }

    /**
     * Ağdaki aktif SunGate/UCast TV cihazlarını listeler.
     * @returns {Array<{ ip: string, name: string, s_port: number, uuid: string, version: string, lastSeen: number }>}
     */
    static getDiscoveredDevices() {
        return Array.from(NetworkUtils.discoveredDevices.values());
    }

    /**
     * TV keşfi yapar (UDP 8998 dinleyicisinden ve gerekirse kısa bekleme ile).
     * @param {number} [timeoutMs=3000] - Bekleme süresi (ms)
     * @returns {Promise<Array<{ ip: string, name: string, s_port: number, uuid: string }>>}
     */
    static async discoverTVs(timeoutMs = 3000) {
        NetworkUtils.startBeaconListener();

        // Sadece yakın zamanda sinyal vermiş (açık) cihazlar sayılır; kapalı TV'nin eski kaydı değil
        const fresh = () => NetworkUtils.getDiscoveredDevices().filter(d => Date.now() - d.lastSeen < 30000);
        if (fresh().length > 0) return fresh();

        // Yeni başladıysa beacon gelmesi için biraz bekle
        Logger.info('NETWORK', `🔍 Ağdaki UCast cihazları taranıyor (Port ${NetworkUtils.BEACON_PORT}, ${timeoutMs / 1000}s)...`);
        await new Promise(resolve => setTimeout(resolve, timeoutMs));

        return fresh();
    }

    /**
     * TV'ye video oynatma komutunu gönderir.
     * Eğer videoUrl > 700 karakter ise UCast /down/ yönlendirmesi kullanılır.
     * @param {string} tvIp - TV'nin IP adresi veya '255.255.255.255'
     * @param {string} videoUrl - TV'nin oynatacağı video URL'si
     * @param {string} [title='SunGate Video'] - Video başlığı
     * @param {number|null} [tvPort=null] - TV komut portu (s_port)
     * @param {string|null} [downUrl=null] - Uzun URL'ler için /down/ yönlendirme adresi
     */
    static castToTV(tvIp, videoUrl, title = 'SunGate Video', tvPort = null, downUrl = null) {
        const payload = downUrl
            ? Crypto.buildDownPayload(downUrl, title)
            : Crypto.buildPlayPayload(videoUrl, title);
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);
        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * TV'ye müzik/ses oynatma komutu gönderir.
     */
    static castMusicToTV(tvIp, audioUrl, title = 'SunGate Audio', tvPort = null) {
        const payload = Crypto.buildMusicPayload(audioUrl, title);
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);
        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * TV'ye resim gösterme komutu gönderir.
     */
    static castImageToTV(tvIp, imageUrl, title = 'SunGate Image', tvPort = null) {
        const payload = Crypto.buildImagePayload(imageUrl, title);
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);
        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * TV'ye IPTV M3U listesi indirme komutu gönderir.
     */
    static castM3uToTV(tvIp, m3uUrl, title = 'SunGate IPTV', tvPort = null) {
        const payload = Crypto.buildM3uPayload(m3uUrl, title);
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);
        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * TV'ye kumanda tuşu (IR) komutu gönderir.
     * @param {string} tvIp - TV'nin IP adresi
     * @param {string} commandName - Komut adı (IR_COMMANDS objesindeki anahtar, örn: "pause")
     * @param {number|null} [tvPort=null] - TV komut portu
     * @returns {Promise<boolean>}
     */
    static sendKeyToTV(tvIp, commandName, tvPort = null) {
        const irPath = NetworkUtils.IR_COMMANDS[commandName];
        if (!irPath) {
            throw new Error(`Bilinmeyen kumanda komutu: "${commandName}". Geçerli komutlar: ${Object.keys(NetworkUtils.IR_COMMANDS).join(', ')}`);
        }

        Logger.info('REMOTE', `🎮 Kumanda komutu gönderiliyor: ${commandName} → ${irPath}`);
        const payload = Crypto.buildKeyPayload(irPath);
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);

        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * Ham şifreli payload gönderir.
     */
    static sendRawPayload(tvIp, payload, tvPort = null) {
        const resolvedPort = NetworkUtils.resolveTvPort(tvIp, tvPort);
        return NetworkUtils._sendUdp(tvIp, payload, resolvedPort);
    }

    /**
     * @private
     * UDP üzerinden veri gönderme (UCast k3.b standardı).
     */
    static _sendUdp(tvIp, payload, port = NetworkUtils.TV_PORT) {
        return new Promise((resolve, reject) => {
            const client = dgram.createSocket('udp4');
            const message = Buffer.from(payload);

            const socketTimeout = setTimeout(() => {
                Logger.error('NETWORK', 'UDP soket zaman aşımı (10s). Ağ bağlantısını kontrol edin.');
                try { client.close(); } catch (e) {}
                reject(new Error('UDP gönderim zaman aşımı'));
            }, 10000);

            Logger.debug('NETWORK', `Payload boyutu: ${message.length} bayt, Hedef Port: ${port}`);

            client.bind(0, '0.0.0.0', () => {
                // Eğer IP verilmemişse ve keşfedilmiş TV varsa onu kullan
                let targetIp = typeof tvIp === 'string' ? tvIp.trim() : '';
                if ((!targetIp || targetIp === '255.255.255.255') && NetworkUtils.discoveredDevices.size > 0) {
                    // Birden fazla cihaz görüldüyse en son sinyal vereni seç (kapalı cihazın eski kaydını değil)
                    targetIp = NetworkUtils.getDiscoveredDevices().sort((a, b) => b.lastSeen - a.lastSeen)[0].ip;
                    Logger.info('NETWORK', `🎯 Otomatik keşfedilen TV hedef seçildi: ${targetIp}:${port}`);
                }

                if (!targetIp || targetIp === '255.255.255.255') {
                    Logger.info('NETWORK', `UDP Sweep: Ağdaki tüm IP adreslerine (${port}) kör atış başlatıldı...`);
                    const ips = NetworkUtils.getAllSubnetIps();

                    if (ips.length === 0) {
                        clearTimeout(socketTimeout);
                        client.close();
                        return reject(new Error("Ağ bağlantısı bulunamadı!"));
                    }

                    let sentCount = 0;
                    ips.forEach(ip => {
                        client.send(message, 0, message.length, port, ip, (err) => {
                            if (err) Logger.debug('NETWORK', `Gönderim hatası (${ip}): ${err.message}`);
                            sentCount++;
                            if (sentCount === ips.length) {
                                clearTimeout(socketTimeout);
                                client.close();
                                Logger.success('NETWORK', `UDP Sweep tamamlandı (${ips.length} IP tarandı).`);
                                resolve(true);
                            }
                        });
                    });
                } else {
                    Logger.info('NETWORK', `Doğrudan atış: ${targetIp}:${port} hedefine gönderiliyor...`);
                    client.send(message, 0, message.length, port, targetIp, (err) => {
                        clearTimeout(socketTimeout);
                        client.close();
                        if (err) {
                            Logger.error('NETWORK', `Hedefe gönderilemedi: ${err.message}`);
                            reject(err);
                        } else {
                            Logger.success('NETWORK', `Veri TV'ye (${targetIp}:${port}) başarıyla iletildi.`);
                            resolve(true);
                        }
                    });
                }
            });

            client.on('error', (err) => {
                clearTimeout(socketTimeout);
                Logger.error('NETWORK', `UDP soket hatası: ${err.message}`);
                try { client.close(); } catch (e) { } // soket açık kalıp birikmesin
                reject(err);
            });
        });
    }

    /**
     * @private
     * HTTP POST üzerinden API isteği gönderir (Alternatif yöntem).
     */
    static async _sendHttp(tvIp, tvPort, payload, timeout = 10000, silent = false) {
        try {
            if (!silent) Logger.info('NETWORK', `HTTP POST isteği gönderiliyor: http://${tvIp}:${tvPort}/api/connet`);
            
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeout);
            
            const response = await fetch(`http://${tvIp}:${tvPort}/api/connet`, {
                method: 'POST',
                body: payload,
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Connection': 'keep-alive',
                    'Accept': '*/*'
                },
                signal: controller.signal
            });
            
            clearTimeout(timeoutId);
            
            if (!response.ok) {
                if (!silent) Logger.error('NETWORK', `HTTP Yanıt Hatası: ${response.status} ${response.statusText}`);
                throw new Error(`HTTP Error: ${response.status}`);
            }
            
            const responseText = await response.text();
            
            if (responseText.length > 12) {
                try {
                    const decrypted = Crypto.decrypt(responseText);
                    Logger.debug('NETWORK', `TV'den çözülen yanıt: ${decrypted}`);
                } catch(e) {}
            }
            
            if (!silent) Logger.success('NETWORK', 'Veri TV\'ye HTTP POST üzerinden başarıyla iletildi.');
            return true;
        } catch (error) {
            if (!silent) Logger.error('NETWORK', `HTTP Gönderim Hatası: ${error.message}`);
            throw error;
        }
    }

    /**
     * Bilgisayarın yerel ağdaki IPv4 adresini döndürür.
     */
    static getLocalIp(targetIp = null) {
        const interfaces = LocalNet.interfaces();
        let fallbackIp = '192.168.1.1';
        let targetSubnet = null;

        if (targetIp && targetIp !== '255.255.255.255') {
            const parts = targetIp.split('.');
            if (parts.length === 4) {
                targetSubnet = `${parts[0]}.${parts[1]}.${parts[2]}.`;
            }
        }
        
        let allIpv4s = [];

        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    allIpv4s.push(iface.address);
                }
            }
        }

        if (targetSubnet) {
            const matchedIp = allIpv4s.find(ip => ip.startsWith(targetSubnet));
            if (matchedIp) return matchedIp;
        }

        const validIps = allIpv4s.filter(ip => 
            !ip.startsWith('192.168.56.') && 
            !ip.startsWith('169.254.')
        );

        if (validIps.length > 0) {
            return validIps[0];
        }

        return allIpv4s.length > 0 ? allIpv4s[0] : fallbackIp;
    }

    /**
     * Yerel ağdaki tüm olası cihaz IP'lerini (1-254) döndürür.
     */
    static getAllSubnetIps() {
        const localIp = NetworkUtils.getLocalIp();
        const ips = [];
        if (localIp !== '192.168.1.1') {
            const parts = localIp.split('.');
            for (let i = 1; i < 255; i++) {
                ips.push(`${parts[0]}.${parts[1]}.${parts[2]}.${i}`);
            }
        }
        return ips;
    }
}

// Beacon dinleyicisini otomatik başlat
NetworkUtils.startBeaconListener();

module.exports = NetworkUtils;

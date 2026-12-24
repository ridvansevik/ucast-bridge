const fs = require('fs');
const path = require('path');
const Logger = require('./Logger');

class ConfigManager {
    static CONFIG_PATH = require('./Paths').data('config.json');

    static _config = {
        serverPort: 3000,
        defaultTvIp: '',
        defaultQuality: '720p',
        defaultEncoder: 'libx264',
        defaultMode: 'pipe',
        useFfmpeg: true,
        normalizeAudio: false,
        liveFruc: true,          // maçlarda 25/30 karelik yayına ekran kartıyla ara kare eklenip 50/60 kareye çıkarılsın (FFmpeg 9.1 + NVIDIA); maç sesinden tanınır (MatchDetect)
        pictureEnhance: true,    // netleştirme: Lanczos ölçekleme + uyarlamalı keskinleştirme (TranscodeEngine.enhanceParts)
        autoUpdateYtdlp: true,
        recordMaxGb: 0, // kayitlar/ klasörü sınırı (GB); 0 = sınırsız
        autoNextEpisode: false, // yerel dizi bölümü bitince klasördeki sonrakini aç
        youtubeCast: true, // YouTube uygulamasının "Yansıt" düğmesinde SunGate görünsün
        // ── Bilgisayardaki dosyalar ──
        // Gönderim yöntemi: '' = FFmpeg ayarına göre (açıksa parça parça, kapalıysa doğrudan),
        // 'direct' = mümkünse doğrudan, 'vod' = parça parça (kopyalama), 'transcode' = her zaman dönüştür
        localMode: '',
        localQuality: '',        // dönüştürmede kalite ('' = genel kalite ayarı)
        preferAudio: 'tr',       // birden fazla ses varsa: 'tr' Türkçe, 'original' orijinal, 'default' dosyanın varsayılanı
        autoSubtitle: true,      // yanındaki / içindeki uygun altyazıyı kendiliğinden seç
        autoResume: true,        // yarım kalan filmi kaldığı yerden aç
        blackBars: 'auto',       // görüntüye gömülü siyah şeritler: auto (kırp) | fill (ekranı doldur) | off
        autoSkipIntro: true,     // dizi bölümlerinde intro (açılış jeneriği) kendiliğinden atlansın
        tvProfile: null,         // cihaz testi sonucu (src/DeviceProfile.js): TV'nin açtığı ek biçimler
        youtubeSubtitles: false, // YouTube videosuna ayarlardaki dilde YouTube altyazısı eklensin (görüntüye yazılır)
        sponsorBlock: true,      // YouTube'da sponsor / tanıtım / "abone olun" kısımları atlansın (SponsorBlock)
        // ── Öneriler (TMDB) ──
        tmdbKey: '',             // themoviedb.org API anahtarı (v3) veya okuma jetonu (v4, eyJ…)
        libraryFolders: [],      // film/dizi aranacak klasörler (boşsa İndirilenler, Videolar, Masaüstü)
        // ── İnternetten altyazı (OpenSubtitles.com) ──
        osKey: '',               // OpenSubtitles API anahtarı
        osUser: '',              // isteğe bağlı: kullanıcı adı / şifre (günlük indirme hakkı artar)
        osPass: '',
        subtitleLang: 'tr',      // 'tr' | 'en' | 'tr,en' (Türkçe yoksa İngilizce) | 'en,tr'
        subtitleAutoFind: true,  // yanında altyazı olmayan filmde internetten kendiliğinden bul
        // ── TV rehberi (XMLTV) ── '' = kapalı. Varsayılan: epgshare01 Türkiye rehberi (günde bir güncellenir)
        epgUrl: 'https://epgshare01.online/epgshare01/epg_ripper_TR1.xml.gz',
        // ── Boşta ekran (saat, hava durumu, fotoğraflar) ──
        ambientCity: '',         // hava durumu için şehir ('' = hava durumu gösterilmez)
        ambientAuto: false,      // bilgisayardaki film bitince boşta ekran kendiliğinden açılsın
        pcSleepMin: 0,           // bilgisayar bu kadar dakika boşta kalınca uyusun (0 = hiç; telefon uygulaması uyandırır)
        ambientCityPhotos: true, // şehrin fotoğrafları internetten (Wikimedia Commons) getirilsin
        ambientPlaces: '',       // şehrin yanında fotoğrafları da aranacak ilçe / köyler, virgülle ("Yenice, Çan")
        ambientSeconds: 40,      // her fotoğraf kaç saniye kalsın
        ambientPrayer: true,     // sıradaki namaz vaktine geri sayım (Ramazan'da iftar / sahur)
        ambientMarket: true,     // dolar, euro, gram altın
        ambientQr: true,         // köşede kumandayı telefonda açan karekod
        ambientTeam: '',         // takımın son ve sıradaki maçı ('' = gösterilmez)
        quakeAlert: true,        // şehrin çevresindeki depremler (AFAD, EMSC); yalnız ambientCity yazılıysa
        quakeMin: 3,             // yakındaki (150 km) depremlerde haber verilecek en küçük büyüklük
        // ── Canlı yayın takibi (X) ── hesap adı (@ olmadan) ya da görünen ad, küçük harf
        liveFollowPrefer: [],    // bu hesapların yayınları önce denenir (listedeki sırayla)
        liveFollowBlock: []      // bu hesapların yayınları hiç açılmaz
    };

    /** Bilgisayardaki dosyanın gönderim yöntemi (boşsa FFmpeg ayarından türetilir) */
    static localMode() {
        return this._config.localMode || (this._config.useFfmpeg ? 'vod' : 'direct');
    }

    static load() {
        try {
            if (fs.existsSync(this.CONFIG_PATH)) {
                const data = fs.readFileSync(this.CONFIG_PATH, 'utf-8');
                const parsed = JSON.parse(data);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config.json bir nesne değil');
                this._config = { ...this._config, ...parsed };
                Logger.info('CONFIG', 'Ayarlar başarıyla yüklendi.');
            } else {
                this.save(); // Varsayılan değerlerle dosyayı oluştur
            }
        } catch (e) {
            Logger.error('CONFIG', `Ayarlar okunamadı, varsayılan ayarlarla devam ediliyor: ${e.message}`);
        }
    }

    static save() {
        try {
            // Önce geçici dosyaya yaz, sonra taşı: yazma yarıda kesilirse (elektrik, çökme)
            // config.json bozulup TV adresi ve diğer ayarlar kaybolmasın
            const tmp = this.CONFIG_PATH + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this._config, null, 2), 'utf-8');
            fs.renameSync(tmp, this.CONFIG_PATH);
            Logger.info('CONFIG', 'Ayarlar diske kaydedildi.');
        } catch (e) {
            Logger.error('CONFIG', `Ayarlar kaydedilemedi: ${e.message}`);
        }
    }

    static get(key) {
        return this._config[key];
    }

    static getAll() {
        return { ...this._config };
    }

    static update(newConfig) {
        let changed = false;
        const pending = {};
        const VALID_KEYS = ['serverPort', 'defaultTvIp', 'defaultQuality', 'defaultEncoder', 'defaultMode', 'useFfmpeg', 'normalizeAudio', 'liveFruc', 'pictureEnhance', 'autoUpdateYtdlp', 'recordMaxGb', 'autoNextEpisode', 'youtubeCast',
            'blackBars', 'localMode', 'localQuality', 'preferAudio', 'autoSubtitle', 'autoResume', 'autoSkipIntro', 'sponsorBlock', 'youtubeSubtitles', 'tvProfile', 'tmdbKey', 'libraryFolders',
            'osKey', 'osUser', 'osPass', 'subtitleLang', 'subtitleAutoFind', 'epgUrl', 'ambientCity', 'ambientAuto', 'ambientSeconds', 'ambientCityPhotos', 'ambientPlaces',
            'ambientPrayer', 'ambientMarket', 'ambientQr', 'ambientTeam', 'liveFollowPrefer', 'liveFollowBlock', 'pcSleepMin', 'quakeAlert', 'quakeMin'];
        
        for (const [key, value] of Object.entries(newConfig)) {
            if (!VALID_KEYS.includes(key)) continue; // Bilinmeyen anahtarları yok say
            
            // Tip dönüşümleri ve doğrulama (bozuk değer config.json'a yazılıp
            // sunucunun bir sonraki açılışta çökmesine yol açmasın)
            let finalValue = value;
            if (key === 'serverPort') {
                finalValue = parseInt(value, 10);
                if (!(finalValue >= 1 && finalValue <= 65535)) throw new Error(`Geçersiz port: ${value}`);
            }
            if (['useFfmpeg', 'normalizeAudio', 'liveFruc', 'pictureEnhance', 'autoUpdateYtdlp', 'autoNextEpisode', 'youtubeCast', 'autoSubtitle', 'autoResume', 'autoSkipIntro', 'sponsorBlock', 'youtubeSubtitles', 'subtitleAutoFind', 'ambientAuto', 'ambientCityPhotos', 'ambientPrayer', 'ambientMarket', 'ambientQr', 'quakeAlert'].includes(key)) finalValue = value === true || value === 'true';
            if (key === 'localMode' && !['', 'direct', 'vod', 'transcode'].includes(value)) throw new Error(`Geçersiz dosya gönderim yöntemi: ${value}`);
            if (key === 'blackBars' && !['auto', 'fill', 'off'].includes(value)) throw new Error(`Geçersiz siyah şerit ayarı: ${value}`);
            if (key === 'localQuality' && !['', '1080p', '720p', '480p'].includes(value)) throw new Error(`Geçersiz dosya kalitesi: ${value}`);
            if (key === 'preferAudio' && !['tr', 'original', 'default'].includes(value)) throw new Error(`Geçersiz ses tercihi: ${value}`);
            if (key === 'defaultTvIp') {
                finalValue = String(value || '').trim();
                if (finalValue && !/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(finalValue)) {
                    throw new Error(`Geçersiz IP adresi: ${value}`);
                }
            }
            if (key === 'recordMaxGb') {
                finalValue = value === '' || value === null ? 0 : Number(value);
                if (!(Number.isInteger(finalValue) && finalValue >= 0 && finalValue <= 100000)) throw new Error('Kayıt klasörü sınırı 0 (sınırsız) veya tam sayı GB olmalı.');
            }
            if (key === 'tmdbKey') {
                finalValue = String(value || '').trim();
                if (finalValue && !/^[A-Za-z0-9._-]{20,1000}$/.test(finalValue)) throw new Error('TMDB anahtarı geçersiz görünüyor (sadece harf, rakam ve . _ - olmalı).');
            }
            if (key === 'osKey') {
                finalValue = String(value || '').trim();
                if (finalValue && !/^[A-Za-z0-9_-]{16,200}$/.test(finalValue)) throw new Error('OpenSubtitles anahtarı geçersiz görünüyor (sadece harf, rakam, _ ve - olmalı).');
            }
            if (key === 'osUser') {
                finalValue = String(value || '').trim();
                if (finalValue.length > 100 || /[\r\n]/.test(finalValue)) throw new Error('OpenSubtitles kullanıcı adı geçersiz.');
            }
            if (key === 'osPass') {
                finalValue = String(value || '');
                if (finalValue.length > 200) throw new Error('OpenSubtitles şifresi çok uzun.');
            }
            if (key === 'epgUrl') {
                finalValue = String(value || '').trim();
                if (finalValue && (!/^https?:\/\/\S+$/i.test(finalValue) || finalValue.length > 500)) throw new Error('TV rehberi adresi http:// veya https:// ile başlamalı.');
            }
            if (key === 'ambientCity') {
                finalValue = String(value || '').trim();
                if (finalValue.length > 80 || /[\r\n<>]/.test(finalValue)) throw new Error('Şehir adı geçersiz.');
            }
            if (key === 'ambientPlaces') {
                finalValue = String(value || '').trim();
                if (finalValue.length > 300 || /[<>]/.test(finalValue)) throw new Error('Yakındaki yerler listesi geçersiz.');
            }
            if (key === 'pcSleepMin') {
                finalValue = value === '' || value === null ? 0 : Number(value);
                if (!(Number.isInteger(finalValue) && finalValue >= 0 && finalValue <= 720)) throw new Error('Uyku süresi 0 (kapalı) ile 720 dakika arasında tam sayı olmalı.');
                if (finalValue > 0 && finalValue < 5) throw new Error('Uyku süresi en az 5 dakika olmalı.');
            }
            if (key === 'ambientSeconds') {
                finalValue = Math.round(Number(value));
                if (!(finalValue >= 10 && finalValue <= 600)) throw new Error('Fotoğraf süresi 10 ile 600 saniye arasında olmalı.');
            }
            if (key === 'quakeMin') {
                finalValue = Number(value);
                if (!(finalValue >= 2.5 && finalValue <= 6)) throw new Error('Deprem büyüklüğü 2,5 ile 6 arasında olmalı.');
            }
            if (key === 'ambientTeam') {
                finalValue = String(value || '').trim();
                if (finalValue.length > 60 || /[\r\n<>]/.test(finalValue)) throw new Error('Takım adı geçersiz.');
            }
            if (key === 'liveFollowPrefer' || key === 'liveFollowBlock') finalValue = require('./services/LiveFollowService').LiveFollowService.normList(value);
            if (key === 'tvProfile') finalValue = require('./DeviceProfile').normalize(value);
            if (key === 'subtitleLang' && !['tr', 'en', 'tr,en', 'en,tr'].includes(value)) throw new Error(`Geçersiz altyazı dili: ${value}`);
            if (key === 'libraryFolders') {
                const list = Array.isArray(value) ? value : String(value || '').split(/\r?\n/);
                finalValue = list.map(s => String(s).trim()).filter(Boolean).slice(0, 20);
                if (finalValue.some(f => f.length > 400 || !path.isAbsolute(f))) throw new Error('Klasörler tam yol olmalı (ör. D:\\Filmler).');
            }
            if (key === 'defaultQuality' && !['1080p', '720p', '480p'].includes(value)) throw new Error(`Geçersiz kalite: ${value}`);
            if (key === 'defaultEncoder' && !['libx264', 'nvenc', 'qsv'].includes(value)) throw new Error(`Geçersiz kodlayıcı: ${value}`);
            if (key === 'defaultMode' && !['pipe', 'hls'].includes(value)) throw new Error(`Geçersiz yayın modu: ${value}`);

            pending[key] = finalValue;
        }
        // Hepsi geçerliyse uygula (yarısı uygulanıp yarısı kalmasın)
        for (const [key, finalValue] of Object.entries(pending)) {
            if (JSON.stringify(this._config[key]) !== JSON.stringify(finalValue)) {
                this._config[key] = finalValue;
                changed = true;
            }
        }
        if (changed) {
            this.save();
        }
        return this._config;
    }
}

// Uygulama başlar başlamaz yükle
ConfigManager.load();

module.exports = ConfigManager;

/**
 * MediaExtractor — Genel Medya Linki Çözücü
 * 
 * YouTube, Twitch, Twitter, Dailymotion gibi URL'leri algılayıp
 * yt-dlp ile ham video/ses akışlarını çıkarır.
 * TV optimizasyonu için maksimum 720p çözünürlük hedeflenir.
 */

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const Logger = require('./Logger');
const { youtubeId, youtubeListId } = require('./YouTubeUrl');

const ROOT = path.join(__dirname, '..');

class MediaExtractor {
    /** Proje klasöründeki yt-dlp'nin adı (Windows'ta .exe; macOS/Linux'ta uzantısız) */
    static localName(platform = process.platform) {
        return platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    }

    /**
     * Kullanılacak yt-dlp: önce proje klasöründeki vendor/ (Baslat dosyası kendisi indirir; eski sürümler
     * proje klasörünün kendisine indiriyordu), yoksa sistemde kurulu olan (PATH: brew / apt / pip).
     * Hiçbiri yoksa vendor/ içindeki yol döner (indirilecek yer).
     */
    static defaultPath({ platform = process.platform, root = ROOT, envPath = process.env.PATH || '', exists = fs.existsSync } = {}) {
        const local = path.join(root, 'vendor', MediaExtractor.localName(platform));
        if (exists(local)) return local;
        const legacy = path.join(root, MediaExtractor.localName(platform));
        if (exists(legacy)) return legacy;
        for (const dir of envPath.split(platform === 'win32' ? ';' : ':')) {
            if (!dir) continue;
            const p = path.join(dir, MediaExtractor.localName(platform));
            if (exists(p)) return p;
        }
        return local;
    }

    /**
     * @param {string} [ytDlpPath] - yt-dlp'nin tam dosya yolu (verilmezse defaultPath)
     */
    constructor(ytDlpPath) {
        this.ytDlpPath = ytDlpPath || MediaExtractor.defaultPath();
        // Giriş isteyen yayınlar (X/Twitter, yaş sınırlı YouTube…) için tarayıcıdan dışa aktarılmış
        // çerez dosyası: veri/ klasörüne "cookies.txt" (Netscape biçimi) konursa kullanılır.
        this.cookiesPath = ytDlpPath ? path.join(path.dirname(ytDlpPath), 'cookies.txt') : require('./Paths').data('cookies.txt');
    }

    /** cookies.txt varsa yt-dlp'ye verilecek ek parametreler */
    cookieArgs() {
        try { return fs.statSync(this.cookiesPath).size > 0 ? ['--cookies', this.cookiesPath] : []; } catch { return []; }
    }

    /**
     * Verilen URL'nin yt-dlp tarafından desteklenip desteklenmediğini tahmin eder.
     * YouTube, Twitch, Vimeo, Dailymotion, vs.
     * @param {string} url
     * @returns {boolean}
     */
    static SUPPORTED_DOMAINS = [
        'youtube.com', 'youtu.be', 'twitch.tv', 'vimeo.com',
        'dailymotion.com', 'twitter.com', 'x.com'
    ];

    supports(url) {
        let hostname;
        try {
            hostname = new URL(url).hostname.toLowerCase();
        } catch (e) {
            return false;
        }
        // Tam alan adı veya alt alan adı eşleşmesi (netflix.com / max.com "x.com" sayılmasın)
        return MediaExtractor.SUPPORTED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d));
    }

    /**
     * URL'den ham video ve ses akışlarını çıkarır.
     * 
     * @param {string} url - Medya URL'si
     * @returns {{ video: string, audio: string|null }} Ham akış URL'leri
     * @throws {Error} yt-dlp çalıştırılamazsa veya video bulunamazsa
     */
    /**
     * YouTube'da tam uzunlukta film arar (yt-dlp, video indirmeden sadece liste).
     * Kısa klipleri elemek için yalnızca minMinutes'ten uzun videolar döner.
     * @param {string} query
     * @param {{ limit?: number, minMinutes?: number }} [opts]
     * @returns {Promise<Array<{ id: string, title: string, channel: string, durationMin: number, url: string, thumbnail: string }>>}
     */
    async search(query, { limit = 30, minMinutes = 55 } = {}) {
        const key = `${query}|${limit}|${minMinutes}`;
        const cached = MediaExtractor._searchCache.get(key);
        if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.items;

        Logger.info('EXTRACTOR', `🔎 Film aranıyor: "${query}"`);
        const { stdout } = await execFileAsync(this.ytDlpPath,
            ['--flat-playlist', '--no-warnings', '-j', `ytsearch${limit}:${query}`],
            { encoding: 'utf-8', timeout: 45000, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });

        const items = [];
        const seen = new Set();
        for (const line of stdout.split('\n')) {
            if (!line.trim()) continue;
            let j; try { j = JSON.parse(line); } catch { continue; }
            if (!j.id || seen.has(j.id) || !j.duration || j.duration < minMinutes * 60) continue;
            seen.add(j.id);
            items.push({
                id: j.id,
                title: j.title || 'İsimsiz',
                channel: j.channel || j.uploader || '',
                durationMin: Math.round(j.duration / 60),
                url: `https://www.youtube.com/watch?v=${j.id}`,
                thumbnail: `https://i.ytimg.com/vi/${j.id}/hqdefault.jpg`
            });
        }
        MediaExtractor._searchCache.set(key, { at: Date.now(), items });
        if (MediaExtractor._searchCache.size > 50) MediaExtractor._searchCache.delete(MediaExtractor._searchCache.keys().next().value);
        Logger.success('EXTRACTOR', `${items.length} tam uzunlukta film bulundu ("${query}")`);
        return items;
    }

    /**
     * YouTube araması, süzmeden (zaman makinesi). lang=tr: başlıklar çevrilmeden, özgün Türkçe adıyla gelir.
     * @returns {Promise<Array<{ id: string, title: string, channel: string, duration: number }>>}
     */
    async find(query, { limit = 25 } = {}) {
        const { stdout } = await execFileAsync(this.ytDlpPath,
            ['--flat-playlist', '--no-warnings', '--extractor-args', 'youtube:lang=tr', '-J', `ytsearch${limit}:${query}`],
            { encoding: 'utf-8', timeout: 45000, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
        return (JSON.parse(stdout).entries || []).filter(e => e && /^[A-Za-z0-9_-]{11}$/.test(e.id) && e.duration)
            .map(e => ({ id: e.id, title: e.title || '', channel: e.channel || e.uploader || '', duration: Number(e.duration) }));
    }

    /**
     * YouTube oynatma listesinin / Mix'in videoları (indirmeden, yalnız liste: --flat-playlist).
     * @param {string} url  watch?v=…&list=… (Mix'te sıra o videodan başlar) ya da playlist?list=…
     * @param {{ limit?: number }} [opts]
     * @returns {Promise<Array<{ id: string, title: string }>>}
     */
    async playlist(url, { limit = 50 } = {}) {
        const { stdout } = await execFileAsync(this.ytDlpPath,
            ['--flat-playlist', '--yes-playlist', '-J', '--playlist-end', String(limit), '--no-warnings', ...this.cookieArgs(), url],
            { encoding: 'utf-8', timeout: 60000, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
        const j = JSON.parse(stdout);
        return (Array.isArray(j.entries) ? j.entries : [])
            .filter(e => e && /^[A-Za-z0-9_-]{11}$/.test(e.id))
            .map(e => ({ id: e.id, title: String(e.title || '').trim() }));
    }

    /** Video kimliği olmayan YouTube oynatma listesi linki mi (youtube.com/playlist?list=…) */
    static isPlaylistOnly(url) {
        return !!youtubeListId(url) && !youtubeId(url);
    }

    static PREFETCH_TTL_MS = 15 * 60 * 1000;
    static _prefetch = new Map();
    static _searchCache = new Map();
    static _infoCache = new Map();

    /**
     * Videonun bilgisi (video indirilmez): altyazı listesi ve bölümler (yt-dlp -J alanları).
     * 10 dk önbellekte: altyazı gönderimden önce, bölümler oynatma başlayınca aynı bilgiden okunur.
     * @param {string} url
     * @returns {Promise<{ title: string, subtitles: object, automatic_captions: object, chapters: object[] }>}
     */
    async videoInfo(url) {
        const cache = MediaExtractor._infoCache;
        const hit = cache.get(url);
        if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.promise;
        const promise = execFileAsync(this.ytDlpPath,
            // Yalnız liste linkinde listenin tamamı değil, çalan ilk videonun bilgisi
            ['-J', '--skip-download', '--no-playlist', ...(MediaExtractor.isPlaylistOnly(url) ? ['--playlist-items', '1'] : []), '--no-warnings', ...this.cookieArgs(), url],
            { encoding: 'utf-8', timeout: 45000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
            .then(({ stdout }) => {
                let j = JSON.parse(stdout);
                if (j && j._type === 'playlist') j = (Array.isArray(j.entries) && j.entries[0]) || {};
                return { title: j.title || '', subtitles: j.subtitles || {}, automatic_captions: j.automatic_captions || {}, chapters: j.chapters || [] };
            });
        cache.set(url, { at: Date.now(), promise });
        promise.catch(() => cache.delete(url));   // hata önbellekte kalmasın
        while (cache.size > 20) cache.delete(cache.keys().next().value);
        return promise;
    }

    /** Altyazı listesi: { subtitles, automatic_captions } */
    async subtitleInfo(url) { return this.videoInfo(url); }

    /** Bölümler: [{ start_time, end_time, title }] (yoksa []) */
    async chapters(url) { return (await this.videoInfo(url)).chapters; }

    /** Kurulu yt-dlp sürümü (ör. "2026.08.19") */
    async version() {
        const { stdout } = await execFileAsync(this.ytDlpPath, ['--version'], { encoding: 'utf-8', timeout: 15000, windowsHide: true });
        return stdout.trim();
    }

    /** Sürüm tarihinden kaç gün geçti? (yt-dlp sürüm numarası çıkış tarihidir) */
    static ageDays(version, now = new Date()) {
        const m = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(String(version || ''));
        if (!m) return null;
        const released = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        return Math.max(0, Math.floor((now - released) / 86400000));
    }

    /**
     * yt-dlp'yi kendi resmi güncelleyicisiyle günceller (Islemler menüsündeki "YouTube motorunu güncelle" ile aynı: "yt-dlp -U").
     * @returns {Promise<string>} güncelleyicinin çıktısı
     */
    async update() {
        if (this._updating) throw new Error('Güncelleme zaten sürüyor.');
        this._updating = true;
        const warm = this._warmHeight;
        this.coolDown();   // bekleyen süreç eski sürümdür
        try {
            Logger.info('EXTRACTOR', '⬇️ yt-dlp güncelleniyor…');
            const { stdout, stderr } = await execFileAsync(this.ytDlpPath, ['-U'], { encoding: 'utf-8', timeout: 180000, windowsHide: true });
            const text = `${stdout}\n${stderr}`.trim();
            Logger.success('EXTRACTOR', `yt-dlp güncelleme sonucu: ${text.split('\n').filter(Boolean).pop() || 'tamam'}`);
            return text;
        } finally {
            this._updating = false;
            if (warm) this.keepWarm(warm);
        }
    }

    get updating() { return !!this._updating; }

    /**
     * Adres şu an canlı bir yayın mı? (yt-dlp'nin kendi bilgisi; indirme yapılmaz.) "Canlı yayın takibi"
     * X arama sonuçlarından bitmiş yayınları ayıklamak için kullanır.
     * @returns {Promise<string|boolean|null>} canlıysa yayının kimliği (aynı yayını paylaşan gönderiler aynı kimliği verir),
     *   değilse false; sorulamadıysa (internet yok, zaman aşımı) null
     */
    async isLiveNow(url, { timeoutMs = 30000 } = {}) {
        try {
            const { stdout } = await execFileAsync(this.ytDlpPath, ['-s', '--no-playlist', '--no-warnings', '--print', 'SGL:%(is_live)s|%(id)s', ...this.cookieArgs(), url],
                { encoding: 'utf-8', timeout: timeoutMs, windowsHide: true });
            const m = /^SGL:True\|(\S+)\s*$/m.exec(stdout);
            return m ? m[1] : false;
        } catch (e) {
            const text = String((e && (e.stderr || e.message)) || '');
            if ((e && e.killed) || (/Unable to download|timed out|getaddrinfo|Connection|Max retries/i.test(text) && !/HTTP Error 4\d\d/i.test(text))) return null;
            return false;
        }
    }

    /**
     * @param {string} url
     * @param {{ referer?: string, timeoutMs?: number, maxHeight?: number, fresh?: boolean }} [opts]
     *   fresh: önceden hazırlanan adres kullanılmaz (eldeki adres ölü çıktı)
     */
    async resolve(url, { referer = '', timeoutMs = 60000, maxHeight = 720, fresh = false } = {}) {
        // Önceden hazırlandıysa (sıradaki şarkı: prefetch) bekletmeden o kullanılır (bir kez)
        const key = MediaExtractor.prefetchKey(url, referer, maxHeight);
        const pre = MediaExtractor._prefetch.get(key);
        if (fresh) MediaExtractor._prefetch.delete(key);
        else if (pre && Date.now() - pre.at < MediaExtractor.PREFETCH_TTL_MS) {
            MediaExtractor._prefetch.delete(key);
            const got = await pre.job.catch(() => null);
            if (got) { Logger.info('EXTRACTOR', `⚡ Önceden hazırlanmıştı: ${url}`); return got; }
        }
        return this._resolve(url, { referer, timeoutMs, maxHeight });
    }

    static prefetchKey(url, referer, maxHeight) { return `${url}|${referer || ''}|${Number(maxHeight) || 720}`; }

    /**
     * Sıradaki videonun akış adreslerini arka planda çözer; az sonra resolve() aynı adresle çağrılınca
     * yt-dlp beklenmez. Adresler birkaç saat geçerli; 15 dk içinde kullanılmazsa atılır.
     */
    prefetch(url, { referer = '', maxHeight = 720 } = {}) {
        const key = MediaExtractor.prefetchKey(url, referer, maxHeight);
        const now = Date.now();
        for (const [k, v] of MediaExtractor._prefetch) if (now - v.at >= MediaExtractor.PREFETCH_TTL_MS) MediaExtractor._prefetch.delete(k);
        const had = MediaExtractor._prefetch.get(key);
        if (had) return had.job;
        const job = this._resolve(url, { referer, maxHeight });
        job.catch(() => MediaExtractor._prefetch.delete(key));
        MediaExtractor._prefetch.set(key, { at: now, job });
        return job;
    }

    /**
     * Bir yt-dlp'yi açık bekletir: programın kendi açılışı ~1,5–2 sn sürüyor; süreç adresi stdin'den alacak
     * biçimde başlatılır, link gelince beklemeden işe koyulur. Kullanılınca yerine yenisi açılır (~66 MB bellek).
     * Sunucu kapanınca stdin kapanır ve süreç kendiliğinden biter.
     * @param {number|(() => number)} height - beklenen kalite (ayardaki varsayılan)
     */
    keepWarm(height) {
        this._warmHeight = height;
        this.coolDown(true);
        let h;
        try { h = Number(typeof height === 'function' ? height() : height) || 720; } catch (e) { h = 720; }
        const args = [...this._formatArgs(h), '-a', '-'];
        let child;
        const job = new Promise((resolve, reject) => {
            child = execFile(this.ytDlpPath, args, { encoding: 'utf-8', windowsHide: true }, (err, stdout, stderr) => {
                if (this._warm && this._warm.child === child) this._warm = null;
                if (!err) return resolve(stdout);
                // Hata metninde sadece asıl hata kalsın
                const clean = (t) => String(t || '').replace(/^Reading URLs from STDIN.*$\r?\n?/gm, '');
                reject(Object.assign(err, { stderr: clean(stderr), message: clean(err.message) }));
            });
        });
        job.catch(() => { });
        child.stdin?.on('error', () => { });
        this._warm = { child, job, key: args.join('\n') };
    }

    /** Bekleyen yt-dlp'yi kapatır. @param {boolean} [keep] - bekletme ayarı kalsın (yalnız süreç yenileniyor) */
    coolDown(keep = false) {
        if (!keep) this._warmHeight = null;
        const w = this._warm;
        this._warm = null;
        if (w) try { w.child.stdin.end(); } catch (e) { /* zaten kapanmış */ }
    }

    /** yt-dlp çıktısı: aynı ayarla bekleyen süreç varsa onunla, yoksa yeni süreçle */
    async _run(args, url, timeoutMs, maxHeight) {
        const w = this._warm;
        if (w && w.key === [...args, '-a', '-'].join('\n') && w.child.exitCode === null && !/[\r\n]/.test(url)) {
            this._warm = null;
            const timer = setTimeout(() => { w.killed = true; require('./TranscodeEngine').killTree(w.child); }, timeoutMs);
            w.child.stdin.end(`${url}\n`);
            this.keepWarm(this._warmHeight);   // yeniden deneme / sıradaki video için
            try { return await w.job; } catch (e) { if (w.killed) e.killed = true; throw e; } finally { clearTimeout(timer); }
        }
        // Başka kalite seçildiyse (ya da çerez dosyası eklendiyse) sonraki için ona göre beklenir
        if (this._warmHeight && (!w || args.join('\n') === this._formatArgs(maxHeight).join('\n'))) this.keepWarm(maxHeight);
        const { stdout } = await execFileAsync(this.ytDlpPath, [...args, url], { encoding: 'utf-8', timeout: timeoutMs, windowsHide: true });
        return stdout;
    }

    /** Kalite sınırına göre yt-dlp parametreleri (adres hariç) */
    _formatArgs(maxHeight) {
        // Canlı (Twitch) ve normal video (YouTube) desteği; TV için kaliteyi sınırla
        const h = Number(maxHeight) || 720;
        // Önce H.264 (avc1): YouTube'da "mp4 içindeki en iyi görüntü" çoğu zaman AV1'dir; kutu AV1'i
        // açamaz, bilgisayarda çözmesi de ağırdır. H.264 seçilince görüntü çoğu zaman hiç yeniden
        // kodlanmadan (kopyalanarak) TV'ye gidebilir: işlemci neredeyse boşta kalır, kalite kaybı olmaz.
        // Ses: en kaliteli olan (YouTube'da çoğu zaman Opus; tarayıcının çaldığı da odur). Ses TV için
        // her durumda AAC'ye çevrildiği için kaynağın kapsayıcısı önemsiz; m4a (AAC) yedekte kalır.
        const format = `bestvideo[height<=${h}][vcodec^=avc1]+bestaudio/bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${h}][vcodec^=avc1]/best[height<=${h}]/best`;
        // Adresle birlikte başlık, süre ve görüntü biçimi de istenir (ek çağrı gerekmez)
        return ['-f', format, '--print', 'SGT:%(title)s', '--print', 'SGD:%(duration)s', '--print', 'SGV:%(vcodec)s|%(height)s|%(fps)s',
            '--print', 'SGL:%(is_live)s', '--print', 'urls', '--no-playlist', '--no-warnings', ...this.cookieArgs()];
    }

    async _resolve(url, { referer = '', timeoutMs = 60000, maxHeight = 720 } = {}) {
        // YouTube arama sayfası (…/results?search_query=…) → ilk sonuç (ör. telefondan "fragmanı aç")
        const sq = /^https?:\/\/(?:www\.|m\.)?youtube\.com\/results\?(?:[^#]*&)?search_query=([^&#]+)/i.exec(String(url));
        if (sq) {
            const q = decodeURIComponent(sq[1].replace(/\+/g, ' ')).replace(/[\r\n]/g, ' ').trim().slice(0, 100);
            if (q) url = 'ytsearch1:' + q;
        }
        Logger.info('EXTRACTOR', `🔄 yt-dlp ile çözülüyor: ${url}`);

        const args = this._formatArgs(maxHeight);
        // Yalnız oynatma listesi linki (playlist?list=…, video yok): --no-playlist burada işlemez, bütün liste
        // çözülürdü. İlk video açılır; kalanı sırayı YouTubePlaylistService doldurur.
        if (MediaExtractor.isPlaylistOnly(url)) args.push('--playlist-items', '1');
        // Gömülü oynatıcılar ana siteden açılmış gibi istenmeyi bekler
        if (referer && /^https?:\/\//i.test(referer)) args.push('--referer', referer);
        const stdout = await this._run(args, url, timeoutMs, maxHeight);

        const all = stdout.trim().split(/\r?\n/);
        const lines = all.filter(l => l.startsWith('http'));
        const meta = (p) => { const l = all.find(x => x.startsWith(p)); return l ? l.slice(p.length).trim() : ''; };
        const title = meta('SGT:'), duration = Number(meta('SGD:'));

        if (lines.length === 0) {
            throw new Error('Video akışı bulunamadı.');
        }

        const [vcodec = '', vh = '', vfps = ''] = meta('SGV:').split('|');
        const result = {
            video: lines[0],
            audio: lines.length > 1 ? lines[1] : null,
            title: title && title !== 'NA' ? title : '',
            duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
            // Görüntü biçimi (kopyalanabilir mi kararı için): ör. "avc1.64001F", 720, 30
            vcodec: vcodec !== 'NA' ? vcodec : '', height: Number(vh) || 0, fps: Number(vfps) || 0,
            // Canlı yayın mı (yt-dlp'nin kendi bilgisi: X/Twitter, Twitch, YouTube canlı)
            isLive: meta('SGL:') === 'True',
            // Sadece ses (X Spaces, radyo, podcast): TV'de görüntü olarak ses dalgası gösterilir
            audioOnly: vcodec === 'none' && lines.length === 1
        };

        Logger.success('EXTRACTOR', `✅ Ham video başarıyla söküldü (Ses: ${result.audio ? 'AYRI' : 'BİRLEŞİK/YOK'})`);
        return result;
    }
}

module.exports = MediaExtractor;

/**
 * AmbientScreen — "Boşta ekran": TV'de bir şey oynamıyorken büyük saat, tarih, hava durumu ve
 * telefondan yüklenen fotoğraflar.
 *
 * TV sadece video / resim açabildiği için ekran canlı bir HLS yayını olarak üretilir:
 *   1. Her fotoğraf bir kez 1920×1080 kareye yerleştirilir (bulanık arka plan + fotoğrafın tamamı +
 *      yazıların okunması için alt ve üst gölge). Kareler veri/gecici/ambient/kareler'de saklanır.
 *      Fotoğraf yoksa renk geçişli hazır arka planlar kullanılır.
 *   2. FFmpeg kareleri sırayla döndürür (aralarında 1 sn yumuşak geçiş), üstüne canlı saati, tarihi,
 *      hava durumunu, deprem uyarısını ve bilgi satırını yazar. Yazılar küçük metin dosyalarındandır ve
 *      sunucu bunları güncelledikçe ekrana yansır (saat de: bkz. writeClock).
 *   3. TV yayını /ambient/live.m3u8'den çeker. TV başka bir şeye geçince (kendi kumandasıyla çıkış,
 *      uydu kanalı) istekler kesilir: yayın kendiliğinden kapanır. Böylece kullanıcının TV'de
 *      izlediği şeyin üstüne bir daha resim gönderilmez.
 *
 * Bu sınıf sadece kendi başlattığı FFmpeg süreçlerini kapatır.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn: nodeSpawn, execFile } = require('child_process');
// Windows'ta ffmpeg çoğu zaman bir "shim" üzerinden çalışır: sadece shim kapatılırsa asıl ffmpeg yetim kalıp
// sonsuza kadar yayın üretir. Süreç ağacının tamamı kapatılmalı.
const { killTree } = require('./TranscodeEngine');
const QrCode = require('./QrCode');

const W = 1920, H = 1080;
// 25 kare/sn: kutunun kesin açtığı biçim (cihaz testinin kontrolü 1080p25). Eskiden standart dışı 15 kareydi.
const FPS = 25;
// Ses: diğer bütün yayınlar gibi 48 kHz
const AUDIO_RATE = 48000;
// Ken Burns her 3 karede bir hesaplanır, aradaki kareler komşularının harmanıdır. Hareket karede ~0,06 piksel olduğundan
// fark görünmez (ölçüm, SSIM: 0,998; kodlama kaybı bunun çok üstünde), işlemci yükü ise düşer.
const MOTION_EVERY = 3;
// İnternetten gelen yazılar (hava, piyasa) açılışı en çok bu kadar bekletir; gecikirse ekran açıkken eklenir
const TEXT_WAIT_MS = 1500;
// Fotoğraflar arası yumuşak geçiş (sn) ve yavaş yakınlaştırmanın genliği (%8)
const FADE = 2;
// Hava durumu alınamayınca yeniden sorma arası
const RETRY_MS = 120000;
// Karekodun yeri: sağ üstte, namaz vakti (y 88) ile hava simgesi (y 480) arasında
const QR = { max: 264, right: 112, top: 148 };
// Deprem ayrıntısının satırı: karekoda değmesin
const QUAKE_CHARS = 48;
const ZOOM = 0.08;
// Ekran yazısı dosyalarının sabit boyu (bkz. writeText): en uzun yazı 160 karakter, Türkçe harfler 2 bayt
const TEXT_BYTES = 512;
// Kare hazırlama biçimi değişince eski önbellek kullanılmasın (2: 16:9'a yakın fotoğraflar ekranı doldurur;
// 3: gölgeler güçlü, parlak fotoğrafta da saat ve sıcaklık okunur)
const COMPOSE_VERSION = 3;
// Aynı anda en fazla kaç fotoğraf hazırlansın (ilk açılış)
const COMPOSE_PARALLEL = 3;
// Üst bilgi satırı: sağdaki namaz vaktine değmeyecek genişlik (karakter), en fazla iki satır
const INFO_CHARS = 54;

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const MONTHS = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];

/** "3 Aralık Çarşamba" */
function dateLine(d = new Date()) {
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${DAYS[d.getDay()]}`;
}

/** Open-Meteo hava kodu (WMO) → Türkçe */
function skyText(code) {
    const c = Number(code);
    if (c === 0) return 'Açık';
    if (c === 1) return 'Az bulutlu';
    if (c === 2) return 'Parçalı bulutlu';
    if (c === 3) return 'Kapalı';
    if (c === 45 || c === 48) return 'Sisli';
    if (c >= 51 && c <= 57) return 'Çisenti';
    if (c >= 61 && c <= 67) return c >= 65 ? 'Kuvvetli yağmur' : 'Yağmurlu';
    if (c >= 71 && c <= 77) return 'Karlı';
    if (c >= 80 && c <= 82) return 'Sağanak';
    if (c === 85 || c === 86) return 'Kar sağanağı';
    if (c >= 95 && c <= 99) return 'Gök gürültülü fırtına';
    return '';
}

/** Yağışın türü: 'yağmur' | 'kar' | 'fırtına' | null (yağış yok) */
function precipKind(code) {
    const c = Number(code);
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'kar';
    if (c >= 95 && c <= 99) return 'fırtına';
    if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return 'yağmur';
    return null;
}

/** Hava simgesi (Segoe UI Symbol / DejaVu): güneş, ay, bulut, şemsiye, kar tanesi, fırtına */
function weatherIcon(code, isDay = true) {
    const c = Number(code);
    if (c === 0 || c === 1) return isDay ? '☀' : '☾';
    if (c === 2) return isDay ? '⛅' : '☁';
    if (c === 3 || c === 45 || c === 48) return '☁';
    const k = precipKind(c);
    if (k === 'kar') return '❄';
    if (k === 'fırtına') return '⛈';
    if (k === 'yağmur') return [63, 65, 67, 81, 82].includes(c) ? '☔' : '☂';
    return '';
}

/**
 * Önümüzdeki saatlerde yağış bekleniyor mu? Şu an yağıyorsa söylenmez (ekranda zaten yazıyor).
 * @param {{ time: string[], precipitation_probability: number[], weather_code: number[] }} hourly
 * @param {string} nowIso  konumun yerel saati ("2026-12-03T14:15")
 * @returns {string} "Saat 17:00 civarı yağmur bekleniyor (%80)" ya da ''
 */
function upcomingPrecip(hourly, nowIso, currentCode) {
    if (!hourly || !Array.isArray(hourly.time) || precipKind(currentCode)) return '';
    for (let i = 0; i < hourly.time.length; i++) {
        const t = String(hourly.time[i]);
        if (nowIso && t <= nowIso) continue;
        const kind = precipKind(hourly.weather_code && hourly.weather_code[i]);
        const p = hourly.precipitation_probability ? Number(hourly.precipitation_probability[i]) : 100;
        if (!kind || !(p >= 50)) continue;
        const hh = t.slice(11, 16);
        const what = kind === 'kar' ? 'kar' : kind === 'fırtına' ? 'gök gürültülü sağanak' : 'yağmur';
        return `${what[0].toLocaleUpperCase('tr')}${what.slice(1)} bekleniyor: saat ${hh} civarı (%${Math.round(p)})`;
    }
    return '';
}

/**
 * Önümüzdeki 12 saatin en yüksek yağış olasılığı. Günün geneli kullanılmaz: sabah yağıp geçen yağmur
 * akşam da "Yağış %90" diye görünüyordu. Saatlik bilgi yoksa null.
 */
function rainChance(hourly, nowIso) {
    if (!hourly || !Array.isArray(hourly.time) || !Array.isArray(hourly.precipitation_probability)) return null;
    const hour = String(nowIso || '').slice(0, 13);
    const p = hourly.precipitation_probability.filter((v, i) => typeof v === 'number' && String(hourly.time[i]).slice(0, 13) >= hour);
    return p.length ? Math.max(...p) : null;
}

/** Uzun yazıyı kelime sınırından en fazla `lines` satıra böler; sığmayanın sonuna … koyar */
function wrapText(text, width = INFO_CHARS, lines = 2) {
    const out = [''];
    for (const w of String(text || '').trim().split(/ +/)) {
        const cur = out[out.length - 1];
        if (!cur) out[out.length - 1] = w;
        else if (cur.length + 1 + w.length <= width) out[out.length - 1] = `${cur} ${w}`;
        else if (w !== '·') out.push(w); // ayraç satır başında kalmasın
    }
    const cut = (s) => (s.length > width ? `${s.slice(0, width - 1).trimEnd()}…` : s);
    if (out.length > lines) { out.length = lines; out[lines - 1] = `${out[lines - 1].slice(0, width - 1).replace(/[ ·]+$/, '')}…`; }
    return out.map(cut).join('\n');
}

/** Ayrıntı satırı: "Çanakkale · Hissedilen 2° · 6° / 1° · Yağış %80" */
function weatherDetails(w) {
    return [
        w.city,
        w.feels !== null && w.feels !== undefined && Math.abs(w.feels - w.temp) >= 2 ? `Hissedilen ${w.feels}°` : '',
        w.hi !== null && w.hi !== undefined && w.lo !== null && w.lo !== undefined ? `${w.hi}° / ${w.lo}°` : '',
        w.rain >= 20 ? `Yağış %${w.rain}` : ''
    ].filter(Boolean).join('  ·  ');
}

/** Hazır arka planlar (fotoğraf yokken): koyu, göz yormayan renk geçişleri */
const GRADIENTS = [
    ['0x0f2027', '0x2c5364'],
    ['0x232526', '0x414345'],
    ['0x1a2a6c', '0x0b8793'],
    ['0x42275a', '0x734b6d'],
    ['0x0b3d2e', '0x2f6f4f'],
    ['0x3a1c14', '0x8a4b2a']
];

/** Yazı tipleri: ince (saat, sıcaklık), normal, kalın. İşletim sistemine göre ilk bulunan. */
function findFonts(exists = fs.existsSync, platform = process.platform) {
    const win = process.env.WINDIR || 'C:/Windows';
    const sets = platform === 'win32' ? [
        { light: `${win}/Fonts/segoeuil.ttf`, regular: `${win}/Fonts/segoeui.ttf`, bold: `${win}/Fonts/seguisb.ttf` },
        { light: `${win}/Fonts/arial.ttf`, regular: `${win}/Fonts/arial.ttf`, bold: `${win}/Fonts/arialbd.ttf` }
    ] : platform === 'darwin' ? [
        { light: '/System/Library/Fonts/Supplemental/Arial.ttf', regular: '/System/Library/Fonts/Supplemental/Arial.ttf', bold: '/System/Library/Fonts/Supplemental/Arial Bold.ttf' }
    ] : [
        // Debian/Ubuntu, openSUSE ve eski Fedora, yeni Fedora, Arch; DejaVu yoksa Liberation ya da Noto
        ...['truetype/dejavu', 'dejavu', 'dejavu-sans-fonts', 'TTF', 'truetype'].map(d => ({ light: `/usr/share/fonts/${d}/DejaVuSans-ExtraLight.ttf`, regular: `/usr/share/fonts/${d}/DejaVuSans.ttf`, bold: `/usr/share/fonts/${d}/DejaVuSans-Bold.ttf` })),
        ...['truetype/liberation', 'liberation-sans-fonts', 'liberation-sans', 'liberation'].map(d => ({ light: '', regular: `/usr/share/fonts/${d}/LiberationSans-Regular.ttf`, bold: `/usr/share/fonts/${d}/LiberationSans-Bold.ttf` })),
        ...['truetype/noto', 'noto', 'google-noto'].map(d => ({ light: `/usr/share/fonts/${d}/NotoSans-Light.ttf`, regular: `/usr/share/fonts/${d}/NotoSans-Regular.ttf`, bold: `/usr/share/fonts/${d}/NotoSans-Bold.ttf` }))
    ];
    // Hava simgeleri (☀ ☁ ☂ ❄ ⛈) için; yoksa simge gösterilmez
    const symbols = platform === 'win32' ? [`${win}/Fonts/seguisym.ttf`]
        : platform === 'darwin' ? ['/System/Library/Fonts/Apple Symbols.ttf']
            : sets.map(s => s.regular).filter(f => /DejaVuSans/.test(f));
    for (const s of sets) {
        if (!exists(s.regular)) continue;
        return {
            light: exists(s.light) ? s.light : s.regular, regular: s.regular, bold: exists(s.bold) ? s.bold : s.regular,
            symbol: symbols.find(f => exists(f)) || null
        };
    }
    return null;
}

/**
 * Bir fotoğrafı ekran karesine çeviren FFmpeg argümanları: bulanık dolgu, fotoğrafın tamamı ortada,
 * altta saat / hava için, üstte bilgi satırı için koyu geçiş.
 * @param {string} [creditFile]  internetten gelen fotoğrafın künyesi (ad · fotoğrafçı · lisans): en altta
 *   ortada küçük yazılır. Çalışma klasörüne göre göreli ad; yanında f_regular.ttf olmalı.
 */
function composeArgs(input, output, creditFile = null) {
    // 16:9'a yakın fotoğraflar (3:2 … 2,2:1) ekranı doldurur (kenarlardan en fazla %16 kırpılır); 4:3 gibi
    // daha dar ya da panorama gibi daha geniş olanlar bulanık dolgu üstünde bütün görünür.
    const fill = 'between(a\\,1.45\\,2.2)';
    const fw = `trunc(if(${fill}\\,max(${W}\\,${H}*a)\\,min(${W}\\,${H}*a))/2)*2`;
    const fh = `trunc(if(${fill}\\,max(${H}\\,${W}/a)\\,min(${H}\\,${W}/a))/2)*2`;
    const credit = creditFile
        ? `,drawtext=fontfile=f_regular.ttf:textfile=${creditFile}:expansion=none:fontsize=22:fontcolor=white@0.6:x=(w-tw)/2:y=h-44:shadowcolor=black@0.5:shadowx=0:shadowy=2`
        : '';
    const graph = [
        `[0:v]split[a][b]`,
        `[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=40,eq=brightness=-0.10:saturation=1.15[bg]`,
        `[b]scale=w=${fw}:h=${fh},crop=w=min(iw\\,${W}):h=min(ih\\,${H})[fg]`,
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,format=rgba[c]`,
        `color=c=black:s=${W}x760:d=1,format=rgba,geq=r=0:g=0:b=0:a='225*pow(Y/H\\,1.3)'[bot]`,
        `color=c=black:s=${W}x300:d=1,format=rgba,geq=r=0:g=0:b=0:a='170*(1-Y/H)'[top]`,
        `[c][bot]overlay=0:H-h[c2]`,
        `[c2][top]overlay=0:0${credit},format=yuvj420p[out]`
    ].join(';');
    return ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-i', input,
        '-filter_complex', graph, '-map', '[out]', '-frames:v', '1', '-q:v', '3', output];
}

/** Renk geçişli hazır arka plan */
function gradientArgs([c0, c1], output) {
    return ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-f', 'lavfi',
        '-i', `gradients=s=${W}x${H}:c0=${c0}:c1=${c1}:x0=0:y0=0:x1=${W}:y1=${H}:nb_colors=2:d=1`,
        '-frames:v', '1', '-q:v', '3', output];
}

/** FFmpeg concat listesi: her kare `seconds` saniye; son kare iki kez (concat son süreyi yok sayar) */
function concatList(frames, seconds) {
    const q = (f) => `file '${String(f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
    const lines = [];
    for (const f of frames) lines.push(q(f), `duration ${seconds}`);
    if (frames.length) lines.push(q(frames[frames.length - 1]));
    return lines.join('\n') + '\n';
}

/**
 * Fotoğrafların yavaş yakınlaşıp uzaklaşması ve kayması (Ken Burns): FFmpeg ifadeleri (bkz. kenBurnsFilter).
 * Hareket fotoğrafa değil zamana bağlıdır: yakınlık bir kosinüs dalgası (bir fotoğraf yakınlaşır, sonraki
 * uzaklaşır), yatay kayma ondan farklı periyotta bir sinüs. Böylece geçişte iki fotoğraf aynı hareketle
 * örtüşür, hiçbir anda sıçrama olmaz; dalganın tepeleri geçişlerin ortasına denk gelir (hareket orada en
 * yavaş). Alt kenar sabit kalır: fotoğrafın künyesi (en altta) kırpılmaz.
 * Gösterilen bölge: sol üst köşe (x, y), boyut w × h; W, H kare boyutu, on çıktı karesinin sırası.
 * @param {number} seconds  bir fotoğrafın ekranda kaldığı süre
 * @param {number} [every]  on sayacı kaç çıktı karesinde bir artıyor (bkz. MOTION_EVERY)
 */
function kenBurns(seconds, every = 1) {
    const t = every === 1 ? `(on/${FPS})` : `(on*${every}/${FPS})`;
    const z = `(1+${ZOOM}*(1-cos(PI*(${t}+${FADE / 2})/${seconds}))/2)`;
    const fx = `(0.5+0.45*sin(2*PI*${t}/${Math.round(seconds * 2.3)}))`;
    const w = `(W/${z})`, h = `(H/${z})`;
    return { z, w, h, x: `((W-${w})*${fx})`, y: `(H-${h})` };
}

/**
 * Ken Burns bölgesini kareye yayan filtre. zoompan DEĞİL: zoompan bölgenin konumunu ve boyutunu tam piksele
 * yuvarlar; hareket kare başına piksel altı olduğundan görüntü ileri geri sıçrıyordu (ölçüm: kare başına
 * ~0,06 piksel kayması gereken nokta 1,7 piksele kadar titriyordu). perspective konumları piksel altı
 * hassaslıkla örnekler (aynı ölçümde en fazla 0,016 piksel). Saniyede 25 kez ~1 işlemci çekirdeği ister.
 * @param {number} [every]  kaç karede bir hesaplanacağı (giren kare hızı FPS / every olmalı)
 */
function kenBurnsFilter(seconds, every = 1) {
    const { w, x, y } = kenBurns(seconds, every);
    const r = `${x}+${w}`;
    return `perspective=x0='${x}':y0='${y}':x1='${r}':y1='${y}':x2='${x}':y2='H':x3='${r}':y3='H':eval=frame`;
}

/**
 * Canlı yayının filtre zinciri. Çalışma klasöründe (cwd) çağrılır: yazı tipleri ve metin dosyaları
 * kısa göreli adlarla verilir (Windows sürücü harfindeki ":" kaçış gerektirmesin).
 */
function liveFilter({ seconds = 40, motion = true, qr = null } = {}) {
    const t = (o) => 'drawtext=' + Object.entries(o).map(([k, v]) => `${k}=${v}`).join(':');
    const blend = (fps) => `framerate=fps=${fps}:interp_start=0:interp_end=255:scene=100`;
    const shadow = { shadowcolor: 'black@0.45', shadowx: 0, shadowy: 3 };
    // Karekod tek karelik resimdir; overlay son kareyi yayın boyunca gösterir. Altına ne işe yaradığı yazılır
    const qrText = qr && t({ fontfile: 'f_bold.ttf', textfile: 'qr.txt', expansion: 'none', fontsize: 26, fontcolor: 'white', borderw: 3, bordercolor: 'black@0.6', x: `w-${QR.right + Math.round(qr.size / 2)}-tw/2`, y: QR.top + qr.size + 10 });
    return [
        // expansion=none: yazılarda % gibi işaretler olduğu gibi çıksın ("Yağış %80")
        // Kareler FADE (2) sn'de bir; aralar 25 kare/sn ile doldurulur: fotoğraf değişirken 2 sn yumuşak geçiş,
        // değişmezken aynı kare. Sonra Ken Burns: her kare 1080p'de piksel altı hassaslıkla yeniden örneklenir
        // (perspective; bkz. kenBurnsFilter), ama 3 karede bir: aradakileri ikinci framerate harmanlar.
        // realtime: kareler gerçek zamanda üretilsin (yoksa FFmpeg yayını saniyede onlarca saniye hızla
        // üretir, TV'nin listesi kaçar). -re resim listesinde işe yaramıyor.
        `[0:v]fps=1/${FADE},`
            + (motion ? [blend(`${FPS}/${MOTION_EVERY}`), kenBurnsFilter(seconds, MOTION_EVERY), blend(FPS)].join(',') : blend(FPS))
            + ',realtime,format=yuv420p',
        t({ fontfile: 'f_light.ttf', textfile: 'clock.txt', reload: FPS, expansion: 'none', fontsize: 250, fontcolor: 'white', x: 104, y: 'h-440', ...shadow }),
        t({ fontfile: 'f_regular.ttf', textfile: 'date.txt', reload: FPS, expansion: 'none', fontsize: 56, fontcolor: 'white@0.9', x: 116, y: 'h-160', ...shadow }),
        // Sağ sütun: simge, sıcaklık, hava (büyük: "Yağmurlu"), ayrıntı (şehir · hissedilen · en yüksek/düşük · yağış)
        t({ fontfile: 'f_symbol.ttf', textfile: 'icon.txt', reload: FPS, expansion: 'none', fontsize: 120, fontcolor: 'white', x: 'w-tw-118', y: 'h-600', ...shadow }),
        t({ fontfile: 'f_light.ttf', textfile: 'temp.txt', reload: FPS, expansion: 'none', fontsize: 160, fontcolor: 'white', x: 'w-tw-110', y: 'h-460', ...shadow }),
        t({ fontfile: 'f_regular.ttf', textfile: 'sky.txt', reload: FPS, expansion: 'none', fontsize: 68, fontcolor: 'white', x: 'w-tw-114', y: 'h-255', ...shadow }),
        t({ fontfile: 'f_regular.ttf', textfile: 'place.txt', reload: FPS, expansion: 'none', fontsize: 40, fontcolor: 'white@0.85', x: 'w-tw-116', y: 'h-152', ...shadow }),
        t({ fontfile: 'f_bold.ttf', textfile: 'info.txt', reload: FPS, expansion: 'none', fontsize: 38, line_spacing: 6, fontcolor: 'white@0.92', x: 110, y: 86, ...shadow }),
        // Deprem uyarısı (yokken boş): başlık ve ayrıntı
        t({ fontfile: 'f_bold.ttf', textfile: 'quake.txt', reload: FPS, expansion: 'none', fontsize: 104, fontcolor: '0xFFB02E', borderw: 5, bordercolor: 'black@0.7', x: 108, y: 230 }),
        t({ fontfile: 'f_bold.ttf', textfile: 'quake2.txt', reload: FPS, expansion: 'none', fontsize: 46, line_spacing: 8, fontcolor: 'white', borderw: 4, bordercolor: 'black@0.7', x: 112, y: 372 }),
        // Sağ üst: sıradaki namaz vakti
        t({ fontfile: 'f_regular.ttf', textfile: 'prayer.txt', reload: FPS, expansion: 'none', fontsize: 36, fontcolor: 'white@0.92', x: 'w-tw-112', y: 88, ...shadow }),
        ...(qr ? [qrText] : [])
    ].join(',') + (qr ? `[yazi];movie=qr.pgm,format=yuv420p[qr];[yazi][qr]overlay=W-w-${QR.right}:${QR.top}:eof_action=repeat[v]` : '[v]');
}

/**
 * Ses zinciri: sessizlik. Boşta ekran sessizdir (internet radyosu kaldırıldı: kutu radyoyu hızlı ve
 * tekrarlayarak çalıyordu). Ses izi yine de olmalı: kutunun oynatıcısı sessiz (ses izi olmayan) yayını
 * açmayabilir. Görüntüden AYRI bir filtre grafiğinde: aynı grafikte realtime ile arealtime birbirini bekletir.
 */
function audioFilter() {
    return `anullsrc=r=${AUDIO_RATE}:cl=stereo,arealtime[a]`;
}

/**
 * Canlı yayın argümanları (çalışma klasöründe: list.txt, metin dosyaları, yazı tipleri)
 * @param {{ seconds?: number, motion?: boolean, gpu?: boolean, tag?: string }} [o]  bir fotoğrafın süresi, Ken Burns hareketi,
 *   gpu: görüntüyü NVIDIA kodlasın, sürecin etiketi (komut satırında görünür: yetim kalan yayın bununla bulunur, bkz. killOrphans)
 */
function liveArgs({ seconds = 40, motion = true, gpu = false, tag = '', qr = null } = {}) {
    return ['-hide_banner', '-v', 'error', '-nostdin',
        // Filtreler 2 iş parçacığında: makinedeki bütün çekirdeklere bölmek boşa bekleme demekti. Ölçüm (gerçek
        // zamanlı, 1080p25): iş parçacığı sınırı yükü ~%15 düşürüyor.
        '-filter_complex_threads', '2',
        '-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', 'list.txt',
        '-filter_complex', liveFilter({ seconds, motion, qr }), '-filter_complex', audioFilter(), '-map', '[v]', '-map', '[a]',
        // Görüntü yavaş hareketli fotoğraf: veryfast ile 1,5 Mbit/sn, ultrafast'ın 4 Mbit/sn'sinden daha iyi görünür
        // (ölçüm, SSIM: 0,984 / 0,974) ve ev ağını (Wi-Fi) üçte bir yorar; bedeli ~0,5 işlemci çekirdeği daha.
        // NVIDIA bu işi işlemciyi yormadan ve aynı bantta daha net yapar (ölçüm, SSIM: 0,918 / 0,877; kart ~4 W fazla çeker).
        ...(gpu
            ? ['-c:v', 'h264_nvenc', '-preset', 'p7', '-tune', 'hq', '-rc', 'vbr', '-multipass', 'fullres', '-rc-lookahead', '20', '-spatial-aq', '1', '-temporal-aq', '1', '-b_ref_mode', 'disabled']
            : ['-c:v', 'libx264', '-preset', 'veryfast']),
        '-profile:v', 'main', '-level', '4.0',
        '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0',
        '-b:v', motion ? '1500k' : '1000k', '-maxrate', motion ? '2000k' : '1500k', '-bufsize', '4000k',
        '-c:a', 'aac', '-b:a', '64k', '-ar', String(AUDIO_RATE), '-ac', '2',
        ...(tag ? ['-metadata', `comment=${tag}`] : []),
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_flags', 'delete_segments+independent_segments',
        '-hls_segment_filename', 'seg_%05d.ts', 'live.m3u8'
    ];
}

/**
 * Bir fotoğrafın ekranda kalma süresi (sn): 10–600, çift sayı (kareler FADE = 2 sn'de bir okunur;
 * tek sayıda geçişler kayardı). Varsayılan 40.
 */
function photoSeconds(v) {
    const s = Math.max(10, Math.min(600, Math.round(Number(v)) || 40));
    return Math.round(s / FADE) * FADE;
}

/** Saat yazısı: "09:05" */
function clockText(d) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Telefonda kumandayı açan adres */
function phoneUrl(ip, port) {
    return `http://${ip}:${port}/#kumanda`;
}

class AmbientScreen {
    /**
     * @param {{
     *   workDir: string,
     *   photos: () => string[],                    fotoğraf dosyaları (yenisi önce)
     *   tv: { play(ip: string, url: string, title: string): Promise<any>, localIpFor(ip: string): string },
     *   playback: import('./services/PlaybackService').PlaybackService,
     *   port: number,
     *   config: { get(k: string): any },
     *   info?: () => Promise<string[]>,            bilgi satırında sırayla gösterilecekler
     *   cityPhotos?: { get(city: string): Promise<Array<{ file: string, credit: string }>> }  şehrin fotoğrafları (internetten)
     *   feeds?: import('./AmbientFeeds').AmbientFeeds  namaz vakitleri, piyasa, maçlar
     *   quakes?: { alert(): object|null, line(): string }  depremler (src/QuakeWatch.js)
     *   gpu?: () => boolean,                       görüntüyü NVIDIA kodlayabilir mi
     *   textWaitMs?: number,                       açılış internet yazılarını en çok bu kadar bekler
     *   fetchJson?: (url: string) => Promise<any>,
     *   spawn?: typeof nodeSpawn, now?: () => number, logger?: object,
     *   latencySec?: number, idleMs?: number
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            spawn: nodeSpawn, now: Date.now, logger: console, latencySec: 8, idleMs: 30000,
            info: async () => [], fetchJson: defaultFetchJson, kill: killTree, restartMs: 1500, gpu: () => false, textWaitMs: TEXT_WAIT_MS
        }, deps);
        this.proc = null;
        this.exited = Promise.resolve(); // son FFmpeg'in kapanması (yeniden başlatmada beklenir)
        this.liveDir = this.dir('canli');
        this.state = null;       // { tvIp, startedAt, lastHit, url }
        this.weather = null;     // { city, temp, sky, hi, lo, at }
        this.geo = null;         // { name, lat, lon, query }
        this.infoItems = [];
        this.infoIndex = 0;
        this.timer = null;
        this.clockTimer = null;
        this.starting = null;
        this.crashes = [];       // kendiliğinden yeniden açılma anları
        this.demoUntil = 0;      // deprem uyarısı denemesi
        this.tag = `sungate-ambient-${crypto.createHash('md5').update(path.resolve(this.workDir)).digest('hex').slice(0, 10)}`;
        this.playback.on('ended', (pb) => { if (pb && pb.ambient) this.stop('ended'); });
        // Sunucu kapanırken yayın arkada çalışmaya devam etmesin
        this._onExit = () => { if (this.proc) this.kill(this.proc, true); };
        process.on('exit', this._onExit);
    }

    get active() { return !!this.proc; }
    dir(...p) { return path.join(this.workDir, ...p); }

    status() {
        return {
            active: this.active,
            starting: !!this.starting,
            city: this.weather ? this.weather.city : null,
            weather: this.weather ? { temp: this.weather.temp, sky: this.weather.sky } : null
        };
    }

    /** Gösterilecek fotoğraflar: telefondan gönderilenler + (açıksa) şehrin internetten gelen fotoğrafları */
    async sources() {
        const own = (this.photos() || []).slice(0, 40).map(file => ({ file, credit: null }));
        const city = String(this.config.get('ambientCity') || '').trim();
        let web = [];
        if (city && this.cityPhotos && this.config.get('ambientCityPhotos') !== false) {
            try { web = await this.cityPhotos.get(city, { places: this.config.get('ambientPlaces') || '' }); } catch (e) { web = []; }
        }
        return own.concat(web).slice(0, 60);
    }

    /**
     * Kare dosyaları: fotoğraflar (önbellekten) yoksa renk geçişleri
     * @param {{ regular?: string }} [fonts]  künye yazısı için yazı tipi
     */
    async frames(fonts = null) {
        const framesDir = this.dir('kareler');
        fs.mkdirSync(framesDir, { recursive: true });
        const fontCopy = path.join(framesDir, 'f_regular.ttf');
        if (fonts && fonts.regular && !fs.existsSync(fontCopy)) { try { fs.copyFileSync(fonts.regular, fontCopy); } catch (e) { /* künyesiz */ } }
        const list = await this.sources(), done = new Array(list.length).fill(null);
        const compose = async ({ file: p, credit }) => {
            let st;
            try { st = fs.statSync(p); } catch (e) { return null; }
            const key = crypto.createHash('md5').update(`${COMPOSE_VERSION}|${p}|${st.size}|${st.mtimeMs}|${credit || ''}`).digest('hex').slice(0, 16);
            const f = path.join(framesDir, `${key}.jpg`);
            if (!fs.existsSync(f)) {
                let creditFile = null;
                if (credit && fs.existsSync(fontCopy)) {
                    creditFile = `${key}.txt`;
                    fs.writeFileSync(path.join(framesDir, creditFile), credit);
                }
                try { await this.run(composeArgs(p, f, creditFile), { cwd: framesDir }); } catch (e) { this.logger.warn('AMBIENT', `Fotoğraf hazırlanamadı (${path.basename(p)}): ${e.message}`); return null; }
            }
            return f;
        };
        // Birkaçı aynı anda: 40 fotoğrafın ilk hazırlanışı yarım dakikayı geçiyordu
        let next = 0;
        await Promise.all(Array.from({ length: COMPOSE_PARALLEL }, async () => {
            while (next < list.length) { const i = next++; done[i] = await compose(list[i]); }
        }));
        const out = done.filter(Boolean);
        if (out.length) {
            // Artık kullanılmayan kareler (silinen fotoğraf, eski hazırlama biçimi) birikmesin
            const used = new Set(out.map(f => path.basename(f, '.jpg')));
            try {
                for (const n of fs.readdirSync(framesDir)) {
                    const m = /^([0-9a-f]{16})\.(jpg|txt)$/.exec(n);
                    if (m && !used.has(m[1])) { try { fs.unlinkSync(path.join(framesDir, n)); } catch (e) { /* kullanımda */ } }
                }
            } catch (e) { /* klasör okunamadı */ }
            return out;
        }
        for (let i = 0; i < GRADIENTS.length; i++) {
            const raw = path.join(framesDir, `renk_${i}_ham.jpg`), f = path.join(framesDir, `renk_${i}.jpg`);
            if (!fs.existsSync(f)) {
                try { await this.run(gradientArgs(GRADIENTS[i], raw)); await this.run(composeArgs(raw, f)); } catch (e) { continue; }
            }
            out.push(f);
        }
        return out;
    }

    /** Kısa FFmpeg işi (kare hazırlama) */
    run(args, { cwd } = {}) {
        return new Promise((resolve, reject) => {
            const p = this.spawn('ffmpeg', args, cwd ? { cwd, windowsHide: true } : { windowsHide: true });
            let err = '';
            p.stderr && p.stderr.on('data', (c) => { err = (err + c).slice(-600); });
            p.on('error', reject);
            p.on('close', (code) => code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `FFmpeg çıkış kodu ${code}`)));
        });
    }

    /**
     * Ekran yazısı dosyası. FFmpeg (drawtext reload) bu dosyaları saniyede bir yeniden okur ve okuyamazsa
     * yayının TAMAMI kapanır. Windows'ta dosyayı değiştirmenin iki olağan yolu da bunu tetikler:
     *   - geçici dosyaya yazıp taşımak: o anda açmaya çalışan FFmpeg "Permission denied" (-13) alır;
     *   - üstüne yazmak: dosya bir an boş kalır, FFmpeg boş dosyayı okuyamaz (-1).
     * Bu yüzden dosya hep aynı boyda (TEXT_BYTES) tutulur ve yerinde güncellenir: hiç silinmez, hiç
     * boşalmaz. Yazının sonu sıfır baytla doldurulur: FFmpeg yazıyı ilk sıfırda bitmiş sayar. (Satır sonuyla
     * doldurmak her karede yüzlerce boş satır dizdirip yayını yarı hıza düşürüyordu: radyo takılıp geri sarıyordu.)
     * Değişmeyen yazı yeniden yazılmaz.
     */
    writeText(name, text) {
        const f = path.join(this.liveDir, name);
        const body = text && text.trim() ? String(text).slice(0, 160) : ' ';
        if (!this.written) this.written = new Map();
        if (this.written.get(f) === body) return;
        const buf = Buffer.alloc(TEXT_BYTES, 0);
        Buffer.from(body).copy(buf, 0, 0, TEXT_BYTES - 1);
        try {
            if (!fs.existsSync(f)) fs.writeFileSync(f, buf);
            else {
                const fd = fs.openSync(f, 'r+');
                try { fs.writeSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
            }
            this.written.set(f, body);
        } catch (e) { /* bir sonraki güncellemede */ }
    }

    /**
     * Saat: sunucunun saatinden, TV'nin geriden oynatma payıyla. Eskiden FFmpeg'in kendi zamanından
     * çiziliyordu; bilgisayar birkaç saniye tıkanınca FFmpeg o süreyi atlıyor ve saat kalıcı olarak geri kalıyordu.
     */
    writeClock() {
        const d = new Date(this.now() + this.latencySec * 1000);
        this.writeText('clock.txt', clockText(d));
        this.writeText('date.txt', dateLine(d));
    }

    /** Ayarlardaki şehrin konumu (bir kez sorulur); bulunamazsa null. Deprem izleyici de kullanır. */
    async locate() {
        const city = String(this.config.get('ambientCity') || '').trim();
        if (!city) return null;
        if (this.geo && this.geo.query === city) return this.geo;
        // Bulunamadıysa / internet yoksa 2 dk boyunca yeniden sorulmaz
        if (this.geoFail && this.geoFail.city === city && this.now() < this.geoFail.until) return null;
        if (this.locating && this.locating.city === city) return this.locating.job;
        const job = (async () => {
            try {
                const g = await this.fetchJson(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=tr&name=${encodeURIComponent(city)}`);
                const r = g && g.results && g.results[0];
                if (r) { this.geo = { query: city, name: r.name, lat: r.latitude, lon: r.longitude, tz: r.timezone || null }; return this.geo; }
                this.logger.warn('AMBIENT', `Şehir bulunamadı: ${city}`);
            } catch (e) { this.logger.warn('AMBIENT', `Hava durumu alınamadı: ${e.message}`); }
            this.geoFail = { city, until: this.now() + RETRY_MS };
            return null;
        })().finally(() => { this.locating = null; });
        this.locating = { city, job };
        return job;
    }

    /** Hava durumu (Open-Meteo, anahtarsız). Şehir yoksa / internet yoksa boş. 20 dk'da bir yenilenir. */
    async refreshWeather(force = false) {
        const city = String(this.config.get('ambientCity') || '').trim();
        if (!city) { this.weather = null; return; }
        if (!force && this.weather && this.weather.query === city && this.now() - this.weather.at < 20 * 60000) return;
        // Şehir değişti: eskisinin havası gösterilmesin
        if (this.weather && this.weather.query !== city) this.weather = null;
        if (!await this.locate()) return this.dropOldWeather();
        // Alınamadıysa 2 dk beklenir (eskiden her 10 sn'de bir sorulup Günlük'e yazılıyordu)
        if (!force && this.weatherFail && this.weatherFail.city === city && this.now() < this.weatherFail.until) return this.dropOldWeather();
        try {
            const w = await this.fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${this.geo.lat}&longitude=${this.geo.lon}`
                + '&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m'
                + '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max'
                + '&hourly=precipitation_probability,weather_code&forecast_hours=12&timezone=auto&forecast_days=1');
            const cur = w && w.current;
            if (!cur) throw new Error('hava durumu cevabı boş');
            const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
            const daily = (k) => (w.daily && Array.isArray(w.daily[k]) ? num(w.daily[k][0]) : null);
            const round = (v) => (v === null ? null : Math.round(v));
            this.weather = {
                query: city, city: this.geo.name, at: this.now(),
                temp: Math.round(cur.temperature_2m), sky: skyText(cur.weather_code),
                code: cur.weather_code,
                icon: weatherIcon(cur.weather_code, cur.is_day !== 0),
                feels: round(num(cur.apparent_temperature)),
                wind: round(num(cur.wind_speed_10m)),
                hi: round(daily('temperature_2m_max')),
                lo: round(daily('temperature_2m_min')),
                rain: round(rainChance(w.hourly, cur.time) ?? daily('precipitation_probability_max')),
                upcoming: upcomingPrecip(w.hourly, cur.time, cur.weather_code)
            };
        } catch (e) {
            this.logger.warn('AMBIENT', `Hava durumu alınamadı: ${e.message}`);
            this.weatherFail = { city, until: this.now() + RETRY_MS };
            this.dropOldWeather();
        }
    }

    /** 2 saatten eski hava bilgisi gösterilmez */
    dropOldWeather() {
        if (this.weather && this.now() - this.weather.at > 2 * 3600000) this.weather = null;
    }

    /** Deprem uyarısı (yoksa boş). Deneme istenmişse örnek uyarı, "DENEME" yazısıyla. */
    writeQuake() {
        const q = this.now() < this.demoUntil ? { title: 'DENEME · DEPREM 4,6', detail: 'Bu bir denemedir, gerçek deprem değildir.' }
            : this.quakes ? this.quakes.alert() : null;
        this.writeText('quake.txt', q ? q.title : '');
        this.writeText('quake2.txt', q ? wrapText(q.detail, QUAKE_CHARS) : '');
    }

    /** Uyarının nasıl göründüğünü 1 dk gösterir. Ekran açık değilse false. */
    demoQuake() {
        if (!this.active) return false;
        this.demoUntil = this.now() + 60000;
        this.writeQuake();
        return true;
    }

    /** Ekrandaki yazıları günceller (her 10 sn): tarih, hava, sırayla bilgi satırı */
    async refreshTexts({ rotate = true } = {}) {
        this.writeClock();
        this.writeQuake();
        await this.refreshWeather();
        const w = this.weather;
        this.writeText('icon.txt', w && this.hasSymbols ? w.icon : '');
        this.writeText('temp.txt', w ? `${w.temp}°` : '');
        this.writeText('sky.txt', w ? [w.sky, w.wind >= 35 ? 'Rüzgarlı' : ''].filter(Boolean).join(' · ') : '');
        this.writeText('place.txt', w ? weatherDetails(w) : '');
        const feeds = this.feeds;
        let prayer = '';
        if (feeds && this.geo && this.geo.query === String(this.config.get('ambientCity') || '').trim() && this.config.get('ambientPrayer') !== false) { try { prayer = await feeds.prayer(this.geo); } catch (e) { prayer = ''; } }
        this.writeText('prayer.txt', prayer);
        if (rotate) {
            if (!this.infoItems.length || this.infoIndex >= this.infoItems.length) {
                this.infoIndex = 0;
                try { this.infoItems = (await this.info()).filter(Boolean).slice(0, 8); } catch (e) { this.infoItems = []; }
                // Döviz / altın, takımın maçları
                if (feeds) {
                    try {
                        this.infoItems.push(...await feeds.items({
                            market: this.config.get('ambientMarket') !== false,
                            team: String(this.config.get('ambientTeam') || '').trim()
                        }));
                    } catch (e) { /* internet yok */ }
                }
                const quake = this.quakes ? this.quakes.line() : '';
                if (quake) this.infoItems.push(quake);
                // Yaklaşan yağmur / kar en başta
                if (this.weather && this.weather.upcoming) this.infoItems.unshift(this.weather.upcoming);
            }
            this.writeText('info.txt', wrapText(this.infoItems[this.infoIndex++]));
        }
    }

    /**
     * Boşta ekranı başlatır ve TV'ye gönderir.
     * @returns {Promise<object>} status()
     */
    async start(tvIp) {
        if (!this.starting) this.starting = this._start(tvIp).finally(() => { this.starting = null; });
        await this.starting;
        return this.status();
    }

    async _start(tvIp) {
        this.stop('restart', { silent: true });
        // Eski FFmpeg tamamen kapansın (Windows'ta çalışan sürecin klasörü silinemez / kilitli kalır)
        await Promise.race([this.exited, new Promise(r => setTimeout(r, 5000))]);
        const fonts = findFonts();
        if (!fonts) throw Object.assign(new Error('Ekran yazıları için yazı tipi bulunamadı.'), { code: 'NO_FONT' });
        // Her açılış kendi klasöründe: eskisi hâlâ kilitliyse bile yenisi açılır; eskiler fırsat buldukça silinir
        const live = this.dir(`canli-${this.now()}`);
        this.cleanupOld(live);
        fs.mkdirSync(live, { recursive: true });
        this.liveDir = live;
        fs.copyFileSync(fonts.light, path.join(live, 'f_light.ttf'));
        fs.copyFileSync(fonts.regular, path.join(live, 'f_regular.ttf'));
        fs.copyFileSync(fonts.bold, path.join(live, 'f_bold.ttf'));
        // Simge yazı tipi yoksa yerine normal yazı tipi (simge dosyası boş kalır)
        this.hasSymbols = !!fonts.symbol;
        fs.copyFileSync(fonts.symbol || fonts.regular, path.join(live, 'f_symbol.ttf'));

        // Yazılar (internet) ve kareler (FFmpeg) birbirini beklemesin
        this.infoItems = []; this.infoIndex = 0;
        // FFmpeg açılırken bütün yazı dosyaları var olmalı: internetten gelecekler boş başlar
        for (const n of ['icon', 'temp', 'sky', 'place', 'prayer', 'info']) this.writeText(`${n}.txt`, '');
        this.refreshing = true; // gecikirse tick() üstüne ikinci bir yenileme açmasın
        const texts = this.refreshTexts().catch(() => { }).finally(() => { this.refreshing = false; });
        const frames = await this.frames(fonts);
        if (!frames.length) throw new Error('Ekran kareleri hazırlanamadı (FFmpeg çalışıyor mu?).');
        // Fotoğraflar karışık sırayla
        for (let i = frames.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [frames[i], frames[j]] = [frames[j], frames[i]]; }
        const seconds = photoSeconds(this.config.get('ambientSeconds'));
        this.seconds = seconds;
        fs.writeFileSync(path.join(live, 'list.txt'), concatList(frames, seconds));

        // Hava durumu sunucusu cevap vermeyince ekran 10 sn'den geç açılıyordu
        await Promise.race([texts, new Promise(r => setTimeout(r, this.textWaitMs))]);
        this.writeClock();
        this.qr = this.writeQr(live, this.tv.localIpFor(tvIp));

        let run = await this.spawnLive(live);
        // NVIDIA açılamadı (sürücü, dolu oturum): işlemciyle denenir
        if (!run.ready && run.gpu && this.gpuFailed) run = await this.spawnLive(live);
        const { proc, ready, err } = run;
        if (!ready || this.proc !== proc) {
            this.stop('failed', { silent: true });
            throw new Error(`Boşta ekran yayını hazırlanamadı${err() ? `: ${err()}` : ''}`);
        }
        const url = `http://${this.tv.localIpFor(tvIp)}:${this.port}/ambient/live.m3u8`;
        this.state = { tvIp, startedAt: this.now(), lastHit: this.now(), url };
        await this.tv.play(tvIp, url, 'SunGate');
        this.playback.start({ videoUrl: url, title: 'Boşta ekran', tvIp, seekable: false, duration: 0, ambient: true });
        this.logger.success('AMBIENT', `🌙 Boşta ekran açıldı (${frames.length} kare, ${seconds} sn arayla)`);

        clearInterval(this.timer);
        this.timer = setInterval(() => this.tick().catch(e => this.logger.warn('AMBIENT', e.message)), 10000);
        if (this.timer.unref) this.timer.unref();
        clearInterval(this.clockTimer);
        this.clockTimer = setInterval(() => this.writeClock(), 1000);
        if (this.clockTimer.unref) this.clockTimer.unref();
        return this.status();
    }

    /**
     * Kumandanın adresini karekod olarak yazar (telefonun kamerasıyla okutulunca kumanda açılır).
     * Şifre karekoda konmaz: panel şifresi varsa telefonda yine sorulur (ekranı gören herkes girmesin).
     * @returns {{ size: number } | null} kapalıysa ya da bilgisayarın ev ağı adresi yoksa null
     */
    writeQr(live, ip) {
        if (this.config.get('ambientQr') === false || !ip || /^127\./.test(ip)) return null;
        // Misafir modu açıksa ekrandaki karekod misafir kumandasını açar (panel sahibinin telefonunda tam kumandayı)
        const guest = !!(this.guests && this.guests.active);
        try {
            const { buffer, size } = QrCode.toPgm(guest ? this.guests.url(ip, this.port) : phoneUrl(ip, this.port), QR.max);
            fs.writeFileSync(path.join(live, 'qr.pgm'), buffer);
            fs.writeFileSync(path.join(live, 'qr.txt'), guest ? 'Misafir kumandası' : 'Kumanda için okutun');
            return { size };
        } catch (e) { this.logger.warn('AMBIENT', `Karekod hazırlanamadı: ${e.message}`); return null; }
    }

    /** Canlı yayın FFmpeg'ini başlatır ve ilk parçaları bekler */
    async spawnLive(live) {
        const gpu = !this.gpuFailed && !!this.gpu();
        const proc = this.spawn('ffmpeg', liveArgs({ seconds: this.seconds || 40, gpu, tag: this.tag, qr: this.qr }), { cwd: live, windowsHide: true });
        this.proc = proc;
        this.exited = new Promise(resolve => { proc.on('close', resolve); proc.on('error', resolve); });
        let err = '';
        proc.stderr && proc.stderr.on('data', (c) => { err = (err + c).slice(-800); });
        proc.on('error', (e) => { this.logger.warn('AMBIENT', `FFmpeg başlatılamadı: ${e.message}`); });
        proc.on('close', (code) => {
            if (this.proc !== proc) return;
            this.proc = null;
            if (code && gpu) {
                this.gpuFailed = true; // sunucu yeniden açılana kadar işlemci kodlar
                this.logger.warn('AMBIENT', 'Boşta ekranı NVIDIA kodlayamadı; işlemciyle sürecek.');
            }
            if (code && err) this.logger.warn('AMBIENT', `Boşta ekran durdu: ${err.trim().split('\n').pop()}`);
            const st = this.state;
            this._ended('ffmpeg');
            if (st) this.reopen(st);
        });

        // TV'ye göndermeden önce ilk parçalar hazır olsun
        const ready = await this.waitForSegments(live, 2, 20000);
        return { proc, gpu, ready: ready && this.proc === proc, err: () => (err.trim().split('\n').pop() || '') };
    }

    /**
     * FFmpeg kendiliğinden kapandı: TV hâlâ izliyorduysa ekran yeniden açılır (TV donmuş karede kalmasın).
     * 10 dakikada en fazla 3 kez; arada başka bir şey açıldıysa dokunulmaz.
     */
    reopen({ tvIp, lastHit }) {
        const now = this.now();
        if (now - lastHit > this.idleMs) return;
        this.crashes = this.crashes.filter(t => now - t < 600000);
        if (this.crashes.length >= 3) { this.logger.warn('AMBIENT', 'Boşta ekran art arda kapandı; yeniden açılmayacak.'); return; }
        this.crashes.push(now);
        this.reopenTimer = setTimeout(() => {
            if (this.active || this.starting || this.playback.current) return;
            this.logger.info('AMBIENT', 'Boşta ekran yeniden açılıyor.');
            this.start(tvIp).catch(e => this.logger.warn('AMBIENT', `Boşta ekran açılamadı: ${e.message}`));
        }, this.restartMs);
        if (this.reopenTimer.unref) this.reopenTimer.unref();
    }

    /**
     * Önceki sunucudan yetim kalan yayınları kapatır (sunucu açılırken bir kez). Sunucu aniden kapanırsa
     * (pencere / görev sonlandırma) FFmpeg'i çalışmaya devam eder: biri 87 saat boşuna çalışmıştı. Yalnız
     * komut satırında bu klasörün etiketi olan FFmpeg'ler kapatılır.
     */
    async killOrphans({ exec = execFile, platform = process.platform } = {}) {
        if (this.active || this.starting) return 0;
        const run = (cmd, args) => new Promise((resolve) => exec(cmd, args, { windowsHide: true, timeout: 20000 }, (e, out) => resolve(String(out || ''))));
        const out = platform === 'win32'
            ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                `Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" | Where-Object { $_.CommandLine -like '*${this.tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }`])
            : await run('sh', ['-c', `for p in $(pgrep -x ffmpeg); do ps -o args= -p $p | grep -q '${this.tag}' && kill -9 $p && echo $p; done`]);
        const n = (out.match(/\d+/g) || []).length;
        if (n) this.logger.info('AMBIENT', 'Önceki açılıştan kalan boşta ekran yayını kapatıldı.');
        if (!this.active && !this.starting) this.cleanupOld(null);
        return n;
    }

    /** Önceki açılışların klasörleri (kilitli olan kalır, bir dahaki sefere silinir) */
    cleanupOld(keep) {
        let names = [];
        try { names = fs.readdirSync(this.workDir); } catch (e) { return; }
        for (const n of names) {
            const p = this.dir(n);
            if (p === keep || !/^canli(-\d+)?$/.test(n)) continue;
            try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* hâlâ kullanımda */ }
        }
    }

    waitForSegments(dir, n, timeoutMs) {
        const until = this.now() + timeoutMs;
        return new Promise((resolve) => {
            const check = () => {
                let count = 0;
                try { count = (fs.readFileSync(path.join(dir, 'live.m3u8'), 'utf8').match(/\.ts/g) || []).length; } catch (e) { /* henüz yok */ }
                if (count >= n) return resolve(true);
                if (!this.proc || this.now() > until) return resolve(false);
                setTimeout(check, 300);
            };
            check();
        });
    }

    /** TV yayını istedi (liste / parça) */
    hit() { if (this.state) this.state.lastHit = this.now(); }

    /** 10 sn'de bir: yazıları yenile; TV uzun süredir istemiyorsa (başka şeye geçti) kapat */
    async tick() {
        if (!this.active || !this.state) return;
        if (this.now() - this.state.lastHit > this.idleMs) {
            this.logger.info('AMBIENT', 'TV boşta ekranı artık izlemiyor; yayın kapatıldı.');
            this.stop('tv-left');
            return;
        }
        // İnternet yavaşsa önceki yenileme sürüyor olabilir: üst üste binip bilgi satırını atlatmasın
        if (this.refreshing) return;
        this.refreshing = true;
        try { await this.refreshTexts(); } finally { this.refreshing = false; }
    }

    _ended(reason) {
        clearInterval(this.timer); this.timer = null;
        clearInterval(this.clockTimer); this.clockTimer = null;
        this.state = null;
        const pb = this.playback.current;
        if (pb && pb.ambient && reason !== 'ended') this.playback.stop(reason);
    }

    /** Yayını kapatır (TV'ye komut göndermez) */
    stop(reason = 'stop', { silent = false } = {}) {
        clearTimeout(this.reopenTimer);
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            this.kill(proc);
            if (!silent) this.logger.info('AMBIENT', 'Boşta ekran kapatıldı.');
        }
        this._ended(reason);
    }

    /** /ambient/<ad> isteğinin dosyası (yoksa null) */
    file(name) {
        const base = path.basename(String(name));
        if (base !== 'live.m3u8' && !/^seg_\d+\.ts$/.test(base)) return null;
        const f = path.join(this.liveDir, base);
        return this.active && fs.existsSync(f) ? f : null;
    }
}

function defaultFetchJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'SunGate' } })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}

module.exports = { phoneUrl, AmbientScreen, dateLine, skyText, precipKind, weatherIcon, upcomingPrecip, rainChance, wrapText, weatherDetails, findFonts, composeArgs, gradientArgs, concatList, liveFilter, audioFilter, liveArgs, clockText, kenBurns, kenBurnsFilter, photoSeconds, FPS };

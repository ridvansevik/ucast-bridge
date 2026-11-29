/**
 * HDR → SDR renk dönüşümü (saf fonksiyonlar + bir kez yazılan renk tablosu).
 *
 * HDR filmler (çoğu 4K / H.265 10 bit sürüm) renkleri geniş BT.2020 alanında ve PQ / HLG parlaklık
 * eğrisiyle saklar. Bu bilgi atılıp olduğu gibi TV'nin anladığı BT.709'a çevrilince görüntü soluk,
 * gri ve "yıkanmış" görünür. Doğru çevirmek için: parlaklık eğrisi açılır (doğrusal ışık), renk
 * alanı daraltılır, parlak bölgeler yumuşakça sıkıştırılır (ITU-R BT.2390 eğrisi: koyu ve orta tonlar
 * olduğu gibi kalır, sadece TV'nin gösteremeyeceği parlaklar sıkıştırılır), BT.709 eğrisi uygulanır.
 *
 * FFmpeg'in tonemap filtresi bunu her karede kayan noktalı ve tek iş parçacığında yapar: 4K filmde
 * gerçek zamana zor yetişir. Burada aynı hesap bir kez 33×33×33 noktalık bir renk tablosuna (.cube)
 * yazılır; FFmpeg her karede sadece tabloya bakar (lut3d, çok iş parçacıklı, birkaç kat hızlı).
 */
const fs = require('fs');
const path = require('path');

const SIZE = 33;
const CURVE_VERSION = 2;   // 1: Hable, 2: BT.2390

// PQ (SMPTE ST 2084) kodlanmış değer → nit (0..10000)
const M1 = 2610 / 16384, M2 = 2523 / 4096 * 128, C1 = 3424 / 4096, C2 = 2413 / 4096 * 32, C3 = 2392 / 4096 * 32;
function pqToNits(e) {
    const p = Math.pow(Math.max(e, 0), 1 / M2);
    return 10000 * Math.pow(Math.max(p - C1, 0) / (C2 - C3 * p), 1 / M1);
}

// HLG (ARIB STD-B67) kodlanmış değer → sahne ışığı (0..1)
const HA = 0.17883277, HB = 0.28466892, HC = 0.55991073;
function hlgToScene(e) {
    e = Math.max(e, 0);
    return e <= 0.5 ? (e * e) / 3 : (Math.exp((e - HC) / HA) + HB) / 12;
}

// Doğrusal BT.2020 → doğrusal BT.709 (renk alanı daraltma)
const GAMUT = [
    [1.6604910, -0.5876411, -0.0728499],
    [-0.1245505, 1.1328999, -0.0083494],
    [-0.0181508, -0.1005789, 1.1187297]
];

// nit → PQ kodlanmış değer (pqToNits'in tersi)
function nitsToPq(n) {
    const p = Math.pow(Math.max(n, 0) / 10000, M1);
    return Math.pow((C1 + C2 * p) / (1 + C3 * p), M2);
}

/**
 * ITU-R BT.2390 EETF: içeriğin parlaklığını (nit, tepe = peak) hedef ekrana (target nit) sığdırır.
 * Hesap PQ ölçeğinde yapılır (göz parlaklığı böyle algılar). Diz noktasının altı birebir geçer;
 * üstü Hermite eğrisiyle yumuşakça hedefin tepesine bükülür. Tepe parlaklığın üstü hedef tepeye kırpılır.
 */
function eetf(nits, peak, target) {
    if (peak <= target) return Math.min(nits, target);
    const sp = nitsToPq(peak);
    const e1 = nitsToPq(nits) / sp;
    const maxL = nitsToPq(target) / sp;
    const ks = 1.5 * maxL - 0.5;
    let e2 = e1;
    if (e1 >= 1) e2 = maxL;
    else if (e1 > ks) {
        const t = (e1 - ks) / (1 - ks), t2 = t * t, t3 = t2 * t;
        e2 = (2 * t3 - 3 * t2 + 1) * ks + (t3 - 2 * t2 + t) * (1 - ks) + (-2 * t3 + 3 * t2) * maxL;
    }
    return Math.min(pqToNits(e2 * sp), target);
}

// Doğrusal → BT.709 kodlanmış değer
const bt709 = (l) => (l < 0.018 ? 4.5 * l : 1.099 * Math.pow(l, 0.45) - 0.099);

const REF_WHITE = 100;   // SDR beyazı (nit): HDR'nin 100 nitlik kısmı TV'de tam beyaz olur

/**
 * Tek bir rengi çevirir. rgb: HDR kodlanmış BT.2020 RGB (0..1). Dönüş: BT.709 SDR RGB (0..1).
 * @param {'pq'|'hlg'} transfer
 * @param {number} peak - içeriğin en parlak noktası (nit); parlaklar buraya göre sıkıştırılır
 */
function mapColor(rgb, transfer, peak = 1000) {
    let lin;
    if (transfer === 'hlg') {
        // HLG sahne ışığı → 1000 nitlik ekran ışığı (sistem gama 1.2, BT.2100)
        const s = rgb.map(hlgToScene);
        const ys = 0.2627 * s[0] + 0.6780 * s[1] + 0.0593 * s[2];
        const k = 1000 * Math.pow(Math.max(ys, 1e-6), 0.2);
        lin = s.map(v => (v * k) / REF_WHITE);
    } else {
        lin = rgb.map(v => pqToNits(v) / REF_WHITE);
    }
    const g = GAMUT.map(row => Math.max(0, row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]));
    // Renk tonu kaymasın diye üç kanal aynı oranla sıkıştırılır (en parlak kanala göre)
    const sig = Math.max(g[0], g[1], g[2], 1e-6);
    const scale = eetf(sig * REF_WHITE, transfer === 'hlg' ? 1000 : peak, REF_WHITE) / REF_WHITE / sig;
    return g.map(v => Math.min(1, Math.max(0, bt709(v * scale))));
}

/** .cube dosyasının metni (kırmızı en hızlı değişen eksen) */
function cube(transfer, peak = 1000, size = SIZE) {
    const lines = [`TITLE "SunGate HDR ${transfer} ${peak} nit"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
    for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
        lines.push(mapColor([r / (size - 1), g / (size - 1), b / (size - 1)], transfer, peak).map(v => v.toFixed(6)).join(' '));
    }
    return lines.join('\n') + '\n';
}

/**
 * Video bilgisinden HDR türü: 'pq' (HDR10 / HDR10+ / Dolby Vision HDR10 tabanlı), 'hlg' ya da null.
 * Dolby Vision profil 5'in kendine özgü renk alanı vardır, bu yolla doğru çevrilemez: null döner.
 */
function detect(video) {
    if (!video) return null;
    const trc = String(video.colorTransfer || '').toLowerCase();
    if (video.dvProfile === 5) return null;
    if (trc === 'smpte2084') return 'pq';
    if (trc === 'arib-std-b67') return 'hlg';
    return null;
}

/** İçeriğin tepe parlaklığı (nit): MaxCLL > ustalaştırma ekranı > 1000; 400..4000 arasına sıkıştırılır,
 *  100'lük adımlara yuvarlanır (aynı tablo yeniden yazılmasın) */
function peakOf(video) {
    const n = Number(video && video.maxCll) || Number(video && video.masterPeak) || 1000;
    return Math.round(Math.min(4000, Math.max(400, n)) / 100) * 100;
}

/** Tabloyu bir kez diske yazar (varsa yenisini yazmaz), yolunu döner */
function cubeFile(dir, transfer, peak) {
    // Ada eğri sürümü yazılır: hesap değişirse eski tablo kullanılmaz
    const file = path.join(dir, `hdr${CURVE_VERSION}-${transfer}-${peak}.cube`);
    if (!fs.existsSync(file)) {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, cube(transfer, peak));
        fs.renameSync(tmp, file);
    }
    return file;
}

/**
 * FFmpeg filtre parçası: HDR YUV → (renk tablosu) → SDR BT.709 YUV 4:2:0.
 * Ölçeklemeden SONRA eklenir (tablo 1080p'de uygulanır, 4K'da değil).
 */
function filter(lutFile) {
    const p = String(lutFile).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
    return `scale=in_color_matrix=bt2020:in_range=tv:out_range=pc,format=gbrp16le,` +
        `lut3d=file='${p}':interp=tetrahedral,` +
        'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,' +
        // Kare etiketleri de SDR'ye çekilir (yoksa kodlanan görüntü hâlâ BT.2020 / PQ diye işaretli kalır)
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv';
}


module.exports = { mapColor, cube, detect, peakOf, cubeFile, filter, pqToNits, nitsToPq, eetf, SIZE };

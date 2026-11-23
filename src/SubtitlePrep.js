/**
 * SubtitlePrep — Altyazı dosyalarını FFmpeg'in sorunsuz okuyacağı biçime getirir.
 *
 * Neden gerekli? FFmpeg'in altyazı okuyucusu bazı yaygın dosyalarda sessizce başarısız olur:
 *  - Windows'ta kaydedilmiş Türkçe .srt'ler (Windows-1254 kodlaması): "ş ğ ı İ" geçersiz UTF-8
 *    sayılır, altyazı hiç görünmez.
 *  - İçinde STYLE / REGION bloğu olan .vtt dosyaları (YouTube, Netflix, tarayıcı eklentisi
 *    çıktıları): dosyanın tamamı boş okunur.
 *  - .vtt'deki <v Konuşmacı>, <c.renk>, <00:00:05.500> gibi etiketler ekranda yazı olarak çıkabilir.
 *  - Uzantısı .vtt olup içeriği SRT olan (veya tersi) dosyalar.
 *
 * Çözüm: SRT ve VTT içeriği burada ayrıştırılıp temiz, UTF-8 bir SRT dosyasına yazılır.
 * ASS/SSA dosyaları stilleri korunsun diye sadece UTF-8'e çevrilir.
 */

const fs = require('fs');
const path = require('path');

/**
 * Bayt dizisini metne çevirir: BOM'a bakar, geçerli UTF-8 değilse Türkçe Windows kodlaması (1254).
 * @param {Buffer|Uint8Array} buf
 * @returns {{ text: string, encoding: string }}
 */
function decode(buf) {
    const b = Buffer.from(buf);
    if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { text: b.subarray(3).toString('utf8'), encoding: 'utf-8' };
    if (b[0] === 0xFF && b[1] === 0xFE) return { text: new TextDecoder('utf-16le').decode(b.subarray(2)), encoding: 'utf-16le' };
    if (b[0] === 0xFE && b[1] === 0xFF) return { text: new TextDecoder('utf-16be').decode(b.subarray(2)), encoding: 'utf-16be' };
    try {
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), encoding: 'utf-8' };
    } catch (e) { /* UTF-8 değil */ }
    try {
        return { text: new TextDecoder('windows-1254').decode(b), encoding: 'windows-1254' };
    } catch (e) {
        // ICU'suz Node: en azından Latin-1 (Türkçe harflerin çoğu bozuk olabilir)
        return { text: b.toString('latin1'), encoding: 'latin1' };
    }
}

/** İçerikten biçimi bulur (uzantıya güvenilmez) */
function detectFormat(text) {
    const head = text.slice(0, 2000);
    if (/^\s*\[Script Info\]/i.test(head) || /^\s*\[V4\+? Styles\]/im.test(head)) return 'ass';
    if (/^\s*WEBVTT/.test(head)) return 'vtt';
    if (/-->/.test(head)) return 'srt'; // başlıksız VTT de aynı ayrıştırıcıyla okunur
    return 'unknown';
}

/** "01:02:03,456", "02:03.456", "1:02:03.4" → milisaniye; anlaşılamazsa NaN */
function parseTime(t) {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(t).trim());
    if (!m) return NaN;
    const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
    return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + ms;
}

function fmtSrtTime(ms) {
    ms = Math.max(0, Math.round(ms));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&lrm;': '', '&rlm;': '', '&quot;': '"', '&apos;': "'", '&#39;': "'" };

/** Satır metnini temizler: sadece <i> <b> <u> <font> kalır (libass bunları anlar) */
function cleanText(text) {
    return text
        .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, '')          // karaoke zaman etiketleri
        .replace(/<\/?(?!(?:i|b|u|font)\b)[a-z][^>]*>/gi, '')            // <v Ali>, <c.yellow>, <lang>, <ruby>…
        .replace(/&(?:amp|lt|gt|nbsp|lrm|rlm|quot|apos|#39);/g, (e) => ENTITIES[e])
        .split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '').join('\n');
}

/**
 * SRT veya VTT metnini satırlara ayırır.
 * @returns {{ start: number, end: number, text: string }[]}
 */
function parseCues(text) {
    const blocks = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/);
    const cues = [];
    for (const block of blocks) {
        const lines = block.split('\n');
        const i = lines.findIndex(l => l.includes('-->'));
        if (i === -1) continue; // WEBVTT başlığı, NOTE, STYLE, REGION, sıra numarası tek başına…
        const [a, rest] = lines[i].split('-->');
        const start = parseTime(a);
        const end = parseTime(String(rest).trim().split(/\s+/)[0]); // sonrasındaki "align:start" vb. atılır
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const body = cleanText(lines.slice(i + 1).join('\n'));
        if (body) cues.push({ start, end, text: body });
    }
    return cues.sort((x, y) => x.start - y.start);
}

function toSrt(cues) {
    return cues.map((c, i) => `${i + 1}\n${fmtSrtTime(c.start)} --> ${fmtSrtTime(c.end)}\n${c.text}\n`).join('\n');
}

/**
 * Altyazı baytlarını FFmpeg'e uygun içeriğe çevirir (saf fonksiyon: test edilebilir).
 * @returns {{ content: string, ext: '.srt'|'.ass', format: string, encoding: string, cues: number }}
 */
function convert(buf) {
    const { text, encoding } = decode(buf);
    const format = detectFormat(text);
    if (format === 'ass') {
        const n = (text.match(/^Dialogue:/gim) || []).length;
        return { content: text, ext: '.ass', format, encoding, cues: n };
    }
    const cues = parseCues(text);
    return { content: toSrt(cues), ext: '.srt', format, encoding, cues: cues.length };
}

/**
 * Altyazıyı hazırlayıp proje klasörüne geçici dosya olarak yazar.
 * @param {Buffer} buf - altyazının ham baytları
 * @param {string} dir - geçici dosyanın yazılacağı klasör
 * @returns {{ path: string, format: string, encoding: string, cues: number }}
 * @throws içinde hiç altyazı satırı yoksa (ör. indirilen şey bir hata sayfasıysa)
 */
function prepare(buf, dir) {
    const r = convert(buf);
    if (!r.cues) {
        const looksHtml = /^\s*<(!doctype|html)/i.test(decode(buf).text);
        throw Object.assign(new Error(looksHtml
            ? 'Altyazı yerine bir web sayfası indi (bağlantı süresi dolmuş veya giriş gerekiyor olabilir).'
            : 'Dosyada okunabilir altyazı satırı bulunamadı (.srt, .vtt veya .ass olmalı).'), { code: 'SUBTITLE_EMPTY' });
    }
    const file = path.join(dir, `temp_subtitle_${Date.now()}_${Math.floor(Math.random() * 1e4)}${r.ext}`);
    // UTF-8 BOM'suz yazılır; FFmpeg/libass bunu varsayılan olarak okur
    fs.writeFileSync(file, r.content, 'utf8');
    return { path: file, format: r.format, encoding: r.encoding, cues: r.cues };
}

module.exports = { decode, detectFormat, parseTime, parseCues, cleanText, toSrt, convert, prepare };

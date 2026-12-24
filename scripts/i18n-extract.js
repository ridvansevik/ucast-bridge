#!/usr/bin/env node
/**
 * Çeviri metni çıkarıcı — panelde kullanıcıya görünebilecek Türkçe metinleri bulur.
 *
 * Panelin İngilizcesi `public/i18n/en.js` içindeki sözlükten gelir; anahtar Türkçe metnin kendisidir
 * (değişkenli yerler {0}, {1}…). Bu araç kaynak dosyaları tarar, aday metinleri çıkarır ve sözlükte
 * olmayanları listeler. Test (test/i18n.test.js) aynı listeyi kullanır: yeni bir Türkçe metin eklenip
 * çevirisi unutulursa test düşer.
 *
 *   node scripts/i18n-extract.js            → eksik çevirileri yazar
 *   node scripts/i18n-extract.js --all      → bütün adayları yazar
 *
 * Kapsam: public/index.html, public/giris.html, public/app.js, public/giris.js, public/misafir.*, public/oyun.* (metinler) ve
 * sunucunun panele döndürdüğü hata/ipucu metinleri (src/**, server.js).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const I18n = require('../public/i18n/i18n.js');

const ROOT = path.join(__dirname, '..');
const TR_CHARS = /[çğıöşüÇĞİÖŞÜ]/;
const LETTER = /[A-Za-zçğıöşüÇĞİÖŞÜ]/;

// ───────────────────────── JS ayrıştırma (dize ve şablon dizeleri) ─────────────────────────
const REGEX_PREV = /(^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof|\bcase|\bdo|\belse|\bin|\bof|\bnew|\bdelete|\bvoid|\bthrow)\s*$/;

function cookEscapes(s) {
    return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (m, e) => {
        if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16));
        if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
        return ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' })[e] ?? e;
    });
}

/**
 * Kaynak koddaki dizeleri döndürür.
 * @returns {{ type: 'str'|'tpl', value: string, start: number, end: number, before: string }[]}
 *   tpl için value: ifadeler {0}, {1}… ile değiştirilmiş metin
 */
function jsStrings(src) {
    const out = [];
    let i = 0;
    let lastSig = ''; // son anlamlı kod parçası (bölü mü düzenli ifade mi kararı için)

    function scanCode(stopAtBrace) {
        let depth = 0;
        while (i < src.length) {
            const c = src[i], n = src[i + 1];
            if (c === '/' && n === '/') { const e = src.indexOf('\n', i); i = e < 0 ? src.length : e; continue; }
            if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
            if (c === "'" || c === '"') { readStr(c); lastSig = 'x'; continue; }
            if (c === '`') { readTpl(); lastSig = 'x'; continue; }
            if (c === '/') {
                if (REGEX_PREV.test(lastSig)) { readRegex(); lastSig = 'x'; continue; }
                lastSig = '/'; i++; continue;
            }
            if (c === '{') depth++;
            if (c === '}') {
                if (stopAtBrace && depth === 0) { i++; return; }
                depth--;
            }
            if (!/\s/.test(c)) lastSig = (lastSig + c).slice(-12);
            i++;
        }
    }
    function readStr(q) {
        const start = i; i++;
        let raw = '';
        while (i < src.length && src[i] !== q) {
            if (src[i] === '\\') { raw += src[i] + src[i + 1]; i += 2; continue; }
            if (src[i] === '\n') break;
            raw += src[i++];
        }
        i++;
        out.push({ type: 'str', value: cookEscapes(raw), start, end: i, before: src.slice(Math.max(0, start - 80), start) });
    }
    function readTpl() {
        const start = i; i++;
        let text = '', k = 0;
        while (i < src.length && src[i] !== '`') {
            if (src[i] === '\\') { text += cookEscapes(src[i] + src[i + 1]); i += 2; continue; }
            if (src[i] === '$' && src[i + 1] === '{') {
                i += 2;
                const saved = lastSig; lastSig = '(';
                scanCode(true);
                lastSig = saved;
                text += `{${k++}}`;
                continue;
            }
            text += src[i++];
        }
        i++;
        out.push({ type: 'tpl', value: text, start, end: i, before: src.slice(Math.max(0, start - 80), start) });
    }
    function readRegex() {
        i++;
        let cls = false;
        while (i < src.length) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '\n') break;
            if (cls) { if (c === ']') cls = false; } else if (c === '[') cls = true; else if (c === '/') { i++; break; }
            i++;
        }
        while (/[a-z]/i.test(src[i] || '')) i++;
    }
    scanCode(false);
    return out;
}

// ───────────────────────── HTML parçalama ─────────────────────────
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', rsaquo: '›', lsaquo: '‹', hellip: '…', mdash: '—', ndash: '–', rarr: '→', larr: '←', times: '×', copy: '©', '#39': "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
});
const ATTRS = /\b(title|placeholder|aria-label|alt|label|data-tip|data-title|data-empty|content)\s*=\s*("([^"]*)"|'([^']*)')/gi;

/** HTML (veya HTML üreten metin) içindeki görünen parçalar: etiket arası metinler + görünen nitelikler */
function htmlPieces(html) {
    const pieces = [];
    const noScript = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
    for (const m of noScript.matchAll(/<[a-z][^>]*>/gi)) {
        for (const a of m[0].matchAll(ATTRS)) {
            if (a[1].toLowerCase() === 'content' && !/name="(description|apple-mobile-web-app-title|application-name)"/i.test(m[0])) continue;
            pieces.push(decode(a[3] ?? a[4] ?? ''));
        }
    }
    for (const run of noScript.split(/<[^>]*>/)) pieces.push(decode(run));
    return pieces;
}

// ───────────────────────── Aday seçimi ─────────────────────────
/** Metin görünür bir Türkçe ifade mi? (kod, sınıf adı, adres değil) */
function looksTurkish(s, { strict, vocab }) {
    if (!LETTER.test(s)) return false;
    const letters = s.replace(/\{\d+\}/g, '');
    if (!LETTER.test(letters)) return false;
    if (/^(https?:|\/|#|\.|\[|data:|magnet:|tt\d)\S*$/.test(s) || /^[\w.-]+\.(js|css|json|png|svg|mp4|m3u8?|ts|html?|exe)$/i.test(s)) return false;
    if (TR_CHARS.test(letters)) return true;
    if (!strict) return /[A-Za-z]{2}/.test(letters);
    // Türkçe harfsiz JS dizesi: kod/sınıf adı değilse ve Türkçe metinlerde geçen bir kelime içeriyorsa
    if (!vocab || /[=[\]<>{}\\/]|--|__/.test(letters) || /^[a-z0-9_-]+$/.test(letters) || /^[A-Z0-9_]+$/.test(letters)) return false;
    if (/^([a-z][a-z0-9]*-)+[a-z0-9]+( [a-z][a-z0-9-]*)*$/.test(letters)) return false;
    // kök benzerliği: "favorilere" ↔ "favorilerden" (ilk 5 harf)
    return words(letters).some(w => vocab.has(w) || (w.length >= 4 && vocab.has(`~${w.slice(0, 5)}`)));
}
const words = (s) => (s.toLocaleLowerCase('tr').match(/[a-zçğıöşü]{3,}/g) || []);

/**
 * Metinden sözlük anahtarlarını üretir (HTML ise parçalara ayırır).
 * @param {string} text
 * @param {{ strict: boolean }} opts strict: sadece Türkçe harf içerenler (JS dizeleri için)
 */
function keysOf(text, opts) {
    const parts = /<[a-z/][^>]*>/i.test(text) ? htmlPieces(text) : [text];
    const keys = [];
    for (const p of parts) {
        const k = I18n.normalize(p);
        if (k && looksTurkish(k, opts)) keys.push(k);
    }
    return keys;
}

const SKIP_BEFORE = /(console\.\w+\(|\bLogger\.\w+\([^)]*|require\(|toLocale\w*\(|localeCompare\([^)]*|querySelector(All)?\(|\$\$?\(|addEventListener\(|test\(|match\(|replace\(|\.includes\(|===?\s*|!==?\s*)$/;

/** JS dosyasından aday anahtarlar */
function jsKeys(src, file, vocab) {
    const keys = new Map();
    for (const s of jsStrings(src)) {
        if (SKIP_BEFORE.test(s.before.replace(/\s+$/, ''))) continue;
        for (const k of keysOf(s.value, { strict: true, vocab })) if (!keys.has(k)) keys.set(k, `${file}:${src.slice(0, s.start).split('\n').length}`);
    }
    return keys;
}

function htmlKeys(src, file) {
    const keys = new Map();
    const noScript = src.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, (m) => m.replace(/[^\n]/g, ' '));
    for (const p of htmlPieces(noScript)) {
        const k = I18n.normalize(p);
        if (k && looksTurkish(k, { strict: false }) && !keys.has(k)) keys.set(k, file);
    }
    return keys;
}

// Sunucu: panele dönen hata/ipucu metinleri
const SERVER_ARG = /(new (App)?Error\(\s*(['"][A-Z_]+['"]\s*,\s*)?|sendError\(\s*res\s*,\s*[^,]+,\s*|this\.fail\(\s*res\s*,\s*[^,]+,\s*(err\.message\s*\|\|\s*)?|\bout\(\s*['"][A-Z_]+['"]\s*,\s*([^,]*,\s*)?|\b(hint|message|error|reason)\s*:\s*([^,{}]*\?\s*)?(:\s*)?|['"][A-Z_]+['"]\s*,\s*)$/;
function serverKeys(src, file) {
    const keys = new Map();
    for (const s of jsStrings(src)) {
        const before = s.before.replace(/\s+$/, '');
        if (!SERVER_ARG.test(before) && !/(\?|:|\|\|)\s*$/.test(before)) continue;
        if (/console\.\w+\([^;]*$|Logger\.\w+\([^;]*$/.test(before)) continue;
        for (const k of keysOf(s.value, { strict: true })) if (!keys.has(k)) keys.set(k, `${file}:${src.slice(0, s.start).split('\n').length}`);
    }
    return keys;
}

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []);
}

/** Bütün adaylar: anahtar → ilk görüldüğü yer */
function collect() {
    const all = new Map();
    const add = (m) => { for (const [k, v] of m) if (!all.has(k)) all.set(k, v); };
    const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');
    for (const f of ['public/index.html', 'public/giris.html', 'public/misafir.html', 'public/oyun.html']) add(htmlKeys(fs.readFileSync(path.join(ROOT, f), 'utf8'), f));
    // Türkçe kelime dağarcığı: Türkçe harf içeren metinlerde geçen kelimeler (İngilizcede de olanlar hariç)
    const vocab = new Set();
    const jsTr = new Map();
    for (const f of ['public/app.js', 'public/giris.js', 'public/misafir.js', 'public/oyun.js']) for (const [k, v] of jsKeys(fs.readFileSync(path.join(ROOT, f), 'utf8'), f)) jsTr.set(k, v);
    for (const k of [...all.keys(), ...jsTr.keys()]) if (TR_CHARS.test(k)) for (const w of words(k)) vocab.add(w);
    for (const w of ['video', 'film', 'link', 'torrent', 'youtube', 'iptv', 'xtream', 'ffmpeg', 'pipe', 'hls', 'subtitle', 'internet', 'archive', 'netflix', 'chrome', 'windows', 'node', 'auto', 'mono', 'stereo', 'intro', 'magnet', 'proxy', 'yts', 'imdb', 'tmdb', 'trt', 'spor', 'live', 'vod', 'series', 'catchup', 'pin', 'enter', 'escape', 'baslat', 'bat']) vocab.delete(w);
    for (const w of [...vocab]) if (w.length >= 5) vocab.add(`~${w.slice(0, 5)}`);
    for (const w of ['tamam', 'toplam', 'seri', 'dene', 'kayde', 'silin']) vocab.add(w.length >= 5 ? `~${w.slice(0, 5)}` : w);
    for (const f of ['public/app.js', 'public/giris.js', 'public/misafir.js', 'public/oyun.js']) add(jsKeys(fs.readFileSync(path.join(ROOT, f), 'utf8'), f, vocab));
    for (const f of [path.join(ROOT, 'server.js'), ...walk(path.join(ROOT, 'src'))]) add(serverKeys(fs.readFileSync(f, 'utf8'), rel(f)));
    return all;
}

/** Çevrilmemiş adaylar (sözlükte de, yok sayma listesinde de olmayanlar) */
function missing(dict = require('../public/i18n/en.js'), ignore = require('../public/i18n/ignore.json')) {
    const skip = new Set(ignore);
    const tr = I18n.create({ dict, lang: 'en', warn: () => {} });
    return [...collect()].filter(([k]) => !skip.has(k) && !tr.has(k));
}

module.exports = { jsStrings, htmlPieces, keysOf, collect, missing };

if (require.main === module) {
    const list = process.argv.includes('--all') ? [...collect()] : missing();
    for (const [k, where] of list) console.log(`${where}\t${k}`);
    console.error(`${list.length} metin`);
}

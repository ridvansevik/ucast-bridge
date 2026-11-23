/**
 * SceneSearch — "Replik ara": filmin altyazı metninde arayıp sahnenin dakikasını bulur.
 *
 *  - Türkçe harflere duyarsız (ş=s, ı=i, ğ=g…) ve büyük/küçük harf farkı yok.
 *  - Ek alan kelimeler de bulunur ("kalem" → "kalemini"); 5+ harfli kelimede tek harf yanlışı tolere edilir.
 *  - İki satıra bölünmüş cümleler de bulunur (art arda iki altyazı satırı birlikte aranır).
 *  - SRT, VTT ve ASS/SSA (MKV içindeki yazı altyazıları) okunur.
 */

const fs = require('fs');
const path = require('path');
const SubtitlePrep = require('./SubtitlePrep');

/** Arama için sadeleştirme: küçük harf, Türkçe harfler ve noktalama sadeleşir */
function norm(s) {
    return String(s || '').toLocaleLowerCase('tr')
        .replace(/ı/g, 'i')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/['’`´]/g, '')               // "Ali'nin" → "alinin"
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/** Ekranda gösterilecek düz metin (etiketsiz) */
function plain(s) {
    return String(s || '').replace(/\{\\[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/<[^>]+>/g, '')
        .split('\n').map(l => l.trim()).filter(Boolean).join(' ').replace(/^[-–]\s*/, '');
}

/** ASS/SSA "Dialogue:" satırları → [{ start, end, text }] (ms) */
function parseAss(text) {
    const cues = [];
    let fmt = null;
    for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
        if (/^\s*\[Events\]/i.test(line)) { fmt = null; continue; }
        const f = /^Format:\s*(.*)$/i.exec(line);
        if (f) { fmt = f[1].split(',').map(x => x.trim().toLowerCase()); continue; }
        const d = /^Dialogue:\s*(.*)$/i.exec(line);
        if (!d) continue;
        const cols = fmt || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const parts = d[1].split(',');
        const textIdx = cols.indexOf('text');
        const get = (k) => parts[cols.indexOf(k)];
        const start = SubtitlePrep.parseTime(get('start')), end = SubtitlePrep.parseTime(get('end'));
        const body = plain(parts.slice(textIdx).join(','));
        if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
    }
    return cues.sort((a, b) => a.start - b.start);
}

/** Altyazı baytları → satırlar (biçim içerikten anlaşılır) */
function cuesFromBuffer(buf) {
    const { text } = SubtitlePrep.decode(buf);
    if (SubtitlePrep.detectFormat(text) === 'ass') return parseAss(text);
    return SubtitlePrep.parseCues(text).map(c => ({ ...c, text: plain(c.text) })).filter(c => c.text);
}

/** İki kelime arasında en fazla 1 harf farkı var mı (ekleme/silme/değiştirme) */
function within1(a, b) {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, diff = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i++; j++; continue; }
        if (++diff > 1) return false;
        if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
    }
    return diff + (a.length - i) + (b.length - j) <= 1;
}

/** Aranan kelime metindeki bir kelimeyle eşleşiyor mu (ek alabilir, uzunsa 1 harf yanlış olabilir) */
function wordHit(word, tokens) {
    for (const t of tokens) {
        if (t.startsWith(word)) return true;
        if (word.length >= 5 && t[0] === word[0] && t.length >= word.length - 1 && (within1(t.slice(0, word.length), word) || within1(t, word))) return true;
    }
    return false;
}

/**
 * Satırlarda arama (saf fonksiyon: test edilebilir).
 * @param {{start:number,end:number,text:string}[]} cues - ms
 * @param {string} query
 * @returns {{ t: number, text: string, prev: string, next: string, score: number }[]} t: saniye; zamana göre sıralı
 */
function search(cues, query, { limit = 40, offsetSec = 0 } = {}) {
    const q = norm(query);
    if (q.length < 2) return [];
    const words = q.split(' ').filter(Boolean);
    const N = cues.map(c => norm(c.text));
    const T = N.map(n => n.split(' '));
    const hits = [];
    let skipUntil = -1;
    for (let i = 0; i < cues.length; i++) {
        if (i <= skipUntil) continue;
        const one = N[i], two = i + 1 < cues.length ? `${N[i]} ${N[i + 1]}` : one;
        let score = 0, span = 0;
        if (` ${one} `.includes(` ${q} `)) score = 10;
        else if (one.includes(q)) score = 8;
        // İki satırlık eşleşme sadece cümle gerçekten satır sınırını aşıyorsa (yoksa sonraki satırda bulunur)
        else if (two.includes(q) && !(N[i + 1] || '').includes(q)) { score = 7; span = 1; }
        else if (words.length > 1 || q.length >= 4) {
            if (words.every(w => wordHit(w, T[i]))) score = 5;
            else if (i + 1 < cues.length && !words.every(w => wordHit(w, T[i + 1]))
                && words.some(w => wordHit(w, T[i])) && words.every(w => wordHit(w, T[i].concat(T[i + 1])))) { score = 3; span = 1; }
        }
        if (!score) continue;
        hits.push({
            t: Math.max(0, Math.round((cues[i].start / 1000 + offsetSec) * 10) / 10),
            text: span ? `${cues[i].text} ${cues[i + 1].text}` : cues[i].text,
            prev: i > 0 ? cues[i - 1].text : '',
            next: i + 1 + span < cues.length ? cues[i + 1 + span].text : '',
            score
        });
        if (span) skipUntil = i + 1; // aynı cümle bir sonraki satırda tekrar sayılmasın
    }
    // Çok sonuç varsa en iyi eşleşenler kalır; liste film sırasıyla gösterilir
    const best = hits.length > limit ? hits.slice().sort((a, b) => b.score - a.score).slice(0, limit) : hits;
    return best.sort((a, b) => a.t - b.t);
}

// Okunan altyazılar (aynı film için her aramada dosya yeniden okunmasın)
const cache = new Map();

/**
 * Videonun aranacak altyazısını bulup satırlarını verir.
 * Sıra: seçili altyazı dosyası → seçili gömülü altyazı → yanındaki en uygun dosya → içindeki (Türkçe öncelikli) yazı altyazısı.
 * @param {string} file - video yolu
 * @param {{ subtitleUrl?: string, subtitleTrack?: number|null }} pick
 * @param {object} MediaInfo
 * @returns {Promise<{ cues: object[], source: string } | null>}
 */
async function cuesFor(file, pick, MediaInfo) {
    const load = async (key, reader, source) => {
        if (cache.has(key)) return cache.get(key);
        const cues = await reader();
        if (!cues.length) return null;
        const r = { cues, source };
        cache.set(key, r);
        while (cache.size > 8) cache.delete(cache.keys().next().value);
        return r;
    };
    const fromFile = async (p) => {
        const st = await fs.promises.stat(p);
        return load(`${p}|${st.mtimeMs}`, async () => cuesFromBuffer(await fs.promises.readFile(p)), path.basename(p));
    };
    const fromTrack = async (t) => {
        const st = await fs.promises.stat(file);
        return load(`${file}|${st.mtimeMs}|${t.index}`, async () => cuesFromBuffer(await MediaInfo.extractTextSubtitle(file, t.index, t.codec)),
            `videonun içindeki ${t.langName || t.lang || 'altyazı'}${t.title ? ` (${t.title})` : ''}`);
    };

    if (pick && pick.subtitleUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(pick.subtitleUrl) && fs.existsSync(pick.subtitleUrl)) {
        const r = await fromFile(pick.subtitleUrl).catch(() => null);
        if (r) return r;
    }
    const info = await MediaInfo.probe(file).catch(() => null);
    const texts = ((info && info.subtitles) || []).filter(s => !s.image && s.supported);
    if (pick && pick.subtitleTrack !== null && pick.subtitleTrack !== undefined) {
        const t = texts.find(s => s.index === Number(pick.subtitleTrack));
        const r = t ? await fromTrack(t).catch(() => null) : null;
        if (r) return r;
    }
    const near = (await MediaInfo.nearbySubtitles(file)).filter(s => s.match);
    for (const s of near.slice(0, 2)) {
        const r = await fromFile(s.path).catch(() => null);
        if (r) return r;
    }
    const tr = texts.find(s => /^(tur|tr)$/i.test(s.lang)) || texts.find(s => s.default) || texts[0];
    if (tr) return fromTrack(tr).catch(() => null);
    return null;
}

module.exports = { norm, plain, parseAss, cuesFromBuffer, within1, search, cuesFor };

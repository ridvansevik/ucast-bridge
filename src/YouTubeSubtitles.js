/**
 * YouTube altyazıları: yt-dlp'nin verdiği listeden uygun altyazıyı seçme ve YouTube'un json3
 * biçimini SRT'ye çevirme. Saf fonksiyonlar (ağ yok), testlidir.
 *
 * yt-dlp -J çıktısında:
 *   subtitles            videoya yüklenmiş gerçek altyazılar   { en: [{ ext, url }], 'pt-BR': … }
 *   automatic_captions   YouTube'un otomatik altyazıları: orijinal dildeki konuşma tanıma ve
 *                        oradan makine çevirileri (adresinde "tlang" olanlar). Çeviriler sık sık
 *                        HTTP 429 ile reddedildiği için en sona bırakılır.
 */

const KIND_ORDER = ['manual', 'auto', 'translated'];

/** Dil kodu eşleşmesi: 'en' → 'en', 'en-US', 'en-GB'… ('en-orig' de orijinal otomatik altyazıdır) */
function langKeys(map, lang) {
    return Object.keys(map || {}).filter(k => k === lang || k.toLowerCase().startsWith(lang.toLowerCase() + '-'));
}

function json3Url(list) {
    const f = (Array.isArray(list) ? list : []).find(x => x && x.ext === 'json3' && x.url);
    return f ? f.url : null;
}

function isTranslated(url) {
    try { return new URL(url).searchParams.has('tlang'); } catch (e) { return false; }
}

/**
 * Denenecek altyazılar, sırayla: her dil için gerçek altyazı → orijinal otomatik → çeviri.
 * @param {{ subtitles?: object, automatic_captions?: object }} info yt-dlp -J çıktısı
 * @param {string[]} langs ör. ['tr', 'en']
 * @returns {Array<{ url: string, lang: string, kind: 'manual'|'auto'|'translated' }>}
 */
function candidates(info, langs) {
    const out = [];
    const seen = new Set();
    const add = (url, lang, kind) => { if (url && !seen.has(url)) { seen.add(url); out.push({ url, lang, kind }); } };
    const autos = info && info.automatic_captions;
    for (const lang of langs) {
        for (const k of langKeys(info && info.subtitles, lang).filter(k => k !== 'live_chat')) add(json3Url(info.subtitles[k]), lang, 'manual');
        const keys = langKeys(autos, lang);
        for (const k of keys) { const u = json3Url(autos[k]); if (u && !isTranslated(u)) add(u, lang, 'auto'); }
        for (const k of keys) { const u = json3Url(autos[k]); if (u && isTranslated(u)) add(u, lang, 'translated'); }
    }
    // Önce bütün dillerin gerçek altyazıları; çeviri en son (ör. "Türkçe, yoksa İngilizce": Türkçe
    // otomatik çeviri yerine İngilizce gerçek altyazı tercih edilir)
    return out.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || langs.indexOf(a.lang) - langs.indexOf(b.lang));
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function srtTime(ms) {
    ms = Math.max(0, Math.round(ms));
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/**
 * YouTube json3 → SRT. Boş / sadece satır sonu olan olaylar atılır; otomatik altyazıda üst üste
 * binen olaylar bir sonrakinin başlangıcında kesilir (ekranda iki satır birikmesin).
 * @returns {string} SRT metni (olay yoksa '')
 */
function json3ToSrt(data) {
    const events = (data && Array.isArray(data.events) ? data.events : [])
        .filter(e => e && Array.isArray(e.segs) && Number.isFinite(Number(e.tStartMs)))
        .map(e => ({
            start: Number(e.tStartMs),
            end: Number(e.tStartMs) + Math.max(0, Number(e.dDurationMs) || 0),
            text: e.segs.map(s => (s && s.utf8) || '').join('').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim()
        }))
        .filter(e => e.text && e.end > e.start)
        .sort((a, b) => a.start - b.start);
    const lines = [];
    events.forEach((e, i) => {
        const next = events[i + 1];
        const end = next && next.start < e.end ? Math.max(e.start + 200, next.start) : e.end;
        lines.push(`${lines.length / 4 + 1}`, `${srtTime(e.start)} --> ${srtTime(end)}`, e.text, '');
    });
    return lines.join('\n');
}

module.exports = { candidates, json3ToSrt, srtTime };

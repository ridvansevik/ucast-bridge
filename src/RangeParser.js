/**
 * HTTP Range başlığını ayrıştırır (TV ileri/geri sarınca "bytes=..." gönderir).
 * Desteklenen biçimler: bytes=100-200, bytes=100-, bytes=-500 (son 500 bayt)
 * @param {string|undefined} header
 * @param {number} size - Dosya boyutu (bayt)
 * @returns {{start:number,end:number}|null|'invalid'} null: Range yok / desteklenmiyor (tam dosya gönder),
 *          'invalid': karşılanamaz aralık (416 dönülmeli)
 */
function parseRangeHeader(header, size) {
    if (!header || typeof header !== 'string') return null;
    const m = header.match(/^bytes=(\d*)-(\d*)$/); // Çoklu aralık (a-b,c-d) desteklenmez → tam dosya
    if (!m) return null;
    let start, end;
    if (m[1] === '' && m[2] === '') return 'invalid';
    if (m[1] === '') {
        // Son N bayt
        const suffix = parseInt(m[2], 10);
        if (suffix === 0) return 'invalid';
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = parseInt(m[1], 10);
        end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
    }
    if (start >= size || start > end) return 'invalid';
    return { start, end };
}

module.exports = { parseRangeHeader };

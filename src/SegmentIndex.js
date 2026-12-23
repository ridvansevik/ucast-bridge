/**
 * SegmentIndex — internetteki MP4'ün anahtar kare saniyeleri, dosyanın başındaki "sidx" tablosundan.
 *
 * Görüntü kopyalanınca film ancak anahtar kareden başlayabilir. Bu saniyeler bilinmezse YouTube'da (ses ayrı
 * dosyada) sarınca görüntü anahtar kareden, ses istenen saniyeden başlıyordu: ses 1–5 sn geç geliyordu.
 * YouTube dosyalarının ilk birkaç KB'ında bütün parçaların süresi yazar; tek küçük istekle okunur.
 */
const HEAD = 64 * 1024, MAX = 1024 * 1024;

/**
 * Tabloyu çözer (saf).
 * @param {Buffer} buf - dosyanın başı
 * @returns {{ times: number[] } | { need: number } | null} need: tablo için gereken bayt sayısı; tablo yoksa null
 */
function parseSidx(buf) {
    let p = 0;
    while (p + 8 <= buf.length) {
        const size = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
        if (size < 8 || type === 'mdat' || type === 'moof') return null;
        if (type !== 'sidx') { p += size; continue; }
        if (p + size > buf.length) return { need: p + size };
        const b = buf.subarray(p, p + size);
        if (b.length < 32) return null;
        const wide = b[8] !== 0, scale = b.readUInt32BE(16);
        let q = wide ? 36 : 28;
        if (!scale || b.length < q + 4) return null;
        let t = wide ? Number(b.readBigUInt64BE(20)) : b.readUInt32BE(20);
        const n = b.readUInt16BE(q + 2);
        q += 4;
        if (b.length < q + n * 12) return null;
        const times = [];
        for (let i = 0; i < n; i++, q += 12) {
            // İç içe tablo ya da anahtar kareyle başlamayan parça: güvenilmez
            if (b[q] & 0x80 || !(b[q + 8] & 0x80)) return null;
            times.push(Math.round((t / scale) * 1000) / 1000);
            t += b.readUInt32BE(q + 4);
        }
        return { times };
    }
    return null;
}

/**
 * @param {string} url
 * @returns {Promise<number[]|null>} artan saniyeler; tablo yoksa ya da okunamazsa null (hata fırlatmaz)
 */
async function remoteKeyframes(url, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    const head = async (n) => {
        const r = await fetchImpl(url, { headers: { Range: `bytes=0-${n - 1}` }, signal });
        // Aralığı dinlemeyen sunucu bütün dosyayı yollar: okunmaz
        if (r.status !== 206) { r.body?.cancel().catch(() => { }); return null; }
        return Buffer.from(await r.arrayBuffer());
    };
    try {
        let buf = await head(HEAD), r = buf && parseSidx(buf);
        if (r && r.need && r.need <= MAX) { buf = await head(r.need); r = buf && parseSidx(buf); }
        return r && r.times && r.times.length > 1 ? r.times : null;
    } catch (e) {
        return null;
    }
}

module.exports = { parseSidx, remoteKeyframes };

/**
 * HeavyJobs — uzun süren metin çözme işlerini (büyük IPTV listesi, TV rehberi) ayrı iş parçacığında yapar.
 *
 * Node tek iş parçacığıyla çalışır: 25 MB'lık bir rehber çözülürken (≈1 sn) TV'ye giden yayın da beklerdi.
 * Küçük girdide iş parçacığı açmak işin kendisinden uzun sürer; o zaman doğrudan yapılır.
 */
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const INLINE_BYTES = 256 * 1024;
const TIMEOUT_MS = 60000;

const JOBS = {
    /** M3U baytları → { channels } ya da { invalid, html } */
    m3u: (buf) => require('./M3uParser').parse(new TextDecoder().decode(buf)),
    /** XMLTV baytları → { channels, progs, json } (json: önbellek dosyasının hazır hali) ya da { invalid } */
    epg: (buf, opts) => require('./Epg').buildGuide(buf, opts)
};

/**
 * @param {'m3u'|'epg'} name
 * @param {Uint8Array} buf
 * @param {object} [opts] işe verilecek ek bilgi (kopyalanabilir olmalı)
 * @param {{ inlineBytes?: number }} [cfg]
 */
async function run(name, buf, opts = {}, { inlineBytes = INLINE_BYTES } = {}) {
    if (buf.length <= inlineBytes) return JOBS[name](buf, opts);
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { heavyJob: name, buf, opts } });
        let done = false;
        const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); worker.terminate(); };
        const timer = setTimeout(() => finish(reject, new Error('Dosya zamanında çözülemedi.')), TIMEOUT_MS);
        worker.once('message', (m) => m.error ? finish(reject, new Error(m.error)) : finish(resolve, m.result));
        worker.once('error', (e) => finish(reject, e));
        worker.once('exit', () => finish(reject, new Error('Dosya çözme işi yarıda kaldı.')));
    });
}

if (!isMainThread && workerData && workerData.heavyJob) {
    try {
        const result = JOBS[workerData.heavyJob](workerData.buf, workerData.opts);
        parentPort.postMessage({ result }, result.json ? [result.json.buffer] : []);
    } catch (e) { parentPort.postMessage({ error: e.message }); }
}

module.exports = { run };

/**
 * EndWatch — "video bitti mi" kararı (izleme sırası, otomatik sonraki bölüm, YouTube yansıtma).
 *
 * Konum saatle tahmin edilir. VOD'da tahmin TV'nin istediği son parçayla sınırlanır, yani videonun
 * süresini geçemez. "Süre + 5 sn" beklemek bu yüzden hiç gerçekleşmez. Konum sona varınca
 * (ya da sonu geçince) graceMs daha beklenir: TV son saniyeleri de oynasın.
 *
 *   reached(pb, pos, endAt, marginSec)  pos ≥ endAt + marginSec → hemen; endAt ≤ pos → sona varıştan graceMs sonra
 */
class EndWatch {
    constructor({ now = () => Date.now(), graceMs = 5000 } = {}) {
        this.now = now;
        this.graceMs = graceMs;
        /** @type {{ startedAt: number, at: number }|null} */
        this.seen = null;
    }

    reached(pb, pos, endAt, marginSec = 5) {
        if (!pb) return false;
        if (pos >= endAt + marginSec) return true;
        if (pos < endAt) {
            if (this.seen && this.seen.startedAt === pb.startedAt) this.seen = null;
            return false;
        }
        if (!this.seen || this.seen.startedAt !== pb.startedAt) {
            this.seen = { startedAt: pb.startedAt, at: this.now() };
            return false;
        }
        return this.now() - this.seen.at >= this.graceMs;
    }
}

module.exports = { EndWatch };

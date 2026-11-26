/**
 * Zamanlı yayın ("her gün 21:45'te TRT Spor'u aç") ve uyku zamanlayıcısı.
 *   GET    /api/schedules
 *   POST   /api/schedules            → ekle / güncelle
 *   DELETE /api/schedules/:id
 *   POST   /api/schedules/:id/run    → saatini beklemeden şimdi dene
 *   GET    /api/sleep
 *   POST   /api/sleep { minutes } | { untilEnd: true } (+ powerOff)
 *
 * Hizmetler: 'scheduler' (Scheduler), 'sleep' (SleepService)
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');

class ScheduleRoutes extends RouteModule {
    get scheduler() { return this.ctx.get('scheduler'); }
    get sleep() { return this.ctx.get('sleep'); }

    routes(r) {
        r.get('/api/schedules', (req, res) => res.json({ success: true, schedules: this.scheduler.list() }));
        r.post('/api/schedules', this.handle(this.upsert));
        r.delete('/api/schedules/:id', this.handle(this.remove));
        r.post('/api/schedules/:id/run', this.handle(this.runNow));
        r.get('/api/sleep', (req, res) => res.json({ success: true, sleep: this.sleep.state() }));
        r.post('/api/sleep', this.handle(this.setSleep));
    }

    upsert(req, res) {
        let item;
        try { item = this.scheduler.upsert(req.body || {}); } catch (e) { throw new AppError('BAD_SCHEDULE', e.message); }
        res.json({ success: true, schedule: item, schedules: this.scheduler.list() });
    }

    remove(req, res) {
        if (!this.scheduler.remove(req.params.id)) throw new AppError('NOT_FOUND', 'Program bulunamadı.', { status: 404 });
        res.json({ success: true, schedules: this.scheduler.list() });
    }

    async runNow(req, res) {
        const s = this.scheduler.items.find(x => x.id === req.params.id);
        if (!s) throw new AppError('NOT_FOUND', 'Program bulunamadı.', { status: 404 });
        try {
            await this.scheduler.runner({ ...s, powerOn: false });
        } catch (e) {
            return this.ctx.errors.handleError(res, e, 'cast');
        }
        res.json({ success: true });
    }

    setSleep(req, res) {
        const b = req.body || {};
        res.json({ success: true, sleep: this.sleep.set({ minutes: b.minutes, untilEnd: !!b.untilEnd, powerOff: !!b.powerOff }) });
    }
}

module.exports = { ScheduleRoutes };

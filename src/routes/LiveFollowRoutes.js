/**
 * Canlı yayın takibi (X): yayın bitince aynı aramayla sıradaki canlı yayına geçilir.
 *   GET  /api/livefollow                 → { follow, x: { loggedIn, loginOpen, busy } }
 *   POST /api/livefollow { query, tvIp? } → takibi başlatır
 *   POST /api/livefollow { off: true }   → takibi bırakır
 *   POST /api/livefollow/login           → bilgisayarda X giriş penceresini açar (bir kez)
 * Hizmetler: 'liveFollow' (LiveFollowService), 'xLive' (XLiveSearch)
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');

class LiveFollowRoutes extends RouteModule {
    get follow() { return this.ctx.get('liveFollow'); }
    get x() { return this.ctx.get('xLive'); }

    view() { return { success: true, follow: this.follow.status(), x: this.x.status() }; }

    routes(r) {
        r.get('/api/livefollow', (req, res) => res.json(this.view()));
        r.post('/api/livefollow', this.handle(async (req, res) => {
            const b = req.body || {};
            if (b.off) {
                this.follow.stop();
                return res.json(this.view());
            }
            if (typeof b.query !== 'string') throw new AppError('BAD_INPUT', 'Aranacak bir şey yazın.');
            const tvIp = typeof b.tvIp === 'string' && /^[\d.]{7,15}$/.test(b.tvIp) ? b.tvIp : undefined;
            try {
                await this.follow.start(b.query, { tvIp });
            } catch (e) {
                if (e && e.code === 'BAD_INPUT') throw new AppError('BAD_INPUT', e.message);
                throw e;
            }
            res.json(this.view());
        }));
        r.post('/api/livefollow/login', this.handle(async (req, res) => {
            const r2 = await this.x.openLogin();
            res.json({ ...this.view(), opened: r2.opened, already: !!r2.already });
        }));
    }
}

module.exports = { LiveFollowRoutes };

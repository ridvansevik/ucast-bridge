/**
 * Canlı yayın takibi (X): yayın bitince aynı aramayla sıradaki canlı yayına geçilir.
 *   GET  /api/livefollow                 → { follow, x: { loggedIn, loginOpen, busy } }
 *   POST /api/livefollow { query, tvIp? } → takibi başlatır
 *   POST /api/livefollow { off: true }   → takibi bırakır
 *   POST /api/livefollow/login           → bilgisayarda X giriş penceresini açar (bir kez)
 *   POST /api/livefollow/session { cookies } → Chrome eklentisinden X oturumu (sadece bu bilgisayardan)
 *   POST /api/livefollow/logout          → X oturumunu bu bilgisayardan siler
 * Hizmetler: 'liveFollow' (LiveFollowService), 'xLive' (XLiveSearch)
 */
const { RouteModule } = require('../core/RouteModule');
const { AppError } = require('../core/AppError');
const { isLoopback } = require('../Security');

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
        // SunGate Chrome eklentisi: kullanıcının Chrome'undaki X oturumu (Google ile girişte otomatik pencere
        // çalışmıyor). Oturum çerezi hassastır: sadece bu bilgisayardan (eklenti aynı makinede) kabul edilir.
        r.post('/api/livefollow/session', this.handle(async (req, res) => {
            if (!isLoopback(req.socket && req.socket.remoteAddress)) {
                throw new AppError('FORBIDDEN', 'X oturumu sadece SunGate\'in çalıştığı bilgisayardaki Chrome\'dan aktarılabilir.', { status: 403 });
            }
            const b = req.body || {};
            let r2;
            try {
                r2 = await this.x.importSession(b.cookies);
            } catch (e) {
                if (e && e.code === 'BAD_INPUT') throw new AppError('BAD_INPUT', e.message);
                throw e;
            }
            res.json({ ...this.view(), imported: r2.count });
        }));
        r.post('/api/livefollow/logout', this.handle(async (req, res) => {
            const r2 = await this.x.forget();
            res.json({ ...this.view(), removed: r2.removed });
        }));
        r.post('/api/livefollow/login', this.handle(async (req, res) => {
            const r2 = await this.x.openLogin();
            res.json({ ...this.view(), opened: r2.opened, already: !!r2.already });
        }));
    }
}

module.exports = { LiveFollowRoutes };

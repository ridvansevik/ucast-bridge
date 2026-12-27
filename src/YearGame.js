/**
 * YearGame — "Hangi yıl?" yarışması: TV eski bir görüntü oynatır, herkes telefonundan yılı tahmin eder.
 *
 * TV kesintisiz tek bir yayın izler (src/LiveChannel.js):
 *   bekleme (karekod + katılanlar) → soru (20 sn, geri sayım) → yıl açıklanır → puan durumu → … → kazanan → bekleme
 * TV, sunucunun yazdığı yayını 8–10 saniye geriden gösterir. Bu yüzden:
 *   • Sorunun süresi TV'de bitene kadar tahmin alınır (tvNow), sunucuda bitene kadar değil.
 *   • Yıl açıklanan bölüm uzundur (REVEAL): tahminler kapanıp puanlar hesaplanırken TV'nin payı erimez.
 * Sorular arkada, sırası gelmeden hazırlanır (indirme + kodlama); sırası gelince yalnız kopyalanır.
 *
 * Telefonlar /oyun?k=… sayfasını açar. Anahtar her açılışta yenilenir; panel şifresi gerekmez, ama yalnız oyuna yarar.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { LiveChannel, outputArgs, COLOR, W, H, FPS, SEG, LEAD } = require('./LiveChannel');
const { AppError } = require('./core/AppError');
const { MIN_YEAR, MAX_YEAR } = require('./TimeMachineCatalog');
const QrCode = require('./QrCode');

const ASK = 20, REVEAL = 14, CLIP = ASK + REVEAL;   // sorunun süresi, yılın göründüğü bölüm (sn)
const PAD = 4;               // video bu kadar kısa çıkarsa son kare sürer (sn)
const TV_DELAY = 2;          // TV'nin kendi tamponu: gördüğü yer yayının LEAD + bu kadar gerisi
const RESERVE = 3;           // hazır yayın bunun altına inerse ara kart girer
const LOBBY_SEC = 4, SCORE_SEC = 7, FINAL_SEC = 14;
const COUNTS = [5, 8, 12];
const MAX_PLAYERS = 12, NAME_MAX = 14, GONE_MS = 3 * 60000;
const MAX_FAILS = 8;         // art arda bu kadar video açılmazsa vazgeçilir
const WORKERS = 3;           // aynı anda hazırlanan soru
// Soru yılları: arşivin dolu olduğu aralık
const FROM = 1972, TO = 2012;

/** Tahminin puanı: tam yıl 1000, 1 yıl yanılan 870, 5 yıl 490, 10 yıl 240 */
const points = (guess, year) => (guess == null ? 0 : Math.round(100 * Math.exp(-Math.abs(guess - year) / 7)) * 10);

/** Telefondan gelen ad: TV'ye yazılacağı için simge ve denetim karakteri taşımaz */
function cleanName(v) {
    const s = String(v == null ? '' : v).normalize('NFC').replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ._'-]/gu, '').replace(/ +/g, ' ').trim();
    return [...s].slice(0, NAME_MAX).join('').trim();
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const text = (file, size, color, x, y, { font = 'f_bold', when = '' } = {}) =>
    `drawtext=fontfile=${font}.ttf:textfile=${file}:expansion=none:fontsize=${size}:fontcolor=${color}:shadowcolor=black@0.6:shadowx=2:shadowy=2:x=${x}:y=${y}${when ? `:enable='${when}'` : ''}`;

/** Soruyu sırasından önce hazırlar: video + soru yazıları + sonunda yıl. Çıkış tek dosya (q1.mkv) */
function questionArgs({ video, audio, at, name }) {
    const input = (u) => ['-ss', String(at), ...(/^https?:/i.test(u) ? ['-reconnect', '1', ...(/m3u8/i.test(u) ? [] : ['-reconnect_streamed', '1']), '-reconnect_delay_max', '5', '-rw_timeout', '20000000'] : []), '-i', u];
    const ask = `lt(t,${ASK})`, shown = `gte(t,${ASK})`;
    const vf = [
        `fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv,setsar=1,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,tpad=stop_mode=clone:stop_duration=${PAD}`,
        // Koyu: arşiv görüntülerinin altındaki yazılar (program adı, tarih) ipucu vermesin
        `drawbox=x=0:y=ih-104:w=iw:h=104:color=black@0.94:t=fill:enable='${ask}'`,
        text(`${name}_no.txt`, 34, 'white@0.8', 44, 'h-70', { when: ask }),
        text('hangi.txt', 54, '0xffb27a', '(w-tw)/2', 'h-82', { when: ask }),
        `drawtext=fontfile=f_bold.ttf:text='%{eif\\:max(ceil(${ASK}-t)\\,0)\\:d}':fontsize=60:fontcolor=white:x=w-tw-44:y=h-84:enable='${ask}'`,
        `drawbox=x=0:y=ih-230:w=iw:h=230:color=black@0.78:t=fill:enable='${shown}'`,
        text(`${name}_yil.txt`, 150, '0xf2c84b', 60, 'h-190', { when: shown }),
        text(`${name}_ad.txt`, 32, 'white', 460, 'h-128', { font: 'f_regular', when: shown }),
        COLOR
    ].join(',');
    return ['-hide_banner', '-v', 'error', '-stats', '-nostdin', ...input(video), ...(audio ? input(audio) : []),
        '-map', '0:v:0', '-map', audio ? '1:a:0' : '0:a:0', '-vf', vf,
        '-af', 'aresample=48000:async=1:first_pts=0,dynaudnorm=f=250:g=15:m=8,apad', '-shortest', '-t', String(CLIP),
        ...outputArgs('x', 0).slice(0, outputArgs('x', 0).indexOf('-output_ts_offset')), '-y', `${name}.mkv`];
}

/** Hazır soruyu yayına ekler (yeniden kodlamadan) */
function insertArgs({ name, prefix, offset }) {
    const out = outputArgs(prefix, offset);
    return ['-hide_banner', '-v', 'error', '-nostdin', '-i', `${name}.mkv`, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-t', String(CLIP), ...out.slice(out.indexOf('-output_ts_offset'))];
}

/** Sabit kart (saniyede 2 kare çizilir, yayın hızına çoğaltılır). image: üstüne konan resim { file, x, y } */
function cardArgs({ prefix, offset, sec, draw, image = null }) {
    const base = `[0:v]${['drawbox=x=0:y=0:w=iw:h=10:color=0xff8a3d:t=fill', ...draw].join(',')}`;
    const end = `fps=${FPS},scale=out_color_matrix=bt709:out_range=tv,${COLOR}[v]`;
    return ['-hide_banner', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `color=c=0x14182a:s=${W}x${H}:r=2:d=${sec}`,
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', ...(image ? ['-i', image.file] : []),
        '-filter_complex', image ? `${base}[b];[b][2:v]overlay=${image.x}:${image.y},${end}` : `${base},${end}`,
        '-map', '[v]', '-map', '1:a', '-t', String(sec), ...outputArgs(prefix, offset)];
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class YearGame extends LiveChannel {
    /**
     * @param {{
     *   workDir: string, port: number, tv: object, playback: object,
     *   catalog: { pick(year: number): Promise<object[]>, markSeen(id: string): void },
     *   resolve: (url: string) => Promise<{ video: string, audio: string|null }>,
     *   random?: () => number, spawn?: Function, kill?: Function, fonts?: Function, now?: () => number, logger?: object
     * }} deps
     */
    constructor(deps) {
        super({ tag: 'YARISMA', label: 'Hangi yıl? yarışması', flag: 'yearGame' }, { random: Math.random, sleep, ...deps });
        process.on('exit', () => { for (const p of this.making) this.kill(p, true); });
    }

    reset() {
        super.reset();
        this.players = new Map(); // id → { id, name, score, seen }
        this.game = null;
        this.key = '';
        this.making = new Set();  // soru hazırlayan FFmpeg'ler
    }

    /** TV'de şu an görünen yer (yayın saniyesi) */
    tvNow() { this.advance(); return this.head - LEAD - TV_DELAY; }

    // ── Açılış ──
    async start({ tvIp, count }) {
        const n = count === undefined ? COUNTS[1] : Number(count);
        if (!COUNTS.includes(n)) throw new AppError('BAD_INPUT', 'Soru sayısı geçersiz.', { status: 400 });
        if (this.starting) throw new AppError('BUSY', 'Yarışma zaten hazırlanıyor.', { status: 409 });
        if (this.active) throw new AppError('BUSY', 'Yarışma zaten açık.', { status: 409 });
        this.starting = true;
        const token = ++this.serial;
        try {
            this.reset();
            this.prepareDir();
            const file = (name, s) => fs.writeFileSync(path.join(this.dir, name), s);
            file('hangi.txt', 'HANGİ YIL?');
            file('nasil1.txt', 'Telefonunun kamerasını');
            file('nasil2.txt', 'karekoda tut ve katıl');
            file('durum.txt', 'PUAN DURUMU');
            file('kazanan.txt', 'KAZANAN');
            Object.assign(this, { count_: n, key: crypto.randomBytes(8).toString('hex'), host: this.tv.localIpFor(tvIp), failure: null });
            const { buffer, size } = QrCode.toPgm(this.joinUrl(), 400);
            fs.writeFileSync(path.join(this.dir, 'qr.pgm'), buffer);
            this.qrSize = size;
            this.active = true;
            this.run(++this.job);
            await this.waitReady(20000, token);
            await this.goLive({ tvIp, path: 'yarisma', token, tvTitle: 'Hangi yıl?', pb: { title: 'Hangi yıl? yarışması', channelTitle: 'Hangi yıl? yarışması' } });
            this.logger.success('YARISMA', '🎯 Yarışma açıldı');
        } catch (e) {
            this.stop('failed');
            throw e;
        } finally { this.starting = false; }
        return this.details();
    }

    joinUrl() { return `http://${this.host}:${this.port}/oyun?k=${this.key}`; }

    run(job) {
        this.show(job).catch((e) => {
            if (job !== this.job) return;
            this.logger.warn('YARISMA', `Yarışma durdu: ${e.message}`);
            this.failure = e;
            this.stop('failed');
        });
    }

    newGame() {
        const years = [];
        for (let y = FROM; y <= TO; y++) years.push(y);
        for (let i = years.length - 1; i > 0; i--) { const j = Math.floor(this.random() * (i + 1)); [years[i], years[j]] = [years[j], years[i]]; }
        // Art arda sorular birbirine yakın yıllardan gelmesin
        const spread = [];
        while (years.length) {
            const last = spread[spread.length - 1];
            const i = last === undefined ? 0 : Math.max(0, years.findIndex(y => Math.abs(y - last) >= 6));
            spread.push(years.splice(i, 1)[0]);
        }
        return { total: this.count_, years: spread, ready: [], rounds: [], started: false, failed: false, finalAt: null };
    }

    // ── Yayın akışı ──
    async show(job) {
        const live = () => this.active && job === this.job;
        while (live()) {
            const game = this.newGame();
            this.game = game;
            this.prepare(job, game);
            // Katılanlar gelene ve ilk soru hazır olana kadar bekleme kartı
            await this.hold(job, () => (game.started && game.ready[0]) || game.failed, () => this.lobbyCard(job));
            if (!live()) return;
            if (!game.ready[0]) throw new AppError('NOTHING_FOUND', 'Yarışma için video açılamadı; YouTube şu an yanıt vermiyor olabilir.', { status: 502, hint: 'Biraz sonra yeniden deneyin.' });
            for (let i = 0; i < game.total && live(); i++) {
                await this.hold(job, () => game.ready[i] || game.failed, () => this.scoreCard(job, game));
                if (!live()) return;
                const q = game.ready[i];
                if (!q) break; // kalan sorular hazırlanamadı: oyun erken biter
                const round = { no: i + 1, ...q, start: this.end, closesAt: this.end + ASK, guesses: new Map(), result: null };
                game.rounds.push(round);
                await this.encode(job, (prefix, offset) => insertArgs({ name: q.name, prefix, offset }), q.item);
                if (!live()) return;
                fs.unlink(path.join(this.dir, `${q.name}.mkv`), () => { });
                await this.hold(job, () => this.tvNow() >= round.closesAt, () => this.scoreCard(job, game));
                if (!live()) return;
                this.close(round);
                if (i < game.total - 1) await this.scoreCard(job, game);
            }
            if (!live()) return;
            const at = this.end;
            await this.finalCard(job);
            game.finalAt = at;
            await this.hold(job, () => this.tvNow() >= at + FINAL_SEC, () => this.lobbyCard(job));
        }
    }

    /** cond sağlanana kadar bekler; hazır yayın azaldıkça ara kart ekler */
    async hold(job, cond, card) {
        while (this.active && job === this.job && !cond()) {
            this.advance();
            if (this.end - this.head < RESERVE || this.end < LEAD) await card();
            else await this.sleep(100);
        }
    }

    ranking() { return [...this.players.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'tr')); }

    close(round) {
        round.result = new Map();
        for (const p of this.players.values()) {
            const guess = round.guesses.has(p.id) ? round.guesses.get(p.id) : null;
            const gained = points(guess, round.year);
            p.score += gained;
            round.result.set(p.id, { guess, gained });
        }
    }

    file(name, s) { fs.writeFileSync(path.join(this.dir, name), s); return name; }

    async lobbyCard(job) {
        const now = this.now();
        for (const [id, p] of this.players) if (now - p.seen > GONE_MS) this.players.delete(id);
        await this.encode(job, (prefix, offset) => {
            const names = [...this.players.values()].map(p => p.name);
            const draw = [text('hangi.txt', 120, '0xffb27a', 80, 120), text('nasil1.txt', 40, 'white', 84, 290), text('nasil2.txt', 40, 'white', 84, 342)];
            const lines = [];
            for (let i = 0; i < names.length; i += 3) lines.push(names.slice(i, i + 3).join('   ·   '));
            if (this.game.started) draw.push(text(this.file(`${prefix}_b.txt`, 'Oyun birazdan başlıyor…'), 32, '0xf2c84b', 84, 672));
            draw.push(text(this.file(`${prefix}_k.txt`, names.length ? `Katılanlar (${names.length})` : 'Henüz katılan yok'), 28, 'white@0.6', 84, 440));
            const small = lines.some(l => l.length > 38); // karekoda taşmasın
            lines.forEach((l, i) => draw.push(text(this.file(`${prefix}_a${i}.txt`, l), small ? 25 : 34, 'white', 84, 484 + i * 48)));
            return cardArgs({ prefix, offset, sec: this.end ? LOBBY_SEC : LEAD + LOBBY_SEC, draw, image: { file: 'qr.pgm', x: W - this.qrSize - 70, y: Math.round((H - this.qrSize) / 2) } });
        }, null);
    }

    async scoreCard(job, game) {
        const round = game.rounds[game.rounds.length - 1];
        await this.encode(job, (prefix, offset) => {
            const draw = [text('durum.txt', 54, '0xffb27a', 120, 60)];
            draw.push(text(this.file(`${prefix}_y.txt`, `Doğru yıl: ${round.year}`), 40, '0xf2c84b', 'w-tw-120', 72));
            this.ranking().slice(0, 8).forEach((p, i) => {
                const y = 160 + i * 64, r = (round.result && round.result.get(p.id)) || { guess: null, gained: 0 };
                const cell = (k, s, size, color, x) => draw.push(text(this.file(`${prefix}_${i}${k}.txt`, s), size, color, x, y));
                draw.push(`drawbox=x=100:y=${y - 9}:w=1080:h=56:color=white@${i ? '0.05' : '0.12'}:t=fill`);
                cell('a', `${i + 1}.  ${p.name}`, 36, 'white', 120);
                cell('b', r.guess == null ? '–' : String(r.guess), 36, 'white@0.65', 640);
                cell('c', `+${r.gained}`, 36, r.gained === 1000 ? '0x7ee08a' : 'white@0.65', 800);
                cell('d', String(p.score), 38, '0xf2c84b', 'w-tw-120');
            });
            return cardArgs({ prefix, offset, sec: SCORE_SEC, draw });
        }, null);
    }

    async finalCard(job) {
        await this.encode(job, (prefix, offset) => {
            const list = this.ranking(), top = list[0];
            const draw = [text('kazanan.txt', 48, '0xffb27a', '(w-tw)/2', 90)];
            // Eşitlikte kazananlar birlikte yazılır
            const winners = top ? list.filter(p => p.score === top.score).slice(0, 3).map(p => p.name).join(' & ') : '–';
            draw.push(text(this.file(`${prefix}_w.txt`, winners), winners.length > 31 ? 44 : winners.length > 16 ? 72 : 120, 'white', '(w-tw)/2', 170));
            if (top) draw.push(text(this.file(`${prefix}_p.txt`, `${top.score} puan`), 48, '0xf2c84b', '(w-tw)/2', 330));
            list.filter(p => p.score !== top.score).slice(0, 4).forEach((p, i) =>
                draw.push(text(this.file(`${prefix}_${i}.txt`, `${list.indexOf(p) + 1}.  ${p.name}   ${p.score}`), 36, 'white@0.8', '(w-tw)/2', 440 + i * 56)));
            return cardArgs({ prefix, offset, sec: FINAL_SEC, draw });
        }, null);
    }

    // ── Soruların hazırlanması ──
    /** Boş soruları birkaç koldan doldurur: ilk soru beklenirken yavaş ya da bozuk bir video ötekileri tutmasın */
    prepare(job, game) {
        const live = () => this.active && job === this.job && this.game === game && !game.failed;
        const slots = Array.from({ length: game.total }, (_, i) => i);
        let fails = 0;
        const worker = async () => {
            while (live() && slots.length) {
                const slot = slots.shift();
                while (live() && !game.ready[slot]) {
                    const year = game.years.shift();
                    if (year === undefined || fails >= MAX_FAILS) {
                        game.ready = game.ready.filter(Boolean); // eldeki sorularla oynanır
                        game.failed = true;
                        return;
                    }
                    try {
                        const q = await this.question(year, slot + 1, live);
                        if (!q) continue;
                        game.ready[slot] = q;
                        this.catalog.markSeen(q.item.id);
                        fails = 0;
                    } catch (e) {
                        if (!live()) return;
                        fails++;
                        this.logger.info('YARISMA', `Soru atlandı (${year}): ${String(e.message).slice(0, 160)}`);
                    }
                }
            }
        };
        for (let i = 0; i < WORKERS; i++) worker();
    }

    async question(year, no, live) {
        const name = `q${++this.serial}`, t0 = this.now();
        const item = (await this.catalog.pick(year)).find(v => v.duration >= CLIP + 20);
        if (!live()) return null;
        if (!item) throw new Error('uygun video yok');
        const streams = await this.resolve(`https://www.youtube.com/watch?v=${item.id}`);
        if (!live()) return null;
        // Baştaki tanıtım yazısında tarih olabiliyor: ortalardan bir yer
        const from = Math.max(8, item.duration * 0.15), to = Math.max(from, Math.min(item.duration - CLIP - 6, 900));
        const at = Math.round(from + this.random() * (to - from));
        this.file(`${name}_no.txt`, `SORU ${no}`);
        this.file(`${name}_yil.txt`, String(year));
        this.file(`${name}_ad.txt`, clip(item.title, 46));
        await this.make(questionArgs({ ...streams, at, name }));
        this.logger.info('YARISMA', `Soru ${no} hazır (${Math.round((this.now() - t0) / 1000)} sn)`);
        return live() ? { name, year, item, title: item.title } : null;
    }

    /** Soru dosyasını üretir; video beklenenden kısa çıkarsa hata */
    make(args) {
        return new Promise((resolve, reject) => {
            const { making } = this;
            const proc = this.spawn('ffmpeg', args, { cwd: this.dir, windowsHide: true });
            making.add(proc);
            let err = '', sec = 0;
            const timer = setTimeout(() => { err = 'zaman aşımı'; this.kill(proc); }, 90000);
            const done = (code) => {
                clearTimeout(timer);
                making.delete(proc);
                if (code || sec < CLIP - 1) reject(new Error(code ? err.trim().split('\n').pop() || `FFmpeg ${code}` : `görüntü kısa (${Math.round(sec)} sn)`));
                else resolve();
            };
            proc.stderr.on('data', (c) => {
                const s = String(c);
                for (const m of s.matchAll(/time=(\d+):(\d+):([\d.]+)/g)) sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
                if (!/time=/.test(s)) err = (err + s).slice(-500);
            });
            proc.on('error', (e) => { err = e.message; done(1); });
            proc.on('close', done);
        });
    }

    // ── Telefonlar ──
    /** Karekodla gelen istek. body: { k, id?, action, name?, year? } */
    play({ k, id, action, name, year } = {}) {
        if (!this.active || typeof k !== 'string' || !this.key || k !== this.key) throw new AppError('GAME_OVER', 'Bu yarışma kapandı.', { status: 404, hint: "TV'deki yeni karekodu okutun." });
        let me = typeof id === 'string' ? this.players.get(id) : null;
        if (action === 'join' && !me) me = this.join(name);
        if (me) me.seen = this.now();
        if (action === 'start' || action === 'guess') {
            if (!me) throw new AppError('NOT_JOINED', 'Önce adını yazıp katıl.', { status: 409 });
            if (action === 'start') this.begin(); else this.guess(me, year);
        }
        return this.view(me);
    }

    join(raw) {
        const name = cleanName(raw);
        if (!name) throw new AppError('BAD_INPUT', 'Bir ad yaz.', { status: 400 });
        if (this.players.size >= MAX_PLAYERS) throw new AppError('FULL', `Yarışma dolu (en çok ${MAX_PLAYERS} kişi).`, { status: 409 });
        const taken = new Set([...this.players.values()].map(p => p.name.toLocaleLowerCase('tr')));
        let unique = name;
        for (let i = 2; taken.has(unique.toLocaleLowerCase('tr')); i++) unique = `${name} ${i}`;
        const me = { id: crypto.randomBytes(12).toString('hex'), name: unique, score: 0, seen: this.now() };
        this.players.set(me.id, me);
        return me;
    }

    /** Oyunu başlatır (telefondan ya da panelden) */
    begin() {
        const { game } = this;
        if (!this.active || !game) throw new AppError('NOT_ACTIVE', 'Yarışma açık değil.', { status: 409 });
        if (!this.players.size) throw new AppError('NO_PLAYERS', 'Henüz katılan yok.', { status: 409, hint: "TV'deki karekodu telefonla okutun." });
        // Önceki oyunun sonucu TV'deyken basıldıysa: yeni oyun birazdan hazırlanır
        if (game.started) return;
        for (const p of this.players.values()) p.score = 0;
        game.started = true;
    }

    guess(me, value) {
        const y = Number(value), r = this.current();
        if (!Number.isInteger(y) || y < MIN_YEAR || y > MAX_YEAR) throw new AppError('BAD_INPUT', `Yıl ${MIN_YEAR} ile ${MAX_YEAR} arasında olmalı.`, { status: 400 });
        if (!r || r.result || this.tvNow() >= r.closesAt) throw new AppError('TOO_LATE', 'Süre doldu.', { status: 409 });
        r.guesses.set(me.id, y);
    }

    /** TV'de görünen soru (ya da sonucu) */
    current() {
        const t = this.tvNow();
        return this.game ? this.game.rounds.filter(r => r.start <= t).pop() || null : null;
    }

    phase() {
        const { game } = this;
        if (!game) return 'lobby';
        if (!game.started) return 'lobby';
        if (game.finalAt !== null && this.tvNow() >= game.finalAt) return 'final';
        const r = this.current();
        return !r ? 'soon' : r.result ? 'result' : 'guess';
    }

    /** Telefonun göreceği durum; doğru yıl süre dolmadan gitmez */
    view(me = null) {
        const phase = this.phase(), r = this.current();
        const list = this.ranking().map(p => ({ name: p.name, score: p.score, me: p === me }));
        const out = { phase, me: me ? { id: me.id, name: me.name } : null, players: list, total: this.game ? this.game.total : 0, minYear: MIN_YEAR, maxYear: MAX_YEAR };
        if (r && (phase === 'guess' || phase === 'result')) {
            out.no = r.no;
            if (phase === 'guess') {
                out.left = Math.max(0, r.closesAt - this.tvNow());
                out.answered = r.guesses.size;
                out.guess = me && r.guesses.has(me.id) ? r.guesses.get(me.id) : null;
            } else {
                const mine = (me && r.result.get(me.id)) || { guess: null, gained: 0 };
                Object.assign(out, { year: r.year, title: r.title, guess: mine.guess, gained: mine.gained });
            }
        }
        return out;
    }

    /** /api/health şifresizdir: oyuncu adları ve katılma adresi yalnız details() ile verilir */
    status() { return { active: this.active, starting: this.starting }; }

    /** Panel */
    details() {
        if (!this.active) return { ...this.status(), players: [] };
        const r = this.current();
        return { ...this.status(), phase: this.phase(), total: this.count_, no: r ? r.no : 0, joinUrl: this.joinUrl(), players: this.ranking().map(p => ({ name: p.name, score: p.score })) };
    }

    stop(reason) {
        const { making } = this;
        super.stop(reason);
        for (const p of making) this.kill(p);
    }
}

module.exports = { YearGame, points, cleanName, questionArgs, insertArgs, cardArgs, ASK, CLIP, TV_DELAY, SCORE_SEC, FINAL_SEC, COUNTS, SEG };

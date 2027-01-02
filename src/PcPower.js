/**
 * PcPower — bilgisayar boştayken uyusun, telefon uyandırsın.
 *
 * Bilgisayarın bütün gün açık durması gerekmez: hiçbir şey oynamıyor, kaydedilmiyor, panel de
 * kullanılmıyorsa (ayardaki dakika kadar) bilgisayar uyku moduna geçer. Uykuda sunucu da durur ama
 * kapanmaz: telefon uygulaması ağdan "uyan" paketi (Wake-on-LAN sihirli paketi) gönderince
 * bilgisayar birkaç saniyede uyanır ve sunucu kaldığı yerden sürer.
 *
 * Uyutmadan önce bakılanlar:
 *   • busy(): yayın, kayıt, X canlı yayın takibi, torrent / film hazırlama sürüyor mu
 *   • panel / telefon uygulaması son dakikalarda sunucuya istek attı mı (touch)
 *   • bilgisayarın başında biri var mı (klavye / fare en son ne zaman kullanıldı)
 *   • birazdan zamanlı yayın / kayıt var mı
 * Uyurken zamanlı yayın kaçmasın diye bilgisayar o saatten biraz önce kendiliğinden uyanır
 * (Windows'ta "uyandırma zamanlayıcısı" olan bir görev).
 */
const os = require('os');
const LocalNet = require('./LocalNet');
const { execFile } = require('child_process');

const WAKE_TASK = 'SunGate Uyandirma';

class PcPower {
    /**
     * @param {{
     *   minutes: () => number,                 // kaç dakika boşta kalınca uyusun (0 = kapalı)
     *   busy?: () => string[],                 // sürmekte olan işler (boş dizi = boşta)
     *   nextSchedules?: () => number[],        // zamanlı yayınların sıradaki saatleri (ms)
     *   beforeSleep?: () => Promise<void>|void,
     *   userIdleSec?: () => Promise<number|null>, // klavye/fare en son kaç sn önce (null = bilinmiyor)
     *   suspend?: () => Promise<void>,
     *   setWakeAt?: (ms: number) => Promise<boolean>,
     *   clearWake?: () => Promise<void>,
     *   now?: () => number, logger?: object, platform?: string
     * }} deps
     */
    constructor(deps) {
        Object.assign(this, {
            busy: () => [], nextSchedules: () => [], beforeSleep: null,
            now: () => Date.now(), logger: console, platform: process.platform
        }, deps);
        if (!this.userIdleSec) this.userIdleSec = () => PcPower.userIdleSec(this.platform);
        if (!this.suspend) this.suspend = () => PcPower.suspend(this.platform);
        if (!this.setWakeAt) this.setWakeAt = (ms) => PcPower.setWakeAt(ms, this.platform);
        if (!this.clearWake) this.clearWake = () => PcPower.clearWake(this.platform);
        this.lastActive = this.now();
        this.lastTick = this.now();
        this.sleeping = false;
        this.lastSleepAt = 0;
        this.lastWakeAt = 0;
        this.reason = '';
        this.timer = null;
    }

    /** Panel / telefon uygulaması bir şey istedi: kullanılıyor demek */
    touch() { this.lastActive = this.now(); }

    start(intervalMs = 30000) {
        if (this.timer) return;
        this.intervalMs = intervalMs;
        this.lastTick = this.now();
        this.timer = setInterval(() => this.tick().catch((e) => this.logger.warn && this.logger.warn('POWER', `Uyku denetimi: ${e.message}`)), intervalMs);
        if (this.timer.unref) this.timer.unref();
    }

    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    enabled() { return Number(this.minutes()) > 0; }

    /** Sürmekte olan işler; birazdan zamanlı yayın varsa o da sayılır */
    reasons() {
        const out = (this.busy() || []).slice();
        const soon = this.now() + 5 * 60000;
        if ((this.nextSchedules() || []).some(t => t > 0 && t <= soon)) out.push('birazdan zamanlı yayın var');
        return out;
    }

    async tick() {
        const now = this.now();
        // Saat bir anda ileri atladıysa bilgisayar uykudan yeni uyandı: süre baştan sayılır
        // (yoksa uyanır uyanmaz yeniden uyurdu; telefon tam o sırada video gönderiyor olabilir)
        const gap = now - this.lastTick;
        this.lastTick = now;
        if (gap > Math.max(3 * (this.intervalMs || 30000), 120000)) {
            this.lastWakeAt = now;
            this.lastActive = now;
            this.sleeping = false;
            this.logger.info && this.logger.info('POWER', `☀️ Bilgisayar uykudan uyandı (${Math.round(gap / 60000)} dk uyudu).`);
            return 'woke';
        }
        if (!this.enabled() || this.sleeping) return 'off';
        const busy = this.reasons();
        if (busy.length) { this.lastActive = now; this.reason = busy.join(', '); return 'busy'; }
        this.reason = '';
        const idleMs = Number(this.minutes()) * 60000;
        if (now - this.lastActive < idleMs) return 'wait';
        // Bilgisayarın başında biri çalışıyorsa uyutulmaz
        const userIdle = await this.userIdleSec().catch(() => null);
        if (userIdle !== null && userIdle !== undefined && userIdle * 1000 < idleMs) { this.reason = 'bilgisayar kullanılıyor'; return 'user'; }
        await this.sleepNow('boşta');
        return 'slept';
    }

    /** Uyku öncesi hazırlık + uyku. Zamanlı yayın varsa uyandırma saati kurulur. */
    async sleepNow(why = 'istendi') {
        if (this.sleeping) return false;
        this.sleeping = true;
        try {
            const next = (this.nextSchedules() || []).filter(t => t > this.now()).sort((a, b) => a - b)[0];
            if (next) {
                const at = next - 2 * 60000;
                const ok = await this.setWakeAt(at).catch(() => false);
                this.logger.info && this.logger.info('POWER', ok ? `⏰ Zamanlı yayın için bilgisayar ${new Date(at).toLocaleString('tr-TR')} saatinde uyanacak.`
                    : '⚠️ Uyandırma saati kurulamadı: zamanlı yayın, bilgisayar başka sebeple uyanana kadar bekler.');
            } else await this.clearWake().catch(() => { });
            if (this.beforeSleep) await this.beforeSleep();
            this.logger.info && this.logger.info('POWER', `💤 Bilgisayar uyku moduna geçiyor (${why}). Telefondan "Bilgisayarı uyandır" ile ya da video gönderince uyanır.`);
            this.lastSleepAt = this.now();
            await this.suspend();
            return true;
        } catch (e) {
            this.logger.warn && this.logger.warn('POWER', `Uyku moduna geçilemedi: ${e.message}`);
            return false;
        } finally {
            // Uyku komutu bilgisayar uyanınca döner; bir sonraki denetim yeniden saysın
            this.sleeping = false;
            this.lastActive = this.now();
            this.lastTick = this.now();
        }
    }

    status() {
        const minutes = Number(this.minutes()) || 0;
        const busy = this.reasons();
        const left = minutes > 0 && !busy.length ? Math.max(0, Math.round((this.lastActive + minutes * 60000 - this.now()) / 1000)) : null;
        return {
            enabled: minutes > 0, minutes, busy, sleepInSec: left,
            lastSleepAt: this.lastSleepAt || 0, lastWakeAt: this.lastWakeAt || 0,
            supported: ['win32', 'darwin', 'linux'].includes(this.platform),
            macs: PcPower.macs()
        };
    }

    // ─── İşletim sistemi işleri ───

    /**
     * Uyandırma paketi gönderilecek ağ kartlarının adresleri (MAC). Ev ağındaki (özel IPv4) kartlar;
     * sanal kartlar (VirtualBox, VPN, WSL) hariç. `prefer` IP'sine sahip kart başa alınır.
     */
    static macs(ifaces = LocalNet.interfaces(), prefer = '') {
        const out = [];
        const virtual = /virtual|vbox|vmware|hyper-v|vethernet|wsl|tap|tun|vpn|docker|loopback|bluetooth|zerotier|tailscale|outline/i;
        for (const [name, addrs] of Object.entries(ifaces || {})) {
            if (virtual.test(name)) continue;
            for (const a of addrs || []) {
                if (a.internal || a.family !== 'IPv4' && a.family !== 4) continue;
                const mac = String(a.mac || '').toLowerCase();
                if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || mac === '00:00:00:00:00:00') continue;
                if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) continue;
                // VirtualBox Host-Only gibi kartlar adından tanınmazsa MAC üreticisinden tanınır
                if (/^0a:00:27|^08:00:27|^00:05:69|^00:0c:29|^00:50:56|^00:15:5d|^00:ff:/.test(mac)) continue;
                const item = { mac, ip: a.address, name };
                if (out.some(o => o.mac === mac)) continue;
                if (prefer && a.address === prefer) out.unshift(item); else out.push(item);
            }
        }
        return out;
    }

    static run(cmd, args, timeout = 20000) {
        return new Promise((resolve, reject) => {
            execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
                if (err) { err.message = `${err.message} ${String(stderr || '').trim()}`.trim(); reject(err); } else resolve(String(stdout || ''));
            });
        });
    }

    static ps(script, timeout) {
        return PcPower.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout);
    }

    /** Klavye / fare en son kaç saniye önce kullanıldı (bilinmiyorsa null) */
    static async userIdleSec(platform = process.platform) {
        try {
            if (platform === 'win32') {
                const out = await PcPower.ps("Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class SgIdle{[StructLayout(LayoutKind.Sequential)]struct L{public uint s;public uint t;}[DllImport(\"user32.dll\")]static extern bool GetLastInputInfo(ref L l);public static uint Sec(){L l=new L();l.s=8;if(!GetLastInputInfo(ref l))return 0xFFFFFFFF;return ((uint)Environment.TickCount-l.t)/1000;}}'; [SgIdle]::Sec()", 15000);
                const n = parseInt(out.trim(), 10);
                return Number.isFinite(n) && n !== 0xFFFFFFFF ? n : null;
            }
            if (platform === 'darwin') {
                const out = await PcPower.run('ioreg', ['-c', 'IOHIDSystem']);
                const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
                return m ? Math.floor(Number(m[1]) / 1e9) : null;
            }
            if (platform === 'linux') {
                const out = await PcPower.run('xprintidle', []);
                const n = parseInt(out.trim(), 10);
                return Number.isFinite(n) ? Math.floor(n / 1000) : null;
            }
        } catch (e) { /* bilinmiyor */ }
        return null;
    }

    static async suspend(platform = process.platform) {
        // Windows: Forms.SetSuspendState gerçek uyku yapar (rundll32 yolu hazırda bekletme açıksa onu seçer)
        if (platform === 'win32') return void await PcPower.ps("Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)", 60000);
        if (platform === 'darwin') return void await PcPower.run('pmset', ['sleepnow']);
        if (platform === 'linux') return void await PcPower.run('systemctl', ['suspend']);
        throw new Error('Bu işletim sisteminde uyku desteklenmiyor');
    }

    /** "yyyy-MM-ddTHH:mm:ss" (yerel saat) — PowerShell'e saat dilimi karışmadan verilir */
    static localStamp(ms) {
        const d = new Date(ms);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    /** Bilgisayarı o saatte uyandıracak görev (Windows; yönetici izni gerekmez) */
    static async setWakeAt(ms, platform = process.platform) {
        if (platform !== 'win32') return false;
        const at = PcPower.localStamp(ms);
        await PcPower.ps(`$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit'; ` +
            `$t = New-ScheduledTaskTrigger -Once -At ([datetime]::ParseExact('${at}', 'yyyy-MM-ddTHH:mm:ss', $null)); ` +
            `$s = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable; ` +
            `Register-ScheduledTask -TaskName '${WAKE_TASK}' -Action $a -Trigger $t -Settings $s -Description 'SunGate Cast: zamanli yayin icin bilgisayari uyandirir' -Force | Out-Null`, 30000);
        return true;
    }

    static async clearWake(platform = process.platform) {
        if (platform !== 'win32') return;
        await PcPower.ps(`Unregister-ScheduledTask -TaskName '${WAKE_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`, 20000).catch(() => { });
    }
}

PcPower.WAKE_TASK = WAKE_TASK;
module.exports = { PcPower };

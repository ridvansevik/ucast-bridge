const { test } = require('node:test');
const assert = require('node:assert');
const { PcPower } = require('../src/PcPower');

const quiet = { info() { }, warn() { } };

/** Saati elle ilerleyen, işletim sistemine hiç dokunmayan PcPower */
function make(over = {}) {
    let now = 1_000_000;
    const log = { slept: 0, wakeAt: [], cleared: 0, before: 0 };
    const p = new PcPower({
        minutes: () => 20, now: () => now, logger: quiet,
        userIdleSec: async () => 99999,
        suspend: async () => { log.slept++; },
        setWakeAt: async (ms) => { log.wakeAt.push(ms); return true; },
        clearWake: async () => { log.cleared++; },
        beforeSleep: async () => { log.before++; },
        ...over
    });
    p.intervalMs = 30000;
    const step = async (ms) => { // 30 sn'lik denetimlerle ilerle
        let last;
        for (let t = 0; t < ms; t += 30000) { now += 30000; last = await p.tick(); if (last === 'slept') break; }
        return last;
    };
    return { p, log, step, set: (v) => { now = v; }, get now() { return now; } };
}

test('PcPower: boşta 20 dk dolunca uyur, öncesinde uyumaz', async () => {
    const { p, log, step } = make();
    assert.strictEqual(await step(19 * 60000), 'wait');
    assert.strictEqual(log.slept, 0);
    assert.strictEqual(await step(60000 + 30000), 'slept');
    assert.strictEqual(log.slept, 1);
    assert.strictEqual(log.before, 1, 'uyku öncesi hazırlık (boşta ekranı kapatma, kayıtlar) çalışır');
    assert.strictEqual(log.cleared, 1, 'zamanlı yayın yoksa eski uyandırma görevi silinir');
    assert.ok(p.status().enabled);
});

test('PcPower: 0 dakika = kapalı; yayın/kayıt sürerken ve panel kullanılırken uyumaz', async () => {
    const off = make({ minutes: () => 0 });
    assert.strictEqual(await off.step(120 * 60000), 'off');
    assert.strictEqual(off.log.slept, 0);

    let busy = ['yayın açık'];
    const b = make({ busy: () => busy });
    assert.strictEqual(await b.step(60 * 60000), 'busy');
    assert.deepStrictEqual(b.p.status().busy, ['yayın açık']);
    assert.strictEqual(b.p.status().sleepInSec, null);
    busy = [];
    // Yayın bitti: süre yayının bittiği andan sayılır
    assert.strictEqual(await b.step(10 * 60000), 'wait');
    assert.ok(b.p.status().sleepInSec > 0 && b.p.status().sleepInSec <= 10 * 60);
    assert.strictEqual(await b.step(11 * 60000), 'slept');

    const t = make();
    await t.step(15 * 60000);
    t.p.touch(); // telefon paneli açtı
    assert.strictEqual(await t.step(15 * 60000), 'wait');
    assert.strictEqual(t.log.slept, 0);
});

test('PcPower: bilgisayarın başında biri varsa uyutmaz; bilinmiyorsa uyutur', async () => {
    const u = make({ userIdleSec: async () => 30 });
    assert.strictEqual(await u.step(25 * 60000), 'user');
    assert.strictEqual(u.log.slept, 0);
    assert.strictEqual(u.p.status().busy.length, 0);

    const n = make({ userIdleSec: async () => null });
    assert.strictEqual(await n.step(21 * 60000), 'slept');
    const e = make({ userIdleSec: async () => { throw new Error('powershell yok'); } });
    assert.strictEqual(await e.step(21 * 60000), 'slept');
});

test('PcPower: zamanlı yayın 5 dk içindeyse uyumaz; daha ilerideyse 2 dk önce uyanacak şekilde uyur', async () => {
    const x = make();
    let next = [];
    x.p.nextSchedules = () => next;
    next = [x.now + 24 * 60000];
    assert.strictEqual(await x.step(20 * 60000 + 30000), 'busy', '20. dakikada yayına 3,5 dk kaldı');
    assert.match(x.p.status().busy.join(), /zamanlı yayın/);

    const y = make();
    const at = y.now + 3 * 3600000;
    y.p.nextSchedules = () => [0, at, at + 3600000];
    assert.strictEqual(await y.step(21 * 60000), 'slept');
    assert.deepStrictEqual(y.log.wakeAt, [at - 2 * 60000]);
    assert.strictEqual(y.log.cleared, 0);
});

test('PcPower: uykudan uyanınca (saat atladı) süre baştan sayılır, hemen yeniden uyumaz', async () => {
    const w = make();
    await w.step(10 * 60000);
    w.set(w.now + 6 * 3600000); // 6 saat uyudu
    assert.strictEqual(await w.p.tick(), 'woke');
    assert.ok(w.p.status().lastWakeAt > 0);
    assert.strictEqual(await w.step(19 * 60000), 'wait');
    assert.strictEqual(w.log.slept, 0);
});

test('PcPower: uyku komutu hata verirse çökmez, sonra yeniden dener', async () => {
    let fail = true;
    const f = make({ suspend: async () => { if (fail) throw new Error('izin yok'); } });
    assert.strictEqual(await f.step(21 * 60000), 'slept');
    assert.strictEqual(f.p.sleeping, false);
    fail = false;
    assert.strictEqual(await f.step(10 * 60000), 'wait', 'başarısız denemeden sonra süre yeniden sayılır');
});

test('PcPower.macs: ev ağındaki gerçek kartlar; sanal kartlar, VPN ve iç adresler hariç; tercih edilen başta', () => {
    const ifaces = {
        'Wi-Fi': [{ address: '192.168.1.137', family: 'IPv4', mac: '80:b6:55:fb:63:28', internal: false },
            { address: 'fe80::1', family: 'IPv6', mac: '80:b6:55:fb:63:28', internal: false }],
        'Ethernet': [{ address: '192.168.1.140', family: 'IPv4', mac: 'D8:BB:C1:74:7F:77', internal: false }],
        'Ethernet 2': [{ address: '192.168.56.1', family: 'IPv4', mac: '0a:00:27:00:00:0c', internal: false }],
        'VirtualBox Host-Only Network': [{ address: '192.168.57.1', family: 'IPv4', mac: '0a:00:27:00:00:0d', internal: false }],
        'outline-tap0': [{ address: '10.0.85.2', family: 'IPv4', mac: '00:ff:aa:bb:cc:dd', internal: false }],
        'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true }],
        'Kamu': [{ address: '85.100.1.2', family: 'IPv4', mac: '11:22:33:44:55:66', internal: false }]
    };
    assert.deepStrictEqual(PcPower.macs(ifaces).map(m => m.mac), ['80:b6:55:fb:63:28', 'd8:bb:c1:74:7f:77']);
    assert.deepStrictEqual(PcPower.macs(ifaces, '192.168.1.140').map(m => m.mac), ['d8:bb:c1:74:7f:77', '80:b6:55:fb:63:28']);
    assert.deepStrictEqual(PcPower.macs({}), []);
});

test('PcPower.localStamp: yerel saat, saat dilimi eklenmeden', () => {
    const ms = new Date(2026, 11, 18, 7, 5, 9).getTime();
    assert.strictEqual(PcPower.localStamp(ms), '2026-12-18T07:05:09');
});

test('PcPower: Windows dışında uyandırma görevi kurulmaz', async () => {
    assert.strictEqual(await PcPower.setWakeAt(Date.now() + 60000, 'linux'), false);
    await PcPower.clearWake('darwin');
});

test('Ayar: pcSleepMin 0 ya da 5–720 dakika', () => {
    const ConfigManager = require('../src/ConfigManager');
    const orig = ConfigManager._config;
    const saved = ConfigManager.save;
    ConfigManager._config = { ...orig };
    ConfigManager.save = () => { };
    try {
        ConfigManager.update({ pcSleepMin: '30' });
        assert.strictEqual(ConfigManager.get('pcSleepMin'), 30);
        ConfigManager.update({ pcSleepMin: '' });
        assert.strictEqual(ConfigManager.get('pcSleepMin'), 0);
        assert.throws(() => ConfigManager.update({ pcSleepMin: 3 }), /en az 5/);
        assert.throws(() => ConfigManager.update({ pcSleepMin: 1000 }), /720/);
        assert.throws(() => ConfigManager.update({ pcSleepMin: 7.5 }), /tam sayı/);
    } finally {
        ConfigManager._config = orig;
        ConfigManager.save = saved;
    }
});

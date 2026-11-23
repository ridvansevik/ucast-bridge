// Kaldığın yerden devam + konuşma netleştirme ses filtresi
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const ResumeStore = require('../src/ResumeStore');
const TranscodeEngine = require('../src/TranscodeEngine');

function store() {
    const file = path.join(os.tmpdir(), `sungate-resume-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    return { s: new ResumeStore({ file }), file };
}

test('ilk dakika kaydedilmez, ortası kaydedilir, sonu "izlendi" sayılıp silinir', () => {
    const { s, file } = store();
    assert.equal(s.update('C:/f.mkv', 30, { duration: 6000 }), 'ignored');
    assert.equal(s.get('C:/f.mkv'), null);
    assert.equal(s.update('C:/f.mkv', 2700, { duration: 6000, title: 'Film' }), 'saved');
    assert.equal(s.get('C:/f.mkv').pos, 2700);
    assert.equal(s.update('C:/f.mkv', 5900, { duration: 6000 }), 'finished'); // 100 sn kaldı
    assert.equal(s.get('C:/f.mkv'), null);
    s.saveNow();
    try { fs.unlinkSync(file); } catch (e) { }
});

test('diske yazılıp yeniden okunuyor; liste en yeniden eskiye', () => {
    const { s, file } = store();
    s.update('a', 100, { title: 'A' }, 1000);
    s.update('b', 200, { title: 'B' }, 2000);
    s.saveNow();
    const again = new ResumeStore({ file });
    assert.deepEqual(again.list().map(x => x.key), ['b', 'a']);
    assert.equal(again.get('a').title, 'A');
    fs.unlinkSync(file);
});

test('konuşma netleştirme: 5.1\'de orta kanal, stereoda eşitleyici; ses dengelemeyle birleşiyor', () => {
    assert.equal(TranscodeEngine.audioFilter({}), 'aresample=async=1');
    const surround = TranscodeEngine.audioFilter({ dialogBoost: true, channels: 6, normalize: true });
    assert.match(surround, /^pan=stereo\|FL=1\.0\*FC/);
    assert.match(surround, /dynaudnorm.*aresample=async=1$/);
    const stereo = TranscodeEngine.audioFilter({ dialogBoost: true, channels: 2 });
    assert.doesNotMatch(stereo, /pan=/);
    assert.match(stereo, /equalizer=f=3000/);
});

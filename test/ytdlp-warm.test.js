const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const MediaExtractor = require('../src/MediaExtractor');

/** yt-dlp yerine node: her açılışı ve adresin nereden geldiğini kaydeder */
function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytw-'));
    const log = path.join(dir, 'log'), js = path.join(dir, 'fake.js');
    fs.writeFileSync(log, '');
    fs.writeFileSync(js, `const fs=require('fs');const stdin=process.argv.includes('-a');
const go=(u,how)=>{u=u.trim();if(!u)return;fs.appendFileSync(${JSON.stringify(log)},how+' '+u+'\\n');
if(u.includes('hata')){console.error('Reading URLs from STDIN - EOF (Ctrl+Z) to end:\\nERROR: Video unavailable');process.exit(1)}
if(u.includes('takil'))return setInterval(()=>{},1000);
console.log('SGT:Film\\nSGD:60\\nSGV:avc1.4d|720|30\\nSGL:False\\nhttps://v/1\\nhttps://a/1')};
if(stdin){let s='';process.stdin.on('data',c=>s+=c).on('end',()=>go(s,'bekleyen'))}else go(process.argv.at(-1),'yeni')`);
    const x = new MediaExtractor();
    const base = x._formatArgs.bind(x);
    x.ytDlpPath = process.execPath;
    x._formatArgs = (h) => [js, ...base(h)];
    return { x, lines: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

test('bekleyen yt-dlp kullanılır, yerine yenisi açılır', async () => {
    const { x, lines } = setup();
    x.keepWarm(720);
    const first = x._warm.child;
    const r = await x.resolve('https://youtube.com/watch?v=1', { maxHeight: 720 });
    assert.equal(r.video, 'https://v/1');
    assert.equal(r.title, 'Film');
    assert.notEqual(x._warm.child, first);
    await x.resolve('https://youtube.com/watch?v=2', { maxHeight: 720 });
    assert.deepEqual(lines(), ['bekleyen https://youtube.com/watch?v=1', 'bekleyen https://youtube.com/watch?v=2']);
    x.coolDown();
});

test('başka kalite ya da sayfa adresi (referer) istenirse yeni süreç; sonraki kalite için beklenir', async () => {
    const { x, lines } = setup();
    x.keepWarm(720);
    await x.resolve('https://a/1', { maxHeight: 1080 });
    await x.resolve('https://a/2', { maxHeight: 1080 });
    await x.resolve('https://a/3', { maxHeight: 1080, referer: 'https://site/' });
    assert.deepEqual(lines().map(l => l.split(' ')[0]), ['yeni', 'bekleyen', 'yeni']);
    x.coolDown();
});

test('bekletme kapalıyken eskisi gibi; bekleyen kapanmışsa yeni süreç', async () => {
    const { x, lines } = setup();
    await x.resolve('https://a/1');
    assert.equal(x._warm, undefined);
    x.keepWarm(720);
    const w = x._warm.child;
    await new Promise(r => { w.on('close', r); w.kill(); });
    await x.resolve('https://a/2');
    assert.deepEqual(lines().map(l => l.split(' ')[0]), ['yeni', 'yeni']);
    x.coolDown();
});

test('hata metni temiz, takılan süreç süre dolunca kapatılır', async () => {
    const { x } = setup();
    x.keepWarm(720);
    await assert.rejects(x.resolve('https://a/hata'), e => /Video unavailable/.test(e.stderr + e.message) && !/STDIN/.test(e.stderr + e.message));
    await assert.rejects(x.resolve('https://a/takil', { timeoutMs: 1500 }), e => e.killed === true);
    x.coolDown();
});

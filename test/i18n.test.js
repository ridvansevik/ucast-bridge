/**
 * Çeviri katmanı (public/i18n): Türkçe değişmez, İngilizce sözlükten gelir, eksik metin Türkçe kalır ve uyarılır.
 * Ayrıca kapsam: panelde ve sunucu hata metinlerinde çevirisi unutulmuş Türkçe metin kalmamalı.
 * Tarayıcı, ağ ve TV gerekmez.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const I18n = require('../public/i18n/i18n.js');
const EN = require('../public/i18n/en.js');
const { jsStrings, missing } = require('../scripts/i18n-extract.js');
const ROOT = path.join(__dirname, '..');

const en = (warnings = []) => I18n.create({ dict: EN, lang: 'en', warn: (m) => warnings.push(m) });

test('dil seçimi: kayıtlı tercih > tarayıcı dilleri > Türkçe', () => {
    assert.strictEqual(I18n.detect({ stored: null, languages: ['en-US', 'tr'] }), 'en');
    assert.strictEqual(I18n.detect({ stored: null, languages: ['tr-TR', 'en'] }), 'tr');
    assert.strictEqual(I18n.detect({ stored: null, languages: ['de-DE', 'en-GB'] }), 'en');
    assert.strictEqual(I18n.detect({ stored: null, languages: ['fr-FR'] }), 'tr');
    assert.strictEqual(I18n.detect({ stored: null, languages: [] }), 'tr');
    assert.strictEqual(I18n.detect({ stored: 'tr', languages: ['en-US'] }), 'tr');
    assert.strictEqual(I18n.detect({ stored: 'en', languages: ['tr'] }), 'en');
    assert.strictEqual(I18n.detect({ stored: 'xx', languages: ['tr'] }), 'tr');
});

test('Türkçe: metinler aynen döner, sayfaya dokunulmaz', () => {
    const tr = I18n.create({ dict: EN, lang: 'tr', warn: () => assert.fail('Türkçede uyarı olmamalı') });
    assert.strictEqual(tr.active, false);
    assert.strictEqual(tr.locale, 'tr-TR');
    for (const s of ['Kapat', '  → Ayarlar kaydedildi  ', '5 dk önce', 'Bilinmeyen bir metin']) assert.strictEqual(tr.t(s), s);
    assert.strictEqual(tr.t('{0} kanal', 42), '42 kanal');
    let touched = false;
    tr.localize({ get nodeType() { touched = true; return 1; } });
    assert.strictEqual(touched, false);
    assert.strictEqual(tr.observe({}), null);
});

test('İngilizce: düz metin, süsler ve boşluklar yerinde kalır', () => {
    const t = en();
    assert.strictEqual(t.locale, 'en-GB');
    assert.strictEqual(t.t('Kapat'), 'Close');
    assert.strictEqual(t.t('  Kapat \n'), '  Close \n');
    assert.strictEqual(t.t('✓ Ayarlar kaydedildi'), '✓ Settings saved');
    assert.strictEqual(t.t('→ Bir süre sonra tekrar deneyin.'), '→ Try again later.');
    assert.strictEqual(t.t('Sonraki:'), 'Next:');
});

test('İngilizce: değişkenli metinler kalıpla bulunur', () => {
    const t = en();
    assert.strictEqual(t.t('5 dk önce'), '5 min ago');
    assert.strictEqual(t.t('{0} kanal', 42), '42 channels');
    // yer tutucudaki Türkçe metin de çevrilir
    assert.strictEqual(t.t('İşlem 20 saniyede tamamlanmadı.'), 'Operation did not finish in 20 seconds.');
    // boş yer tutucu ({1} = "")
    assert.strictEqual(t.t('114 günlük sürüm. Bazı siteler çözülemeyebilir; aşağıdan güncelleyin.'), 'Version is 114 days old. Some sites may fail; update below.');
    // sondaki/baştaki {n} bir simgeyse DOM'da metin tek başına kalır
    assert.strictEqual(t.t('Oynat'), 'Play');
    // kullanıcı verisi ({0}) çevrilmez, olduğu gibi yerleşir
    assert.strictEqual(t.t('"{0}" kaydı kalıcı olarak silinsin mi? ({1})', 'Haber.ts', '12 MB'), 'Permanently delete the recording "Haber.ts"? (12 MB)');
});

test('İngilizce: eksik metin Türkçe kalır, konsola bir kez uyarı', () => {
    const warnings = [];
    const t = en(warnings);
    assert.strictEqual(t.t('Sözlükte olmayan bir cümle'), 'Sözlükte olmayan bir cümle');
    assert.strictEqual(t.t('Sözlükte olmayan bir cümle'), 'Sözlükte olmayan bir cümle');
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /çevirisi yok \(en\): "Sözlükte olmayan bir cümle"/);
    // sayfadaki veri (kanal adı vb.) tek tek uyarılmaz, listede toplanır
    assert.strictEqual(t.translate('Spor Manşet', { quiet: true }), 'Spor Manşet');
    assert.deepStrictEqual(t.missing(), ['Spor Manşet']);
});

/** Testler için en küçük DOM: metin düğümü, öğe, nitelikler */
function el(tagName, attrs = {}, children = []) {
    const node = {
        nodeType: 1, tagName, attrs: { ...attrs }, childNodes: [], parentElement: null, isContentEditable: false,
        getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; },
        setAttribute(a, v) { this.attrs[a] = String(v); },
        get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    };
    for (const c of children) {
        const child = typeof c === 'string' ? { nodeType: 3, nodeValue: c } : c;
        child.parentElement = node;
        const i = node.childNodes.length;
        Object.defineProperty(child, 'previousSibling', { get: () => node.childNodes[i - 1] || null, configurable: true });
        node.childNodes.push(child);
    }
    return node;
}

test('DOM: metinler ve görünen nitelikler çevrilir; translate="no" ve <pre> atlanır', () => {
    const t = en();
    const btn = el('BUTTON', { title: 'Favorilere ekle', 'aria-label': 'Kapat', 'data-x': 'Kapat' }, [' Kapat ']);
    const keep = el('SPAN', { translate: 'no' }, ['Kapat']);
    const pre = el('PRE', {}, ['Kapat']);
    const input = el('INPUT', { placeholder: 'Kanal ara…' });
    const root = el('DIV', {}, [btn, keep, pre, input, 'Gönderildi: TRT 1']);
    t.localize(root);
    assert.strictEqual(btn.childNodes[0].nodeValue, ' Close ');
    assert.strictEqual(btn.attrs.title, 'Add to favourites');
    assert.strictEqual(btn.attrs['aria-label'], 'Close');
    assert.strictEqual(btn.attrs['data-x'], 'Kapat');
    assert.strictEqual(keep.childNodes[0].nodeValue, 'Kapat');
    assert.strictEqual(pre.childNodes[0].nodeValue, 'Kapat');
    assert.strictEqual(input.attrs.placeholder, 'Search channels…');
    assert.strictEqual(root.childNodes[4].nodeValue, 'Sent: TRT 1');
    // ikinci geçiş zararsız
    t.localize(root);
    assert.strictEqual(btn.childNodes[0].nodeValue, ' Close ');
});

test('sözlük: anahtar/değer biçimi, yer tutucular eşleşir', () => {
    for (const [k, v] of Object.entries(EN)) {
        assert.strictEqual(typeof v, 'string', k);
        assert.ok(v.trim(), `boş çeviri: ${k}`);
        const keyPh = new Set(k.match(/\{\d+\}/g) || []);
        for (const p of v.match(/\{\d+\}/g) || []) assert.ok(keyPh.has(p), `"${k}" çevirisinde fazladan ${p}`);
    }
});

test('kapsam: panelde ve sunucu hata metinlerinde çevirisi olmayan Türkçe metin yok', () => {
    const list = missing();
    assert.deepStrictEqual(list.map(([k, where]) => `${where}  ${k}`), [],
        'Yeni Türkçe metinler public/i18n/en.js sözlüğüne eklenmeli (liste: node scripts/i18n-extract.js)');
});

test('panel ve giriş sayfası çeviri dosyalarını app.js / giris.js\'ten önce yükler; şifresiz açılır', () => {
    for (const [page, main] of [['index.html', 'app.js'], ['giris.html', 'giris.js'], ['misafir.html', 'misafir.js'], ['oyun.html', 'oyun.js']]) {
        const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
        const order = ['i18n/en.js', 'i18n/i18n.js', main].map(f => html.indexOf(`<script src="${f}"></script>`));
        assert.ok(order.every(i => i > 0) && order[0] < order[1] && order[1] < order[2], page);
    }
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const line = server.split('\n').find(l => l.includes('giris\\.js|'));
    const re = new RegExp(line.trim().replace(/\];?$/, '').replace(/^\//, '').replace(/\/$/, ''));
    assert.ok(re.test('/i18n/en.js') && re.test('/i18n/i18n.js'), 'giriş sayfası çeviri dosyalarını şifresiz alabilmeli');
    assert.ok(!re.test('/i18n/../config.json'));
});

test('JS ayrıştırıcı: dize, şablon, düzenli ifade ve bölme ayrımı', () => {
    const src = "const a = x / 2 / y; const r = /'[a-z]'/g; const s = 'Kapat'; const t = `Merhaba ${ad ? `iç ${b}` : 'yok'} dünya`; // 'yorum'";
    const vals = jsStrings(src).map(s => s.value);
    assert.ok(vals.includes('Kapat'));
    assert.ok(vals.includes('Merhaba {0} dünya'));
    assert.ok(vals.includes('iç {0}'));
    assert.ok(vals.includes('yok'));
    assert.ok(!vals.includes('yorum'));
    assert.ok(!vals.some(v => v.includes('[a-z]')));
});

test('başlatıcı: sistem diline göre İngilizce, metinlerin hepsinin çevirisi var', () => {
    const { launcherLang } = require('../scripts/sungate');
    assert.strictEqual(launcherLang({ LANG: 'en_US.UTF-8' }, 'tr-TR'), 'en');
    assert.strictEqual(launcherLang({ LANG: 'tr_TR.UTF-8' }, 'en-US'), 'tr');
    assert.strictEqual(launcherLang({}, 'en-US'), 'en');
    assert.strictEqual(launcherLang({}, 'tr-TR'), 'tr');
    assert.strictEqual(launcherLang({ LANG: 'C.UTF-8' }, 'en-GB'), 'en');
    assert.strictEqual(launcherLang({ SUNGATE_LANG: 'tr', LANG: 'en_US' }, 'en-US'), 'tr');
    assert.strictEqual(launcherLang({}, 'de-DE'), 'tr');

    const dict = require('../scripts/sungate.en.js');
    const t = I18n.create({ dict, lang: 'en', warn: () => { } });
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'sungate.js'), 'utf8');
    const untranslated = jsStrings(src).map(s => s.value).filter(v => /[çğıöşüÇĞİÖŞÜ]/.test(v) && I18n.normalize(v) && !t.has(v));
    assert.deepStrictEqual(untranslated, [], 'scripts/sungate.en.js sözlüğüne eklenmeli');
    assert.strictEqual(t.t('\nHata:'), '\nError:');
    assert.strictEqual(t.t('  Paketler  kurulu'), '  Packages  installed');
});

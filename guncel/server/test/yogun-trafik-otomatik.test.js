// Yoğun trafik modunun OTOMATİK açılması: günlük talep (gitmek isteyen otomatik mesaj) eşiği
// aşılınca mod kendisi açılır; kullanıcı elle kapatırsa bir daha açılmaz. Gerçek veritabanı /
// WhatsApp / Vega yok; sahte havuz, sahte saat (noteDemand'in `now` parametresi) ve modül kopyalarıyla.
//  • eşik altı değişmez; bugün eşiği / iki günlük toplam; zaten açıksa dokunmaz
//  • açılış kalıcı + günlüğe TEK satır; yeniden başlatmada sayaç ve dedup korunur
//  • opt-out: elle kapatma kalıcı, ilgisiz kayıt üretmez, bayat form kapatmaz
//  • firma başına ayrı sayaç; kapsam dışı kaynaklar sayılmaz
//  • e-Fatura ve ShopStar talebi bildirir (tekil anahtar, mod ortasında açılırsa sıraya alır)
// Çalıştırma: npm run test:antiban
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-oto-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const mk = (name) => { const d = path.join(root, name); fs.mkdirSync(path.join(d, 'data'), { recursive: true }); return d; };

const antiban = require('../antiban');
antiban.configure(mk('antiban'));

// Her çağrı watcher'ın TAZE bir kopyasını yükler (engines.js'in firma başına yaptığı gibi).
function freshWatcher(dir, extraDeps = {}) {
    const file = require.resolve('../watcher');
    const saved = require.cache[file];
    delete require.cache[file];
    let w;
    try { w = require(file); } finally { if (saved) require.cache[file] = saved; else delete require.cache[file]; }
    w.configure({ baseDir: dir, slowExtraQueued: () => 0, ...extraDeps });
    return w;
}
const readJson = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, 'data', f), 'utf8'));
const at = (iso) => new Date(iso);
const gunluk = (w) => w.getLog().filter(l => /otomatik açıldı/.test(l.error || ''));
// n tane TEKİL talep bildir (aynı günün öğle saati).
function talep(w, n, now, prefix = 'k') {
    for (let i = 0; i < n; i++) w.noteDemand(`${prefix}${i}`, now);
}
const BUGUN = at('2026-11-13T12:00:00');
const DUN = at('2026-11-12T12:00:00');

test('eşik altında mod değişmez', () => {
    const dir = mk('alti');
    const w = freshWatcher(dir);
    talep(w, 79, BUGUN);
    assert.equal(w.slowActive(), false);
    assert.equal(w.getStatus().slowAuto, null);
    assert.equal(gunluk(w).length, 0);
    assert.equal(readJson(dir, 'watcher-state.json').slowDemand.days['2026-11-13'], 79);
});

test('bugünkü talep eşiği geçtiği AN mod açılır, kalıcı yazılır, günlüğe TEK satır düşer', () => {
    const dir = mk('bugun');
    const w = freshWatcher(dir);
    const BUGUN = new Date();                                 // ilk bekleme gerçek saate göre kurulur
    talep(w, 79, BUGUN);
    assert.equal(w.slowActive(), false);
    w.noteDemand('k79', BUGUN);                               // 80. mesaj
    assert.equal(w.slowActive(), true);
    const st = w.getStatus();
    assert.equal(st.slowMode, true);
    assert.equal(st.slowAuto.reason, 'bugün 80 mesaj');
    // Kullanıcının min/max/saat ayarı olduğu gibi kalır.
    assert.equal(st.slowMinMin, 5); assert.equal(st.slowMaxMin, 15);
    assert.equal(st.slowStart, '08:00'); assert.equal(st.slowEnd, '20:00');
    const disk = readJson(dir, 'watcher.json');
    assert.equal(disk.slowMode, true);
    assert.equal(disk.slowAuto.reason, 'bugün 80 mesaj');
    assert.ok(disk.slowAuto.enabledAt);
    // İlk bekleme açılış anından başlar: az önce doğrudan giden mesajın hemen ardından sıradaki gitmez.
    assert.equal(w.slowPeek().ok, false);
    // Sonraki talepler günlüğe yeni satır eklemez.
    talep(w, 30, BUGUN, 'x');
    const satirlar = gunluk(w);
    assert.equal(satirlar.length, 1);
    assert.equal(satirlar[0].status, 'info');
    assert.equal(satirlar[0].error, 'Yoğun trafik modu otomatik açıldı: bugün 80 mesaj. Mesajlar artık sırayla, aralıklı gidecek.');
});

test('aynı mesajın yeniden denemesi ikinci kez sayılmaz (tekil anahtar)', () => {
    const dir = mk('dedup');
    const w = freshWatcher(dir);
    for (let tur = 0; tur < 5; tur++) talep(w, 30, BUGUN);    // aynı 30 anahtar 5 kez
    assert.equal(readJson(dir, 'watcher-state.json').slowDemand.days['2026-11-13'], 30);
    assert.equal(w.slowActive(), false);
});

test('iki günlük toplam eşiği: dün 70 + bugün 50', () => {
    const dir = mk('iki');
    const w = freshWatcher(dir);
    talep(w, 70, DUN, 'd');
    assert.equal(w.slowActive(), false);                      // günlük 80 ve toplam 120 altında
    talep(w, 49, BUGUN, 'b');
    assert.equal(w.slowActive(), false);                      // 70 + 49 = 119
    w.noteDemand('b49', BUGUN);                               // 70 + 50 = 120
    assert.equal(w.slowActive(), true);
    assert.equal(w.getStatus().slowAuto.reason, 'son iki günde 120 mesaj');
    assert.equal(gunluk(w).length, 1);
});

test('zaten açıksa hiçbir şey yapmaz', () => {
    const dir = mk('acik');
    const w = freshWatcher(dir);
    w.setConfig({ slowMode: true });
    talep(w, 200, BUGUN);
    assert.equal(w.slowActive(), true);
    assert.equal(w.getStatus().slowAuto, null, 'elle açılmış mod "otomatik" sayılmaz');
    assert.equal(gunluk(w).length, 0);
});

test('kullanıcı elle kapatırsa opt-out kalıcı yazılır ve bir daha otomatik açılmaz', () => {
    const dir = mk('optout');
    const w = freshWatcher(dir);
    talep(w, 80, BUGUN);
    assert.equal(w.slowActive(), true);
    w.markSlowAutoSeen();                                     // ayar formu açılışı gördü (GET /api/watcher)
    w.setConfig({ slowMode: false });                         // kullanıcı onay kutusunu kapattı
    assert.equal(w.slowActive(), false);
    assert.equal(readJson(dir, 'watcher.json').slowAutoOptOut, true);
    assert.equal(w.getStatus().slowAuto, null);
    talep(w, 300, BUGUN, 'y');
    assert.equal(w.slowActive(), false, 'opt-out sonrası eşik aşılsa da açılmaz');
    assert.equal(gunluk(w).length, 1);
    // Yeniden başlatma da opt-out'u korur.
    const w2 = freshWatcher(dir);
    talep(w2, 300, BUGUN, 'z');
    assert.equal(w2.slowActive(), false);
    // Kullanıcı sonra elle açarsa opt-out temizlenir; kapatınca yine yazılır.
    w2.setConfig({ slowMode: true });
    assert.equal(readJson(dir, 'watcher.json').slowAutoOptOut, false);
    w2.setConfig({ slowMode: false });
    assert.equal(readJson(dir, 'watcher.json').slowAutoOptOut, true);
});

test('ilgisiz ayar kaydı opt-out üretmez; bayat form otomatik açılışı kapatmaz', () => {
    const dir = mk('ilgisiz');
    const w = freshWatcher(dir);
    // Mod kapalı + ilgisiz kayıt (arayüz her kayıtta slowMode:false de gönderir).
    w.setConfig({ intervalSec: 45, slowMode: false, slowMinMin: 5 });
    assert.equal(w.getConfig().slowAutoOptOut, false);
    // Otomatik açıldı; form açılışı HENÜZ görmedi → gelen slowMode:false bayat değerdir.
    talep(w, 80, BUGUN);
    assert.equal(w.slowActive(), true);
    w.setConfig({ intervalSec: 60, slowMode: false });
    assert.equal(w.slowActive(), true, 'bayat formun false değeri modu kapatmaz');
    assert.equal(w.getConfig().slowAutoOptOut, false);
    assert.equal(w.getConfig().intervalSec, 60, 'ilgisiz ayar yine de kaydedilir');
    // Form açılışı görünce (GET) ve slowMode:true ile kayıt: mod açık kalır, otomatik iz durur.
    w.markSlowAutoSeen();
    w.setConfig({ intervalSec: 30, slowMode: true });
    assert.equal(w.slowActive(), true);
    assert.equal(w.getConfig().slowAutoOptOut, false);
    assert.ok(w.getStatus().slowAuto);
});

test('yeniden başlatmada sayaç ve tekil anahtarlar korunur, günlükte ikinci satır olmaz', () => {
    const dir = mk('restart');
    const w = freshWatcher(dir);
    talep(w, 60, BUGUN);
    const w2 = freshWatcher(dir);
    talep(w2, 60, BUGUN);                                     // aynı 60 anahtar: yeni sayılmaz
    assert.equal(w2.slowActive(), false);
    talep(w2, 20, BUGUN, 'yeni');                             // 60 + 20 = 80
    assert.equal(w2.slowActive(), true);
    const w3 = freshWatcher(dir);                             // açık mod yeniden başlatmada sürer
    assert.equal(w3.slowActive(), true);
    assert.equal(w3.getStatus().slowAuto.reason, 'bugün 80 mesaj');
    assert.equal(gunluk(w3).length, 1);
});

test('açılışta geçmiş sayaç varsa hemen değerlendirilir (güncelleme senaryosu)', () => {
    // 1) Watcher'ın kendi sayacı diskte (bugün 85) → başlangıçta açılır.
    const gun = new Date();
    const ymd = `${gun.getFullYear()}-${String(gun.getMonth() + 1).padStart(2, '0')}-${String(gun.getDate()).padStart(2, '0')}`;
    const dir = mk('baslangic');
    fs.writeFileSync(path.join(dir, 'data', 'watcher-state.json'), JSON.stringify({ lastSeenInd: {}, slowDemand: { days: { [ymd]: 85 }, keysDay: ymd, keys: [] } }));
    const w = freshWatcher(dir);
    assert.equal(w.slowActive(), true);
    assert.match(w.getStatus().slowAuto.reason, /bugün 85 mesaj/);
    assert.equal(gunluk(w).length, 1);
    // 2) Sayaç hiç yok (eski sürümden güncelleme): stats.js geçmişi historicDemand ile tohumlanır.
    const dir2 = mk('tohum');
    const w2 = freshWatcher(dir2, { historicDemand: () => ({ [ymd]: 90 }) });
    assert.equal(w2.slowActive(), true);
    assert.match(w2.getStatus().slowAuto.reason, /bugün 90 mesaj/);
    // 3) Geçmiş yük düşükse açılmaz.
    const w3 = freshWatcher(mk('tohum-dusuk'), { historicDemand: () => ({ [ymd]: 30 }) });
    assert.equal(w3.slowActive(), false);
    // 4) Geçmiş yük iki gün toplamında eşiği geçiyorsa açılır.
    const dun = new Date(gun.getFullYear(), gun.getMonth(), gun.getDate() - 1);
    const dunYmd = `${dun.getFullYear()}-${String(dun.getMonth() + 1).padStart(2, '0')}-${String(dun.getDate()).padStart(2, '0')}`;
    const w4 = freshWatcher(mk('tohum-iki'), { historicDemand: () => ({ [dunYmd]: 70, [ymd]: 55 }) });
    assert.equal(w4.slowActive(), true);
    assert.match(w4.getStatus().slowAuto.reason, /son iki günde 125 mesaj/);
});

test('firma başına ayrı sayaç: iki örnek birbirini etkilemez', () => {
    const a = freshWatcher(mk('firmaA')), b = freshWatcher(mk('firmaB'));
    talep(a, 79, BUGUN); talep(b, 79, BUGUN);                 // aynı anahtar adları, ayrı örnekler
    assert.equal(a.slowActive(), false); assert.equal(b.slowActive(), false);
    a.noteDemand('fazla', BUGUN);
    assert.equal(a.slowActive(), true);
    assert.equal(b.slowActive(), false, 'diğer firmanın modu açılmaz');
    assert.equal(gunluk(b).length, 0);
    b.setConfig({ slowMode: false });
    assert.equal(a.getConfig().slowAutoOptOut, false, 'opt-out da firma başınadır');
});

test('kapsam dışı mesaj türleri talep sayılmaz', () => {
    // noteDemand yalnız belge mesajı (watcher), e-Fatura PDF ve ShopStar yollarında çağrılır.
    const srv = path.join(__dirname, '..');
    const kullanan = (f) => /noteDemand|slow\.demand/.test(fs.readFileSync(path.join(srv, f), 'utf8'));
    for (const f of ['reminders.js', 'vade.js', 'siparis.js', 'aiBot.js', 'bulk.js', 'extre.js']) {
        if (fs.existsSync(path.join(srv, f))) assert.equal(kullanan(f), false, `${f} talep sayamaz`);
    }
    assert.equal(kullanan('watcher.js'), true);
    assert.equal(kullanan('shopstar.js'), true);
    assert.equal(kullanan(path.join('..', 'integrations', 'efatura', 'index.js')), true);
});

// ═══════════════════════════════════════════════════════════════════════════
//  Kaynaklar talebi bildirir
// ═══════════════════════════════════════════════════════════════════════════
test('e-Fatura PDF: her yeni fatura bir kez sayılır; mod tur ortasında açılırsa PDF anında gitmez', async (t) => {
    const db = require('../../integrations/efatura/db');
    const { Integration } = require('../../integrations/efatura/index');
    const saved = { ...db };
    t.after(() => Object.assign(db, saved));
    const row = (ind) => ({
        IND: ind, BELGENO: `EXP2026${String(ind).padStart(9, '0')}`, TARIH: new Date('2026-11-09T09:00:00Z'),
        TUTAR: 100 + ind, PARABIRIMI: 'TL', CARIIND: 7, EFATURA: 1, EFATURAUUID: `u-${ind}`, BELGETIPI: 21,
        IPTAL: 0, IADE: 0, LINE_COUNT: 1, LINE_CHECKSUM: 1, DOCUMENT_TYPE: 'efatura',
    });
    let all = [];
    db.resolveContext = async () => ({ firmaNo: '0101', donemNo: '0017' });
    db.maxInvoiceInd = async () => 100;
    db.readyDocuments = async (pool, ctx, { afterInd, limit }) => all.filter(r => r.IND > afterInd && !r.IPTAL).slice(0, limit);
    db.documentStates = async (pool, ctx, inds) => all.filter(r => inds.includes(r.IND));

    const talepler = new Set();
    const slow = {
        on: false, flipAt: Infinity,
        active: () => slow.on,
        take: () => ({ ok: false, reason: 'hak yok', release() {} }),
        deadline: () => Date.now() + 3600 * 1000,
        demand(key) { talepler.add(key); if (talepler.size >= slow.flipAt) slow.on = true; },
    };
    const dataDir = mk('efatura-oto');
    const integ = new Integration({
        manifest: { id: 'efatura', settings: { batchLimit: 5 } }, dataDir, integrationDir: dataDir,
        getPool: () => ({ connected: true }), getContext: () => ({ firmaNo: '0101', donemNo: '0017' }),
        getEnabled: () => ({ enabled: true, enabledAt: '2026-01-01T00:00:00.000Z' }),
        waStatus: () => ({ ready: true }), slow, log: () => {},
    });
    const gonderilen = [];
    integ.processOne = async (c, r) => {
        const eski = integ.state.doc(integ.documentKey(c, r));   // gerçek processOne'daki 'zaten gönderildi' koruması
        if (eski && eski.status === 'sent') return { skipped: 'sent', belgeNo: r.BELGENO };
        gonderilen.push(r.IND);
        integ.state.setDoc(integ.documentKey(c, r), { status: 'sent', sentAt: new Date().toISOString(), ind: r.IND, belgeNo: r.BELGENO, contextKey: integ.key(c) });
        return { sent: true, belgeNo: r.BELGENO };
    };
    assert.equal((await integ.tick()).initialized, true);

    all = [101, 102, 103].map(row);
    await integ.tick();                                       // mod kapalı: doğrudan gider, her biri sayılır
    assert.deepEqual(gonderilen, [101, 102, 103]);
    assert.equal(talepler.size, 3);
    assert.ok([...talepler].every(k => k.startsWith('ef:')));
    await integ.tick();                                       // aynı faturalar yeniden görünse de anahtarlar aynı (watcher tekilleştirir)
    assert.equal(talepler.size, 3);

    // Eşik tur ortasında aşılır: mod açılır, kalan faturalar sıraya alınır, hiçbiri anında gitmez.
    all.push(...[104, 105, 106].map(row));
    slow.flipAt = talepler.size + 1;
    const r = await integ.tick();
    assert.equal(r.slow, true);
    assert.deepEqual(gonderilen, [101, 102, 103], 'mod açıldıktan sonra PDF anında gitmedi');
    assert.equal(integ.queuedCount(), 3);
    assert.equal(talepler.size, 6);
});

test('ShopStar: tahsilat bildirimi gitmek istediği an sayılır, aynı kalem tekrar sayılmaz', async () => {
    const base = mk('shopstar-oto');
    const P = 'F0101D0017';
    const bugun = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(base, 'data', 'shopstar.json'), JSON.stringify({ firmaNo: '0101', donemNo: '0017', payment: { enabled: true } }));
    fs.writeFileSync(path.join(base, 'data', 'shopstar-state.json'), JSON.stringify({ wm: { [P]: 100 }, payQueue: [] }));
    let yeni = [];
    const pool = {
        connected: true,
        request() {
            return {
                input() {},
                async query(m) {
                    if (/INFORMATION_SCHEMA\.TABLES/.test(m)) return { recordset: [{ c: 1 }] };
                    if (/INFORMATION_SCHEMA\.COLUMNS/.test(m)) return { recordset: [{ COLUMN_NAME: 'ISLEMTARIHI' }] };
                    if (/WHERE IND > @wm/.test(m)) { const r = yeni; yeni = []; return { recordset: r }; }
                    return { recordset: [] };
                },
            };
        },
    };
    const talepler = [];
    const slow = {
        active: () => true, peek: () => ({ ok: false, active: true, reason: 'bekle' }),
        take: () => ({ ok: false, reason: 'bekle', release() {} }), deadline: () => Date.now() + 3600 * 1000,
        demand: (k) => talepler.push(k),
    };
    const shopstar = require('../shopstar');
    shopstar.configure({
        getPool: () => pool, sql: { NVarChar: 'nvarchar', Int: 'int' }, baseDir: base,
        resolveCariContacts: async () => new Map(), waSend: async () => ({ success: true }),
        checkOnWhatsApp: async () => ({ exists: true }), waStatus: () => ({ ready: true, me: '905001112233' }),
        gate: () => ({ ok: true }), getFirmaName: async () => 'Test', slow,
    });
    const satir = (ind, musteri) => ({ IND: ind, MUSTERINO: musteri, IZAHAT: 2, EVRAKNO: `H${ind}`, ODENEN: 250, BAKIYE: 500, BORDROIND: ind, ISLEMYMD: bugun });
    yeni = [satir(101, 7), satir(102, 8)];
    await shopstar.tick();
    assert.equal(talepler.length, 2);
    assert.ok(talepler.every(k => k.startsWith('ss:pay:')));
    yeni = [satir(101, 7)];                                   // aynı kalem yeniden görünse de kuyruktadır → yeni talep yok
    await shopstar.tick();
    assert.equal(talepler.length, 2);
});

// ShopStar geciken taksit hatırlatması tempo testi: her hatırlatmadan sonra 20–40 dk rastgele bekleme,
// bekleme tick'i KİLİTLEMEZ (uyku yok, overdueNextAt ile). Gerçek veritabanı / WhatsApp yok; sahte havuz.
//  • otomatik tur en çok bir hatırlatma gönderir ve overdueNextAt'i 20–40 dk ileri kurar
//  • overdueNextAt dolmadan tick SQL'e bile gitmez; dolunca sıradaki gider
//  • atlanan adaylar beklemeyi tüketmez; aday kalmayınca tur tamamlanır (overdueRunDate)
//  • overdueNextAt yeniden yüklemede korunur; elle gönderimler de aynı tempoya uyar
// Çalıştırma: npm run test:antiban
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-geciken-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const antiban = require('../antiban');
antiban.configure(path.join(root, 'antiban'));
// Gönderim penceresi gerçek saate bağlı olmasın.
antiban.inQuietHours = () => false;

const shopstar = require('../shopstar');
const DK = 60000;
const MIN = shopstar.OVERDUE_GAP_MIN_MS, MAX = shopstar.OVERDUE_GAP_MAX_MS;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const gunOnce = (n) => ymd(new Date(Date.now() - n * 86400000));

function kur(name, { musteriler = [1, 2, 3, 4], state = {}, cfg = {} } = {}) {
    const base = path.join(root, name);
    fs.mkdirSync(path.join(base, 'data'), { recursive: true });
    fs.writeFileSync(path.join(base, 'data', 'shopstar.json'), JSON.stringify({
        firmaNo: '0101', donemNo: '0017',
        overdue: { enabled: true, sendTime: '00:00', graceDays: 7, repeatDays: 7, maxAgeDays: 180, minAmount: 0, ...cfg },
    }));
    fs.writeFileSync(path.join(base, 'data', 'shopstar-state.json'), JSON.stringify(state));
    const k = { base, giden: [], dis: new Set(), sorgu: 0 };
    const pool = {
        connected: true,
        request() {
            return {
                input() {},
                async query(m) {
                    k.sorgu++;
                    if (/INFORMATION_SCHEMA\.TABLES/.test(m)) return { recordset: [{ c: 1 }] };
                    if (/SELECT DISTINCT MUSTERINO/.test(m)) return { recordset: musteriler.map(i => ({ MUSTERINO: i })) };
                    if (/IZAHAT = 100 AND ISNULL/.test(m)) {
                        return { recordset: musteriler.map(i => ({ MUSTERINO: i, VADE: gunOnce(30 + i), TUTAR: 1000 })) };
                    }
                    return { recordset: [] };
                },
            };
        },
    };
    k.deps = {
        getPool: () => pool, sql: { NVarChar: 'nvarchar', Int: 'int' }, baseDir: base,
        resolveCariContacts: async (f, ids) => new Map(ids.map(i => [i, { name: `Müşteri ${i}`, firma: `Firma ${i}`, kod: `C${i}`, phone: `9053200000${i}`, phones: [`9053200000${i}`], valid: true }])),
        waSend: async (phone) => { k.giden.push(phone); return { success: true, id: `m-${k.giden.length}` }; },
        checkOnWhatsApp: async (phone) => ({ exists: !k.dis.has(phone) }),
        waStatus: () => ({ ready: true, me: '905001112233' }),
        gate: () => ({ ok: true }), getFirmaName: async () => 'Test Firma',
    };
    shopstar.configure(k.deps);
    return k;
}
const stateOku = (base) => JSON.parse(fs.readFileSync(path.join(base, 'data', 'shopstar-state.json'), 'utf8'));
const stateYaz = (base, ek) => fs.writeFileSync(path.join(base, 'data', 'shopstar-state.json'), JSON.stringify({ ...stateOku(base), ...ek }));

test('otomatik tur tek hatırlatma gönderir, 20–40 dk bekleme kurar', async () => {
    const k = kur('tek');
    const t0 = Date.now();
    await shopstar.tick();
    assert.equal(k.giden.length, 1);
    const st = stateOku(k.base);
    assert.ok(st.overdueNextAt >= t0 + MIN && st.overdueNextAt <= Date.now() + MAX, 'bekleme 20–40 dk');
    assert.equal(st.overdueRunDate, null, 'tur tamamlanmış sayılmaz');
    const s = shopstar.getStatus();
    assert.equal(s.overdueNextAt, st.overdueNextAt);
    assert.match(s.lastOverdueResult.note, /1 gönderildi — sıradaki hatırlatma \d\d:\d\d/);
});

test('bekleme dolmadan tick SQL sorgusu bile yapmaz; dolunca sıradaki gider', async () => {
    const k = kur('bekle');
    await shopstar.tick();
    assert.equal(k.giden.length, 1);
    const sorgu = k.sorgu;
    await shopstar.tick();
    await shopstar.tick();
    assert.equal(k.giden.length, 1);
    assert.equal(k.sorgu, sorgu, 'bekleme sürerken SQL yok');
    assert.match(shopstar.getStatus().overdueDue, /sıradaki hatırlatma/);
    // Süre doldu: bekleme geçmişe alınıp (yeniden başlatma gibi) yüklenir.
    stateYaz(k.base, { overdueNextAt: Date.now() - 1000 });
    shopstar.configure(k.deps);
    await shopstar.tick();
    assert.equal(k.giden.length, 2, 'ikinci hatırlatma gitti');
    assert.notEqual(k.giden[0], k.giden[1]);
});

test('atlanan adaylar beklemeyi tüketmez', async () => {
    // En eski gecikenden başlanır (sıra 4,3,2,1): 4 ve 3 zaten hatırlatılmış → aynı turda 2'ye geçilir
    const yeni = new Date().toISOString();
    const k = kur('atla', { state: { overdueSent: { '0101:4': yeni, '0101:3': yeni } } });
    await shopstar.tick();
    assert.equal(k.giden.length, 1);
    assert.match(k.giden[0], /2$/);
    assert.match(shopstar.getStatus().lastOverdueResult.note, /^1 gönderildi, 2 atlandı — sıradaki/);
});

test("WhatsApp'ta olmayan müşteri atlanır, sıradakine geçilir", async () => {
    const k = kur('wayok', { musteriler: [1, 2] });
    k.dis.add('90532000001');
    // Başarısız denemeden sonra 12–30 sn duraklama var; testte beklememek için zamanlayıcıyı hızlandır.
    const gercek = global.setTimeout;
    global.setTimeout = (fn, ms, ...a) => gercek(fn, ms > 1000 ? 0 : ms, ...a);
    try { await shopstar.tick(); } finally { global.setTimeout = gercek; }
    assert.equal(k.giden.length, 1);
    assert.match(k.giden[0], /2$/);
});

test('aday kalmayınca tur tamamlanır ve overdueRunDate işaretlenir', async () => {
    const yeni = new Date().toISOString();
    const k = kur('bitti', { musteriler: [1, 2], state: { overdueSent: { '0101:1': yeni, '0101:2': yeni } } });
    await shopstar.tick();
    assert.equal(k.giden.length, 0);
    const st = stateOku(k.base);
    assert.ok(st.overdueRunDate, 'bugün tamamlandı');
    assert.equal(st.overdueNextAt ?? null, null);
    assert.equal(shopstar.getStatus().overdueDue, 'bugün tamamlandı');
});

test('overdueNextAt yeniden yüklemede korunur, bekleme sürerken gönderim olmaz', async () => {
    const k = kur('kalici');
    await shopstar.tick();
    const nextAt = stateOku(k.base).overdueNextAt;
    assert.ok(nextAt > Date.now());
    shopstar.configure(k.deps);                                  // yeniden başlatma
    assert.equal(shopstar.getStatus().overdueNextAt, nextAt);
    await shopstar.tick();
    assert.equal(k.giden.length, 1);
});

test('elle "şimdi gönder": beklemeyi yok sayar, bir tane gönderir, kalanı aralıklı bırakır', async () => {
    const k = kur('elle');
    stateYaz(k.base, { overdueNextAt: Date.now() + 30 * DK });
    shopstar.configure(k.deps);
    const r = await shopstar.runOverdueNow();
    assert.equal(k.giden.length, 1);
    assert.equal(r.sent, 1);
    assert.equal(r.paced, true);
    assert.match(r.note, /kalanlar 20–40 dk arayla otomatik gönderilir/);
    assert.ok(stateOku(k.base).overdueNextAt >= Date.now() + MIN - 1000);
});

test('elle tek müşteri gönderimi otomatik akışın bekleme süresini ileri alır', async () => {
    const k = kur('tekmusteri');
    const r = await shopstar.sendOverdueOne(2);
    assert.equal(r.success, true);
    const n = stateOku(k.base).overdueNextAt;
    assert.ok(n >= Date.now() + MIN - 1000 && n <= Date.now() + MAX);
    await shopstar.tick();
    assert.equal(k.giden.length, 1, 'otomatik akış hemen devreye girmedi');
});

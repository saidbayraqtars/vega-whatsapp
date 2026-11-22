// "Sadece SMS Gönder izni olanlara" açıkken izni olmayan carinin belge bildirimi atlanır; cari Vega'da izin
// alırsa (SMSGONDER 0→1) belge 7 gün içinde yeniden denenir. Gerçek veritabanı / WhatsApp yok: sahte havuz.
// Gönderim penceresi kapalı tutulur: izni gelen belge gönderim yoluna girer ve sıraya alınır (beklemesiz, kesin).
// Çalıştırma: npm run test:antiban
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GUN = 24 * 60 * 60 * 1000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-sms-izni-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const mk = (name) => { const d = path.join(root, name); fs.mkdirSync(path.join(d, 'data'), { recursive: true }); return d; };

const antiban = require('../antiban');
antiban.configure(mk('antiban'));
antiban.setSendWindow({ enabled: true, days: [] });   // hiç gün seçili değil: her an "gönderim saati dışı"

const TBL = 'F0101D0017TBLCARIHAREKETLERI';

function kur(t) {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-22T09:00:00Z') });
    const base = mk(`w${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(path.join(base, 'data', 'watcher-state.json'), JSON.stringify({ lastSeenInd: { [TBL]: 100 } }));
    fs.writeFileSync(path.join(base, 'data', '.rescan-24h-v1'), 'x');

    const db = { rows: [], yeni: [] };   // rows: tablodaki tüm satırlar; yeni: sıradaki taramada "yeni" görünecekler
    const izin = new Set();               // SMS izni olan cariler
    const pool = {
        connected: true,
        request() {
            const prm = {};
            return {
                input(n, _t, v) { prm[n] = v; },
                async query(q) {
                    if (/INFORMATION_SCHEMA\.TABLES/.test(q)) return { recordset: [{ c: 1 }] };
                    if (/INFORMATION_SCHEMA\.COLUMNS/.test(q)) return { recordset: [{ c: 0 }] };
                    if (/MAX\(IND\)/.test(q)) return { recordset: [{ mx: Math.max(prm.last || 0, ...db.yeni.map(r => r.IND)) }] };
                    if (/WHERE h\.IND > @last/.test(q)) { const r = db.yeni; db.yeni = []; return { recordset: r }; }
                    if (/WHERE h\.IND IN \(/.test(q)) {
                        const ids = Object.values(prm).map(Number);
                        return { recordset: db.rows.filter(r => ids.includes(r.IND)).map(r => ({ ...r })) };
                    }
                    return { recordset: [] };
                },
            };
        },
    };
    const sorgulanan = [];
    delete require.cache[require.resolve('../watcher')];
    const watcher = require('../watcher');
    watcher.configure({
        baseDir: base, getPool: () => pool, sql: { NVarChar: 'nvarchar', Int: 'int' },
        resolveCariContacts: async (_f, ids) => {
            sorgulanan.push(ids.slice());
            return new Map(ids.map(i => [i, { name: `Cari ${i}`, firma: `Firma ${i}`, kod: `C${i}`, phone: `90532000${i}`, phones: [`90532000${i}`], valid: true, smsGonder: izin.has(i) }]));
        },
        waSend: async () => { throw new Error('pencere kapalıyken gönderilmemeli'); },
        checkOnWhatsApp: async () => ({ exists: true }),
        waStatus: () => ({ ready: true, me: '905001112233' }),
        gate: () => ({ ok: true }), getFirmaName: async () => 'Biz',
    });
    watcher.setConfig({
        firmaNo: '0101', donemNo: '0017', onlySmsGonder: true, verifyOnWhatsApp: false,
        rules: [{ id: 'r1', docType: 'custom', name: 'Özel', enabled: true, izahatCodes: '13', direction: 'borc', excludeFatura: false, template: 'Sayın {firma}, {tutar} TL' }],
    });
    const satir = (ind, cari) => {
        const r = { IND: ind, FIRMANO: cari, BORC: 500, ALACAK: 0, BAKIYE: 500, EVRAKNO: `E${ind}`, TARIH: new Date('2026-11-22T00:00:00Z'), IZAHAT: '13', PARABIRIMI: 'TL' };
        db.rows.push(r); db.yeni.push({ ...r });
    };
    const kuyruk = () => watcher.getStatus().pendingCount;
    const loglar = (st) => watcher.getLog().filter(l => l.status === st);
    // Bekleyenler 10 dakikada bir yoklanır.
    const tur = async () => { t.mock.timers.tick(11 * 60 * 1000); await watcher.pollOnce(); };
    return { watcher, db, izin, satir, kuyruk, loglar, tur, sorgulanan };
}

test('izni olmayan carinin belgesi atlanır; izin sonradan verilince belge gönderim yoluna girer (bir kez)', async (t) => {
    const k = kur(t);
    k.satir(101, 7);
    await k.tur();
    assert.equal(k.kuyruk(), 0, 'izin yokken gönderilmez');
    assert.equal(k.loglar('noSmsConsent').length, 1);
    assert.match(k.loglar('noSmsConsent')[0].error, /7 gün içinde/);

    await k.tur();
    assert.equal(k.kuyruk(), 0, 'izin hâlâ yok: beklemeye devam');
    assert.equal(k.loglar('noSmsConsent').length, 1, 'bekleyen her turda yeniden loglanmaz');

    k.izin.add(7);
    await k.tur();
    assert.equal(k.kuyruk(), 1, 'izin gelince belge işlenir (pencere kapalı: sıraya girer)');
    assert.ok(k.watcher.getLog().some(l => /izni sonradan verildi/.test(l.error || '')));

    await k.tur();
    assert.equal(k.kuyruk(), 1, 'ikinci kez işlenmez');
});

test('7 günden eski bekleyen belge izin gelse de gönderilmez', async (t) => {
    const k = kur(t);
    k.satir(101, 7);
    await k.tur();
    t.mock.timers.tick(7 * GUN + 60 * 1000);
    k.izin.add(7);
    await k.tur();
    assert.equal(k.kuyruk(), 0);
});

test('bekleyen belge silinirse listeden düşer; izni olmayan başka cari beklemeye devam eder', async (t) => {
    const k = kur(t);
    k.satir(101, 7);
    k.satir(102, 8);
    await k.tur();
    assert.equal(k.loglar('noSmsConsent').length, 2);
    k.db.rows = k.db.rows.filter(r => r.IND !== 101);   // 101 Vega'da silindi
    k.izin.add(7);
    await k.tur();
    assert.equal(k.kuyruk(), 0, 'silinen belge gönderilmez');
    k.izin.add(8);
    await k.tur();
    assert.equal(k.kuyruk(), 1, '102 izin gelince işlenir');
});

test('"Sadece SMS izinli" filtresi kapatılırsa bekleyen belgeler de gider', async (t) => {
    const k = kur(t);
    k.satir(101, 7);
    await k.tur();
    assert.equal(k.kuyruk(), 0);
    k.watcher.setConfig({ onlySmsGonder: false });
    await k.tur();
    assert.equal(k.kuyruk(), 1);
});

test('ShopStar tahsilat bildirimi: izin yokken kuyrukta bekler (bir kez loglanır), izin gelince gider', async (t) => {
    antiban.setSendWindow({ enabled: false });   // bu testte gönderim serbest
    t.after(() => antiban.setSendWindow({ enabled: true, days: [] }));
    const base = mk('shopstar');
    const P = 'F0101D0017';
    const bugun = new Date().toISOString().slice(0, 10);
    const kalem = { ind: 101, musteri: 7, izahat: 2, evrak: 'H101', odenen: 250, bakiye: 500, bordroInd: 101, tarih: bugun, prefix: P, foundAt: new Date(Date.now() - 2 * 60000).toISOString() };
    fs.writeFileSync(path.join(base, 'data', 'shopstar.json'), JSON.stringify({ firmaNo: '0101', donemNo: '0017', onlySmsGonder: true, payment: { enabled: true } }));
    fs.writeFileSync(path.join(base, 'data', 'shopstar-state.json'), JSON.stringify({ wm: { [P]: 100 }, payQueue: [kalem] }));
    const pool = {
        connected: true,
        request() {
            return {
                input() {},
                async query(m) {
                    if (/INFORMATION_SCHEMA\.TABLES/.test(m)) return { recordset: [{ c: 1 }] };
                    if (/INFORMATION_SCHEMA\.COLUMNS/.test(m)) return { recordset: [{ COLUMN_NAME: 'ISLEMTARIHI' }] };
                    return { recordset: [] };
                },
            };
        },
    };
    let izin = false;
    const gidenler = [];
    delete require.cache[require.resolve('../shopstar')];
    const shopstar = require('../shopstar');
    shopstar.configure({
        getPool: () => pool, sql: { NVarChar: 'nvarchar', Int: 'int' }, baseDir: base,
        resolveCariContacts: async (f, ids) => new Map(ids.map(i => [i, { name: `Müşteri ${i}`, firma: `Firma ${i}`, kod: `C${i}`, phone: `90532000000${i}`, phones: [`90532000000${i}`], valid: true, smsGonder: izin }])),
        waSend: async (phone) => { gidenler.push(phone); return { success: true, id: `m-${gidenler.length}` }; },
        checkOnWhatsApp: async () => ({ exists: true }),
        waStatus: () => ({ ready: true, me: '905001112233' }),
        gate: () => ({ ok: true }), getFirmaName: async () => 'Test Firma',
    });
    await shopstar.tick();
    await shopstar.tick();
    assert.equal(gidenler.length, 0);
    assert.equal(shopstar.getStatus().payQueue, 1, 'izin yokken kuyrukta kalır');
    assert.equal(shopstar.getLog().filter(l => /SMS Gönder" izni yok/.test(l.error || '')).length, 1, 'bir kez loglanır');
    izin = true;
    await shopstar.tick();
    assert.equal(gidenler.length, 1);
    assert.equal(shopstar.getStatus().payQueue, 0);
});

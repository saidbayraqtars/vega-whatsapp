// Cok firma: her e-Fatura firmasi kendi baglaminda, kendi WhatsApp hattindan ve kendi dizayniyla calisir.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const db = require('../db');
const exporter = require('../console-export');
const renderer = require('../renderer');
const designStore = require('../design-store');
const { Integration } = require('../index');

const XSLT = Buffer.from('<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>');

// ---- Dizayn secimi -------------------------------------------------------------------------
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-multi-design-'));
    try {
        const w = n => fs.writeFileSync(path.join(dir, n), '<x/>');
        const pick = (type, o) => path.basename(renderer.selectDesign({ designsDir: dir, documentType: type, xml: '', ...o }).selected);
        assert.equal(renderer.firmaTag('103'), 'F0103');
        assert.equal(renderer.firmaTag('F0103'), 'F0103');
        assert.equal(renderer.firmaTag('x'), '');
        w('invoice.xslt'); w('invoice_1234567890.xslt'); w('invoice_F0101.xslt');
        // Once firma dosyasi, sonra VKN, sonra duz.
        assert.equal(pick('efatura', { firmaNo: '0101', allowPlain: true, invoiceVkn: '1234567890' }), 'invoice_F0101.xslt');
        assert.equal(pick('efatura', { firmaNo: '0102', allowPlain: true, invoiceVkn: '1234567890' }), 'invoice_1234567890.xslt');
        assert.equal(pick('efatura', { firmaNo: '0102', allowPlain: true }), 'invoice.xslt');
        // Tek baglamda (allowPlain verilmedi) eski davranis: firma bilgisi yoksa duz dosya.
        assert.equal(pick('efatura', {}), 'invoice.xslt');
        // Birden cok baglamda duz dosyaya DUSMEZ.
        assert.throws(() => renderer.selectDesign({ designsDir: dir, documentType: 'efatura', xml: '', firmaNo: '0102', allowPlain: false }), /dizayn bulunamadi/);
        assert.equal(pick('efatura', { firmaNo: '0101', allowPlain: false }), 'invoice_F0101.xslt');
        assert.equal(renderer.hasAnyDesign(dir, 'efatura', { firmaNo: '0101', allowPlain: false }), true);
        assert.equal(renderer.hasAnyDesign(dir, 'earsiv', { firmaNo: '0101', allowPlain: false }), false);
        assert.equal(renderer.hasAnyDesign(dir, 'efatura'), true);
        // Yalniz duz dosya varsa: tekte hazir, cokta degil.
        fs.unlinkSync(path.join(dir, 'invoice_F0101.xslt')); fs.unlinkSync(path.join(dir, 'invoice_1234567890.xslt'));
        assert.equal(renderer.hasAnyDesign(dir, 'efatura', { firmaNo: '0101', allowPlain: true }), true);
        assert.equal(renderer.hasAnyDesign(dir, 'efatura', { firmaNo: '0101', allowPlain: false }), false);

        // saveDesign: firmaNo ile <tur>_F<firma>.xslt, duz yedek YAZILMAZ.
        const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-multi-save-'));
        try {
            assert.deepStrictEqual(designStore.saveDesign(d2, 'invoice', XSLT, 'invoice_1234567890.xslt', { firmaNo: '101' }), ['invoice_F0101.xslt']);
            assert.deepStrictEqual(designStore.saveDesign(d2, 'earchive', XSLT, 'x.xslt', { firmaNo: '0102' }), ['earchive_F0102.xslt']);
            assert.deepStrictEqual(fs.readdirSync(d2).sort(), ['earchive_F0102.xslt', 'invoice_F0101.xslt']);
            assert.throws(() => designStore.saveDesign(d2, 'invoice', XSLT, 'x.xslt', { firmaNo: '../1' }), /Geçersiz firma/);
            assert.throws(() => designStore.saveDesign(d2, 'invoice', Buffer.from('<a/>'), 'x.xslt', { firmaNo: '1' }), /dizayn/);
            // firmaNo yoksa eski davranis.
            assert.deepStrictEqual(designStore.saveDesign(d2, 'invoice', XSLT, 'x.xslt'), ['invoice.xslt']);
        } finally { fs.rmSync(d2, { recursive: true, force: true }); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---- Iki baglamli tarama ---------------------------------------------------------------------
async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-multi-tick-'));
    const saved = { resolve: db.resolveContext, max: db.maxInvoiceInd, ready: db.readyDocuments, states: db.documentStates,
        find: exporter.findConsoleDir, exp: exporter.exportInvoice, render: renderer.render };
    try {
        const sends = [], logs = [];
        let slowA = true;
        const deadlines = { A: Date.now() - 1000, B: Date.now() + 3600000 };
        db.resolveContext = async (pool, raw) => ({ firmaNo: db.code(raw.firmaNo, 'firma'), donemNo: raw.donemNo || '0001' });
        db.maxInvoiceInd = async () => 100;
        const rows = {
            '0101': [{ IND: 101, BELGENO: 'AAA2026000000101', TARIH: new Date(), TUTAR: 10, CARIIND: 5, DOCUMENT_TYPE: 'efatura' }],
            '0102': [{ IND: 201, BELGENO: 'BBB2026000000201', TARIH: new Date(), TUTAR: 20, CARIIND: 6, DOCUMENT_TYPE: 'efatura' }],
        };
        db.readyDocuments = async (pool, ctx, { afterInd }) => (rows[ctx.firmaNo] || []).filter(r => r.IND > afterInd);
        db.documentStates = async (pool, ctx, inds) => (rows[ctx.firmaNo] || []).filter(r => inds.includes(r.IND));
        exporter.findConsoleDir = () => 'C:\\eArsiv';
        exporter.exportInvoice = async () => ({ xml: '<Invoice/>', xmlPath: path.join(dir, 'x.xml'), mode: 'task' });
        const renders = [];
        renderer.render = async (o) => {
            renderer.selectDesign(o);                        // gercek dizayn secimi (yoksa hata)
            renders.push({ firmaNo: o.firmaNo, allowPlain: o.allowPlain });
            return { pdf: Buffer.from('%PDF'), design: `F${o.firmaNo}` };
        };
        const ownerHost = (id) => ({
            waSend: async (phone, text, media) => { sends.push({ owner: id, phone }); return { success: true, id: 'm-' + id }; },
            waStatus: () => ({ ready: true }),
            gate: () => ({ ok: true }),
            log: (e) => logs.push({ owner: id, ...e }),
            slow: {
                active: () => id === 'A' && slowA,
                take: () => ({ ok: false, reason: 'bekle', release() {} }),
                deadline: () => deadlines[id],
            },
        });
        const contexts = [{ ownerId: 'A', firmaNo: '0101', donemNo: '0001' }, { ownerId: 'B', firmaNo: '0102', donemNo: '0001' }];
        const mainHost = {
            manifest: { settings: { updateSettleMinutes: 15 } }, dataDir: dir, integrationDir: dir,
            getPool: () => ({ connected: true }),
            getEnabled: () => ({ enabled: true, enabledAt: '2026-01-01T00:00:00.000Z' }),
            getContexts: () => contexts,
            forOwner: (id) => ownerHost(id),
            resolveCariContacts: async (firmaNo, inds) => new Map(inds.map(i => [i, { name: 'C' + i, phone: '90555000000' + i, valid: true }])),
            waSend: async () => { throw new Error('ana host kullanilmamali'); },
            waStatus: () => ({ ready: false }),
            gate: () => ({ ok: true }),
        };
        const ef = new Integration(mainHost);
        const dz = ef.designsDir;
        const w = n => fs.writeFileSync(path.join(dz, n), '<x/>');
        w('invoice.xslt');               // duz dosya: cok firmada KULLANILMAMALI
        w('invoice_F0101.xslt');         // yalniz A'nin dizayni var

        slowA = false;
        let r = await ef.tick();
        assert.ok(r.multi && r.contexts.length === 2, 'iki baglam');
        assert.ok(r.contexts.every(c => c.initialized), 'ilk tur baslangici alir');
        assert.deepStrictEqual(Object.keys(ef.state.data.contexts).sort(), ['F0101D0001', 'F0102D0001']);

        // Ikinci tur: A gonderir, B dizayn yok hatasi alir; biri digerini durdurmaz.
        r = await ef.tick();
        assert.deepStrictEqual(sends.map(s => s.owner), ['A'], 'A kendi host\'uyla gitti');
        assert.equal(sends[0].phone, '905550000005');
        assert.equal(ef.state.doc('F0101D0001:101').status, 'sent');
        const bDoc = ef.state.doc('F0102D0001:201');
        assert.equal(bDoc.status, 'error');
        assert.ok(/dizayn yok/.test(bDoc.lastError || ''), JSON.stringify(bDoc));
        assert.equal(ef.state.doc('F0101D0001:201'), undefined, 'durumlar ayrik');
        assert.ok(logs.some(l => l.evrak === 'AAA2026000000101' && l.owner === 'A'), 'A\'nin kaydi A\'nin listesine');
        assert.ok(logs.some(l => l.owner === 'B' && l.status === 'failed'), 'B\'nin hatasi B\'nin listesine');
        assert.ok(!logs.some(l => l.evrak === 'AAA2026000000101' && l.owner !== 'A'));
        assert.ok(r.contexts.find(c => c.context === 'F0102D0001').results[0].error);

        // B'ye kendi dizayni secilince bir sonraki turda B kendi host'uyla gider (duz dosya hic kullanilmadi).
        w('invoice_F0102.xslt');
        await ef.tick();
        assert.deepStrictEqual(sends.map(s => s.owner), ['A', 'B']);
        assert.equal(ef.state.doc('F0102D0001:201').status, 'sent');
        assert.ok(renders.every(x => x.allowPlain === false), 'cok firmada duz dosya kapali');

        // status(): baglam basina alanlar.
        const st = ef.status();
        assert.equal(st.contexts.length, 2);
        const [a, b] = st.contexts;
        assert.deepStrictEqual([a.ownerId, a.firmaNo, a.contextKey], ['A', '0101', 'F0101D0001']);
        assert.deepStrictEqual(a.designReady, { invoice: true, earchive: false });
        assert.deepStrictEqual(b.designReady, { invoice: true, earchive: false });
        assert.ok(a.lastResult && b.lastResult);
        assert.equal(typeof st.queued, 'number');          // eski alanlar korunur
        assert.ok('designReady' in st && 'lastResult' in st);

        // Sira: sureler baglamin kendi sahibinin hakkindan gelir (A suresi doldu, B dolmadi).
        const q = (key, ctxKey, ind) => ef.state.setDoc(key, { status: 'queued', queuedAt: new Date().toISOString(), contextKey: ctxKey, ind });
        q('F0101D0001:111', 'F0101D0001', 111); q('F0102D0001:211', 'F0102D0001', 211);
        assert.equal(ef.queuedCount(), 2);
        assert.equal(ef.queuedCount('F0102D0001'), 1);
        assert.equal(ef.queuedCountForOwner('A'), 1);
        assert.equal(ef.expireQueued(), 1, 'yalniz A\'nin belgesi gun sonunda silinir');
        assert.equal(ef.state.doc('F0101D0001:111').status, 'skipped');
        assert.equal(ef.state.doc('F0102D0001:211').status, 'queued');
        assert.ok(logs.some(l => l.owner === 'A' && l.status === 'cleared'));
        // clearPending: kayit B'nin listesine yazilir.
        assert.equal(ef.clearPending(), 1);
        assert.ok(logs.some(l => l.owner === 'B' && l.status === 'cleared'));

        // Tek baglam: ayni nesne eski gibi duz dosyayi kullanabilir.
        contexts.length = 1;
        assert.equal(ef.contextCount(), 1);
        assert.equal(ef.designStatus('0102').invoice, true);
        contexts.push({ ownerId: 'B', firmaNo: '0102', donemNo: '0001' });
        fs.unlinkSync(path.join(dz, 'invoice_F0102.xslt'));
        assert.equal(ef.designStatus('0102').invoice, false, 'cokta duz dosya sayilmaz');
        // Klasordeki bir VKN'li dosya, firmaya secilmis dizayn yokken o firmayi "hazir" gostermez.
        fs.writeFileSync(path.join(dz, 'invoice_1234567890.xslt'), XSLT);
        assert.equal(ef.designStatus('0102').invoice, false, "VKN'li dosya firmaya ozel sayilmaz");
        assert.equal(ef.designStatus('0102', { multi: false }).invoice, true, 'tek firmada VKN dosyasi yeterli');
    } finally {
        Object.assign(db, { resolveContext: saved.resolve, maxInvoiceInd: saved.max, readyDocuments: saved.ready, documentStates: saved.states });
        exporter.findConsoleDir = saved.find; exporter.exportInvoice = saved.exp; renderer.render = saved.render;
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('efatura cok firma: OK');
}

main().catch(e => { console.error(e.stack || e.message); process.exit(1); });

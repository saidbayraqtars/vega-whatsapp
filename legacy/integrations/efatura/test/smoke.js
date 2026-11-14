const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db');
const exporter = require('../console-export');
const renderer = require('../renderer');
const { Integration, fingerprint, FP_VERSION } = require('../index');

const root = path.join(__dirname, '..');
const xml = fs.readFileSync(path.join(__dirname, 'fixture-invoice.xml'), 'utf8');
assert.equal(db.code('101', 'firma'), '0101');
assert.equal(db.code('D3', 'donem'), '0003');
assert.throws(() => db.code('01x1', 'firma'));
assert.equal(exporter.invoiceId(xml), 'TEST2026000000001');
// Bazi firmalarda Vega dump'i numarasiz uretir (<cbc:ID />); ETTN ile taninir,
// sonraki AdditionalDocumentReference ID'si fatura numarasi sanilmamali.
{
    const blank = xml.replace('<cbc:ID>TEST2026000000001</cbc:ID>', '<cbc:ID />')
        .replace('<cac:AccountingSupplierParty>', '<cac:AdditionalDocumentReference><cbc:ID>099e8ea70d</cbc:ID></cac:AdditionalDocumentReference><cac:AccountingSupplierParty>');
    const uuid = '00000000-0000-0000-0000-000000000001';
    assert.equal(exporter.invoiceId(blank), '');
    assert.equal(exporter.invoiceUuid(blank), uuid);
    assert.ok(exporter.matchesInvoice(blank, 'EXP2026000000550', uuid.toUpperCase()));
    assert.ok(!exporter.matchesInvoice(blank, 'EXP2026000000550', '11111111-0000-0000-0000-000000000001'));
    assert.ok(exporter.matchesInvoice(blank, 'EXP2026000000550', ''));
    assert.ok(!exporter.matchesInvoice(xml, 'EXP2026000000550', uuid));
    const filled = exporter.fillInvoiceId(blank, 'EXP2026000000550');
    assert.equal(exporter.invoiceId(filled), 'EXP2026000000550');
    assert.equal(filled.replace('<cbc:ID>EXP2026000000550</cbc:ID>', '<cbc:ID />'), blank);
    assert.equal(exporter.fillInvoiceId(xml, 'X'), xml);
}
assert.equal(renderer.xmlValue(xml, 'ProfileID'), 'TEMELFATURA');
assert.equal(renderer.supplierVkn(xml), '1234567890');
// Dizayn: once <tur>_<VKN>.xslt, sonra <tur>.xslt; hic yoksa hata (gonderilmez).
const designDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-design-'));
try {
    assert.equal(renderer.hasAnyDesign(designDir, 'efatura'), false);
    assert.throws(() => renderer.selectDesign({ designsDir: designDir, documentType: 'efatura', xml }), /dizayn bulunamadi/);
    fs.writeFileSync(path.join(designDir, 'invoice.xslt'), '<x/>');
    fs.writeFileSync(path.join(designDir, 'invoice_1234567890.xslt'), '<x/>');
    fs.writeFileSync(path.join(designDir, 'earchive.xslt'), '<x/>');
    const invoice = renderer.selectDesign({ designsDir: designDir, documentType: 'efatura', xml });
    const archive = renderer.selectDesign({ designsDir: designDir, documentType: 'earsiv', xml });
    assert.equal(path.basename(invoice.selected), 'invoice_1234567890.xslt');
    assert.equal(path.basename(archive.selected), 'earchive.xslt');
    fs.unlinkSync(path.join(designDir, 'earchive.xslt'));
    fs.writeFileSync(path.join(designDir, 'earchive_9999999999.xslt'), '<x/>');   // baska firmanin
    assert.equal(renderer.hasAnyDesign(designDir, 'earsiv'), true);
    assert.throws(() => renderer.selectDesign({ designsDir: designDir, documentType: 'earsiv', xml }), /dizayn bulunamadi/);
} finally {
    fs.rmSync(designDir, { recursive: true, force: true });
}

async function main() {
    let sqlText = '';
    let queryCount = 0;
    const pool = {
        request() {
            return {
                input() { return this; },
                async query(text) {
                    queryCount++;
                    if (text.includes('sys.tables')) return { recordset: [
                        { name: 'F0103D0015TBLSATFATBASLIK' },
                        { name: 'F0103D0015TBLSATFATHAREKET' },
                    ] };
                    sqlText = text;
                    return { recordset: [] };
                },
            };
        },
    };
    await db.readyDocuments(pool, { firmaNo: '0103', donemNo: '0015' }, { afterInd: 10, limit: 5 });
    assert(queryCount >= 2);
    assert(sqlText.includes('b.BELGETIPI=21'));
    assert(sqlText.includes("LEN(LTRIM(RTRIM(ISNULL(b.BELGENO,''))))=16"));
    assert(!sqlText.includes('TBLEARCHIVEHISTORY'));

    const baseRow = {
        IND: 99, BELGENO: 'ODM2026000000001', TARIH: new Date('2026-09-07T00:00:00Z'),
        TUTAR: 100, PARABIRIMI: 'TL', CARIIND: 5, EFATURA: false,
        EFATURAUUID: 'uuid', BELGETIPI: 21, IPTAL: false, IADE: false,
        LADATE: new Date('2026-09-07T10:00:00Z'), LINE_COUNT: 1, LINE_CHECKSUM: 123,
        DOCUMENT_TYPE: 'earsiv',
    };
    assert.notEqual(fingerprint(baseRow), fingerprint({ ...baseRow, LINE_CHECKSUM: 124 }));
    assert.notEqual(fingerprint(baseRow), fingerprint({ ...baseRow, TUTAR: 101 }));
    // Vega'da acip kaydetmek (LADATE) ya da GIB durumu degisikligi yeniden gonderim sebebi degil.
    assert.equal(fingerprint(baseRow), fingerprint({ ...baseRow, LADATE: new Date('2026-09-08T10:00:00Z') }));
    assert.equal(fingerprint(baseRow), fingerprint({ ...baseRow, EFATURA: true, EFATURAUUID: 'baska' }));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-test-'));
    const calls = { send: 0, del: 0 };
    try {
        const integration = new Integration({
            manifest: { settings: {} }, dataDir: tempDir, integrationDir: root,
            gate: () => ({ ok: true }),
            waDelete: async () => { calls.del++; return { success: true }; },
            waSend: async () => { calls.send++; return { success: true, id: 'cancel-msg' }; },
        });
        const ctx = { firmaNo: '0103', donemNo: '0015' };
        const key = integration.documentKey(ctx, baseRow);
        integration.state.setDoc(key, {
            status: 'sent', contextKey: 'F0103D0015', ind: 99,
            belgeNo: baseRow.BELGENO, phone: '905551112233', waMessageId: 'pdf-msg',
            sentAt: new Date().toISOString(), fingerprint: fingerprint(baseRow),
            invoiceDate: baseRow.TARIH, amount: baseRow.TUTAR, currency: 'TL', type: 'earsiv',
        });
        const doc = integration.state.docsForContext('F0103D0015')[0];
        const cancelled = await integration.cancelOne(ctx, doc, { ...baseRow, IPTAL: true }, 'iptal');
        assert(cancelled.cancelled);
        assert.equal(calls.del, 0, 'iptalde eski PDF herkesten silinmemeli');
        assert.equal(calls.send, 1);
        assert.equal(integration.state.doc(key).status, 'cancelled');
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }

    // Degisiklik: eski parmak izi sessizce yenilenir, degisiklik sabitlenene kadar
    // beklenir, fatura basina tek guncelleme gider.
    const changeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-change-'));
    const origStates = db.documentStates;
    try {
        const ctx = { firmaNo: '0103', donemNo: '0015' };
        const integration = new Integration({
            manifest: { settings: { updateSettleMinutes: 15, maxUpdates: 1 } }, dataDir: changeDir, integrationDir: root,
            gate: () => ({ ok: true }),
            waDelete: async () => { throw new Error('geri cekme cagrilmamali'); },
            waSend: async () => ({ success: true, id: 'x' }),
        });
        const key = integration.documentKey(ctx, baseRow);
        integration.state.setDoc(key, {
            status: 'sent', contextKey: 'F0103D0015', ind: 99, belgeNo: baseRow.BELGENO,
            phone: '905551112233', waMessageId: 'pdf-msg', sentAt: new Date().toISOString(),
            fingerprint: 'v1-eski-parmak-izi',
        });
        let row = { ...baseRow };
        db.documentStates = async () => [row];
        const updates = [];
        integration.processOne = async (_ctx, r, mode) => {
            updates.push(mode);
            integration.state.setDoc(key, { fingerprint: fingerprint(r), updates: 1, pendingFingerprint: null, pendingSince: null });
            return { sent: true, updated: true };
        };

        // v1 kaydi: gonderim yok, yeni parmak izine gecer.
        assert.deepEqual(await integration.reconcileSent({}, ctx), []);
        assert.equal(integration.state.doc(key).fpVersion, FP_VERSION);
        assert.equal(integration.state.doc(key).fingerprint, fingerprint(baseRow));

        // Yalniz LADATE degisti: hicbir sey olmaz.
        row = { ...baseRow, LADATE: new Date('2026-09-09T10:00:00Z') };
        await integration.reconcileSent({}, ctx);
        assert.equal(integration.state.doc(key).pendingFingerprint, null);

        // Tutar degisti: once bekler, 15 dk dolmadan gondermez.
        row = { ...baseRow, TUTAR: 150 };
        await integration.reconcileSent({}, ctx);
        assert.deepEqual(updates, []);
        assert.equal(integration.state.doc(key).pendingFingerprint, fingerprint(row));
        await integration.reconcileSent({}, ctx);
        assert.deepEqual(updates, []);

        // Bekleme sirasinda yine degisti: sayac bastan baslar.
        row = { ...baseRow, TUTAR: 175 };
        await integration.reconcileSent({}, ctx);
        assert.equal(integration.state.doc(key).pendingFingerprint, fingerprint(row));
        assert.deepEqual(updates, []);

        // Sabit kaldi ve sure doldu: tek guncelleme gider.
        integration.state.setDoc(key, { pendingSince: new Date(Date.now() - 16 * 60000).toISOString() });
        await integration.reconcileSent({}, ctx);
        assert.deepEqual(updates, ['update']);

        // Sinir dolu: sonraki degisiklik sessiz kalir, yeni parmak izi kabul edilir.
        row = { ...baseRow, TUTAR: 200 };
        await integration.reconcileSent({}, ctx);
        integration.state.setDoc(key, { pendingSince: new Date(Date.now() - 60 * 60000).toISOString() });
        await integration.reconcileSent({}, ctx);
        assert.deepEqual(updates, ['update']);
        assert.equal(integration.state.doc(key).fingerprint, fingerprint(row));

        // v1.10.8'de guncellenmis belge (revision 2, updates alani yok): sinir dolu sayilir.
        integration.state.setDoc(key, { updates: undefined, revision: 2 });
        row = { ...baseRow, TUTAR: 250 };
        await integration.reconcileSent({}, ctx);
        assert.deepEqual(updates, ['update']);
        assert.equal(integration.state.doc(key).fingerprint, fingerprint(row));

        // Yalniz ana numara: "tum telefonlar" ayari PDF'i katlamaz.
        assert.deepEqual(integration.recipients({ phone: '905551112233', phones: ['905551112233', '905551112244'] }), ['905551112233']);
        assert.deepEqual(integration.recipients(null), []);
    } finally {
        db.documentStates = origStates;
        fs.rmSync(changeDir, { recursive: true, force: true });
    }

    // Batch siniri dolunca imlec islenmeyen satirlarin uzerinden atlamamali.
    const cursorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-cursor-'));
    try {
        const ctx = { firmaNo: '0103', donemNo: '0015' };
        const ready = [11, 12, 13, 14, 15].map(ind => ({ ...baseRow, IND: ind, BELGENO: `ODM20260000000${ind}` }));
        const integration = new Integration({
            manifest: { settings: { batchLimit: 2 } }, dataDir: cursorDir, integrationDir: root,
            getPool: () => ({ connected: true }),
            getContext: () => ctx,
            getEnabled: () => enabledSetting,
            waStatus: () => ({ ready: true }),
            gate: () => ({ ok: true }),
            waSend: async () => ({ success: true, id: 'msg' }),
        });
        integration.currentContext = async () => ctx;
        const item = { docType: 'satisFaturasi', evrak: 'ODM2026000000001' };

        // Varsayilan kapali: tarama yok, watcher metin mesajini engellemez.
        let enabledSetting = null;
        assert.equal((await integration.tick()).skipped, 'ayarlardan kapali');
        assert.equal(integration.claimsWatcherDocument(item), false);

        // Eski (kapaliyken/eski surumde) alinmis baslangic, tus acilinca yenilenir.
        integration.state.init('F0103D0015', 3);
        integration.state.data.contexts.F0103D0015.initializedAt = '2026-01-01T00:00:00.000Z';
        enabledSetting = { enabled: true, enabledAt: new Date().toISOString() };
        const origMax = db.maxInvoiceInd;
        db.maxInvoiceInd = async () => 10;
        const reinit = await integration.tick();
        db.maxInvoiceInd = origMax;
        assert.equal(reinit.initialized, true);
        assert.equal(integration.state.context('F0103D0015').scanAfter, 10);
        assert.equal(integration.claimsWatcherDocument(item), true);
        integration.reconcileSent = async () => [];
        const seen = [];
        integration.processOne = async (_ctx, row) => { seen.push(row.IND); return { sent: true, belgeNo: row.BELGENO }; };
        db.readyDocuments = async (_pool, _ctx, { afterInd }) => ready.filter(r => r.IND > afterInd);

        await integration.tick();
        assert.deepEqual(seen, [11, 12]);
        assert.equal(integration.state.context('F0103D0015').scanAfter, 12);
        await integration.tick();
        assert.deepEqual(seen, [11, 12, 13, 14]);
        assert.equal(integration.state.context('F0103D0015').scanAfter, 14);
    } finally {
        fs.rmSync(cursorDir, { recursive: true, force: true });
    }
    // Konsol 0 ile cikip dump uretmezse: baska adla yazilan UBL kabul, kanitsiz/yanlis fatura red,
    // hata kisa kullanici metni + tam teknik dokum tasir.
    {
        const consoleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-console-'));
        try {
            const tmp = path.join(consoleDir, 'temp');
            fs.mkdirSync(tmp);
            fs.mkdirSync(path.join(consoleDir, 'logs'));
            const dirs = exporter.searchDirs(consoleDir);
            assert.ok(dirs.includes(path.resolve(tmp)) && dirs.includes(path.resolve(consoleDir)));
            const want = 'TEST2026000000001', wantUuid = '00000000-0000-0000-0000-000000000001';
            assert.equal(exporter.isInvoiceXml(xml), true);
            assert.equal(exporter.isInvoiceXml('<?xml version="1.0"?><!-- x --><Config><ID>A</ID></Config>'), false);
            assert.equal(exporter.isInvoiceXml('not xml'), false);
            // Siki eslesme: numara tutmali; numarasizsa ETTN dolu ve esit olmali.
            assert.equal(exporter.matchesInvoiceStrict(xml, want, ''), true);
            assert.equal(exporter.matchesInvoiceStrict(xml, 'BASKA', ''), false);
            const blank = xml.replace('<cbc:ID>TEST2026000000001</cbc:ID>', '<cbc:ID />');
            assert.equal(exporter.matchesInvoiceStrict(blank, 'X', ''), false);
            assert.equal(exporter.matchesInvoiceStrict(blank, 'X', wantUuid), true);
            assert.equal(exporter.matchesInvoiceStrict(blank, 'X', '11111111-0000-0000-0000-000000000001'), false);

            // runDirect: konsolun stdout/stderr ciktisi hataya "konsol ciktisi" olarak eklenir.
            // Sahte konsol: node.exe kopyasi; cwd'deki "8752" dosyasi betik olarak calisir.
            {
                const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-fake-console-'));
                try {
                    fs.copyFileSync(process.execPath, path.join(fakeDir, exporter.EXE));
                    fs.writeFileSync(path.join(fakeDir, '8752'), `console.log("Belge ERP'de acik!");`);
                    await assert.rejects(
                        exporter.exportInvoice({ ind: 8752, expectedBelgeNo: want, expectedUuid: '', consoleDir: fakeDir, taskName: 'VegaEfaturaOlmayanGorev', timeoutMs: 30000 }),
                        e => e instanceof exporter.ExportError && e.kind === 'no-xml'
                            && e.message.includes("konsol ciktisi: Belge ERP'de acik!"), 'konsol ciktisi hata mesajinda olmali');
                } finally { try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch { /* gecici klasor */ } }
            }

            const logDate = new Date(), pad = n => String(n).padStart(2, '0');
            const stamp = `${logDate.getFullYear()}-${pad(logDate.getMonth() + 1)}-${pad(logDate.getDate())} ${pad(logDate.getHours())}:${pad(logDate.getMinutes())}:${pad(logDate.getSeconds())}`;
            fs.writeFileSync(path.join(consoleDir, 'logs', stamp.slice(0, 10) + '.log'),
                `2000-01-01 00:00:00 INFO eski satir\n${stamp} INFO step 1 basladi\n${stamp} WARN ILAC_TIBBICIHAZ atlandi\n`);
            const tail = exporter.vegaLogTail(consoleDir, Date.now() - 60000, 6);
            assert.ok(tail.includes('ILAC_TIBBICIHAZ atlandi') && !tail.includes('eski satir'), tail);

            // 1) Bos klasor, konsol 0 ile cikmis: bekleme kisalir, no-xml + tani.
            const before = exporter.listXmlFiles(dirs);
            const exited = { exitedAt: Date.now() - 1000, exitCode: 0 };
            await assert.rejects(
                exporter.waitForXml(dirs, before, Date.now() - 500, 5000, want, wantUuid, { ind: 8752, consoleDir, proc: exited, graceMs: 0 }),
                e => e instanceof exporter.ExportError && e.kind === 'no-xml' && e.exportFailure
                    && e.userMessage.includes('tıbbi cihaz') && !e.userMessage.includes('8752')
                    && e.message.includes('IND 8752') && e.message.includes('konsol cikis kodu 0')
                    && e.message.includes('ILAC_TIBBICIHAZ atlandi'));

            // 2) Baska adla yazilmis, ID'si eslesen UBL kabul edilir.
            const startedAt = Date.now() - 1000;
            fs.writeFileSync(path.join(tmp, 'fatura-8752.xml'), xml);
            const hit = await exporter.waitForXml(dirs, before, startedAt, 5000, want, wantUuid, { proc: {}, graceMs: 0 });
            assert.equal(path.basename(hit.file), 'fatura-8752.xml');
            assert.equal(exporter.invoiceId(hit.xml), want);

            // 3) Baska faturanin UBL'si (ya da Invoice olmayan xml) asla kabul edilmez.
            fs.unlinkSync(path.join(tmp, 'fatura-8752.xml'));
            const before3 = exporter.listXmlFiles(dirs);
            fs.writeFileSync(path.join(tmp, 'baska.xml'), xml);
            await assert.rejects(
                exporter.waitForXml(dirs, before3, Date.now() - 500, 5000, 'EXP2026000000999', '', { proc: { exitedAt: Date.now() - 1000, exitCode: 0 }, graceMs: 0 }),
                e => e.kind === 'mismatch' && e.userMessage.includes('başka bir faturanın') && e.message.includes('baska.xml'));
            // Kok Invoice olmayan xml, ID'si tutsa bile kabul edilmez.
            fs.unlinkSync(path.join(tmp, 'baska.xml'));
            const before3b = exporter.listXmlFiles(dirs);
            fs.writeFileSync(path.join(tmp, 'ayar.xml'), '<Config><ID>' + want + '</ID></Config>');
            await assert.rejects(
                exporter.waitForXml(dirs, before3b, Date.now() - 500, 5000, want, '', { proc: { exitedAt: Date.now() - 1000, exitCode: 0 }, graceMs: 0 }),
                e => e.kind === 'no-xml' && e.message.includes('ayar.xml(kok=Config'));
        } finally {
            fs.rmSync(consoleDir, { recursive: true, force: true });
        }
    }

    // Konsol hatasi: kullaniciya kisa metin, loga tam dokum; artan aralikla sinirli deneme, sonra vazgec.
    {
        const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-efatura-retry-'));
        try {
            const ctx = { firmaNo: '0103', donemNo: '0015' };
            const ui = [];
            const integration = new Integration({
                manifest: { settings: {} }, dataDir: retryDir, integrationDir: root,
                log: entry => ui.push(entry),
                gate: () => ({ ok: true }),
            });
            const row = { ...baseRow, IND: 8752, BELGENO: 'NRT2026000000421' };
            const itemKey = integration.documentKey(ctx, row);
            const fail = () => new exporter.ExportError('no-xml', 'Vega UBL uretilmedi (IND 8752, ETTN X, konsol cikis kodu 0). yeni xml dosyasi olusmadi');
            integration.recordFailure(itemKey, row, fail());
            let doc = integration.state.doc(itemKey);
            assert.equal(doc.status, 'error');
            assert.equal(doc.attempts, 1);
            assert.ok(Date.parse(doc.nextRetryAt) > Date.now() + 100000, 'ilk bekleme ~2 dk');
            assert.equal(ui.length, 1);
            assert.ok(ui[0].error.startsWith('Vega bu faturanın e-belgesini üretmedi'));
            assert.ok(!/IND|ETTN|konsol/.test(ui[0].error), 'ekranda teknik dokum olmamali');
            assert.ok(fs.readFileSync(integration.logFile, 'utf8').includes('konsol cikis kodu 0'), 'log tam dokumu icermeli');
            // Bekleme sirasinda yeniden deneme konsolu calistirmaz.
            assert.deepEqual(await integration.processOne(ctx, row), { skipped: 'bekleme', belgeNo: row.BELGENO });
            // Sure dolunca (gecmise cek) tekrar denenir; artan aralik.
            integration.state.setDoc(itemKey, { nextRetryAt: new Date(Date.now() - 1000).toISOString() });
            integration.recordFailure(itemKey, row, fail());
            integration.recordFailure(itemKey, row, fail());
            doc = integration.state.doc(itemKey);
            assert.equal(doc.status, 'error');
            assert.ok(Date.parse(doc.nextRetryAt) > Date.now() + 25 * 60000, '3. hatadan sonra ~30 dk');
            assert.equal(ui.length, 1, 'ayni kullanici metni tekrar yazilmaz');
            // 4. hata: vazgecilir, kullaniciya bir kez bildirilir, bir daha denenmez.
            integration.recordFailure(itemKey, row, fail());
            doc = integration.state.doc(itemKey);
            assert.equal(doc.status, 'gaveup');
            assert.equal(doc.nextRetryAt, null);
            assert.equal(ui.length, 2);
            assert.ok(ui[1].error.includes('otomatik deneme durduruldu'));
            assert.deepEqual(await integration.processOne(ctx, row), { skipped: 'gaveup', belgeNo: row.BELGENO });
            // Yoğun trafik sirasi vazgecilen faturayi yeniden siraya almaz.
            const origReady = db.readyDocuments;
            db.readyDocuments = async () => [row];
            integration.state.init('F0103D0015', 0);
            assert.equal(await integration.enqueueNew({}, ctx, 'F0103D0015', integration.state.context('F0103D0015')), 0);
            db.readyDocuments = origReady;
            // Elle "yeniden dene": gaveup -> error, sayac sifir.
            assert.equal(integration.retryGivenUp(), 1);
            assert.equal(integration.state.doc(itemKey).status, 'error');
            assert.equal(integration.state.doc(itemKey).attempts, 0);
            // Konsol hatasi olmayan hata (dizayn yok vb.) sinirlanmaz.
            const k2 = integration.documentKey(ctx, { IND: 5 });
            for (let i = 0; i < 6; i++) integration.recordFailure(k2, { BELGENO: 'X' }, new Error('dizayn yok'));
            assert.equal(integration.state.doc(k2).status, 'error');
            assert.equal(integration.state.doc(k2).nextRetryAt, undefined);
        } finally {
            fs.rmSync(retryDir, { recursive: true, force: true });
        }
    }
    console.log('efatura smoke: OK');
}

main().catch(e => { console.error(e.stack || e.message); process.exit(1); });

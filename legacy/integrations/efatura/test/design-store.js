// Dizayn seç: içerik doğrulama + doğru adla atomik kayıt + status() alanları.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const store = require('../design-store');
const renderer = require('../renderer');

const good = fs.readFileSync(path.join(__dirname, '..', 'designs', 'default', 'invoice.xslt'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-design-'));

// Gecerli: gercek dizayn, onekli/oneksiz kok, BOM, XML aciklamasi.
store.validateXslt(good);
store.validateXslt(Buffer.from('﻿<?xml version="1.0"?><!-- x --><x:stylesheet xmlns:x="http://www.w3.org/1999/XSL/Transform" version="1.0"/>', 'utf8'));
store.validateXslt(Buffer.from('<?xml version="1.0"?><xsl:transform version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"></xsl:transform>'));

// Gecersiz: bos, HTML, baska XML, yanlis ad alani, buyuk dosya.
assert.throws(() => store.validateXslt(Buffer.alloc(0)), /boş/);
assert.throws(() => store.validateXslt(Buffer.from('<html><body>xsl:stylesheet</body></html>')), /dizayn/);
assert.throws(() => store.validateXslt(Buffer.from('<?xml version="1.0"?><Invoice/>')), /dizayn/);
assert.throws(() => store.validateXslt(Buffer.from('<xsl:stylesheet xmlns:xsl="urn:baska"/>')), /dizayn/);
assert.throws(() => store.validateXslt(Buffer.alloc(store.MAX_BYTES + 1, 32)), /büyük/);
assert.throws(() => store.validateXslt('metin'), /boş/);

// Kayit: ad yalniz turden gelir; gecersiz tur / yol kacisi reddedilir.
assert.strictEqual(renderer.hasAnyDesign(dir, 'efatura'), false);
assert.deepStrictEqual(store.saveDesign(dir, 'invoice', good), ['invoice.xslt']);
assert.deepStrictEqual(store.saveDesign(dir, 'earchive', good), ['earchive.xslt']);
assert.throws(() => store.saveDesign(dir, '../x', good), /Geçersiz/);
assert.throws(() => store.saveDesign(dir, 'invoice.xslt', good), /Geçersiz/);
assert.throws(() => store.saveDesign(dir, 'invoice', Buffer.from('<a/>')), /dizayn/);
assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['earchive.xslt', 'invoice.xslt']);
assert.ok(fs.readFileSync(path.join(dir, 'invoice.xslt')).equals(good));
assert.strictEqual(renderer.hasAnyDesign(dir, 'efatura'), true);
assert.strictEqual(renderer.hasAnyDesign(dir, 'earsiv'), true);

// Ustune yazma (Degistir) calisir.
store.saveDesign(dir, 'invoice', Buffer.from('<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>'));
assert.ok(fs.readFileSync(path.join(dir, 'invoice.xslt'), 'utf8').includes('version="1.0"'));

// Cok firma: VKN'li dosya adi korunur; duz dosya varsa EZILMEZ, yoksa yedek olarak yazilir.
const other = Buffer.from('<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><!-- firma2 --></xsl:stylesheet>');
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-design2-'));
assert.deepStrictEqual(store.saveDesign(dir2, 'invoice', good, 'invoice_1234567890.xslt'), ['invoice_1234567890.xslt', 'invoice.xslt']);
assert.deepStrictEqual(store.saveDesign(dir2, 'invoice', other, 'Invoice_9876543210.XSL'), ['invoice_9876543210.xslt']);
assert.ok(fs.readFileSync(path.join(dir2, 'invoice.xslt')).equals(good), 'duz dosya ezilmemeli');
assert.ok(fs.readFileSync(path.join(dir2, 'invoice_9876543210.xslt')).equals(other));
// Tur satirdan gelir, dosya adindaki tur degil.
assert.deepStrictEqual(store.saveDesign(dir2, 'earchive', good, 'invoice_12345678901.xslt'), ['earchive_12345678901.xslt', 'earchive.xslt']);
// Desen disi adlar: yalniz duz ad.
const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'efatura-design3-'));
for (const bad of ['../invoice_1234567890.xslt', 'invoice_123.xslt', 'invoice_1234567890.xslt.exe', 'x_1234567890.xslt', 'a/invoice_1234567890.xslt', '']) {
    fs.readdirSync(dir3).forEach(f => fs.unlinkSync(path.join(dir3, f)));
    assert.deepStrictEqual(store.saveDesign(dir3, 'invoice', good, bad), ['invoice.xslt'], bad);
    assert.deepStrictEqual(fs.readdirSync(dir3), ['invoice.xslt'], bad);
}
fs.rmSync(dir2, { recursive: true, force: true });
fs.rmSync(dir3, { recursive: true, force: true });

fs.rmSync(dir, { recursive: true, force: true });
console.log('efatura design-store: OK');

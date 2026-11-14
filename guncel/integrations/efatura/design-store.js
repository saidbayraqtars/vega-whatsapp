// Dizayn (XSLT) dosyasini kullanicinin sectigi dosyadan dizaynlar klasorune alir.
// Hedef dosya adini istemci BELIRLEMEZ: yalniz tur (invoice | earchive) gelir.
const fs = require('fs');
const path = require('path');
const { firmaTag } = require('./renderer');

const MAX_BYTES = 3 * 1024 * 1024;
const KINDS = { invoice: 'invoice.xslt', earchive: 'earchive.xslt' };

// Gercek bir XSLT mi: XML basligi + kok eleman xsl:stylesheet / xsl:transform (onek serbest).
function validateXslt(buf) {
    if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('Dosya boş.');
    if (buf.length > MAX_BYTES) throw new Error('Dosya çok büyük (en fazla 3 MB).');
    // UTF-16 BOM'lu dosyalar da gelebilir; metne cevirip bak.
    let text;
    if (buf[0] === 0xFF && buf[1] === 0xFE) text = buf.toString('utf16le');
    else text = buf.toString('utf8');
    text = text.replace(/^﻿/, '');
    const noProlog = text.replace(/^\s*<\?xml[^>]*\?>/i, '').replace(/<!--[\s\S]*?-->/g, '');
    const root = /<\s*([A-Za-z_][\w.-]*):(stylesheet|transform)\b[^>]*>/i.exec(noProlog);
    if (!root || !/^\s*(<!DOCTYPE[^>]*>\s*)?<\s*[A-Za-z_][\w.-]*:(stylesheet|transform)\b/i.test(noProlog)) {
        throw new Error('Bu dosya bir fatura dizaynı gibi görünmüyor.');
    }
    if (!/http:\/\/www\.w3\.org\/1999\/XSL\/Transform/.test(root[0])) {
        throw new Error('Bu dosya bir fatura dizaynı gibi görünmüyor.');
    }
}

// Yalniz katı desene uyan dosya adindan VKN/TCKN alinir; baska hicbir parca kullanilmaz.
function vknFromName(originalName) {
    const m = /^(?:invoice|earchive)_(\d{10,11})\.xslt?$/i.exec(String(originalName || ''));
    return m ? m[1] : '';
}

function writeAtomic(designsDir, name, buf) {
    const target = path.join(designsDir, name);
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, buf);
    try { fs.renameSync(tmp, target); }
    catch (e) {
        // Kilitli dosya: dogrudan yaz, gecici dosyayi temizle.
        try { fs.writeFileSync(target, buf); }
        finally { try { fs.unlinkSync(tmp); } catch { /* yok say */ } }
    }
}

// Hedef ad sunucuda uretilir; tur satirdan gelir. Dosya adi VKN'li ise <tur>_<vkn>.xslt yazilir
// (cok firma) ve duz <tur>.xslt henuz yoksa yedek olarak o da yazilir. Donus: yazilan adlar.
// opts.firmaNo verilirse (Firmalar ekrani) hedef <tur>_F<firma>.xslt olur; duz yedek ve VKN'li
// ad YAZILMAZ: bir firmanin dizayni baska firmanin yedegi olmasin.
function saveDesign(designsDir, kind, buf, originalName, opts = {}) {
    const plain = KINDS[kind];
    if (!plain) throw new Error('Geçersiz dizayn türü.');
    validateXslt(buf);
    if (opts && opts.firmaNo != null && opts.firmaNo !== '') {
        const tag = firmaTag(opts.firmaNo);
        if (!tag) throw new Error('Geçersiz firma.');
        fs.mkdirSync(designsDir, { recursive: true });
        const own = `${kind}_${tag}.xslt`;
        writeAtomic(designsDir, own, buf);
        return [own];
    }
    fs.mkdirSync(designsDir, { recursive: true });
    const vkn = vknFromName(originalName);
    const names = [];
    if (vkn) {
        const own = `${kind}_${vkn}.xslt`;
        writeAtomic(designsDir, own, buf);
        names.push(own);
        if (!fs.existsSync(path.join(designsDir, plain))) { writeAtomic(designsDir, plain, buf); names.push(plain); }
    } else {
        writeAtomic(designsDir, plain, buf);
        names.push(plain);
    }
    return names;
}

module.exports = { validateXslt, saveDesign, vknFromName, MAX_BYTES, KINDS };

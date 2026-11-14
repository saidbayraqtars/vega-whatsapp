const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function xmlValue(xml, tag) {
    const re = new RegExp(`<(?:cbc:)?${tag}(?:\\s[^>]*)?>([^<]+)<\\/(?:cbc:)?${tag}>`, 'i');
    const m = String(xml || '').match(re);
    return m ? m[1].trim() : '';
}

function supplierVkn(xml) {
    const part = String(xml || '').match(/<(?:cac:)?AccountingSupplierParty\b[\s\S]*?<\/(?:cac:)?AccountingSupplierParty>/i);
    if (!part) return '';
    const ids = [
        ...part[0].matchAll(/<(?:cbc:)?ID\b[^>]*schemeID=["'](?:VKN|TCKN)["'][^>]*>([^<]+)<\/(?:cbc:)?ID>/ig),
        ...part[0].matchAll(/<(?:cbc:)?CompanyID(?:\s[^>]*)?>([^<]+)<\/(?:cbc:)?CompanyID>/ig),
    ];
    const value = ids.map(m => m[1].trim()).find(x => /^\d{10,11}$/.test(x));
    return value || '';
}

const designBase = documentType => (documentType === 'earsiv' ? 'earchive' : 'invoice');

// Firma etiketi: 103 / 0103 / F0103 -> F0103 (db.code ile ayni 4 hane). Gecersizse ''.
function firmaTag(firmaNo) {
    const m = String(firmaNo == null ? '' : firmaNo).trim().match(/^F?(\d{1,6})$/i);
    if (!m) return '';
    return 'F' + String(Number(m[1])).padStart(4, '0');
}

// Vega'nin kendi duzeni: e-Fatura invoice.xslt, e-Arsiv earchive.xslt. Siralama:
// <tur>_F<firma>.xslt (Firmalar ekranindan secilen) -> <tur>_<VKN>.xslt -> duz <tur>.xslt.
// Birden fazla e-Fatura firmasi varken (allowPlain=false) duz dosya KULLANILMAZ: baska
// firmanin logosuyla PDF gitmesin. Kuruluma gomulu yedek dizayn YOK: bulunamazsa belge gonderilmez.
function designCandidates(designsDir, documentType, xml, configuredVkn, opts = {}) {
    const base = designBase(documentType);
    const vkn = String(configuredVkn || supplierVkn(xml) || '').trim().replace(/[^0-9]/g, '');
    const tag = firmaTag(opts.firmaNo);
    return [
        tag && path.join(designsDir, `${base}_${tag}.xslt`),
        vkn && path.join(designsDir, `${base}_${vkn}.xslt`),
        opts.allowPlain === false ? null : path.join(designsDir, `${base}.xslt`),
    ].filter(Boolean);
}

// Disa aktarma (yonetici gorevi) calistirilmadan once ucuz on kontrol: bu tur icin klasorde
// (firma verildiyse o firmaya kullanilabilir) dizayn yoksa belgeyi hic isleme alma.
// opts verilmezse eski davranis (tek firma).
function hasAnyDesign(designsDir, documentType, opts = {}) {
    const base = designBase(documentType);
    const tag = firmaTag(opts.firmaNo);
    try {
        const files = fs.readdirSync(designsDir).map(f => f.toLowerCase());
        if (opts.allowPlain === false) {
            // Cok firma: duz dosya sayilmaz; firmanin kendi dosyasi ya da VKN'li dosya.
            const vknRe = base === 'earchive' ? /^earchive_\d{10,11}\.xslt$/ : /^invoice_\d{10,11}\.xslt$/;
            return (!!tag && files.includes(`${base}_${tag}.xslt`.toLowerCase())) || files.some(f => vknRe.test(f));
        }
        return files.some(f => f === `${base}.xslt` || (f.startsWith(`${base}_`) && f.endsWith('.xslt')));
    } catch { return false; }
}

function selectDesign(opts) {
    const candidates = designCandidates(opts.designsDir, opts.documentType, opts.xml, opts.invoiceVkn,
        { firmaNo: opts.firmaNo, allowPlain: opts.allowPlain });
    const selected = candidates.find(f => fs.existsSync(f));
    if (!selected) {
        throw new Error(`dizayn bulunamadi, gonderilmedi: ${candidates.map(f => path.basename(f)).join(' / ')} (${opts.designsDir})`);
    }
    return { selected, candidates };
}

function runXslt({ helperPath, xmlPath, xslPath, htmlPath, saxonDir, timeoutMs = 60000 }) {
    return new Promise((resolve, reject) => {
        const child = spawn(helperPath, ['--xml', xmlPath, '--xsl', xslPath, '--out', htmlPath, '--saxon-dir', saxonDir], {
            windowsHide: true,
        });
        let stderr = '', done = false;
        child.stderr.on('data', d => { stderr += d.toString(); });
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            try { child.kill(); } catch { /* sonlanmis olabilir */ }
            reject(new Error('XSLT donusumu zaman asimina ugradi'));
        }, timeoutMs);
        child.once('error', e => {
            if (done) return;
            done = true; clearTimeout(timer);
            reject(new Error(`XSLT yardimcisi baslatilamadi: ${e.message}`));
        });
        child.once('close', code => {
            if (done) return;
            done = true; clearTimeout(timer);
            if (code !== 0 || !fs.existsSync(htmlPath)) return reject(new Error(`XSLT donusumu basarisiz (${code}): ${stderr.slice(-1200)}`));
            resolve(htmlPath);
        });
    });
}

async function htmlToPdf(htmlPath, electron) {
    if (!electron || !electron.BrowserWindow) throw new Error('PDF icin Electron BrowserWindow bulunamadi');
    const win = new electron.BrowserWindow({
        show: false,
        webPreferences: { offscreen: true, javascript: true, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    try {
        await win.loadFile(htmlPath);
        await new Promise(r => setTimeout(r, 700)); // gomulu QR JavaScript ve font yerlesimi
        return await win.webContents.printToPDF({
            marginsType: 0, pageSize: 'A4', printBackground: true, landscape: false,
        });
    } finally {
        try { win.destroy(); } catch { /* zaten kapanmis */ }
    }
}

async function render(opts) {
    const { selected } = selectDesign(opts);
    const helperPath = path.join(opts.integrationDir, 'tools', 'VegaXsltRenderer.exe');
    if (!fs.existsSync(helperPath)) throw new Error(`XSLT yardimcisi bulunamadi: ${helperPath}`);
    await runXslt({ helperPath, xmlPath: opts.xmlPath, xslPath: selected, htmlPath: opts.htmlPath, saxonDir: opts.saxonDir });
    const pdf = await htmlToPdf(opts.htmlPath, opts.electron);
    return { pdf, design: path.relative(opts.designsDir, selected) };
}

module.exports = { render, selectDesign, firmaTag, designCandidates, hasAnyDesign, supplierVkn, xmlValue, runXslt, htmlToPdf };

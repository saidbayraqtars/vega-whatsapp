// Vega'nin resmi console araci UBL'yi ERP'den olusturur. Ilk arguman BELGENO
// degil sayisal TBLSATFATBASLIK.IND'dir; ikinci arguman her iki fatura turunde
// de "einvoice" olur. Sonucun belge numarasi ayrica XML icinde dogrulanir.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');

const EXE = 'vega.earsiv.console.exe';
let serial = Promise.resolve();

function atomicJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
    fs.renameSync(tmp, file);
}

// Konsol calistirildi ama kullanilabilir UBL cikmadiysa firlatilir. message teknik
// ve tamdir (log dosyasina yazilir); userMessage ekranda gorunen kisa, duz Turkce
// metindir. exportFailure=true: ayni faturayi sonsuz denememek icin index.js bu
// hatalari artan aralikla sinirli sayida yeniden dener.
class ExportError extends Error {
    constructor(kind, message, userMessage) {
        super(message);
        this.name = 'ExportError';
        this.exportFailure = true;
        this.kind = kind;
        this.userMessage = userMessage || ExportError.userMessageFor(kind);
    }
    static userMessageFor(kind) {
        if (kind === 'mismatch') {
            return 'Vega bu fatura yerine başka bir faturanın e-belgesini üretti (firma/dönem ayarı uyuşmuyor olabilir). Ayrıntı: efatura-log.txt';
        }
        if (kind === 'timeout') {
            return 'Vega e-belgeyi süresinde üretemedi (görev yönetici yetkisiyle kurulu olmayabilir). Ayrıntı: efatura-log.txt';
        }
        return 'Vega bu faturanın e-belgesini üretmedi (özel fatura türü olabilir: tıbbi cihaz/ilaç). Ayrıntı: efatura-log.txt';
    }
}

// Konsol dump'i normalde <konsol>\temp altina yazar; kurulumlara gore konsol klasorune
// ya da TEMP'e de dusebilir. Broker (export-broker.ps1) ayni klasorlere bakar.
function searchDirs(consoleDir) {
    const out = [], seen = new Set();
    for (const d of [path.join(consoleDir, 'temp'), consoleDir, os.tmpdir()]) {
        if (!d) continue;
        const key = path.resolve(d).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(path.resolve(d));
    }
    return out;
}

// Klasorlerdeki TUM *.xml dosyalari (ad ve imza). Konsol dump'i <ind>_dump.xml'den
// baska adla da yazabilir; hangisinin kabul edilecegine icerik karar verir.
function listXmlFiles(dirs) {
    const out = new Map();
    for (const dir of [].concat(dirs)) {
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const n of names) {
            if (!/\.xml$/i.test(n)) continue;
            const file = path.join(dir, n);
            try {
                const s = fs.statSync(file);
                if (s.isFile()) out.set(file, `${s.size}:${s.mtimeMs}`);
            } catch { /* dosya kayboldu */ }
        }
    }
    return out;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Kok eleman adi (on ek olmadan). Prolog/yorumlar atlanir; XML degilse ''.
function xmlRootName(xml) {
    const s = String(xml || '').replace(/^﻿/, '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
    const m = s.match(/<\s*(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)/);
    return m ? m[1] : '';
}

function isInvoiceXml(xml) { return xmlRootName(xml) === 'Invoice'; }

// <ind>_dump.xml disindaki adlar icin KANITLI eslesme: kok UBL Invoice ve
// (ID = beklenen BELGENO) ya da (ID bos ve ETTN = beklenen ETTN). Belirsizse kabul
// edilmez: yanlis faturayi musteriye gondermektense hata vermek daha dogru.
function matchesInvoiceStrict(xml, expectedBelgeNo, expectedUuid) {
    if (!isInvoiceXml(xml)) return false;
    const id = invoiceId(xml);
    if (id) return id === expectedBelgeNo;
    const want = String(expectedUuid || '').trim().toLowerCase();
    return !!want && invoiceUuid(xml).toLowerCase() === want;
}

// Tani: konsol basladiktan sonra Vega NLog dosyasina (logs\yyyy-MM-dd.log) yazilan
// son satirlar. Istisna olmasa da "dump yazmadan 0 ile cikis" sebebi cogunlukla orada.
function vegaLogTail(consoleDir, sinceMs, count = 6) {
    try {
        const d = new Date();
        const pad = n => String(n).padStart(2, '0');
        const file = path.join(consoleDir, 'logs', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
        if (!fs.existsSync(file)) return `Vega log dosyasi yok: ${file}`;
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-300);
        const out = [];
        let on = false;
        for (const line of lines) {
            const m = line.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
            if (m) on = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() >= sinceMs - 5000;
            if (on) out.push(line.replace(/\s+/g, ' ').trim());
        }
        if (!out.length) return 'Vega logunda bu calistirmaya ait satir yok';
        return out.slice(-count).map(l => (l.length > 220 ? l.slice(0, 220) + '...' : l)).join(' || ');
    } catch { return ''; }
}

// proc: { exitedAt, exitCode } — konsol kapandiktan 20 sn sonra beklemeyi birak
// (dosyayi baska surec yaziyor olabilir; ama 0 ile cikip hic dosya yoksa 2 dk bekleme).
async function waitForXml(dirs, before, startedAt, timeoutMs, expectedBelgeNo, expectedUuid, info = {}) {
    const deadline = Date.now() + timeoutMs;
    const proc = info.proc || {};
    const seen = [];
    let sawInvoice = false;
    const tried = new Map(before);
    for (;;) {
        for (const [file, sig] of listXmlFiles(dirs)) {
            if (tried.get(file) === sig) continue;
            let st;
            try { st = fs.statSync(file); } catch { continue; }
            if (!st.size || st.mtimeMs < startedAt - 2000) continue;
            let xml;
            try { xml = fs.readFileSync(file, 'utf8'); } catch { continue; }
            tried.set(file, sig);
            const root = xmlRootName(xml);
            if (root === 'Invoice') sawInvoice = true;
            if (seen.length < 12) seen.push(`${file}(kok=${root || '?'}, ID=${invoiceId(xml) || 'bos'}, ETTN=${invoiceUuid(xml) || ''})`);
            const ok = /_dump\.xml$/i.test(file)
                ? (!expectedBelgeNo || matchesInvoice(xml, expectedBelgeNo, expectedUuid))
                : matchesInvoiceStrict(xml, expectedBelgeNo, expectedUuid);
            if (ok) return { file, xml };
        }
        const now = Date.now();
        if (now >= deadline) break;
        if (proc.exitedAt && now > proc.exitedAt + (info.graceMs == null ? 20000 : info.graceMs)) break;
        await sleep(300);
    }
    const exited = !!proc.exitedAt;
    const parts = [];
    parts.push(seen.length ? `uretilen dosyalar: ${seen.join(', ')}` : `yeni xml dosyasi olusmadi (bakilan: ${[].concat(dirs).join(', ')})`);
    if (typeof proc.output === 'function') {
        const out = String(proc.output() || '').replace(/[ \t\r\n]+/g, ' ').trim();
        if (out) parts.push(`konsol ciktisi: ${out.length > 300 ? out.slice(0, 300) + '...' : out}`);
    }
    if (info.consoleDir) {
        const tail = vegaLogTail(info.consoleDir, startedAt, 6);
        if (tail) parts.push(`Vega log sonu: ${tail}`);
    }
    const code = exited ? String(proc.exitCode) : 'calisiyor';
    const head = `Vega UBL uretilmedi (IND ${info.ind || '?'}, beklenen ${expectedBelgeNo || '?'}, ETTN ${expectedUuid || '?'}, konsol cikis kodu ${code})`;
    const kind = sawInvoice ? 'mismatch' : (exited ? 'no-xml' : 'timeout');
    throw new ExportError(kind, `${head}. ${parts.join(' | ')}`);
}

// Gorev yukseltilmemis calisirsa Windows, requireAdministrator manifestli Vega
// konsolunu baslatmayi reddeder ve mesaj "islem kullanici tarafindan iptal
// edildi" (hata 1223) olur. Kullaniciya ne yapacagini soyleyen metne cevir.
function friendlyTaskError(message) {
    const raw = String(message || '').trim();
    if (/iptal edildi|cancell?ed|1223|elevat|yetki/i.test(raw)) {
        return 'Vega konsolu yonetici yetkisiyle baslatilamadi (gorev yukseltilmemis calisiyor). '
            + 'integrations\\efatura\\tools\\setup-task.cmd dosyasini yonetici olarak bir kez calistirin.';
    }
    return raw || 'Vega export gorevi basarisiz';
}

// Zaman asiminda gec yazilan done dosyalari birikir; her istekten once eskileri
// temizle ki klasor sismesin ve karisiklik olmasin.
function cleanStaleDoneFiles(requestsDir, maxAgeMs = 600000) {
    try {
        for (const name of fs.readdirSync(requestsDir)) {
            if (!/^done-.*.json$/i.test(name)) continue;
            const file = path.join(requestsDir, name);
            try { if (Date.now() - fs.statSync(file).mtimeMs > maxAgeMs) fs.unlinkSync(file); } catch { /* baskasi silmis */ }
        }
    } catch { /* klasor yok */ }
}

// Kok Invoice'in kendi alanlari (ID, UUID) ilk cac: blogundan once gelir. Sonrasi
// AdditionalDocumentReference/party/satir ID'leridir; onlari okumamak icin kes.
function invoiceHead(xml) {
    const s = String(xml || '');
    const i = s.search(/<cac:/i);
    return i < 0 ? s : s.slice(0, i);
}

function invoiceId(xml) {
    // Bazi firmalarda Vega numarayi GIB'e gonderirken verir; dump'ta <cbc:ID /> bos gelir.
    const m = invoiceHead(xml).match(/<(?:cbc:)?ID(?:\s[^>]*)?(?:\/>|>([^<]*)<\/(?:cbc:)?ID>)/i);
    return m && m[1] ? m[1].trim() : '';
}

function invoiceUuid(xml) {
    const m = invoiceHead(xml).match(/<(?:cbc:)?UUID(?:\s[^>]*)?>([^<]*)<\/(?:cbc:)?UUID>/i);
    return m ? m[1].trim() : '';
}

// Dump bu faturaya mi ait? Numara varsa numara belirler. Numara bossa ETTN
// (EFATURAUUID) karsilastirilir; ETTN de bilinmiyorsa bu IND icin calistirilan
// konsolun urettigi dosya kabul edilir.
function matchesInvoice(xml, expectedBelgeNo, expectedUuid) {
    const id = invoiceId(xml);
    if (id) return id === expectedBelgeNo;
    const want = String(expectedUuid || '').trim().toLowerCase();
    return !want || invoiceUuid(xml).toLowerCase() === want;
}

// Numarasi bos dump PDF'te "Fatura No" alanini bos birakir; Vega'daki BELGENO'yu yaz.
function fillInvoiceId(xml, belgeNo) {
    const s = String(xml || '');
    const head = invoiceHead(s);
    const filled = head.replace(/<((?:cbc:)?ID)((?:\s+[^\s/>]+)*)\s*(?:\/>|>\s*<\/(?:cbc:)?ID>)/i,
        (_, tag, attrs) => `<${tag}${attrs || ''}>${belgeNo}</${tag}>`);
    return filled + s.slice(head.length);
}

function findConsoleDir(setting) {
    if (setting && setting !== 'auto') {
        const p = path.resolve(setting);
        if (fs.existsSync(path.join(p, EXE))) return p;
        throw new Error(`${EXE} bulunamadi: ${p}`);
    }
    for (const p of ['C:\\eArsiv', 'C:\\EArsiv']) {
        if (fs.existsSync(path.join(p, EXE))) return p;
    }
    throw new Error(`${EXE} bulunamadi. integration.json settings.consoleDir alanini ayarlayin.`);
}

function taskExists(taskName) {
    return new Promise(resolve => execFile('schtasks.exe', ['/Query', '/TN', taskName], { windowsHide: true }, e => resolve(!e)));
}

async function runViaTask({ taskName, dataDir, ind, expectedBelgeNo, expectedUuid, timeoutMs }) {
    const requests = path.join(dataDir, 'requests');
    fs.mkdirSync(requests, { recursive: true });
    cleanStaleDoneFiles(requests);
    const jobId = crypto.randomUUID();
    const requestPath = path.join(requests, 'request.json');
    const donePath = path.join(requests, `done-${jobId}.json`);
    atomicJson(requestPath, {
        jobId, ind: Number(ind), expectedBelgeNo, expectedUuid: expectedUuid || '', requestedAt: new Date().toISOString(),
    });
    await new Promise((resolve, reject) => execFile('schtasks.exe', ['/Run', '/TN', taskName], { windowsHide: true },
        (e, stdout, stderr) => e ? reject(new Error(`yuksek yetkili gorev baslatilamadi: ${(stderr || stdout || e.message).trim()}`)) : resolve()));

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(donePath)) {
            const done = JSON.parse(fs.readFileSync(donePath, 'utf8'));
            try { fs.unlinkSync(donePath); } catch { /* kritik degil */ }
            if (!done.ok) {
                if (done.kind === 'no-xml' || done.kind === 'mismatch') throw new ExportError(done.kind, String(done.error || ''));
                throw new Error(friendlyTaskError(done.error));
            }
            const xml = fs.readFileSync(done.xmlPath, 'utf8');
            if (!matchesInvoice(xml, expectedBelgeNo, expectedUuid)) {
                throw new ExportError('mismatch', `Vega e-Fatura firma/donem ayari uyusmuyor: beklenen ${expectedBelgeNo}, uretilen ${invoiceId(xml) || `(numarasiz, ETTN ${invoiceUuid(xml) || '?'})`}`);
            }
            return { xmlPath: done.xmlPath, xml, mode: 'task' };
        }
        await sleep(350);
    }
    throw new ExportError('timeout', `yuksek yetkili Vega export gorevi ${Math.round(timeoutMs / 1000)} sn icinde bitmedi`
        + ' (gorev yonetici yetkisiyle kayitli degilse tools\\setup-task.cmd dosyasini yonetici olarak calistirin)');
}

async function runDirect({ consoleDir, ind, expectedBelgeNo, expectedUuid, timeoutMs }) {
    const tempDir = path.join(consoleDir, 'temp');
    fs.mkdirSync(tempDir, { recursive: true });
    const dirs = searchDirs(consoleDir);
    const before = listXmlFiles(dirs), startedAt = Date.now();
    let buf = '';
    const proc = { exitedAt: null, exitCode: null, output: () => buf };
    const child = spawn(path.join(consoleDir, EXE), [String(ind), 'einvoice'], {
        cwd: consoleDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Pipe tuketilmeli ki konsol bloklanmasin; teshis icin ilk ~4000 karakter tutulur.
    const collect = chunk => { if (buf.length < 4000) buf += chunk.toString('utf8'); };
    if (child.stdout) child.stdout.on('data', collect);
    if (child.stderr) child.stderr.on('data', collect);
    child.once('exit', code => { proc.exitedAt = Date.now(); proc.exitCode = code; });
    const processError = new Promise((_, reject) => child.once('error', e => reject(new Error(
        e.code === 'EACCES'
            ? 'Vega konsolu yonetici yetkisi istiyor. tools\\setup-task.cmd dosyasini bir kez calistirin.'
            : `${EXE} baslatilamadi: ${e.message}`
    ))));
    try {
        const result = await Promise.race([
            waitForXml(dirs, before, startedAt, timeoutMs, expectedBelgeNo, expectedUuid, { ind, consoleDir, proc }),
            processError,
        ]);
        return { xmlPath: result.file, xml: result.xml, mode: 'direct' };
    } finally {
        try { child.kill(); } catch { /* gorev zaten sonlanmis olabilir */ }
    }
}

function exportInvoice(opts) {
    const run = async () => {
        const ind = Number(opts.ind);
        if (!Number.isInteger(ind) || ind <= 0) throw new Error(`gecersiz fatura IND: ${opts.ind}`);
        if (!opts.expectedBelgeNo) throw new Error('beklenen BELGENO zorunlu');
        const timeoutMs = Number(opts.timeoutMs) || 120000;
        const consoleDir = findConsoleDir(opts.consoleDir);
        const result = (await taskExists(opts.taskName))
            ? await runViaTask({ ...opts, consoleDir, ind, timeoutMs })
            : await runDirect({ ...opts, consoleDir, ind, timeoutMs });
        if (invoiceId(result.xml)) return result;
        // Numarasiz dump: BELGENO'yu yazip kendi klasorumuze kopyala (Vega temp'i
        // SYSTEM'e ait olabilir). Tasarim XSLT'si bu kopyadan calisir.
        const xml = fillInvoiceId(result.xml, opts.expectedBelgeNo);
        const workDir = path.join(opts.dataDir || os.tmpdir(), 'work');
        fs.mkdirSync(workDir, { recursive: true });
        const xmlPath = path.join(workDir, `${ind}-ubl.xml`);
        fs.writeFileSync(xmlPath, xml, 'utf8');
        return { ...result, xml, xmlPath, sourcePath: result.xmlPath, filledId: true };
    };
    const next = serial.then(run, run);
    serial = next.catch(() => {});
    return next;
}

module.exports = {
    exportInvoice, findConsoleDir, taskExists, invoiceId, invoiceUuid, matchesInvoice, fillInvoiceId,
    friendlyTaskError, cleanStaleDoneFiles, EXE,
    ExportError, isInvoiceXml, matchesInvoiceStrict, listXmlFiles, waitForXml, vegaLogTail, searchDirs,
};

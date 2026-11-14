// Yeni cihaz bağlama = warm-up yeniden; ShopStar borç hatırlatması kanal tavanı;
// ağ hatası oturum silmez. Çalıştırma: npm run test:antiban
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function taze(t, baslangic = '2026-11-13T09:00:00Z') {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(baslangic) });
    delete require.cache[require.resolve('../antiban')];
    const antiban = require('../antiban');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-antiban-cihaz-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    antiban.configure(dir);
    return antiban;
}
const GUN = 24 * 60 * 60 * 1000;
const NO = '905000000009';
const me = (dev) => `${NO}:${dev}@s.whatsapp.net`;

test('ilk cihaz kaydı (güncelleme sonrası) warm-up sıfırlamaz', (t) => {
    const antiban = taze(t);
    antiban.gate(NO, null, 'belge');                 // hesabı oluştur (ilk aktif gün)
    t.mock.timers.tick(10 * GUN);                    // olgun numara
    assert.equal(antiban.snapshot(NO).dayIndex >= 6, true);
    antiban.noteOpen(me(28));                        // alan yoktu → yalnız kaydet
    assert.equal(antiban.snapshot(NO).dayIndex >= 6, true, 'ilk kayıt ramp’ı sıfırlamamalı');
    antiban.noteOpen(me(28));                        // aynı cihaz, yeniden bağlanma
    assert.equal(antiban.snapshot(NO).dayIndex >= 6, true);
});

test('cihaz numarası değişince warm-up baştan başlar', (t) => {
    const antiban = taze(t);
    antiban.gate(NO, null, 'belge');
    t.mock.timers.tick(10 * GUN);
    antiban.noteOpen(me(34));
    assert.equal(antiban.snapshot(NO).dayIndex >= 6, true);
    antiban.noteOpen(me(35));                        // yeni QR = yeni cihaz
    const s = antiban.snapshot(NO);
    assert.equal(s.dayIndex, 0);
    assert.equal(s.dailyCap, 20);
    // Tam tavan yerine ilk gün tavanı: 20. mesajdan sonra durur
    for (let i = 0; i < 20; i++) { if (i && i % 4 === 0) t.mock.timers.tick(61 * 60 * 1000); assert.equal(antiban.gate(NO, null, 'belge').ok, true); antiban.recordSent(NO, 'belge'); }
    t.mock.timers.tick(61 * 60 * 1000);              // saatlik tavan değil, günlük dolu
    assert.equal(antiban.gate(NO, null, 'belge').ok, false);
});

test('deviceOf cihaz ekini ayıklar', () => {
    const { deviceOf } = require('../antiban');
    assert.equal(deviceOf('905321112233:35@s.whatsapp.net'), '35');
    assert.equal(deviceOf('905321112233@s.whatsapp.net'), null);
    assert.equal(deviceOf(''), null);
});

test('ShopStar borç hatırlatması saatte 10’da durur, tahsilat makbuzu etkilenmez', (t) => {
    const antiban = taze(t);
    antiban.gate(NO, null, 'belge');
    t.mock.timers.tick(10 * GUN);
    for (let i = 0; i < 10; i++) {
        assert.equal(antiban.gate(NO, null, 'shopstar-overdue').ok, true, `#${i}`);
        antiban.recordSent(NO, 'shopstar-overdue');
    }
    const g = antiban.gate(NO, null, 'shopstar-overdue');
    assert.equal(g.ok, false);
    assert.equal(g.capType, 'hourly');
    // Tahsilat makbuzu kendi kanalında: kanal sınırından etkilenmez
    assert.equal(antiban.gate(NO, null, 'shopstar').ok, true);
    for (let i = 0; i < 12; i++) { assert.equal(antiban.gate(NO, null, 'shopstar').ok, true); antiban.recordSent(NO, 'shopstar'); }
    // Sonraki saat borç hatırlatması sürer
    t.mock.timers.tick(61 * 60 * 1000);
    assert.equal(antiban.gate(NO, null, 'shopstar-overdue').ok, true);
});

test('ShopStar borç hatırlatması günde 25’te durur, ertesi gün sürer', (t) => {
    const antiban = taze(t, '2026-11-13T08:00:00Z');
    antiban.gate(NO, null, 'belge');
    t.mock.timers.tick(10 * GUN);
    for (let i = 0; i < 25; i++) {
        if (i && i % 10 === 0) t.mock.timers.tick(61 * 60 * 1000);   // saatlik tavanı aş
        assert.equal(antiban.gate(NO, null, 'shopstar-overdue').ok, true, `#${i}`);
        antiban.recordSent(NO, 'shopstar-overdue');
    }
    t.mock.timers.tick(61 * 60 * 1000);
    const g = antiban.gate(NO, null, 'shopstar-overdue');
    assert.equal(g.ok, false);
    assert.equal(g.capType, 'daily');
    t.mock.timers.tick(GUN);
    assert.equal(antiban.gate(NO, null, 'shopstar-overdue').ok, true);
});

test('ağ/taşıma hataları taşıma hatası sayılır, gerçek oturum hataları sayılmaz', () => {
    const { isTransportError } = require('../whatsapp');
    for (const m of ['WebSocket Error (self signed certificate)', 'WebSocket Error (getaddrinfo ENOTFOUND web.whatsapp.com)',
        'getaddrinfo EAI_AGAIN web.whatsapp.com', 'read ECONNRESET', 'connect ECONNREFUSED', 'connect ETIMEDOUT', 'socket hang up',
        'connect ENETUNREACH', 'connect EHOSTUNREACH']) assert.equal(isTransportError(m), true, m);
    for (const m of ['Bad MAC', 'Stream Errored (restart required)', 'Connection Terminated', '', null, undefined]) assert.equal(isTransportError(m), false, String(m));
});

test('iki ardışık 500 "self signed certificate" oturumu SİLMEZ; iki gerçek badSession siler', () => {
    const { isTransportError, shouldWipeBadSession } = require('../whatsapp');
    // close işleyicisinin kararı: sayaç + silme
    let fails = 0, wiped = false;
    const kapanis = (code, msg) => {
        const isBad = code === 500 && !isTransportError(msg);
        if (isBad) fails++; else fails = 0;
        if (shouldWipeBadSession(isBad, fails)) wiped = true;
    };
    kapanis(500, 'WebSocket Error (self signed certificate)');
    kapanis(500, 'WebSocket Error (self signed certificate)');
    kapanis(500, 'WebSocket Error (getaddrinfo ENOTFOUND web.whatsapp.com)');
    assert.equal(wiped, false);
    kapanis(500, 'Bad session');
    assert.equal(wiped, false, 'tek gerçek badSession silmez');
    kapanis(500, 'Bad session');
    assert.equal(wiped, true, 'ardışık iki gerçek badSession siler');
});

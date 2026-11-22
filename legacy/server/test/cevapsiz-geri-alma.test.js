// Dönüş-budama (cevapsız numara) susturmasının otomatik geri alınması. Çalıştırma: npm run test:antiban
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GUN = 24 * 60 * 60 * 1000;
const NUMARA = '905321112233';

// stats modül durumu tutar; her test temiz bir kopya, geçici veri klasörü ve sahte saat alır.
function taze(t, baslangic = '2026-11-02T09:00:00Z') {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(baslangic) });
    delete require.cache[require.resolve('../stats')];
    const stats = require('../stats');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-stats-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    stats.configure(dir);
    stats.setGuard({ enabled: true });   // 2026-11-14'ten beri varsayılan kapalı; bu testler açık korumayı sınar
    return { stats, dir };
}

// Numaraya limit kadar cevapsız otomatik mesaj gönderip susturur.
function sustur(stats, phone = NUMARA, adet = 6) {
    for (let i = 0; i < adet; i++) stats.recordSent({ id: `m${phone}-${i}`, phone, channel: 'belge' });
}

test('varsayılan 7 gün: susturulan numara 7 gün dolmadan kapalı, dolunca açılır', (t) => {
    const { stats } = taze(t);
    assert.equal(stats.guardConfig().reinstateDays, 7);
    sustur(stats);
    assert.equal(stats.isSuspended(NUMARA), true);

    t.mock.timers.tick(6 * GUN + 23 * 60 * 60 * 1000);
    assert.equal(stats.isSuspended(NUMARA), true, '7 gün dolmadan susturma sürer');

    t.mock.timers.tick(2 * 60 * 60 * 1000);
    assert.equal(stats.isSuspended(NUMARA), false, '7 gün dolunca numara yeniden denenir');
});

test('tek deneme: geri alınan numaraya tek mesaj gider, cevap yoksa hemen yeniden susar ve süre o mesajdan sayılır', (t) => {
    const { stats } = taze(t);
    sustur(stats);
    t.mock.timers.tick(8 * GUN);
    assert.equal(stats.isSuspended(NUMARA), false);

    stats.recordSent({ id: 'y0', phone: NUMARA, channel: 'belge' });
    assert.equal(stats.isSuspended(NUMARA), true, 'tek cevapsız denemeden sonra yine beklemede');

    // Süre yeni denemeden sayılır, eski susturmadan değil.
    t.mock.timers.tick(6 * GUN);
    assert.equal(stats.isSuspended(NUMARA), true);
    t.mock.timers.tick(1 * GUN + 60 * 1000);
    assert.equal(stats.isSuspended(NUMARA), false, 'bir sonraki 7 günde yine tek deneme');
    stats.recordSent({ id: 'y1', phone: NUMARA, channel: 'reminder' });
    assert.equal(stats.isSuspended(NUMARA), true);
});

test('tek denemeye cevap gelirse numara tamamen açılır: yeniden limit kadar mesaj gidebilir', (t) => {
    const { stats } = taze(t);
    sustur(stats);
    t.mock.timers.tick(8 * GUN);
    assert.equal(stats.isSuspended(NUMARA), false);
    stats.recordSent({ id: 'y0', phone: NUMARA, channel: 'belge' });
    stats.onIncoming(NUMARA);
    assert.equal(stats.isSuspended(NUMARA), false);
    for (let i = 1; i < 6; i++) {
        stats.recordSent({ id: `z${i}`, phone: NUMARA, channel: 'belge' });
        assert.equal(stats.isSuspended(NUMARA), false, `${i}. mesajdan sonra susmamalı`);
    }
    stats.recordSent({ id: 'z6', phone: NUMARA, channel: 'belge' });
    assert.equal(stats.isSuspended(NUMARA), true);
});

test('14 gün seçilince deneme 14 günde bir; "Durdurulanları sıfırla" ise tam açar', (t) => {
    const { stats } = taze(t);
    stats.setGuard({ reinstateDays: 14 });
    sustur(stats);
    t.mock.timers.tick(13 * GUN);
    assert.equal(stats.isSuspended(NUMARA), true);
    t.mock.timers.tick(1 * GUN + 60 * 1000);
    assert.equal(stats.isSuspended(NUMARA), false);
    stats.recordSent({ id: 'y0', phone: NUMARA, channel: 'belge' });
    assert.equal(stats.isSuspended(NUMARA), true);

    // Elle sıfırlama eskisi gibi seriyi baştan başlatır (6 mesaj).
    stats.resetEngage(NUMARA);
    for (let i = 0; i < 5; i++) stats.recordSent({ id: `r${i}`, phone: NUMARA, channel: 'belge' });
    assert.equal(stats.isSuspended(NUMARA), false);
});

test('0 gün: otomatik geri alma kapalı, susturma elle sıfırlanana kadar sürer', (t) => {
    const { stats } = taze(t);
    stats.setGuard({ reinstateDays: 0 });
    assert.equal(stats.guardConfig().reinstateDays, 0);
    sustur(stats);
    t.mock.timers.tick(400 * GUN);
    assert.equal(stats.isSuspended(NUMARA), true);
    assert.equal(stats.reinstateExpired(), 0);
    stats.resetEngage();
    assert.equal(stats.isSuspended(NUMARA), false);
});

test('gün sayısı ayarlanabilir; geçersiz değer kapalı sayılır, boş ayar varsayılana düşer', (t) => {
    const { stats } = taze(t);
    stats.setGuard({ reinstateDays: 3 });
    sustur(stats);
    t.mock.timers.tick(2 * GUN);
    assert.equal(stats.isSuspended(NUMARA), true);
    t.mock.timers.tick(2 * GUN);
    assert.equal(stats.isSuspended(NUMARA), false);

    assert.equal(stats.setGuard({ reinstateDays: 'abc' }).reinstateDays, 0);
    assert.equal(stats.setGuard({ reinstateDays: -5 }).reinstateDays, 0);
    assert.equal(stats.setGuard({ reinstateDays: 7.9 }).reinstateDays, 7);
    // Başka bir alan kaydedilirken gün sayısı bozulmaz.
    assert.equal(stats.setGuard({ noReplyLimit: 4 }).reinstateDays, 7);
});

test('susturulan numara cevap verirse zaten açılır (mevcut davranış bozulmaz)', (t) => {
    const { stats } = taze(t);
    sustur(stats);
    assert.equal(stats.isSuspended(NUMARA), true);
    stats.onIncoming(NUMARA);
    assert.equal(stats.isSuspended(NUMARA), false);
});

test('guard kapalıyken hiçbir numara susturulmuş sayılmaz ve geri alma çalışmaz', (t) => {
    const { stats } = taze(t);
    sustur(stats);
    stats.setGuard({ enabled: false });
    assert.equal(stats.isSuspended(NUMARA), false);
    t.mock.timers.tick(30 * GUN);
    assert.equal(stats.reinstateExpired(), 0);
});

test('toplu geri alma: yalnız süresi dolanlar açılır, özet ve kayıt buna göre', (t) => {
    const { stats, dir } = taze(t);
    sustur(stats, '905000000001');
    t.mock.timers.tick(10 * GUN);
    sustur(stats, '905000000002');
    t.mock.timers.tick(6 * GUN); // birincisi 16 gündür, ikincisi 6 gündür susturulu

    const once = stats.engageSummary(); // özet istenince süresi dolanlar geri alınır
    assert.equal(once.reinstateDays, 7);
    assert.equal(once.suspendedCount, 1);
    assert.equal(once.suspended[0].phone, '905000000002');
    assert.equal(once.suspended[0].reinstateAt, once.suspended[0].lastOutAt + 7 * GUN, 'geri alınma zamanı listede görünür');

    // Kayıt diske yazıldı: yeniden yüklenince birinci numara açık kalır, ikincisi susturulu kalır.
    const yeni = (() => {
        delete require.cache[require.resolve('../stats')];
        const s = require('../stats');
        s.configure(dir);
        return s;
    })();
    assert.equal(yeni.isSuspended('905000000001'), false);
    assert.equal(yeni.isSuspended('905000000002'), true);
});

test('varsayılan kapalı: yeni kurulumda cevapsız numara susturulmaz; kullanıcı açınca çalışır ve kalıcıdır', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-14T09:00:00Z') });
    delete require.cache[require.resolve('../stats')];
    const stats = require('../stats');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-stats-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    stats.configure(dir);
    assert.equal(stats.guardConfig().enabled, false);
    assert.equal(stats.engageSummary().enabled, false);
    sustur(stats, NUMARA, 20);
    assert.equal(stats.isSuspended(NUMARA), false, 'kapalıyken 20 cevapsız mesajda bile susturma yok');
    // Kullanıcı açar: geçmiş cevapsız seri hemen etkili olur, yeniden açılışta açık kalır.
    stats.setGuard({ enabled: true });
    assert.equal(stats.isSuspended(NUMARA), true);
    delete require.cache[require.resolve('../stats')];
    const yeni = require('../stats');
    yeni.configure(dir);
    assert.equal(yeni.guardConfig().enabled, true, 'kullanıcının açtığı ayar güncelleme geçişiyle kapanmaz');
});

test('güncelleme geçişi: eski kurulumda kayıtlı "açık" ayar bir kez kapanır, diğer ayarlar korunur', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-14T09:00:00Z') });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-stats-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'data'));
    // Eski sürümün yazdığı stats.json: form kaydı enabled:true yazmış, numara susturulu.
    fs.writeFileSync(path.join(dir, 'data', 'stats.json'), JSON.stringify({
        days: {}, engage: { [NUMARA]: { out: 8, inn: 0, streak: 8, lastOutAt: Date.now(), lastInAt: 0 } },
        guard: { enabled: true, noReplyLimit: 4, askSaveContact: false, reinstateDays: 9 },
    }));
    delete require.cache[require.resolve('../stats')];
    const stats = require('../stats');
    stats.configure(dir);
    const g = stats.guardConfig();
    assert.equal(g.enabled, false);
    assert.equal(g.noReplyLimit, 4); assert.equal(g.askSaveContact, false); assert.equal(g.reinstateDays, 9);
    assert.equal(stats.isSuspended(NUMARA), false, 'susturulu numaraya yeniden gönderilebilir');
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'stats.json'), 'utf8'));
    assert.equal(disk.guard.enabled, false);
    assert.equal(disk.guardDefaultOff, '2026-11-14');
});

test('açılışta (configure) süresi dolmuş susturmalar geri alınır: uygulama kapalıyken geçen günler sayılır', (t) => {
    const { stats, dir } = taze(t);
    sustur(stats);
    assert.equal(stats.isSuspended(NUMARA), true);
    // Uygulama kapalıyken 20 gün geçti; yeniden açılış.
    t.mock.timers.tick(20 * GUN);
    delete require.cache[require.resolve('../stats')];
    const yeni = require('../stats');
    yeni.configure(dir);
    assert.equal(yeni.engageSummary().suspendedCount, 0);
    assert.equal(yeni.isSuspended(NUMARA), false);
});

test('güncelleme geçişi: eski varsayılan 15 gün bir kez 7 güne çekilir; başka seçilmiş değer korunur', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-22T09:00:00Z') });
    const kur = (guard) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-stats-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        fs.mkdirSync(path.join(dir, 'data'));
        fs.writeFileSync(path.join(dir, 'data', 'stats.json'), JSON.stringify({ days: {}, engage: {}, guard, guardDefaultOff: '2026-11-14' }));
        delete require.cache[require.resolve('../stats')];
        const stats = require('../stats');
        stats.configure(dir);
        return { stats, dir };
    };
    const a = kur({ enabled: true, noReplyLimit: 6, askSaveContact: true, reinstateDays: 15 });
    assert.equal(a.stats.guardConfig().reinstateDays, 7);
    assert.equal(a.stats.guardConfig().enabled, true, 'açık ayar korunur');
    // Geçişten sonra kullanıcı yeniden 15 seçerse bir daha değiştirilmez.
    a.stats.setGuard({ reinstateDays: 15 });
    delete require.cache[require.resolve('../stats')];
    const yeni = require('../stats');
    yeni.configure(a.dir);
    assert.equal(yeni.guardConfig().reinstateDays, 15);

    assert.equal(kur({ enabled: true, reinstateDays: 14 }).stats.guardConfig().reinstateDays, 14);
    assert.equal(kur({ enabled: true, reinstateDays: 0 }).stats.guardConfig().reinstateDays, 0);
});

// ─── Vega Toplu WhatsApp — Frontend ─────────────────────────────────────────
const $ = (id) => document.getElementById(id);
// Lisans/deneme geçersizse sunucu TÜM /api/* uçlarına 403 LICENSE_REQUIRED döner.
// Nerede olursak olalım lisans kapısına düş (deneme uygulama açıkken de dolabilir).
// Çok firma: hangi firma profilinin ekranı açık? Her istekle X-Profile başlığı gider
// (tek firmada boş → sunucu varsayılan profili kullanır, davranış eskisiyle aynı).
let profileId = null;
try { profileId = localStorage.getItem('vega.profile') || null; } catch { /* yok say */ }
const profileHeaders = (h) => (profileId ? { ...(h || {}), 'X-Profile': profileId } : (h || {}));
const api = (path, opts) => fetch('/api' + path, profileId ? { ...(opts || {}), headers: profileHeaders(opts && opts.headers) } : opts).then(async (r) => {
    const j = await r.json();
    if (r.status === 403 && j && j.error === 'LICENSE_REQUIRED') showLicenseGate(j.license);
    return j;
});

// Electron masaüstü köprüsü (varsa). PIN'i DPAPI ile saklayıp PC açılışında
// otomatik bağlanmayı sağlar; tarayıcıda çalışınca yok sayılır.
const desktop = window.vegaDesktop;
async function rememberPin(pin) { if (desktop?.isElectron) { try { await desktop.savePin(pin); } catch { /* yok say */ } } }
async function forgetPin() { if (desktop?.isElectron) { try { await desktop.clearPin(); } catch { /* yok say */ } } }

const state = {
    firmaNo: null,
    donemNo: null,            // uygulama genel bağlamı (ayarlardan; toplu+watcher paylaşır)
    rows: [],                 // ekranda görünen cariler
    selected: new Map(),      // ind -> {name, unvan, kod, phone, phones}
    cariLoadedAt: 0,          // cari kart bilgisi en son ne zaman çekildi (günlük tazeleme)
    waReady: false,
    waPollTimer: null,
    currentJob: null,
    sse: null,
    profiles: [],             // firma profilleri (Firmalar sekmesi); tek firmada tek örtük profil
    explicit: false,          // true = çok firma kurulumu var → firma/dönem seçicileri kilitli
};

// Uygulama bağlamı (firma/dönem) kalıcı: hem sunucu config'i hem localStorage.
async function saveContext(firmaNo, donemNo) {
    state.firmaNo = firmaNo; state.donemNo = donemNo ?? null;
    try { localStorage.setItem('vega.ctx', JSON.stringify({ firmaNo, donemNo: donemNo ?? null })); } catch { /* yok say */ }
    try { await api('/settings/context', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firmaNo, donemNo: donemNo ?? null }) }); } catch { /* yok say */ }
}
function localContext() { try { return JSON.parse(localStorage.getItem('vega.ctx') || '{}'); } catch { return {}; } }

// ═══════════════════════════════════════════════════════════════════════════
//  Açılış akışı
// ═══════════════════════════════════════════════════════════════════════════
async function boot() {
    // Lisans önce: geçersizse (deneme doldu / lisans yok) hiçbir /api ucu açılmaz,
    // kurulum ekranını göstermenin de anlamı yok — doğrudan lisans kapısı.
    const lr = await api('/license');
    if (lr.version) { const v = $('sbVer'); if (v) v.textContent = 'v' + lr.version; }
    if (!lr.license || !lr.license.valid) { showLicenseGate(lr.license); return; }
    renderLicense(lr.license);

    const r = await api('/check-setup');
    if (r.version) { const v = $('sbVer'); if (v) v.textContent = 'v' + r.version; }
    if (!r.isSetup) { show('setupScreen'); return; }
    // Giriş PIN'i kaldırıldı: sunucu açılışta otomatik bağlanır. Bağlı değilse dene.
    try {
        let st = await api('/status');
        if (!st.dbConnected && !st.needsReauth) {
            await api('/connect', { method: 'POST' });
            st = await api('/status');
        }
        if (st.dbConnected) { await enterApp(); maybeShowNotice(r.version); return; }
        if (st.needsReauth || r.needsReauth) {
            show('setupScreen');
            $('su_err').textContent = 'Sürüm güncellendi. Lütfen DB parolasını bir kez yeniden girin.';
            return;
        }
    } catch { /* yok say */ }
    show('setupScreen'); // bağlanılamadı (sunucu/parola değişmiş olabilir)
}

function show(screen) {
    ['setupScreen', 'app', 'licenseScreen'].forEach(s => $(s).classList.add('hidden'));
    $(screen).classList.remove('hidden');
}

// Güncelleme sonrası (sürüm değişince) bir kez ban-riski bilgilendirme ekranı.
const NOTICE_HTML = `
<p><b>Bu sürümde WhatsApp ban riskinizi en aza indirmek için yeni araçlar var. Lütfen uygulayın:</b></p>
<ul style="margin:8px 0 8px 18px; padding:0">
<li>📉 <b>Günde 100-150 mesajı aşmayın.</b> ⚙ Ayarlar → <b>Ban Koruması</b>'ndan günlük üst sınır + uyarı eşiği belirleyin. Eşiğe gelince "devam edeyim mi?" diye sorar.</li>
<li>💬 <b>Cevap vermeyene ısrar etmeyin.</b> <b>Dönüş-budama</b>'yı açın: üst üste yanıt alınmayan numaraya otomatik gönderim durur (şikayet/ban sinyalini keser).</li>
<li>📇 <b>Müşteri sizi rehbere kaydetsin.</b> <b>"İlk mesaja kaydet ricası"</b> seçeneğini açın — rehbere kayıtsız numaraya toplu mesaj en büyük ban sebebidir.</li>
<li>🕐 <b>Güne yayın.</b> Gönderim saatlerini genişletin; tek saatte patlama yapmayın.</li>
<li>🖼️ <b>Numara profilini doldurun</b> (firma adı + profil fotoğrafı) — şikayet ihtimalini düşürür.</li>
</ul>
<p class="muted">Tüm bu ayarlar: sağ üst <b>⚙ Ayarlar → Ban Koruması</b> bölümünde.</p>`;
function maybeShowNotice(version) {
    try {
        const key = version || 'unknown';
        if (localStorage.getItem('vega.noticeVer') === key) return; // bu sürüm görüldü
        $('noticeBody').innerHTML = NOTICE_HTML;
        $('noticeModal').classList.remove('hidden');
        $('noticeOk').onclick = () => {
            try { localStorage.setItem('vega.noticeVer', key); } catch { /* yok say */ }
            $('noticeModal').classList.add('hidden');
        };
    } catch { /* yok say */ }
}

// ─── Kurulum ───
function setupBody() {
    return {
        server: $('su_server').value.trim(),
        port: $('su_port').value.trim(),
        database: $('su_db').value.trim(),
        username: $('su_user').value.trim(),
        password: $('su_pass').value,
    };
}

$('su_test').onclick = async () => {
    const box = $('su_testResult');
    box.style.display = '';
    box.className = 'hint';
    box.textContent = 'Sınanıyor...';
    try {
        const r = await api('/test-connection', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(setupBody()) });
        if (r.success) { box.className = 'hint ok'; box.textContent = `✓ ${r.message}${r.firmaSayisi != null ? ` (${r.firmaSayisi} firma)` : ''}`; }
        else { box.className = 'err'; box.textContent = r.message; }
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

$('su_btn').onclick = async () => {
    $('su_err').textContent = '';
    const body = setupBody();
    $('su_btn').disabled = true;
    $('su_btn').textContent = 'Bağlanıyor...';
    try {
        const r = await api('/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r.success) { await enterApp(); }
        else $('su_err').textContent = r.message;
    } catch (e) { $('su_err').textContent = 'Hata: ' + e.message; }
    $('su_btn').disabled = false;
    $('su_btn').textContent = 'Bağlan ve Kaydet';
};

// ═══════════════════════════════════════════════════════════════════════════
//  Ana uygulama
// ═══════════════════════════════════════════════════════════════════════════
async function enterApp() {
    show('app');
    $('dbDot').className = 'dot on';
    await loadProfiles();   // çok firma: açık profil + (varsa) kilitli firma/dönem bağlamı
    await loadFirmalar();
    startWaPolling();
    loadLicense();
    mountTemplateEditor($('msgText'), ['{firma}', '{unvan}', '{kod}']);
    // Açılış ekranı Belge Mesajları (toplu mesaj artık varsayılan değil).
    try { await initWatcherView(); } catch (e) { console.error('belge mesajları açılamadı:', e); }
}

async function loadFirmalar() {
    const r = await api('/firmalar');
    if (!r.success) { alert('Firmalar alınamadı: ' + r.message); return; }
    const sel = $('firmaSel');
    sel.innerHTML = '';
    r.data.forEach(f => {
        const o = document.createElement('option');
        o.value = f.FIRMANO;
        o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
        sel.appendChild(o);
    });
    if (!r.data.length) return;
    // Hatırlanan firma: bellek > localStorage > sunucu bağlamı > ilk firma.
    let pref = state.firmaNo || localContext().firmaNo;
    if (!pref) { try { const cr = await api('/settings/context'); pref = cr.context && cr.context.firmaNo; state.donemNo = (cr.context && cr.context.donemNo) || state.donemNo; } catch { /* yok say */ } }
    state.firmaNo = r.data.some(f => f.FIRMANO === pref) ? pref : r.data[0].FIRMANO;
    sel.value = state.firmaNo;
    await loadCari();
}

// ═══════════════════════════════════════════════════════════════════════════
//  Çok firma: profil seçici, kilitli firma/dönem, Firmalar sekmesi
// ═══════════════════════════════════════════════════════════════════════════
// Tek firmalı kurulumda (data/profiles.json yok) bu bölüm hiçbir şeyi değiştirmez:
// seçici görünmez, başlık gitmez, firma/dönem seçicileri eskisi gibi serbesttir.
const CTX_SELECTS = ['wc_firma', 'wc_donem', 'rm_firma', 'rm_donem', 'ss_firma', 'ss_donem', 'ex_firma', 'ex_donem', 'ab_firma', 'ab_donem', 'firmaSel'];
const currentProfile = () => state.profiles.find((p) => p.id === profileId) || state.profiles[0] || null;

// "Firmalar" menü öğesi yalnız birden fazla firma (profil) tanımlıysa görünür; tek firmada
// Ayarlar > "Birden fazla firma" > "Firma ekle" aynı ekranı açar. Ayarlar satırının özeti de burada güncellenir.
function updateProfilesTab() {
    const n = (state.profiles || []).length;
    const tab = $('tabProfiles');
    if (tab) tab.classList.toggle('hidden', n < 2);
    const sum = $('set_pfSum');
    if (sum) sum.textContent = n > 1 ? (n + ' firma tanımlı') : 'her firma kendi WhatsApp hattından';
}

async function loadProfiles() {
    let r;
    try { r = await api('/profiles'); } catch { return; }
    if (!r || !r.success) return;
    state.profiles = r.profiles || [];
    state.explicit = !!r.explicit;
    updateProfilesTab();
    if (!state.explicit) {
        profileId = null;                       // tek firma: başlık yok, sunucu varsayılanı kullanır
        $('profileSel').classList.add('hidden');
        return;
    }
    // Geçerli profil: kayıtlı seçim hâlâ listedeyse o, değilse sunucunun seçtiği.
    if (!state.profiles.some((p) => p.id === profileId)) {
        profileId = r.current || (state.profiles[0] && state.profiles[0].id) || null;
        try { localStorage.setItem('vega.profile', profileId || ''); } catch { /* yok say */ }
    }
    const sel = $('profileSel');
    if (state.profiles.length > 1) {
        sel.innerHTML = state.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.enabled ? '' : ' (kapalı)'}</option>`).join('');
        sel.value = profileId;
        sel.classList.remove('hidden');
        sel.onchange = () => {
            profileId = sel.value;
            try { localStorage.setItem('vega.profile', profileId); } catch { /* yok say */ }
            location.reload();                  // ekranların hepsi yeni firmayla temiz açılsın
        };
    } else {
        sel.classList.add('hidden');
    }
    // Firma/dönem bağlamı artık profilin kendisi: ekranlar buradan başlar.
    const p = currentProfile();
    if (p && p.firmaNo) {
        state.firmaNo = p.firmaNo; state.donemNo = p.donemNo || null;
        try { localStorage.setItem('vega.ctx', JSON.stringify({ firmaNo: p.firmaNo, donemNo: p.donemNo || null })); } catch { /* yok say */ }
    }
}

// Çok firmada firma/dönem seçicileri kilitlenir (tek doğruluk kaynağı Firmalar sekmesi).
function applyCtxLock() {
    if (!state.explicit) return;
    for (const id of CTX_SELECTS) {
        const el = $(id);
        if (el) { el.disabled = true; el.title = 'Firma ve dönem "Firmalar" sekmesinden değiştirilir.'; }
    }
}
// Her ekranın açılış fonksiyonu bittikten sonra kilidi uygula (seçiciler o sırada doldurulur).
['initWatcherView', 'initRemindersView', 'initShopstarView', 'initExtreView', 'initAiBotView', 'loadFirmalar'].forEach((name) => {
    const f = window[name];
    if (typeof f !== 'function') return;
    window[name] = async function (...a) { const out = await f.apply(this, a); applyCtxLock(); return out; };
});

// ─── Firmalar sekmesi ───────────────────────────────────────────────────────
let pfData = null;
async function initProfilesView() {
    let r;
    try { r = await api('/profiles'); } catch (e) { $('pf_note').textContent = 'Firmalar alınamadı: ' + e.message; return; }
    if (!r || !r.success) { $('pf_note').textContent = (r && r.message) || 'Firmalar alınamadı.'; return; }
    pfData = r;
    state.profiles = r.profiles; state.explicit = r.explicit;
    updateProfilesTab();
    renderProfiles();
}

function pfLineText(p) {
    if (!p.waAccount) return '⚠ Hat atanmadı';
    const me = p.line.me ? ' · ' + String(p.line.me).split(':')[0].split('@')[0] : '';
    return `Hat: ${p.line.label || p.waAccount}${me}${p.line.ready ? '' : ' (bağlı değil)'}${p.line.shared ? ' · ortak hat' : ''}`;
}

function renderProfiles() {
    const r = pfData;
    const box = $('pf_list');
    box.innerHTML = '';
    r.profiles.forEach((p) => box.appendChild(profileCard(p, r)));
    // Mesaj gitmeme riski olan her durum açıkça yazılır (sessiz hata yok).
    const notes = [];
    if (!r.explicit) {
        notes.push('Şu an tek firma var. İkinci firmayı eklediğinizde her firma kendi WhatsApp numarasından gönderir; mevcut firma da şimdiki hattına (1. Numara) sabitlenir.');
    } else if (!r.localMode) {
        notes.push('⚠ Birden çok firma yalnız Yerel (Baileys) WhatsApp modunda çalışır. Ayarlar → WhatsApp Gönderim Modu.');
    } else if (r.multi) {
        notes.push('Her firma yalnız kendi hattından gönderir; hat kapalıysa mesaj bekler, başka firmanın numarasından GİTMEZ.');
    }
    $('pf_note').innerHTML = notes.map((n) => esc(n)).join('<br>');
    $('pf_add').disabled = r.profiles.length >= r.max;
}

function profileCard(p, r) {
    const card = document.createElement('div');
    card.className = 'rule-card acc-item' + (p.enabled ? '' : ' off');
    card.dataset.id = p.id;
    const accOpts = ['<option value="">Atanmadı</option>'].concat(r.accounts.map((a) => {
        const me = a.me ? ' · ' + String(a.me).split(':')[0].split('@')[0] : '';
        return `<option value="${esc(a.id)}">${esc(a.label || a.id)}${esc(me)}${a.ready ? '' : ' (bağlı değil)'}</option>`;
    })).join('');
    const editable = r.explicit;
    card.innerHTML = `
        <div class="acc-head">
            ${editable ? `<input type="checkbox" class="pf_enabled" title="Açık / kapalı" ${p.enabled ? 'checked' : ''} />` : ''}
            <div class="acc-head-txt">
                <span class="acc-t">${esc(p.name)}</span>
                <span class="acc-s">Firma ${esc(p.firmaNo || '—')} · Dönem ${esc(p.donemNo || '—')}${editable ? ' · ' + esc(pfLineText(p)) : ''}</span>
            </div>
        </div>
        <div class="acc-body">
            ${editable ? `
            <div class="row">
                <div class="field"><label>Ad</label><input class="pf_label" value="${esc(p.label)}" placeholder="Boşsa firma adı yazılır" /></div>
                <div class="field" style="flex:.6"><label>Dönem</label><select class="pf_donem"><option value="${esc(p.donemNo || '')}">${esc(p.donemNo || '—')}</option></select></div>
            </div>
            <div class="field"><label>WhatsApp hattı</label><select class="pf_wa">${accOpts}</select></div>
            ${r.efaturaAvailable ? `<label class="check"><input type="checkbox" class="pf_efatura" ${p.efatura ? 'checked' : ''} /> e-Fatura PDF bu firmada çalışsın</label>` : ''}
            ${r.efaturaAvailable ? `
            <div class="ef-steps pf_efdz${p.efatura ? '' : ' hidden'}">
                <div class="ef-step pf_dz_invoice"><span class="ef-mark"></span><span class="ef-name">e-Fatura dizaynı</span><button class="btn sm pf_pick" data-kind="invoice" type="button"></button></div>
                <div class="ef-step pf_dz_earchive"><span class="ef-mark"></span><span class="ef-name">e-Arşiv dizaynı</span><button class="btn sm pf_pick" data-kind="earchive" type="button"></button></div>
            </div>
            <input type="file" class="pf_dzfile hidden" accept=".xslt,.xsl" />` : ''}
            ${p.warning ? `<div class="pf-warn">${esc(p.warning)}</div>` : ''}
            <div class="err pf_err"></div>
            <div class="acc-foot">
                <button class="btn green sm pf_save" type="button" style="width:auto">Kaydet</button>
                ${p.isDefault ? '<span class="hint" style="margin:0">İlk firma silinemez, kapatılabilir.</span>' : '<button class="link-danger pf_del" type="button">Firmayı sil</button>'}
            </div>` : '<div class="hint">İkinci firma eklenince burada ad, dönem ve WhatsApp hattı ayarlanır.</div>'}
        </div>`;
    const head = card.querySelector('.acc-head');
    const enabledBox = card.querySelector('.pf_enabled');
    head.addEventListener('click', (e) => { if (e.target !== enabledBox) card.classList.toggle('open'); });
    if (!editable) return card;
    card.querySelector('.pf_wa').value = p.waAccount || '';
    const errBox = card.querySelector('.pf_err');
    const send = async (patch) => {
        errBox.textContent = '';
        const res = await api(`/profiles/${encodeURIComponent(p.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
        if (!res.success) { errBox.textContent = res.message || 'Kaydedilemedi.'; return false; }
        await initProfilesView();
        await loadProfiles();
        return true;
    };
    enabledBox.addEventListener('change', async () => {
        if (!enabledBox.checked && !confirm(`"${p.name}" kapatılsın mı? Otomatik mesajları durur (ayarları korunur).`)) { enabledBox.checked = true; return; }
        if (!(await send({ enabled: enabledBox.checked }))) enabledBox.checked = !enabledBox.checked;
    });
    // Dönem listesi kart açılınca yüklenir (en son dönem varsayılan, mevcut dönem seçili).
    let donemLoaded = false;
    head.addEventListener('click', async () => {
        if (donemLoaded || !card.classList.contains('open')) return;
        donemLoaded = true;
        const dr = await api(`/donemler?firmaNo=${encodeURIComponent(p.firmaNo || '')}`);
        const sel = card.querySelector('.pf_donem');
        if (dr.success && dr.data.length) {
            sel.innerHTML = dr.data.map((d) => `<option value="${esc(d.donemNo)}">${esc(d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo)}</option>`).join('');
            sel.value = p.donemNo || dr.data[dr.data.length - 1].donemNo;
        }
    });
    card.querySelector('.pf_save').onclick = async () => {
        const patch = {
            label: card.querySelector('.pf_label').value.trim(),
            waAccount: card.querySelector('.pf_wa').value || null,
            donemNo: card.querySelector('.pf_donem').value,
        };
        const ef = card.querySelector('.pf_efatura');
        if (ef) patch.efatura = ef.checked;
        if (patch.donemNo && patch.donemNo !== p.donemNo && !confirm('Dönem değişince yeni dönemin mevcut belgelerine mesaj gitmez; izleme bugünden başlar. Devam?')) return;
        await send(patch);
    };
    // e-Fatura / e-Arşiv dizaynı: bu firmaya özel kaydedilir (Ayarlar'daki akışla aynı: ham bayt → sunucu).
    const dzFile = card.querySelector('.pf_dzfile');
    if (dzFile) {
        const dzState = { invoice: !!(p.efaturaDesign && p.efaturaDesign.invoice), earchive: !!(p.efaturaDesign && p.efaturaDesign.earchive) };
        const paintDz = () => {
            for (const kind of ['invoice', 'earchive']) {
                const row = card.querySelector('.pf_dz_' + kind);
                const ok = dzState[kind];
                row.classList.toggle('ok', ok);
                row.classList.toggle('bad', !ok);
                const btn = row.querySelector('.pf_pick');
                btn.textContent = ok ? 'Değiştir' : 'Dizayn seç';
                btn.classList.toggle('green', !ok);
                btn.classList.toggle('ghost', ok);
            }
        };
        paintDz();
        // Kutu işaretlenince dizayn satırları Kaydet beklemeden görünür (dizayn kutudan bağımsız kaydedilir).
        const efBox = card.querySelector('.pf_efatura'), efRows = card.querySelector('.pf_efdz');
        if (efBox && efRows) efBox.addEventListener('change', () => efRows.classList.toggle('hidden', !efBox.checked));
        let pickKind = '';
        card.querySelectorAll('.pf_pick').forEach((btn) => {
            btn.onclick = () => { pickKind = btn.dataset.kind; dzFile.value = ''; dzFile.click(); };
        });
        dzFile.onchange = async () => {
            const file = dzFile.files && dzFile.files[0];
            const kind = pickKind;
            if (!file || !kind) return;
            errBox.textContent = '';
            if (file.size > 3 * 1024 * 1024) { errBox.textContent = 'Dosya çok büyük. Doğru dizayn dosyasını seçin.'; return; }
            try {
                const res = await api('/integrations/efatura/design?kind=' + encodeURIComponent(kind)
                    + '&firmaNo=' + encodeURIComponent(p.firmaNo || '') + '&name=' + encodeURIComponent(file.name), {
                    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: await file.arrayBuffer(),
                });
                if (!res.success) { errBox.textContent = res.message || 'Dizayn kaydedilemedi.'; return; }
                dzState[kind] = true;
                paintDz();
            } catch (e) { errBox.textContent = 'Hata: ' + e.message; }
        };
    }
    const del = card.querySelector('.pf_del');
    if (del) del.onclick = async () => {
        if (!confirm(`"${p.name}" silinsin mi?\n\nBu firmanın otomatik mesajları durur. Ayar ve kayıt dosyaları bilgisayarda kalır.`)) return;
        const res = await api(`/profiles/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
        if (!res.success) { errBox.textContent = res.message || 'Silinemedi.'; return; }
        if (profileId === p.id) { profileId = null; try { localStorage.removeItem('vega.profile'); } catch { /* yok say */ } }
        await initProfilesView();
        await loadProfiles();
    };
    return card;
}

// Firma ekle formu: DB'deki firmalardan seç, dönem (en son) otomatik gelir, hat ve kopya seçilir.
$('pf_add').onclick = async () => {
    const form = $('pf_form');
    if (!form.classList.contains('hidden')) { form.classList.add('hidden'); return; }
    $('pf_err').textContent = '';
    const used = new Set((pfData ? pfData.profiles : []).map((p) => p.firmaNo));
    const fr = await api('/firmalar');
    const fsel = $('pf_firma');
    const free = fr.success ? fr.data.filter((f) => !used.has(f.FIRMANO)) : [];
    fsel.innerHTML = free.map((f) => `<option value="${esc(f.FIRMANO)}">${esc(f.FIRMANO)} — ${esc(f.FIRMAADI)}</option>`).join('') || '<option value="">Eklenecek firma kalmadı</option>';
    fsel.onchange = loadPfDonemler;
    await loadPfDonemler();
    $('pf_wa').innerHTML = '<option value="">Sonra seçeceğim (hat atanana dek mesaj gitmez)</option>' +
        ((pfData && pfData.accounts) || []).map((a) => {
            const me = a.me ? ' · ' + String(a.me).split(':')[0].split('@')[0] : '';
            return `<option value="${esc(a.id)}">${esc(a.label || a.id)}${esc(me)}${a.ready ? '' : ' (bağlı değil)'}</option>`;
        }).join('');
    $('pf_copy').innerHTML = '<option value="">Boş başla</option>' +
        ((pfData && pfData.profiles) || []).map((p) => `<option value="${esc(p.id)}">${esc(p.name)} firmasının ayarlarını kopyala</option>`).join('');
    $('pf_label').value = '';
    form.classList.remove('hidden');
};
async function loadPfDonemler() {
    const sel = $('pf_donem');
    const firmaNo = $('pf_firma').value;
    if (!firmaNo) { sel.innerHTML = ''; return; }
    sel.innerHTML = '<option>...</option>';
    const dr = await api(`/donemler?firmaNo=${encodeURIComponent(firmaNo)}`);
    if (dr.success && dr.data.length) {
        sel.innerHTML = dr.data.map((d) => `<option value="${esc(d.donemNo)}">${esc(d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo)}</option>`).join('');
        sel.value = dr.data[dr.data.length - 1].donemNo;     // en son dönem (otomatik)
    } else sel.innerHTML = '<option value="">dönem yok</option>';
}
$('pf_cancel').onclick = () => $('pf_form').classList.add('hidden');
$('pf_save').onclick = async () => {
    const err = $('pf_err');
    err.textContent = '';
    const body = {
        firmaNo: $('pf_firma').value, donemNo: $('pf_donem').value, label: $('pf_label').value.trim(),
        waAccount: $('pf_wa').value || null, copyFrom: $('pf_copy').value || null,
    };
    if (!body.firmaNo || !body.donemNo) { err.textContent = 'Firma ve dönem seçin.'; return; }
    $('pf_save').disabled = true;
    try {
        const res = await api('/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.success) { err.textContent = res.message || 'Eklenemedi.'; return; }
        $('pf_form').classList.add('hidden');
        await initProfilesView();
        await loadProfiles();
    } catch (e) { err.textContent = 'Hata: ' + e.message; }
    finally { $('pf_save').disabled = false; }
};

$('firmaSel').onchange = async () => { await saveContext($('firmaSel').value, state.donemNo); await loadCari(); };
$('searchBtn').onclick = loadCari;
$('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadCari(); });
// Canlı arama: yazdıkça (350ms bekleyerek) otomatik ara — Ara butonu kalktı.
let searchDebounce = null;
$('searchInput').addEventListener('input', () => { clearTimeout(searchDebounce); searchDebounce = setTimeout(loadCari, 350); });
$('onlySms').onchange = loadCari;
$('cariTypeSel').onchange = loadCari;
$('onlyBalance').onchange = loadCari;

async function loadCari() {
    if (!state.firmaNo) return;
    $('cariBody').innerHTML = `<tr><td colspan="4" class="muted" style="padding:18px">Yükleniyor...</td></tr>`;
    const search = encodeURIComponent($('searchInput').value.trim());
    const onlySms = $('onlySms').checked ? '1' : '0';
    const cariType = $('cariTypeSel').value || 'hepsi';
    const onlyBalance = $('onlyBalance').checked ? '1' : '0';
    const r = await api(`/cari?firmaNo=${state.firmaNo}&search=${search}&onlySmsGonder=${onlySms}&cariType=${cariType}&onlyWithBalance=${onlyBalance}&pageSize=1000`);
    if (!r.success) {
        $('cariBody').innerHTML = `<tr><td colspan="4" class="nophone" style="padding:18px">${r.message}</td></tr>`;
        return;
    }
    state.rows = r.data;
    state.cariLoadedAt = Date.now();
    renderCari();
    $('loadInfo').textContent = `${r.data.length} kayıt gösteriliyor${r.total > r.data.length ? ` (toplam ${r.total}, daraltmak için arayın)` : ''}`;
}

// Cari kart bilgileri günde 1 kez DB'den tazelenir (uygulama tray'de açık kalsa bile
// telefon/ünvan değişiklikleri en geç 24 saatte ekrana yansır). Seçimler korunur.
setInterval(() => {
    if (state.firmaNo && state.cariLoadedAt && Date.now() - state.cariLoadedAt > 24 * 60 * 60 * 1000) loadCari();
}, 60 * 60 * 1000);

// Cari tipi rozeti (FIRMATIPI bit-maskesi → etiket+renk).
const TIP_BADGE = {
    alici:     ['Alıcı', '#1d4ed8'],
    satici:    ['Satıcı', '#b45309'],
    her_ikisi: ['Alıcı+Satıcı', '#6d28d9'],
    diger:     ['Diğer', '#6b7280'],
};
function tipBadge(tip) {
    const x = TIP_BADGE[tip] || TIP_BADGE.diger;
    return ` <span class="tipbadge" style="background:${x[1]}" title="Cari tipi (FIRMATIPI): ${x[0]}">${x[0]}</span>`;
}
const fmtBakiye = (b) => b == null ? '' : ` <span class="bakiye ${b > 0 ? 'borc' : (b < 0 ? 'alacak' : '')}" title="Güncel bakiye (+ borç / − alacak)">${b.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₺</span>`;

function renderCari() {
    const body = $('cariBody');
    if (!state.rows.length) {
        body.innerHTML = `<tr><td colspan="4" class="muted" style="padding:18px">Kayıt yok.</td></tr>`;
        return;
    }
    body.innerHTML = '';
    for (const row of state.rows) {
        const tr = document.createElement('tr');
        const checked = state.selected.has(row.ind);
        if (checked) tr.classList.add('sel');
        tr.innerHTML = `
            <td class="c"><input type="checkbox" ${checked ? 'checked' : ''} ${row.phone ? '' : 'disabled'} /></td>
            <td>${esc(row.unvan)}${row.smsGonder ? ' <span class="smsbadge" title="SMS Gönder izni var (SMSGONDER)">SMS</span>' : ''}${tipBadge(row.tip)}${fmtBakiye(row.bakiye)}</td>
            <td class="muted">${esc(row.kod)}</td>
            <td>${row.phone ? `<span title="${esc(row.phoneRaw)}">${esc(row.phone)}</span>${row.valid ? '' : ' <span class="nophone">?</span>'}` : '<span class="nophone">telefon yok</span>'}</td>
        `;
        const cb = tr.querySelector('input');
        cb.onchange = () => toggleSelect(row, cb.checked, tr);
        body.appendChild(tr);
    }
    updateSelCount();
}

// phones = karttaki tüm geçerli numaralar ("tüm numaralara gönder" seçeneği için).
// firma = FIRMAADI ("Sayın {firma} müşterimiz"), smsGonder = SMS Gönder izni biti.
const selObj = (row) => ({ ind: row.ind, name: row.unvan, unvan: row.unvan, firma: row.firma || row.unvan, kod: row.kod, phone: row.phone, phones: row.phones || [], valid: row.valid, smsGonder: row.smsGonder });

function toggleSelect(row, on, tr) {
    if (on && row.phone) {
        state.selected.set(row.ind, selObj(row));
        tr && tr.classList.add('sel');
    } else {
        state.selected.delete(row.ind);
        tr && tr.classList.remove('sel');
    }
    updateSelCount();
}

$('selAll').onchange = (e) => {
    state.rows.forEach(row => { if (row.phone) state.selected.set(row.ind, selObj(row)); });
    if (!e.target.checked) state.rows.forEach(row => state.selected.delete(row.ind));
    renderCari();
};
$('selPage').onclick = () => { state.rows.forEach(row => { if (row.phone) state.selected.set(row.ind, selObj(row)); }); renderCari(); };
$('selClear').onclick = () => { state.selected.clear(); renderCari(); };

function updateSelCount() {
    $('selCount').textContent = state.selected.size;
    // "Temizle" yalnız seçim varken görünsün (ekranda gereksiz buton kalmasın).
    $('selClear').style.display = state.selected.size ? '' : 'none';
    updateEstimate();
}

// ═══════════════════════════════════════════════════════════════════════════
//  Mesaj / değişken / medya
// ═══════════════════════════════════════════════════════════════════════════
// ─── Mesaj taslağı editörü (tüm ekranlarda ortak) ────────────────────────────
// Metin kutusunun altına: insan diliyle alan etiketleri (tıkla → {alan} eklenir),
// isteğe bağlı "hazır metin" seçici ve WhatsApp balonu gibi canlı önizleme.
// Kullanıcı {firma} gibi kodları ezberlemek zorunda kalmaz; ne gideceğini görür.
const SAMPLE_TODAY = new Date().toLocaleDateString('tr-TR');
const TPL_FIELDS = {
    '{firma}': ['Müşteri adı', 'ÖRNEK TİCARET LTD.'],
    '{ad}': ['Müşteri adı', 'ÖRNEK TİCARET LTD.'],
    '{unvan}': ['Ünvan', 'ÖRNEK TİCARET LTD. ŞTİ.'],
    '{kod}': ['Cari kodu', 'M0001'],
    '{kodpar}': ['Cari kodu (parantezli)', ' (M0001)'],
    '{tutar}': ['Tutar', '12.500,00'],
    '{evrak}': ['Belge no', 'A-000123'],
    '{tarih}': ['Tarih', SAMPLE_TODAY],
    '{saat}': ['Saat', '14:30'],
    '{bakiye}': ['Bakiye', '48.300,00'],
    '{kalan}': ['Kalan', '48.300,00'],
    '{durum}': ['Borç/Alacak', 'Borç'],
    '{belge}': ['Belge türü', 'Satış Faturası'],
    '{firmaadi}': ['Firmanızın adı', 'Firmanız'],
    '{eskiTutar}': ['Eski tutar', '10.000,00'],
    '{yeniTutar}': ['Yeni tutar', '12.500,00'],
    '{gecikmeGun}': ['Gecikme günü', '15'],
    '{enEskiVade}': ['En eski vade', SAMPLE_TODAY],
    '{tur}': ['Çek/Senet', 'Çek'],
    '{yon}': ['Alınan/Verilen', 'Alınan'],
    '{belgeno}': ['Çek/senet no', '1234567'],
    '{banka}': ['Banka', 'AKBANK'],
    '{taksit}': ['Visa taksiti', '3/6. taksit'],
    '{vade}': ['Vade tarihi', SAMPLE_TODAY],
    '{gun}': ['Kalan gün', '3'],
    '{adet}': ['Belge sayısı', '4'],
    '{toplam}': ['Toplam tutar', '85.000,00'],
    '{liste}': ['Belge listesi', '• Çek 1234567 — Vade: ' + SAMPLE_TODAY + ' (3 gün kaldı) — 125.000,00 TL'],
};

function renderSample(text, overrides) {
    let s = String(text || '').replace(/\{[a-zA-Z]+\}/g, (tok) => {
        const k = Object.keys(TPL_FIELDS).find(x => x.toLowerCase() === tok.toLowerCase());
        if (overrides && k && overrides[k] != null) return overrides[k];
        return k ? TPL_FIELDS[k][1] : tok;
    });
    // {a|b|c} spintax'ında ilk seçeneği göster.
    s = s.replace(/\{([^{}]*\|[^{}]*)\}/g, (_m, g) => g.split('|')[0]);
    return s;
}

// ta: textarea · fields: ['{firma}', ...]
// opts: { presets: [{t, v}], overrides: {'{kalan}': '3 gün kaldı'}, labels: {'{kalan}': 'Kalan süre'}, caption }
// Aynı kutuya ikinci kez çağrılırsa yalnız önizlemeyi tazeler (yükleme sonrası değer değişti).
function mountTemplateEditor(ta, fields, opts) {
    if (!ta) return;
    if (ta._tplRefresh) { ta._tplRefresh(); return; }
    opts = opts || {};
    const labelOf = (f) => (opts.labels && opts.labels[f]) || TPL_FIELDS[f][0];

    const tools = document.createElement('div');
    tools.className = 'tpl-tools';
    const seen = new Set();
    tools.innerHTML = '<span class="tpl-label">Ekle:</span>' + fields
        .filter(f => TPL_FIELDS[f] && !seen.has(labelOf(f)) && seen.add(labelOf(f)))
        .map(f => `<span class="chip" data-tok="${f}" title="${f}">${esc(labelOf(f))}</span>`).join('');
    if (opts.presets && opts.presets.length) {
        const sel = document.createElement('select');
        sel.className = 'tpl-preset';
        sel.innerHTML = '<option value="">Hazır metin seç…</option>' +
            opts.presets.map((p, i) => `<option value="${i}">${esc(p.t)}</option>`).join('');
        sel.onchange = () => {
            const p = opts.presets[+sel.value];
            sel.value = '';
            if (!p) return;
            if (ta.value.trim() && !confirm('Mevcut metin hazır metinle değiştirilsin mi?')) return;
            ta.value = p.v;
            refresh();
        };
        tools.appendChild(sel);
    }
    const cap = document.createElement('div');
    cap.className = 'bubble-cap';
    cap.textContent = 'Müşteri böyle görecek';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const refresh = () => { bubble.textContent = renderSample(ta.value, opts.overrides); };
    tools.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-tok]');
        if (!chip) return;
        const pos = ta.selectionStart ?? ta.value.length;
        const tok = chip.dataset.tok;
        ta.value = ta.value.slice(0, pos) + tok + ta.value.slice(ta.selectionEnd ?? pos);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = pos + tok.length;
        refresh();
    });
    ta.addEventListener('input', refresh);
    ta._tplRefresh = refresh;
    ta.after(tools, cap, bubble);
    if (opts.caption) cap.textContent = opts.caption;
    refresh();
}

$('mediaInput').onchange = () => {
    const f = $('mediaInput').files[0];
    const box = $('mediaPreview');
    box.innerHTML = '';
    if (!f) return;
    const url = URL.createObjectURL(f);
    if (f.type.startsWith('image/')) box.innerHTML = `<img src="${url}" />`;
    else if (f.type.startsWith('video/')) box.innerHTML = `<video src="${url}" controls></video>`;
    else box.innerHTML = `<span class="muted">${esc(f.name)}</span>`;
    updateEstimate();
};

function getPacing() {
    return {
        minDelayMs: Math.max(1, +$('p_min').value) * 1000,
        maxDelayMs: Math.max(+$('p_min').value + 1, +$('p_max').value) * 1000,
        batchSize: Math.max(1, +$('p_batch').value),
        dailyCap: Math.max(1, +$('p_cap').value),
        batchPauseMinMs: Math.max(1, +$('p_pmin').value) * 1000,
        batchPauseMaxMs: Math.max(+$('p_pmin').value + 1, +$('p_pmax').value) * 1000,
        simulateTyping: $('p_typing').checked,
        verifyOnWhatsApp: $('p_verify').checked,
        shuffle: $('p_shuffle').checked,
    };
}

// "Tüm numaralara gönder" açıksa hedef sayısı = seçili carilerin numara toplamı.
function countBulkTargets() {
    if (!$('bulkAllPhones').checked) return state.selected.size;
    let n = 0;
    state.selected.forEach(r => { n += (r.phones && r.phones.length) ? r.phones.length : 1; });
    return n;
}

function updateEstimate() {
    const n = Math.min(countBulkTargets(), +$('p_cap').value);
    if (!n) { $('estimate').textContent = ''; return; }
    const p = getPacing();
    const avgDelay = (p.minDelayMs + p.maxDelayMs) / 2;
    const batches = Math.floor(n / p.batchSize);
    const avgPause = (p.batchPauseMinMs + p.batchPauseMaxMs) / 2;
    const totalMs = n * avgDelay + batches * avgPause;
    const min = Math.round(totalMs / 60000);
    $('estimate').textContent = `~${n} mesaj, tahmini süre ~${min} dakika (bot koruması gecikmeleriyle).`;
}
['p_min', 'p_max', 'p_batch', 'p_cap', 'p_pmin', 'p_pmax'].forEach(id => $(id).oninput = updateEstimate);
$('bulkAllPhones').onchange = updateEstimate;

// ─── DUR listesi: toplu mesajdan çıkanlar ─────────────────────────────────────
async function loadOptout() {
    let r;
    try { r = await api('/optout'); } catch { return; }
    if (!r || !r.success) return;
    const n = r.count || 0;
    const list = $('optoutList');
    list.innerHTML = (r.list || []).map(x => `<div class="logline">
        <span>${esc(x.phone)} <span class="muted">— ${new Date(x.at).toLocaleString('tr-TR')}${x.source === 'manual' ? ' · elle eklendi' : ''}</span></span>
        <button class="btn ghost sm" data-optout-remove="${esc(x.phone)}">Listeden çıkar</button>
    </div>`).join('');
    if (!n) list.classList.add('hidden');
    $('optoutInfo').innerHTML = n
        ? `DUR listesinde <b>${n}</b> kişi — toplu mesaj bu kişilere gitmez. <a href="#" id="optoutToggle">${list.classList.contains('hidden') ? 'Listeyi göster' : 'Gizle'}</a>`
        : 'Müşteri tek kelime <b>DUR</b> yazarsa toplu mesaj listesinden çıkar, <b>BAŞLA</b> yazarsa geri döner.';
    const toggle = $('optoutToggle');
    if (toggle) toggle.onclick = (ev) => {
        ev.preventDefault();
        list.classList.toggle('hidden');
        toggle.textContent = list.classList.contains('hidden') ? 'Listeyi göster' : 'Gizle';
    };
}

$('optoutList').onclick = async (ev) => {
    const phone = ev.target.dataset && ev.target.dataset.optoutRemove;
    if (!phone) return;
    if (!confirm(`${phone} DUR listesinden çıkarılsın mı?\nBu kişiye yeniden toplu mesaj gidebilir.`)) return;
    await api('/optout/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) });
    loadOptout();
};
loadOptout();

// ═══════════════════════════════════════════════════════════════════════════
//  WhatsApp durum / QR
// ═══════════════════════════════════════════════════════════════════════════
function startWaPolling() {
    if (state.waPollTimer) clearInterval(state.waPollTimer);
    pollWa();
    state.waPollTimer = setInterval(pollWa, 4000);
}

async function pollWa() {
    try {
        const r = await api('/wa/status');
        state.waReady = r.ready;
        const dot = $('waDot');
        const label = $('waLabel');
        // Çok numara: kaç hat bağlı, sidebar'da görünsün ("3/4 numara bağlı").
        const multi = !r.relay && !r.cloud && (r.total || 0) > 1;
        if (r.ready && multi) { dot.className = 'dot on'; label.textContent = `${r.readyCount}/${r.total} numara bağlı`; }
        else if (r.ready) { dot.className = 'dot on'; label.textContent = r.relay ? 'Ana PC üzerinden bağlı' : (r.cloud ? 'Cloud API bağlı' : 'WhatsApp bağlı'); }
        else if (multi) { dot.className = 'dot wait'; label.textContent = `0/${r.total} numara — QR bekliyor`; }
        else if (r.relay) { dot.className = 'dot wait'; label.textContent = 'Ana PC bekleniyor'; }
        else if (r.cloud) { dot.className = 'dot wait'; label.textContent = 'Cloud API hatası'; }
        else if (r.hasQr) { dot.className = 'dot wait'; label.textContent = 'QR bekliyor'; }
        else { dot.className = 'dot wait'; label.textContent = 'Bağlanıyor...'; }

        // QR modal açıksa içeriği güncelle
        if (!$('waModal').classList.contains('hidden')) renderWaModal(r);
        // Ban uyarı eşiği aşıldıysa devam-onayı popup'ı (çok numarada hangi hat olduğu yazılır).
        const warned = (r.accounts || []).find((a) => a.antiban && a.antiban.warnPending);
        handleWarn(r.antiban, warned ? warned.label : null);
    } catch { /* yok say */ }
}

// ─── Ban uyarısı (devam onayı) ────────────────────────────────────────────────
// Hesabın günlük toplamı uyarı eşiğini aşınca (antiban.warnPending) popup çıkar.
// Evet → sunucuya onay (o kata) → gönderim sürer. Hayır → 30 dk ertele (otomatik
// gönderim zaten duraklı kalır; gün dönünce ya da onayla sürer).
let warnSnoozeUntil = 0;
function handleWarn(ab, accLabel) {
    if (!ab || !ab.warnPending) return;
    if (Date.now() < warnSnoozeUntil) return;
    const modal = $('warnModal');
    if (!modal.classList.contains('hidden')) return;
    const who = accLabel ? `"${accLabel}" hattından` : 'Bu numaradan';
    $('warnMsg').textContent = `${who} bugün ${ab.daySent ?? '?'} mesaj gönderildi (uyarı eşiği ${ab.warnAt}). Göndermeye devam edilsin mi?`;
    modal.classList.remove('hidden');
}
$('warnGo').onclick = async () => {
    $('warnModal').classList.add('hidden');
    warnSnoozeUntil = 0;
    try { await api('/antiban/ack', { method: 'POST' }); } catch { /* yok say */ }
    pollWa();
};
$('warnStop').onclick = () => {
    $('warnModal').classList.add('hidden');
    warnSnoozeUntil = Date.now() + 30 * 60 * 1000; // 30 dk tekrar sorma
};

function renderWaModal(r) {
    const c = $('waContent');
    const pendingCount = Math.max(0, Number(r.pending && r.pending.total) || 0);
    const clearPendingBtn = $('waClearPending');
    clearPendingBtn.dataset.count = String(pendingCount);
    clearPendingBtn.textContent = pendingCount
        ? `Birikmiş mesajları temizle (${pendingCount})`
        : 'Birikmiş mesajları temizle';
    clearPendingBtn.classList.toggle('hidden', pendingCount === 0);
    // Numara ekleme/havuz açıklaması yalnız Yerel modda anlamlı (relay/cloud'da QR yok).
    $('waPoolHint').style.display = 'none';
    $('waAdd').style.display = 'none';
    if (r.relay) {
        // Relay modu: bu PC kendi WhatsApp'ını açmaz; durum ana PC'den gelir. QR yok.
        c.innerHTML = r.ready
            ? `<p style="color:var(--primary); font-weight:600">✓ Ana PC üzerinden bağlı</p><p class="muted">${r.me ? r.me.split(':')[0].split('@')[0] : ''}</p><p class="muted" style="margin-top:8px">Bu bilgisayar Relay modunda — gönderim ana PC'ye yollanır.</p>`
            : `<p class="nophone">${esc(r.error || 'Ana PC bekleniyor')}</p><p class="muted" style="margin-top:8px">Ana PC açık ve WhatsApp bağlı olmalı. Adres/token için Ayarlar → WhatsApp Gönderim Modu.</p>`;
        return;
    }
    if (r.cloud) {
        // Cloud API modu: Baileys yok, QR yok. Durum Meta'dan gelir; gelen mesajlar
        // ('vega' yolunda) Vega sunucusundan çekilip altta listelenir.
        const info = (r.cloud && typeof r.cloud === 'object') ? r.cloud : null;
        const head = r.ready
            ? `<p style="color:var(--primary); font-weight:600">✓ Cloud API bağlı (resmî kanal)</p>
               <p class="muted">${esc((info && info.displayPhone) || r.me || '')}${info && info.name ? ' · ' + esc(info.name) : ''}</p>
               <p class="muted" style="margin-top:8px">${info && info.quality ? 'Kalite: ' + esc(info.quality) + ' · ' : ''}${info && info.tier ? 'Kademe: ' + esc(info.tier) : ''}</p>`
            : `<p class="nophone">${esc(r.error || 'Cloud API hazır değil')}</p><p class="muted" style="margin-top:8px">Ayarlar → WhatsApp Gönderim Modu → Cloud API alanlarını kontrol edin.</p>`;
        // 4 sn'lik yoklamada yalnız başlık değişince yeniden çiz — liste kaydırması bozulmasın.
        if (c.dataset.cloudHead !== head || !$('cloudInboxList')) {
            c.innerHTML = `${head}
                <div class="cloudInbox">
                    <div class="cloudInboxTitle">Gelen mesajlar <span class="muted" id="cloudInboxState"></span></div>
                    <div id="cloudInboxList" class="cloudInboxList"><div class="muted" style="padding:8px">Yükleniyor...</div></div>
                </div>`;
            c.dataset.cloudHead = head;
        }
        refreshCloudInbox();
        return;
    }
    // ─── Yerel mod: her numara için ayrı kart (QR'lar AYNI ANDA görünür) ───
    const accs = Array.isArray(r.accounts) && r.accounts.length ? r.accounts : null;
    if (accs) { $('waPoolHint').style.display = ''; $('waAdd').style.display = ''; }
    if (!accs) {
        // Eski/tekil yanıt (sunucu güncellenmemişse) — geri düşüş.
        if (r.ready) c.innerHTML = `<p style="color:var(--primary); font-weight:600">✓ WhatsApp bağlı</p><p class="muted">${r.me ? r.me.split(':')[0] : ''}</p>`;
        else if (r.qrImage) c.innerHTML = `<img src="${r.qrImage}" alt="QR" /><p class="muted" style="margin-top:10px">Telefonda WhatsApp → Bağlı Cihazlar → Cihaz Bağla</p>`;
        else if (r.error) c.innerHTML = `<p class="nophone">${esc(r.error)}</p><p class="muted">Yeniden deneniyor...</p>`;
        else c.innerHTML = `<p class="muted">Bağlanıyor / QR hazırlanıyor...</p>`;
        return;
    }
    c.innerHTML = `<div class="waCards">${accs.map((a) => renderWaCard({ ...a, _firmsKnown: !!state.explicit })).join('')}</div>`;
}

// Cloud API gelen kutusu (Vega sunucusundan çekilen son mesajlar). Liste yalnız
// içerik değişince yeniden çizilir; durum satırı her seferinde tazelenir.
let cloudInboxBusy = false;
async function refreshCloudInbox() {
    if (cloudInboxBusy) return;
    cloudInboxBusy = true;
    try {
        const r = await api('/cloud/inbox');
        const list = $('cloudInboxList'), st = $('cloudInboxState');
        if (!list || !st || !r || !r.success) return;
        st.textContent = !r.active
            ? '· yalnız "Vega sunucusu üzerinden" bağlantıda alınır'
            : r.lastError ? `· ⚠ yoklanamadı: ${r.lastError}`
                : r.lastPollAt ? `· son yoklama ${new Date(r.lastPollAt).toLocaleTimeString('tr-TR')}` : '· yoklama başlıyor';
        const html = (r.messages || []).slice(0, 50).map((m) => `
            <div class="logline">
                <span><b>${esc(m.name || m.phone || '?')}</b> <span class="muted">${esc(m.name ? (m.phone || '') : '')}</span><br>${esc(m.text || '')}</span>
                <span class="muted" style="white-space:nowrap; font-size:12px; text-align:right">${esc(new Date(m.at).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))}${m.ai ? `<br>${esc(m.ai)}` : ''}</span>
            </div>`).join('') || '<div class="muted" style="padding:8px">Henüz gelen mesaj yok.</div>';
        if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
    } catch { /* yok say */ } finally {
        cloudInboxBusy = false;
    }
}

// Electron'da window.prompt() YOKTUR — çağrılırsa hata atar ve düğme sessizce
// ölür. Metin sormak için kendi modalımızı kullanırız. İptalde null döner.
function askText(title, label, defVal) {
    return new Promise((resolve) => {
        const modal = $('askModal'), inp = $('askInput');
        $('askTitle').textContent = title || 'Bilgi';
        $('askLabel').textContent = label || 'Değer';
        inp.value = defVal || '';
        modal.classList.remove('hidden');
        setTimeout(() => { inp.focus(); inp.select(); }, 50);
        const okB = $('askOk'), cancelB = $('askCancel');
        const cleanup = () => {
            okB.removeEventListener('click', onOk);
            cancelB.removeEventListener('click', onCancel);
            inp.removeEventListener('keydown', onKey);
        };
        const finish = (v) => { modal.classList.add('hidden'); cleanup(); resolve(v); };
        const onOk = () => finish(inp.value);
        const onCancel = () => finish(null);
        const onKey = (e) => { if (e.key === 'Enter') onOk(); else if (e.key === 'Escape') onCancel(); };
        okB.addEventListener('click', onOk);
        cancelB.addEventListener('click', onCancel);
        inp.addEventListener('keydown', onKey);
    });
}

// Tek hesap kartı: ad, durum, QR (bağlı değilse), gönderim sayacı, düğmeler.
function renderWaCard(a) {
    const phone = a.me ? String(a.me).split(':')[0].split('@')[0] : '';
    const ab = a.antiban || null;
    let body, state, stateCls;
    if (a.ready) {
        state = '✓ Bağlı'; stateCls = 'ok';
        const cap = ab && ab.dailyCap != null ? ` / ${ab.dailyCap}` : '';
        const sent = ab && ab.daySent != null ? ab.daySent : (a.daySent || 0);
        body = `<p class="waMe">${esc(phone)}</p>
                <p class="muted" style="font-size:12px">Bugün: <b>${sent}</b>${cap} mesaj${ab && ab.warmup ? ` · ısınma günü ${ab.dayIndex + 1}` : ''}${a.engine === 'v7' ? ' · yeni motor' : ''}</p>`;
    } else if (a.forbidden) {
        state = 'Kısıtlandı (403)'; stateCls = 'bad';
        const until = new Date(a.forbidden.until).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        body = `<p class="nophone" style="font-size:12.5px">WhatsApp bu numarayı kısıtladı. Otomatik bağlanma durduruldu; numarayı dövmemek için ${esc(until)} öncesi tekrar denenmez.</p>
                <p class="muted" style="font-size:12px">Telefonda WhatsApp'ı kontrol edin. "Sıfırla"ya basmayın — yeni QR yeni cihaz demek.</p>`;
    } else if (a.qrImage) {
        state = 'QR bekliyor'; stateCls = '';
        body = `<img src="${a.qrImage}" alt="QR" />
                <p class="muted" style="font-size:12px">WhatsApp → Bağlı Cihazlar → Cihaz Bağla</p>`;
    } else if (a.error) {
        state = 'Hata'; stateCls = 'bad';
        body = `<p class="nophone" style="font-size:12.5px">${esc(a.error)}</p>`;
    } else {
        state = 'Bağlanıyor...'; stateCls = '';
        body = `<p class="muted" style="font-size:12.5px">QR hazırlanıyor</p>`;
    }
    const cooldown = ab && ab.cooldownUntil
        ? `<p class="waState bad">⏸ Soğuma: ${esc(ab.cooldownReason || 'ban şüphesi')}</p>
           <button class="btn ghost sm" data-wa="clearCooldown" data-id="${esc(a.id)}" style="margin-top:4px">Ban uyarısını kaldır (riski kabul et)</button>`
        : '';
    // Çok firma: bu hattan hangi firma(lar) gönderiyor? (Firmalar sekmesinde atanır.)
    const firms = Array.isArray(a.profiles) ? a.profiles : [];
    const firmsLine = firms.length
        ? `<div class="waFirms">Firma: <b>${firms.map((f) => esc(f.label) + (f.enabled ? '' : ' (kapalı)')).join(', ')}</b>${firms.length > 1 ? ' · ortak hat' : ''}</div>`
        : (a._firmsKnown ? '<div class="waFirms">Hiçbir firmaya bağlı değil</div>' : '');
    return `<div class="waCard ${a.ready ? 'on' : ''}">
        <div class="waName"><span class="dot ${a.ready ? 'on' : 'wait'}"></span>${esc(a.label || a.id)}</div>
        ${firmsLine}
        <div class="waState ${stateCls}">${esc(state)}</div>
        ${body}
        ${cooldown}
        <div class="waActs">
            <button class="btn ghost sm" data-wa="rename" data-id="${esc(a.id)}">Ad</button>
            ${a.forbidden ? `<button class="btn ghost sm" data-wa="resume" data-id="${esc(a.id)}">Yeniden bağlan</button>` : ''}
            <button class="btn ghost sm" data-wa="refresh" data-id="${esc(a.id)}">Sıfırla</button>
            ${a.id === 'main' ? '' : `<button class="btn ghost sm" data-wa="remove" data-id="${esc(a.id)}">Kaldır</button>`}
        </div>
    </div>`;
}

// Kart düğmeleri delege edilir (kartlar her yoklamada yeniden çizilir; ad metni
// kesme işareti içerse bile inline onclick gibi kırılmaz).
$('waContent').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-wa]');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    const card = btn.closest('.waCard');
    const label = card ? (card.querySelector('.waName')?.textContent || id).trim() : id;
    if (btn.dataset.wa === 'rename') waRenameAcc(id);
    else if (btn.dataset.wa === 'refresh') waRefreshAcc(id);
    else if (btn.dataset.wa === 'remove') waRemoveAcc(id, label);
    else if (btn.dataset.wa === 'clearCooldown') waClearCooldown(id, label);
    else if (btn.dataset.wa === 'resume') waResumeAcc(id, label);
});

// Ban-şüphesi soğumasını elle kaldır. WhatsApp numarayı flaglemişse mesajlar yine
// reddedilebilir ya da hesap tamamen kapanabilir; onay metni bunu açıkça belirtir.
async function waClearCooldown(id, label) {
    if (!confirm(`"${label}" numarasında ban koruması ELLE kaldırılacak.\n\nWhatsApp bu numarayı gerçekten flaglemiş olabilir — devam edilirse hesap tamamen kapanabilir. Bu riski kabul ediyor musunuz?`)) return;
    try {
        const r = await api('/antiban/clear-cooldown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: id }) });
        if (!r.success) alert(r.message || 'Kaldırılamadı.');
    } catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 400);
}

// Üç otomatik gönderim kaynağındaki eski kuyrukları tek kullanıcı işlemiyle boşalt.
$('waClearPending').onclick = async () => {
    const btn = $('waClearPending');
    const count = Math.max(0, Number(btn.dataset.count) || 0);
    if (!count) return;
    if (!confirm(`${count} adet geçmişte gönderilemeyen mesaj kalıcı olarak silinecek.\n\nBu işlem geri alınamaz. Devam edilsin mi?`)) return;
    btn.disabled = true;
    try {
        const r = await api('/pending/clear', { method: 'POST' });
        if (!r.success) alert(r.message || 'Birikmiş mesajlar temizlenemedi.');
        else alert(`${r.cleared || 0} birikmiş mesaj temizlendi.`);
        await Promise.allSettled([pollWa(), refreshWatcherLog(), refreshSiparisLog(), refreshVadeLog()]);
    } catch (e) {
        alert('Hata: ' + e.message);
    } finally {
        btn.disabled = false;
    }
};

// 403 sonrası elle yeniden bağlan: oturum silinmez, QR gerekmez. Numara hâlâ
// kısıtlıysa yine 403 gelir ve 24 saatlik bekleme yenilenir.
async function waResumeAcc(id, label) {
    if (!confirm(`"${label}" numarası yeniden bağlanacak.\n\nYalnız telefonda WhatsApp'ın normal açıldığını gördüyseniz devam edin. Kısıtlı numaraya tekrar tekrar bağlanmak hesabın tamamen kapanmasına yol açabilir. Devam?`)) return;
    try {
        const r = await api(`/wa/accounts/${id}/resume`, { method: 'POST' });
        if (!r.success) alert(r.message || 'Bağlanılamadı.');
    } catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 1200);
}

// Oturumu sıfırla: o numaranın auth'u silinir, yeni QR çıkar. Diğer numaralar etkilenmez.
async function waRefreshAcc(id) {
    if (!confirm('Bu numaranın oturumu sıfırlanacak, yeni QR çıkacak. Devam?')) return;
    try { await api(`/wa/accounts/${id}/refresh`, { method: 'POST' }); } catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 1200);
}

// Numarayı tamamen kaldır (oturum kapanır, eşlemeleri silinir).
async function waRemoveAcc(id, label) {
    if (!confirm(`"${label}" numarası kaldırılacak. Bu hattaki oturum kapanır ve müşteri eşlemeleri silinir. Devam?`)) return;
    try {
        const r = await api(`/wa/accounts/${id}`, { method: 'DELETE' });
        if (!r.success) alert(r.message || 'Kaldırılamadı.');
    } catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 800);
}

async function waRenameAcc(id) {
    const label = await askText('Numara Adı', 'Ad (ör. Satış hattı)', '');
    if (label == null) return;
    try { await api(`/wa/accounts/${id}/rename`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) }); }
    catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 400);
}

$('waBtn').onclick = () => { $('waModal').classList.remove('hidden'); pollWa(); };
$('waClose').onclick = () => $('waModal').classList.add('hidden');
// Yeni numara: hemen kendi QR'ını üretmeye başlar; mevcut bağlantılar bozulmaz.
$('waAdd').onclick = async () => {
    const label = await askText('Yeni Numara', 'Numara adı (ör. 2. Numara / Satış hattı)', '');
    if (label == null) return;
    try {
        const r = await api('/wa/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
        if (!r.success) alert(r.message || 'Eklenemedi.');
    } catch (e) { alert('Hata: ' + e.message); }
    setTimeout(pollWa, 1000);
};
// ═══════════════════════════════════════════════════════════════════════════
//  Ayarlar modalı (SQL bağlantısı + varsayılan firma/dönem — en başa dönmez)
// ═══════════════════════════════════════════════════════════════════════════
$('settingsBtn').onclick = openSettings;
$('set_close').onclick = () => $('settingsModal').classList.add('hidden');

async function openSettings() {
    $('set_err').textContent = '';
    $('set_testResult').style.display = 'none';
    $('set_pass').value = '';
    try {
        const r = await api('/settings/db');
        if (r.db) {
            $('set_server').value = r.db.server || '';
            $('set_port').value = r.db.port || '1433';
            $('set_db').value = r.db.database || '';
            $('set_user').value = r.db.username || '';
        }
    } catch { /* yok say */ }
    try {
        const sw = await api('/send-window');
        if (sw.success && sw.window) {
            $('sw_enabled').checked = sw.window.enabled !== false;
            $('sw_start').value = sw.window.start || '10:00';
            $('sw_end').value = sw.window.end || '20:00';
            const days = Array.isArray(sw.window.days) ? sw.window.days : [1, 2, 3, 4, 5, 6];
            [0, 1, 2, 3, 4, 5, 6].forEach(d => { const el = $('sw_day_' + d); if (el) el.checked = days.includes(d); });
        }
    } catch { /* yok say */ }
    try {
        const ab = await api('/antiban');
        if (ab.success) {
            $('abg_dailyCap').value = ab.limits.userDailyCap || '';
            $('ab_warnAt').value = (ab.limits.warnAt != null) ? ab.limits.warnAt : 120;
            $('ab_guardEnabled').checked = !!(ab.guard && ab.guard.enabled);
            $('ab_noReplyLimit').value = (ab.guard && ab.guard.noReplyLimit) || 6;
            // 7 / 14 / 0 seçilir; elle yazılmış başka bir değer (eski sürüm) listeye eklenip korunur.
            const rd = String((ab.guard && ab.guard.reinstateDays != null) ? ab.guard.reinstateDays : 7);
            const rdSel = $('ab_reinstateDays');
            if (![...rdSel.options].some(o => o.value === rd)) rdSel.add(new Option(`${rd} günde bir`, rd));
            rdSel.value = rd;
            $('ab_askSave').checked = !!(ab.guard && ab.guard.askSaveContact);
            const eng = ab.engage || {};
            $('ab_engInfo').textContent = `İzlenen ${eng.tracked || 0} numara · susturulan ${eng.suspendedCount || 0}` + (eng.reinstateDays ? ` · ${eng.reinstateDays} günde bir tek mesajla denenir` : '');
        }
    } catch { /* yok say */ }
    try {
        const w = await api('/settings/wa');
        if (w.success) {
            $('set_waMode').value = w.mode || 'local';
            $('set_waEngine').value = w.engine === 'v7' ? 'v7' : 'v6';
            $('set_relayTarget').value = w.relayTarget || '';
            $('set_relayToken').value = '';
            $('set_relayToken').placeholder = w.hasToken ? '(kayıtlı — değişmeyecekse boş bırak)' : 'ortak gizli parola';
            const c = w.cloud || {};
            $('set_cloudVia').value = c.via || 'vega';
            $('set_cloudPhoneId').value = c.phoneNumberId || '';
            $('set_cloudApiVersion').value = c.apiVersion || 'v21.0';
            $('set_cloudToken').value = '';
            $('set_cloudToken').placeholder = c.hasToken ? '(kayıtlı — değişmeyecekse boş bırak)' : 'EAAG... (System User kalıcı anahtarı)';
            $('set_cloudTplName').value = c.templateName || '';
            $('set_cloudTplLang').value = c.templateLang || 'tr';
            $('set_cloudTplParams').value = (c.templateParamCount != null) ? c.templateParamCount : 1;
            $('set_cloudTplMode').value = c.templateMode || 'auto';
            $('set_cloudTplDoc').checked = !!c.templateDocHeader;
            $('set_cloudUseStd').checked = c.useStandardTemplates !== false;
            toggleRelayFields();
            const wr = $('set_waResult');
            if (w.mode === 'cloud' && c.status) {
                wr.style.display = ''; wr.className = c.status.ready ? 'hint ok' : 'err';
                wr.textContent = c.status.ready
                    ? `✓ Cloud API bağlı (${(c.status.cloud && c.status.cloud.displayPhone) || c.status.me})`
                    : ('Cloud API: ' + (c.status.error || 'bekleniyor'));
            } else if (w.relay) {
                wr.style.display = ''; wr.className = w.relay.ready ? 'hint ok' : 'hint';
                wr.textContent = w.relay.ready
                    ? `✓ Ana PC bağlı (${(w.relay.me || '').split(':')[0].split('@')[0]})`
                    : ('Ana PC: ' + (w.relay.error || 'bekleniyor'));
            } else { wr.style.display = 'none'; }
        }
    } catch { /* yok say */ }
    await loadEfatura();
    await loadSettingsFirmalar();
    // Firma bilgileri (ekstre başlığı/logo) artık burada: açılırken yüklenir.
    try { await initFirmaView(); } catch (e) { console.error('firma bilgileri yüklenemedi:', e); }
    // AI Oto-Yanıt satırı: açık/kapalı durumu özette.
    try {
        const ai = await api('/aibot');
        const sum = $('set_aiSum');
        if (sum && ai && ai.success) sum.textContent = (ai.config && ai.config.enabled) ? 'Açık' : 'Kapalı';
    } catch { /* yok say */ }
    updateProfilesTab();
    $('settingsModal').classList.remove('hidden');
}
// Ayarlar'dan tam sayfa ekranlara geçiş: önce Ayarlar kapanır.
$('set_aiOpen').onclick = () => { $('settingsModal').classList.add('hidden'); showView('viewAiBot', 'AI Oto-Yanıt'); };
$('set_pfOpen').onclick = () => { $('settingsModal').classList.add('hidden'); showView('viewProfiles', 'Firmalar'); };

// e-Fatura PDF: yalnız entegrasyon kuruluysa görünür; varsayılan kapalı.
// Ekran dört durum satırından oluşur (program / e-Fatura dizaynı / e-Arşiv dizaynı / kurulum);
// eksik olan satırın yanında tek düğme çıkar.
let efState = null;

function efRow(id, ok, text) {
    const el = $(id);
    el.classList.toggle('ok', ok === true);
    el.classList.toggle('bad', ok === false);
    el.querySelector('.ef-val').textContent = text;
}

// Birden fazla firmada e-Fatura çalışıyorsa dizayn Firmalar ekranından, firma başına seçilir.
function efMulti(ef) { return !!(ef && Array.isArray(ef.contexts) && ef.contexts.length > 1); }

// Açma kutusu işaretliyken eksik adım varsa net uyarı; engellemez.
function efRenderWarn() {
    const ef = efState;
    const lines = [];
    if (ef && $('ef_enabled').checked) {
        const dz = ef.designReady || {};
        if (!ef.consoleFound) lines.push('Vega e-Fatura programı bulunamadı. Faturalar gönderilmez.');
        if (efMulti(ef)) {
            // Çok firma: dizayn firma başına; eksik olan firma adıyla yazılır.
            for (const c of ef.contexts) {
                const d = c.designReady || {};
                if (!d.invoice) lines.push(`Firma ${c.firmaNo || '?'}: dizayn seçilmeden faturalar gönderilmez.`);
                else if (!d.earchive) lines.push(`Firma ${c.firmaNo || '?'}: e-Arşiv dizaynı seçilmeden e-Arşiv faturaları gönderilmez.`);
            }
        } else if (!dz.invoice) lines.push('Dizayn seçilmeden faturalar gönderilmez.');
        else if (!dz.earchive) lines.push('e-Arşiv dizaynı seçilmeden e-Arşiv faturaları gönderilmez.');
        if (ef.task === 'kurulum-gerekli') lines.push('Kurulum tamamlanmadan faturalar gönderilmez.');
    }
    const w = $('ef_warn');
    w.style.whiteSpace = 'pre-line';
    w.textContent = lines.join('\n');
    return lines.length;
}

async function loadEfatura() {
    $('ef_result').style.display = 'none';
    try {
        const r = await api('/integrations');
        const ef = r.success && (r.data || []).find(x => x.id === 'efatura');
        $('ef_wrap').classList.toggle('hidden', !ef);
        if (!ef) return;
        efState = ef;
        $('ef_enabled').checked = !!ef.enabled;
        $('ef_test').checked = !!ef.testPhone;
        if (ef.testPhone) { $('ef_testPhone').value = ef.testPhone; $('ef_adv').open = true; }
        toggleEfTest();

        const dz = ef.designReady || {};
        efRow('ef_rConsole', !!ef.consoleFound, ef.consoleFound ? 'bulundu' : 'bulunamadı');
        efRow('ef_rInvoice', !!dz.invoice, dz.invoice ? 'hazır' : 'seçilmedi');
        efRow('ef_rEarchive', !!dz.earchive, dz.earchive ? 'hazır' : 'seçilmedi');
        const multi = efMulti(ef);
        $('ef_rInvoice').classList.toggle('hidden', multi);
        $('ef_rEarchive').classList.toggle('hidden', multi);
        $('ef_multiNote').classList.toggle('hidden', !multi);
        for (const [btn, ready] of [['ef_pickInvoice', dz.invoice], ['ef_pickEarchive', dz.earchive]]) {
            $(btn).textContent = ready ? 'Değiştir' : 'Dizayn seç';
            $(btn).classList.toggle('green', !ready);
            $(btn).classList.toggle('ghost', !!ready);
        }
        const tk = ef.task;
        efRow('ef_rTask', tk === 'hazir' ? true : (tk === 'kurulum-gerekli' ? false : null),
            tk === 'hazir' ? 'hazır' : (tk === 'kurulum-gerekli' ? 'eksik' : 'kontrol ediliyor'));
        $('ef_setup').classList.toggle('hidden', tk !== 'kurulum-gerekli');

        const missing = efRenderWarn();
        $('ef_sum').textContent = (ef.enabled ? 'açık' : 'kapalı')
            + (ef.enabled && missing ? ' · eksik var' : '') + (ef.testPhone ? ' · TEST MODU' : '');

        const lines = [];
        if (ef.error) lines.push('⚠ ' + ef.error);
        if (ef.testPhone) {
            lines.push('⚠ TEST MODU AÇIK: PDF\'ler ' + ef.testPhone + ' numarasına gidiyor, müşteriye gitmiyor'
                + (ef.testUntil ? ' — ' + new Date(ef.testUntil).toLocaleString('tr-TR') + ' tarihinde kendiliğinden kapanır.' : ' (süresiz).'));
        }
        if (ef.enabled && ef.lastError) lines.push('Son hata: ' + ef.lastError);
        $('ef_info').textContent = lines.join('\n');
    } catch { $('ef_wrap').classList.add('hidden'); }
}

// Test modu geçici bir anahtar: açıkken bütün e-Fatura PDF'leri cari yerine
// test numarasına gider. Varsayılan kapalı, süresi dolunca kendiliğinden kapanır.
function toggleEfTest() {
    $('ef_testFields').style.display = $('ef_test').checked ? '' : 'none';
}
$('ef_test').onchange = toggleEfTest;
$('ef_goProfiles').onclick = () => { $('settingsModal').classList.add('hidden'); showView('viewProfiles', 'Firmalar'); };
$('ef_enabled').onchange = efRenderWarn;

function efMsg(ok, text) {
    const box = $('ef_result');
    box.style.display = ''; box.className = ok ? 'hint ok' : 'err'; box.textContent = text;
}

// Dizayn seç: dosya seçici → ham bayt sunucuya → sunucu doğru adla kaydeder.
let efPickKind = '';
function efPick(kind) {
    efPickKind = kind;
    $('ef_file').value = '';
    $('ef_file').click();
}
$('ef_pickInvoice').onclick = () => efPick('invoice');
$('ef_pickEarchive').onclick = () => efPick('earchive');
$('ef_file').onchange = async () => {
    const file = $('ef_file').files && $('ef_file').files[0];
    const kind = efPickKind;
    if (!file || !kind) return;
    const label = kind === 'invoice' ? 'e-Fatura' : 'e-Arşiv';
    if (file.size > 3 * 1024 * 1024) { efMsg(false, 'Dosya çok büyük. Doğru dizayn dosyasını seçin.'); return; }
    try {
        const r = await api('/integrations/efatura/design?kind=' + encodeURIComponent(kind) + '&name=' + encodeURIComponent(file.name), {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
            body: await file.arrayBuffer(),
        });
        await loadEfatura();
        efMsg(!!r.success, r.success ? '✓ ' + label + ' dizaynı hazır.' : (r.message || 'Dizayn kaydedilemedi.'));
    } catch (e) { efMsg(false, 'Hata: ' + e.message); }
};

// Kurulumu tamamla: Windows izin penceresi açılır; kullanıcı Evet der.
$('ef_setup').onclick = async () => {
    const btn = $('ef_setup');
    btn.disabled = true;
    const box = $('ef_result');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Açılan izin penceresinde Evet deyin...';
    try {
        const r = await api('/integrations/efatura/setup-task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        await loadEfatura();
        efMsg(!!r.success, r.success ? '✓ Kurulum tamamlandı.' : (r.message || 'Kurulum tamamlanamadı.'));
    } catch (e) { efMsg(false, 'Hata: ' + e.message); }
    btn.disabled = false;
};

$('ef_save').onclick = async () => {
    const box = $('ef_result');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Kaydediliyor...';
    try {
        const r = await api('/integrations/efatura/enabled', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: $('ef_enabled').checked }),
        });
        if (!r.success) { box.className = 'err'; box.textContent = r.message || 'Kaydedilemedi.'; return; }
        const t = await api('/integrations/efatura/test-mode', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                enabled: $('ef_test').checked,
                phone: $('ef_testPhone').value.trim(),
                minutes: Number($('ef_testMinutes').value),
            }),
        });
        if (!t.success) { box.className = 'err'; box.textContent = t.message || 'Test modu kaydedilemedi.'; return; }
        await loadEfatura();
        box.style.display = ''; box.className = 'hint ok';
        box.textContent = (r.enabled ? '✓ Açıldı. Bundan sonra kesilen faturalar gönderilir.' : '✓ Kapatıldı.')
            + (t.testPhone ? ' TEST MODU: PDF\'ler ' + t.testPhone + ' numarasına gidiyor.' : '');
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

$('ef_open').onclick = async () => {
    const box = $('ef_result');
    try {
        const r = await api('/integrations/efatura/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!r.success) { box.style.display = ''; box.className = 'err'; box.textContent = r.message || 'Klasör açılamadı.'; }
    } catch (e) { box.style.display = ''; box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

// WhatsApp Modu: seçime göre ilgili alan grubunu göster (relay adresi / Cloud API).
function toggleRelayFields() {
    const mode = $('set_waMode').value;
    const rel = $('set_relayFields');
    if (rel) rel.style.display = (mode === 'relay') ? '' : 'none';
    const cl = $('set_cloudFields');
    if (cl) cl.style.display = (mode === 'cloud') ? '' : 'none';
    // Motor seçimi yalnız bu PC kendi WhatsApp oturumunu tutuyorsa (yerel mod) anlamlı.
    const ew = $('set_engineWrap');
    if (ew) ew.style.display = (mode === 'local') ? '' : 'none';
    // Relay parolası yerel (ana PC kabul eder) ve relay (ikinci PC bağlanır) içindir; Cloud'da anlamsız.
    const tw = $('set_relayTokenWrap');
    if (tw) tw.style.display = (mode === 'cloud') ? 'none' : '';
    // Vega sunucusu yolunda anahtar/API sürümü alanları anlamsız → gizle.
    const direct = $('set_cloudVia').value === 'direct';
    $('set_cloudDirect').style.display = direct ? '' : 'none';
    $('set_cloudApiVerWrap').style.display = direct ? '' : 'none';
    $('set_cloudViaHint').style.display = direct ? 'none' : '';
    // Numara bağlama, şablon araçları ve gelen mesaj yalnız Vega sunucusu yolunda.
    $('set_cloudVegaTools').style.display = direct ? 'none' : '';
    $('set_cloudTplTools').style.display = direct ? 'none' : '';
    $('set_cloudLimitsHint').innerHTML = direct
        ? '⚠ Doğrudan bağlantıda gelen mesaj alınamaz (AI Oto-Yanıt çalışmaz), gönderilen mesaj geri çekilemez.'
        : 'Gönderilen mesaj geri çekilemez.';
}
$('set_waMode').onchange = toggleRelayFields;
$('set_cloudVia').onchange = toggleRelayFields;

// Cloud API ayar alanlarını istek gövdesine çevir (kaydet + sına ortak kullanır).
function cloudBody() {
    return {
        cloudVia: $('set_cloudVia').value,
        cloudPhoneNumberId: $('set_cloudPhoneId').value.trim(),
        cloudApiVersion: $('set_cloudApiVersion').value.trim(),
        cloudToken: $('set_cloudToken').value,
        cloudTemplateName: $('set_cloudTplName').value.trim(),
        cloudTemplateLang: $('set_cloudTplLang').value.trim(),
        cloudTemplateParamCount: $('set_cloudTplParams').value,
        cloudTemplateMode: $('set_cloudTplMode').value,
        cloudTemplateDocHeader: $('set_cloudTplDoc').checked,
        cloudUseStandard: $('set_cloudUseStd').checked,
    };
}

// Kaydetmeden dene: kimlik doğrula, test numarası verilmişse tek mesaj at.
$('set_cloudTest').onclick = async () => {
    const box = $('set_waResult');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Sınanıyor...';
    try {
        const body = { ...cloudBody(), testPhone: $('set_cloudTestPhone').value.trim() };
        const r = await api('/settings/wa/cloud-test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        box.className = r.success ? 'hint ok' : 'err';
        box.textContent = r.message || (r.success ? 'Tamam.' : 'Başarısız.');
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

// ─── Cloud API: Meta ile numara bağla (Embedded Signup) ─────────────────────
// Bilet Vega sunucusundan alınır, bağlama sayfası varsayılan tarayıcıda açılır.
// Facebook girişi tarayıcıda olur; Meta anahtarı bu bilgisayara hiç gelmez.
$('set_cloudOnboard').onclick = async () => {
    const box = $('set_cloudOnboardResult');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Bağlama sayfası hazırlanıyor...';
    try {
        const r = await api('/cloud/onboard', { method: 'POST' });
        if (!r.success) { box.className = 'err'; box.textContent = r.message || 'Bağlama başlatılamadı.'; return; }
        box.className = 'hint';
        box.innerHTML = `${r.opened ? '✓ Bağlama sayfası tarayıcıda açıldı.' : 'Tarayıcı kendiliğinden açılamadı.'}
            Açılmadıysa adresi kopyalayıp tarayıcıya yapıştırın (30 dk geçerli):
            <input readonly value="${esc(r.url)}" style="width:100%; margin:6px 0" />
            Meta penceresinde işletmenizi, WhatsApp hesabınızı ve numaranızı seçin; bitince <b>Cloud API'yi Sına</b> ile doğrulayın.`;
        const inp = box.querySelector('input');
        inp.onclick = () => inp.select();
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

// ─── Cloud API: şablonlar (Meta onayı) ───────────────────────────────────────
// Müşteri dili: teknik ad/kategori/Meta kodu yerine "hangi mesaj" + sade durum.
// Onay takibi Expert Bilişim'dedir — müşteriden Meta paneline girmesi beklenmez.
const TPL_STATUS = { APPROVED: 'Onaylandı', PENDING: 'Onay bekliyor', REJECTED: 'Reddedildi', PAUSED: 'Duraklatıldı', DISABLED: 'Kapalı', IN_APPEAL: 'İnceleniyor', PENDING_DELETION: 'Siliniyor' };
const TPL_BADGE = { APPROVED: 'ok', PENDING: 'wait', IN_APPEAL: 'wait', REJECTED: 'bad', PAUSED: 'bad', DISABLED: 'bad' };
let cloudTemplates = [];
const tplVarCount = (body) => new Set(String(body || '').match(/\{\{\s*\d+\s*\}\}/g) || []).size;

async function loadCloudTemplates() {
    const box = $('set_tplList');
    box.innerHTML = '<div class="muted" style="padding:6px 0">Yükleniyor...</div>';
    try {
        const r = await api('/cloud/templates');
        if (!r.success) { box.innerHTML = `<div class="err">${esc(r.message || 'Taslak durumu alınamadı.')}</div>`; return; }
        cloudTemplates = r.templates || [];
        const usedFor = Object.fromEntries((r.standard || []).map((s) => [s.name, s.label]));
        if (!cloudTemplates.length) { box.innerHTML = '<div class="muted" style="padding:6px 0">Henüz onaya gönderilmiş taslak yok.</div>'; return; }
        box.innerHTML = cloudTemplates.map((t, i) => {
            const note = t.status === 'PENDING' ? 'Meta inceliyor — onaylanınca kendiliğinden kullanılır'
                : t.status === 'REJECTED' ? 'Düzeltilmesi için Expert Bilişim ile görüşün'
                : t.status === 'APPROVED' ? 'Kullanımda' : '';
            return `<div class="tpl-row">
                <span class="tpl-name"><b>${esc(usedFor[t.name] || t.name)}</b>${note ? `<br><span class="muted" style="font-size:12.5px">${esc(note)}</span>` : ''}</span>
                <span class="tpl-badge ${TPL_BADGE[t.status] || ''}" title="${esc(t.name)}${t.rejected ? ' — ' + esc(t.rejected) : ''}">${esc(TPL_STATUS[t.status] || t.status)}</span>
                ${t.status === 'APPROVED' && !usedFor[t.name] ? `<button class="btn ghost xs" data-tpl-use="${i}" title="Varsayılan taslak yap (uzman)">Kullan</button>` : ''}
            </div>`;
        }).join('');
    } catch (e) { box.innerHTML = `<div class="err">Hata: ${esc(e.message)}</div>`; }
}
$('set_tplRefresh').onclick = loadCloudTemplates;

// Tüm mesaj türleri için standart taslakları bu WhatsApp hesabında tamamla.
$('set_tplStandard').onclick = async () => {
    const btn = $('set_tplStandard'), box = $('set_tplStdResult');
    box.className = 'notice'; box.textContent = 'Taslaklar hazırlanıyor...';
    btn.disabled = true;
    try {
        const r = await api('/cloud/templates/standard', { method: 'POST' });
        if (!r.success) { box.className = 'err'; box.textContent = r.message || 'Taslaklar gönderilemedi.'; return; }
        const errs = r.results.filter(x => x.error);
        const fresh = r.results.filter(x => !x.error && !x.existed).length;
        box.className = errs.length ? 'notice' : 'notice ok';
        box.innerHTML = (fresh
            ? `✓ <b>Mesajlarınız onaya gönderildi.</b> Meta incelemesi genelde birkaç saat sürer; onaylanınca kendiliğinden kullanılır. Süreci Expert Bilişim takip eder.`
            : `✓ Tüm taslaklar zaten onaya gönderilmiş.`) +
            (errs.length ? '<br>' + errs.map(x => `⚠ ${esc(x.label || x.name)}: ${esc(x.error)}`).join('<br>') : '');
        loadCloudTemplates();
    } catch (e) {
        box.className = 'err'; box.textContent = 'Hata: ' + e.message;
    } finally {
        btn.disabled = false;
    }
};

// "Kullan": şablon adını/dilini/değişken sayısını gönderim ayarına yaz (kaydetmek kullanıcıda).
$('set_tplList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tpl-use]');
    if (!btn) return;
    const t = cloudTemplates[Number(btn.dataset.tplUse)];
    if (!t) return;
    $('set_cloudTplName').value = t.name;
    $('set_cloudTplLang').value = t.language;
    $('set_cloudTplParams').value = tplVarCount(t.body);
    $('set_cloudTplDoc').checked = t.header === 'DOCUMENT';
    const box = $('set_waResult');
    box.style.display = ''; box.className = 'hint';
    box.textContent = `"${t.name}" şablonu seçildi — "WhatsApp Modunu Kaydet" ile kaydedin.`;
});

$('set_tplCreate').onclick = async () => {
    const box = $('set_tplResult');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Meta\'ya gönderiliyor...';
    const category = $('set_tplNewCat').value;
    try {
        const r = await api('/cloud/templates', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: $('set_tplNewName').value.trim(),
                category,
                language: $('set_tplNewLang').value.trim() || 'tr',
                body: $('set_tplNewBody').value,
                examples: $('set_tplNewEx').value.split('|').map((s) => s.trim()).filter(Boolean),
            }),
        });
        if (!r.success) { box.className = 'err'; box.textContent = r.message || 'Şablon gönderilemedi.'; return; }
        box.className = 'hint ok';
        box.textContent = `✓ Şablon Meta onayına gönderildi (durum: ${TPL_STATUS[r.status] || r.status || 'bilinmiyor'}).` +
            (r.category && r.category !== category ? ` Meta kategoriyi ${r.category} olarak değiştirdi.` : '') +
            ' Onay genelde dakikalar ile birkaç saat arası sürer; "Şablonları getir" ile izleyin.';
        loadCloudTemplates();
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

$('set_saveWa').onclick = async () => {
    const box = $('set_waResult');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Kaydediliyor...';
    try {
        const body = {
            mode: $('set_waMode').value,
            engine: $('set_waEngine').value,
            relayTarget: $('set_relayTarget').value.trim(),
            relayToken: $('set_relayToken').value,
            ...cloudBody(),
        };
        const r = await api('/settings/wa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r.success) {
            box.className = 'hint ok';
            if (r.mode === 'relay') {
                // Adres tamamlanmış olabilir (IP yazıldıysa http:// ve port eklenir) — göster.
                if (r.relayTarget) $('set_relayTarget').value = r.relayTarget;
                box.textContent = (r.relay && r.relay.ready)
                    ? `✓ Relay kaydedildi — ana PC bağlı (${r.relayTarget}).`
                    : `✓ Relay kaydedildi (${r.relayTarget}). Ana PC durumu: ${(r.relay && r.relay.error) || 'bekleniyor'}`;
            } else if (r.mode === 'cloud') {
                const ok = r.cloud && r.cloud.ready;
                box.className = ok ? 'hint ok' : 'err';
                box.textContent = ok
                    ? `✓ Cloud API kaydedildi — bağlı (${(r.cloud.info && r.cloud.info.displayPhone) || r.cloud.me}).`
                    : `Kaydedildi ama Meta doğrulamadı: ${(r.cloud && r.cloud.error) || 'bilinmiyor'}`;
            } else {
                box.textContent = r.engine === 'v7'
                    ? '✓ Yerel mod kaydedildi — yeni WhatsApp motoru (deneme) açık.'
                    : '✓ Yerel mod kaydedildi (bu PC WhatsApp oturumu tutar).';
            }
            $('set_relayToken').value = '';
            $('set_cloudToken').value = '';
            try { pollWa(); } catch { /* yok say */ }
        } else {
            box.className = 'err'; box.textContent = r.message || 'Kaydedilemedi.';
        }
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

// Ban Koruması ayarlarını kaydet (günlük cap + uyarı eşiği + dönüş-budama + kaydet-opt-in).
// NOT: kimlikler "abg_" — eskiden AI ekranıyla aynı "ab_save/ab_dailyCap" idi; getElementById
// ilkini (AI ekranını) döndürdüğü için buradaki Kaydet hiç çalışmıyordu.
$('abg_save').onclick = async () => {
    const box = $('ab_result');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Kaydediliyor...';
    try {
        const capVal = $('abg_dailyCap').value.trim();
        const warnVal = $('ab_warnAt').value.trim();
        const lr = await api('/antiban/limits', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userDailyCap: capVal === '' ? 0 : Number(capVal), warnAt: warnVal === '' ? 120 : Number(warnVal) }),
        });
        const gr = await api('/antiban/guard', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: $('ab_guardEnabled').checked, noReplyLimit: Number($('ab_noReplyLimit').value) || 6, reinstateDays: $('ab_reinstateDays').value === '' ? 7 : Math.max(0, Number($('ab_reinstateDays').value) || 0), askSaveContact: $('ab_askSave').checked }),
        });
        if (lr.success && gr.success) {
            box.className = 'hint ok';
            box.textContent = `✓ Kaydedildi (üst sınır ${lr.limits.userDailyCap || 'otomatik'}, uyarı ${lr.limits.warnAt || 'kapalı'}, budama ${gr.guard.enabled ? 'açık/' + gr.guard.noReplyLimit : 'kapalı'})`;
        } else { box.className = 'err'; box.textContent = 'Kaydedilemedi.'; }
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};
$('ab_engReset').onclick = async () => {
    if (!confirm('Susturulan tüm numaralar yeniden gönderime açılsın mı?')) return;
    try {
        const r = await api('/antiban/engage/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (r.success) $('ab_engInfo').textContent = `Sıfırlandı (${r.reset} numara açıldı)`;
    } catch (e) { /* yok say */ }
};

$('sw_save').onclick = async () => {
    const box = $('sw_result');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Kaydediliyor...';
    try {
        const days = [0, 1, 2, 3, 4, 5, 6].filter(d => { const el = $('sw_day_' + d); return el && el.checked; });
        const r = await api('/send-window', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: $('sw_enabled').checked, start: $('sw_start').value, end: $('sw_end').value, days }),
        });
        if (r.success) {
            const DN = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];
            const dl = (r.window.days || []).map(d => DN[d]).join(',') || 'hiç';
            box.className = 'hint ok'; box.textContent = `✓ Kaydedildi (${r.window.start}–${r.window.end} · ${dl}${r.window.enabled ? '' : ', kapalı'})`;
        }
        else { box.className = 'err'; box.textContent = 'Kaydedilemedi.'; }
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

async function loadSettingsFirmalar() {
    const fr = await api('/firmalar');
    const sel = $('set_firma');
    sel.innerHTML = '';
    if (fr.success) fr.data.forEach(f => {
        const o = document.createElement('option');
        o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
        sel.appendChild(o);
    });
    const ctx = localContext();
    const firmaNo = ctx.firmaNo || state.firmaNo;
    if (firmaNo && fr.success && fr.data.some(f => f.FIRMANO === firmaNo)) sel.value = firmaNo;
    await loadSettingsDonemler(ctx.donemNo || state.donemNo);
}

async function loadSettingsDonemler(selectDonem) {
    const firmaNo = $('set_firma').value;
    const sel = $('set_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo; o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

// Firma/dönem değişince bağlamı kaydet + toplu ekranı aynı firmaya getir (en başa dönmeden).
$('set_firma').onchange = async () => { await loadSettingsDonemler(); await applySettingsContext(); };
$('set_donem').onchange = applySettingsContext;

async function applySettingsContext() {
    const firmaNo = $('set_firma').value, donemNo = $('set_donem').value;
    if (!firmaNo) return;
    await saveContext(firmaNo, donemNo);
    if ($('firmaSel').value !== firmaNo) { $('firmaSel').value = firmaNo; await loadCari(); }
}

$('set_test').onclick = async () => {
    const box = $('set_testResult');
    box.style.display = ''; box.className = 'hint'; box.textContent = 'Sınanıyor...';
    const body = { server: $('set_server').value.trim(), port: $('set_port').value.trim(), database: $('set_db').value.trim(), username: $('set_user').value.trim(), password: $('set_pass').value };
    if (!body.password) { box.className = 'err'; box.textContent = 'Sınamak için parola girin.'; return; }
    try {
        const r = await api('/test-connection', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r.success) { box.className = 'hint ok'; box.textContent = `✓ ${r.message}${r.firmaSayisi != null ? ` (${r.firmaSayisi} firma)` : ''}`; }
        else { box.className = 'err'; box.textContent = r.message; }
    } catch (e) { box.className = 'err'; box.textContent = 'Hata: ' + e.message; }
};

$('set_saveDb').onclick = async () => {
    $('set_err').textContent = '';
    const body = { server: $('set_server').value.trim(), port: $('set_port').value.trim(), database: $('set_db').value.trim(), username: $('set_user').value.trim(), password: $('set_pass').value };
    $('set_saveDb').disabled = true;
    try {
        const r = await api('/settings/db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (r.success) { $('set_pass').value = ''; await loadFirmalar(); $('settingsModal').classList.add('hidden'); }
        else $('set_err').textContent = r.message;
    } catch (e) { $('set_err').textContent = 'Hata: ' + e.message; }
    $('set_saveDb').disabled = false;
};

$('set_reset').onclick = async () => {
    if (!confirm('Tüm DB ayarları silinecek ve kurulum ekranına dönülecek. Emin misiniz?')) return;
    await api('/reset', { method: 'POST' });
    await forgetPin();
    location.reload();
};

// ═══════════════════════════════════════════════════════════════════════════
//  Gönderim
// ═══════════════════════════════════════════════════════════════════════════
$('sendBtn').onclick = async () => {
    $('sendErr').textContent = '';
    let recipients = [...state.selected.values()];
    if (!recipients.length) { $('sendErr').textContent = 'Önce cari seçin.'; return; }
    // Seçenek açıksa her cari, karttaki numara sayısı kadar alıcıya açılır
    // (sunucu aynı numarayı zaten tekilleştirir).
    if ($('bulkAllPhones').checked) {
        recipients = recipients.flatMap(r =>
            ((r.phones && r.phones.length) ? r.phones : [r.phone]).map(p => ({ ...r, phone: p })));
    }
    if (!state.waReady) { $('sendErr').textContent = 'WhatsApp bağlı değil. Sağ üstten QR okutun.'; $('waModal').classList.remove('hidden'); pollWa(); return; }
    const message = $('msgText').value;
    const media = $('mediaInput').files[0];
    if (!message.trim() && !media) { $('sendErr').textContent = 'Mesaj metni veya medya gerekli.'; return; }

    // Gönderim log'unda "mesajı gör" için: gönderilen şablon + alıcılar telefon bazlı saklanır.
    state.jobMessage = message;
    state.jobRecipients = {};
    recipients.forEach(rr => { if (rr.phone) state.jobRecipients[String(rr.phone)] = rr; });

    const pacing = getPacing();
    if (!confirm(`${recipients.length} kişiye gönderilecek (günlük tavan: ${pacing.dailyCap}).\nTahmini süre üstte yazıyor. Başlatılsın mı?`)) return;

    const fd = new FormData();
    fd.append('recipients', JSON.stringify(recipients));
    fd.append('message', message);
    fd.append('pacing', JSON.stringify(pacing));
    fd.append('optOutNote', $('p_optout').checked ? '1' : '0');
    fd.append('firmaNo', state.firmaNo || '');   // çok firma: toplu mesaj o firmanın hattından gider
    if (media) fd.append('media', media);

    $('sendBtn').disabled = true;
    let r;
    try {
        r = await fetch('/api/send-bulk', { method: 'POST', body: fd, headers: profileHeaders() }).then(x => x.json());
    } catch (e) { $('sendErr').textContent = 'Hata: ' + e.message; $('sendBtn').disabled = false; return; }
    $('sendBtn').disabled = false;
    if (!r.success) { $('sendErr').textContent = r.message; return; }

    openSendModal(r.jobId, r.total);
};

function openSendModal(jobId, total) {
    state.currentJob = jobId;
    $('sendModal').classList.remove('hidden');
    $('s_total').textContent = total;
    $('s_sent').textContent = '0';
    $('s_failed').textContent = '0';
    $('s_skipped').textContent = '0';
    $('s_bar').style.width = '0%';
    $('s_log').innerHTML = '';
    $('s_status').textContent = 'Başlatılıyor...';
    $('s_cancel').style.display = '';
    $('s_done').style.display = 'none';

    let sent = 0, failed = 0, skipped = 0, processed = 0;
    const es = new EventSource(`/api/send-stream/${jobId}`);
    state.sse = es;

    es.onmessage = (ev) => {
        const d = JSON.parse(ev.data);
        if (d.type === 'progress') {
            processed++;
            if (d.status === 'sent') sent++;
            else if (d.status === 'failed') failed++;
            else skipped++;
            $('s_sent').textContent = sent;
            $('s_failed').textContent = failed;
            $('s_skipped').textContent = skipped;
            $('s_bar').style.width = `${Math.round((processed / total) * 100)}%`;
            addLog(d.name || d.phone, d.phone, d.status, d.error);
            $('s_status').textContent = `${processed}/${total} işlendi...`;
        } else if (d.type === 'delay') {
            $('s_status').textContent = `Bekleniyor (${Math.round(d.ms / 1000)} sn)...`;
        } else if (d.type === 'batchPause') {
            $('s_status').textContent = `Parti molası: ${Math.round(d.ms / 1000)} sn (${d.after} gönderildi)...`;
            addLogRaw(`⏸ Parti molası ${Math.round(d.ms / 1000)} sn`, 'info');
        } else if (d.type === 'waDisconnected') {
            $('s_status').textContent = 'WhatsApp bağlantısı koptu — bağlanınca devam edilecek...';
            addLogRaw('⚠ Bağlantı koptu, kalan mesajlar sırada bekliyor', 'info');
        } else if (d.type === 'waReconnected') {
            $('s_status').textContent = 'Yeniden bağlandı, gönderim sürüyor...';
            addLogRaw('✓ Yeniden bağlandı, gönderim devam ediyor', 'info');
        } else if (d.type === 'capReached') {
            addLogRaw(`Günlük tavana ulaşıldı (${d.cap})`, 'info');
        } else if (d.type === 'cancelled') {
            addLogRaw('Kullanıcı durdurdu', 'info');
        } else if (d.type === 'done') {
            $('s_status').textContent = `Tamamlandı. Gönderildi: ${d.sentCount}`;
            loadOptout();   // gönderim sürerken DUR yazan olduysa sayı güncellensin
            finishModal();
            es.close();
        } else if (d.type === 'error') {
            $('s_status').textContent = 'Hata: ' + d.error;
            finishModal();
            es.close();
        }
    };
    es.onerror = () => { /* sunucu stream'i kapattıysa done gelmiş olabilir */ };
}

function finishModal() {
    $('s_cancel').style.display = 'none';
    $('s_done').style.display = '';
}

$('s_cancel').onclick = async () => {
    if (state.currentJob) await api(`/send-cancel/${state.currentJob}`, { method: 'POST' });
    $('s_status').textContent = 'Durduruluyor...';
};
$('s_done').onclick = () => { $('sendModal').classList.add('hidden'); if (state.sse) state.sse.close(); };

function addLog(name, phone, status, error) {
    const labels = { sent: 'Gönderildi', failed: 'Başarısız', invalid: 'Geçersiz no', notOnWhatsApp: 'WA yok', optedOut: 'DUR listesinde' };
    const rcp = state.jobRecipients ? state.jobRecipients[String(phone)] : null;
    const canShow = rcp && (state.jobMessage || '').trim();
    const div = document.createElement('div');
    div.className = 'logline';
    div.innerHTML = `<span>${esc(name || '')} <span class="muted">${esc(phone || '')}</span>${error ? ` <span class="muted">— ${esc(error)}</span>` : ''}${canShow ? ` <a href="#" class="s_msg">mesajı gör</a>` : ''}</span><span class="st ${status}">${labels[status] || status}</span>`;
    if (canShow) div.querySelector('.s_msg').onclick = (ev) => { ev.preventDefault(); showBulkMessage(rcp, status); };
    const log = $('s_log');
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
}
function addLogRaw(text, cls) {
    const div = document.createElement('div');
    div.className = 'logline';
    div.innerHTML = `<span class="st ${cls || ''}">${esc(text)}</span>`;
    $('s_log').appendChild(div);
    $('s_log').scrollTop = $('s_log').scrollHeight;
}

// ═══════════════════════════════════════════════════════════════════════════
//  Sekmeler + Belge Tipi Mesajları (watcher, çok kurallı)
// ═══════════════════════════════════════════════════════════════════════════
// ─── Ekran geçişi ───────────────────────────────────────────────────────────
// Menü öğesi (data-view) ↔ ekran eşlemesi tek yerde. Menüde olmayan ekranlar da (AI Oto-Yanıt,
// Firma Bilgileri Ayarlar'dan; Firmalar tek firmada Ayarlar'dan) aynı showView ile açılır.
const VIEW_IDS = ['viewBulk', 'viewWatcher', 'viewNotif', 'viewReminders', 'viewShopstar', 'viewExtre', 'viewAiBot', 'viewProfiles'];
const VIEW_TITLES = { viewAiBot: 'AI Oto-Yanıt', viewProfiles: 'Firmalar' };

function showView(v, title) {
    if (!VIEW_IDS.includes(v)) v = 'viewWatcher';   // bilinmeyen / kaldırılmış ekran → boş sayfa yerine açılış ekranı
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x.dataset.view === v));
    VIEW_IDS.forEach(id => { const el = $(id); if (el) el.style.display = (id === v) ? '' : 'none'; });
    const tab = document.querySelector('.tab[data-view="' + v + '"]');
    const at = $('appbarTitle');
    if (at) at.textContent = title || (tab && (tab.dataset.title || tab.textContent.trim())) || VIEW_TITLES[v] || '';
    if (v === 'viewWatcher') initWatcherView();
    if (v === 'viewNotif') initNotifView();
    if (v === 'viewReminders' && typeof initRemindersView === 'function') initRemindersView();
    if (v === 'viewShopstar' && typeof initShopstarView === 'function') initShopstarView();
    if (v === 'viewExtre' && typeof initExtreView === 'function') initExtreView();
    if (v === 'viewAiBot' && typeof initAiBotView === 'function') initAiBotView();
    if (v === 'viewProfiles') initProfilesView();
}

document.querySelectorAll('.tab').forEach(t => {
    t.onclick = () => showView(t.dataset.view, t.dataset.title);
});

// Belge tipi şablonunda kullanılabilir değişkenler (kart başına chip).
const WC_VARS = ['{firma}', '{ad}', '{tutar}', '{kod}', '{evrak}', '{tarih}', '{bakiye}', '{durum}', '{belge}', '{firmaadi}'];

// Hazır belge türleri (backend PRESET_RULES ile birebir) + Özel.
const WC_DOCTYPES = [
    { v: 'satisFaturasi', t: 'Satış Faturası' },
    { v: 'satisIrsaliyesi', t: 'Satış İrsaliyesi' },
    { v: 'stokCikis', t: 'Stok Çıkış Fişi' },
    { v: 'cariGiris', t: 'Cari Giriş (Tahsilat / ödeme alındı)' },
    { v: 'cariCikis', t: 'Cari Çıkış (Tediye / ödeme yapıldı)' },
    { v: 'alisFaturasi', t: 'Alış Faturası' },
    { v: 'stokGiris', t: 'Stok Giriş Fişi' },
    { v: 'custom', t: 'Özel (IZAHAT kodu ile)' },
];

let wcLoaded = false;
let wcLogTimer = null;

async function initWatcherView() {
    if (!wcLoaded) {
        const fr = await api('/firmalar');
        const sel = $('wc_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        sel.onchange = () => loadWatcherDonemler();
        // "Mesaj ekle" → henüz eklenmemiş türleri listele, kullanıcı seçsin.
        $('wc_addRule').onclick = () => {
            const menu = $('wc_addMenu');
            if (!menu.classList.contains('hidden')) { menu.classList.add('hidden'); return; }
            const used = new Set([...document.querySelectorAll('#wc_rules .rc_docType')].map(s => s.value));
            const free = WC_DOCTYPES.filter(d => d.v === 'custom' || !used.has(d.v));
            menu.innerHTML = '<div class="add-menu-t">Hangi durumda mesaj gitsin?</div>' + free.map(d => `
                <button type="button" class="add-opt" data-doc="${d.v}">
                    <span class="acc-t">${esc(WC_DOC_WHEN[d.v] || d.t)}</span>
                    <span class="acc-s">${esc(d.v === 'custom' ? 'Vega IZAHAT kodlarıyla kendi kuralınız' : d.t)}</span>
                </button>`).join('') +
                (free.length === 1 ? '<div class="hint" style="padding:4px 14px 10px">Hazır türlerin hepsi zaten ekli.</div>' : '');
            menu.classList.remove('hidden');
        };
        $('wc_addMenu').onclick = (e) => {
            const opt = e.target.closest('[data-doc]');
            if (!opt) return;
            const docType = opt.dataset.doc;
            const empty = $('wc_rules').querySelector('.muted'); if (empty) empty.remove();
            const t = WC_DOCTYPES.find(d => d.v === docType);
            const card = createRuleCard({
                enabled: true, docType,
                name: docType === 'custom' ? '' : (t ? t.t : ''),
                direction: WC_DOC_DIR[docType] || 'alacak',
                excludeFatura: docType === 'custom',
                includeContent: docType === 'stokCikis',
                template: WC_DOC_PRESET[docType] != null ? WC_PRESETS[WC_DOC_PRESET[docType]].v : '',
            }, true);
            // Açık diğer satırları kapat → yeni eklenen öne çıksın.
            document.querySelectorAll('#wc_rules .rule-card.open').forEach(c => c.classList.remove('open'));
            card.classList.add('open');
            $('wc_rules').appendChild(card);
            $('wc_addMenu').classList.add('hidden');
            card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
        wcLoaded = true;
    }
    await loadWatcherConfig();
    if (wcLogTimer) clearInterval(wcLogTimer);
    refreshWatcherLog();
    wcLogTimer = setInterval(refreshWatcherLog, 5000);
}

// ─── Bildirimler ekranı (sipariş + vade; cariye değil, kendi numaralarına) ──────
// Yükleme/durum yenileme eskiden Belge Mesajları ile birlikteydi; artık kendi ekranı ve kendi
// 5 sn'lik log zamanlayıcısı var (yalnız ekran açıkken tazeler). Sunucudaki izleyiciler
// (sipariş/vade zamanlayıcıları) bundan bağımsız arka planda çalışmaya devam eder.
let ntLogTimer = null;
function ntShowCtx() {
    const el = $('nt_ctx'); if (!el) return;
    const f = $('wc_firma'), d = $('wc_donem');
    const ft = f && f.selectedOptions && f.selectedOptions[0] ? f.selectedOptions[0].textContent : '';
    const dt = d && d.selectedOptions && d.selectedOptions[0] && d.value ? d.selectedOptions[0].textContent : '';
    el.textContent = ft ? ('Firma: ' + ft + (dt ? ' · Dönem: ' + dt : '')) : '';
}
async function initNotifView() {
    await loadSiparisConfig();
    await loadVadeConfig();
    ntShowCtx();
    refreshSiparisLog();
    refreshVadeLog();
    if (ntLogTimer) clearInterval(ntLogTimer);
    ntLogTimer = setInterval(() => {
        const v = $('viewNotif');
        if (v && v.style.display !== 'none') { refreshSiparisLog(); refreshVadeLog(); }
    }, 5000);
}

async function loadWatcherDonemler(selectDonem) {
    const firmaNo = $('wc_firma').value;
    const sel = $('wc_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo;
            o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

async function loadWatcherConfig() {
    const r = await api('/watcher');
    if (!r.success) return;
    const s = r.status;
    const ctx = localContext();
    if (s.firmaNo) $('wc_firma').value = s.firmaNo;
    else if (ctx.firmaNo) $('wc_firma').value = ctx.firmaNo;
    await loadWatcherDonemler(s.donemNo || ctx.donemNo);
    $('wc_interval').value = s.intervalSec || 30;
    $('wc_verify').checked = s.verifyOnWhatsApp !== false;
    $('wc_typing').checked = s.simulateTyping !== false;
    $('wc_allPhones').checked = s.sendAllPhones === true;
    $('wc_onlySms').checked = s.onlySmsGonder === true;
    $('wc_sendAlacakli').checked = s.sendAlacakli !== false;
    $('wc_cariType').value = s.cariType || 'hepsi';
    $('wc_watchEdits').checked = s.watchEdits === true;
    $('wc_watchDeletes').checked = s.watchDeletes === true;
    $('wc_editTemplate').value = s.editTemplate || '';
    $('wc_slow').checked = s.slowMode === true;
    $('wc_slowMin').value = s.slowMinMin ?? 5;
    $('wc_slowMax').value = s.slowMaxMin ?? 15;
    $('wc_slowStart').value = s.slowStart || '08:00';
    $('wc_slowEnd').value = s.slowEnd || '20:00';
    $('wc_adv').open = s.slowMode === true; $('wc_advState').textContent = s.slowMode === true ? (s.slowAuto ? '· yoğun trafik modu açık (otomatik)' : '· yoğun trafik modu açık') : '';
    mountTemplateEditor($('wc_editTemplate'), ['{firma}', '{evrak}', '{eskiTutar}', '{yeniTutar}', '{tarih}', '{bakiye}', '{durum}']);
    renderWatcherRules(s.rules || []);
    renderWatcherState(s);
}

function renderWatcherRules(rules) {
    const box = $('wc_rules');
    box.innerHTML = '';
    if (!rules.length) {
        box.innerHTML = '<div class="muted" style="padding:10px 0">Henüz mesaj yok. <b>+ Mesaj ekle</b> ile başlayın.</div>';
        return;
    }
    rules.forEach(r => box.appendChild(createRuleCard(r)));
}

// Hazır metinler — kullanıcı sıfırdan yazmak zorunda kalmasın (backend PRESET_RULES diliyle).
const WC_PRESETS = [
    { t: 'Fatura kesildi', v: 'Sayın {firma}, {tarih} tarihli {tutar} TL tutarındaki faturanız düzenlenmiştir. Güncel bakiyeniz: {bakiye} TL ({durum}).\n{firmaadi}' },
    { t: 'Ödeme alındı', v: 'Sayın {firma}, {tarih} tarihinde {tutar} TL tutarındaki ödemeniz alınmıştır, teşekkür ederiz. Güncel bakiyeniz: {bakiye} TL ({durum}).\n{firmaadi}' },
    { t: 'Sevkiyat yapıldı', v: 'Sayın {firma}, {tarih} tarihli {tutar} TL tutarındaki sevkiyatınız yapılmıştır. Bilginize sunarız.\n{firmaadi}' },
    { t: 'Ürün çıkışı yapıldı', v: 'Sayın {firma}, {tarih} tarihli {evrak} numaralı ürün çıkışınız yapılmıştır. Bilginize sunarız.\n{firmaadi}' },
    { t: 'Tedarikçiye ödeme yapıldı', v: 'Sayın {firma}, {tarih} tarihinde tarafınıza {tutar} TL ödeme yapılmıştır. Güncel bakiye: {bakiye} TL ({durum}).\n{firmaadi}' },
];

// Yeni eklenen türün başlangıç metni (WC_PRESETS sırası) ve yönü.
const WC_DOC_PRESET = { satisFaturasi: 0, alisFaturasi: 0, cariGiris: 1, satisIrsaliyesi: 2, stokCikis: 3, stokGiris: 2, cariCikis: 4 };
const WC_DOC_DIR = { satisFaturasi: 'borc', satisIrsaliyesi: 'borc', stokCikis: 'borc', cariGiris: 'alacak', cariCikis: 'borc', alisFaturasi: 'alacak', stokGiris: 'alacak' };

// Satır başlığında "ne zaman gider" — belge türü kodu yerine düz cümle.
const WC_DOC_WHEN = {
    satisFaturasi: 'Satış faturası kesilince',
    satisIrsaliyesi: 'Satış irsaliyesi kesilince',
    stokCikis: 'Stok çıkışı yapılınca',
    cariGiris: 'Tahsilat / havale alınınca',
    cariCikis: 'Tedarikçiye ödeme yapılınca',
    alisFaturasi: 'Alış faturası girilince',
    stokGiris: 'Stok girişi yapılınca',
    custom: 'Özel kural (IZAHAT kodu)',
};

// Akordeon satırı: kapalıyken tek satır (aç/kapa kutusu + ad + mesajın başı),
// tıklayınca ayarlar açılır. Sınıf adları collectRules ile sözleşmelidir.
function createRuleCard(rule, open) {
    rule = rule || {};
    const id = rule.id || `rule-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const dir = rule.direction || 'alacak';
    const docType = rule.docType || 'custom';
    const card = document.createElement('div');
    card.className = 'rule-card acc-item' + (open ? ' open' : '') + (rule.enabled ? '' : ' off');
    card.dataset.id = id;
    const mediaInfo = (rule.media && rule.media.name)
        ? `Kayıtlı: <b>${esc(rule.media.name)}</b>${rule.media.kind ? ` (${esc(rule.media.kind)})` : ''} <a href="#" class="rc_mediaClear">Kaldır</a>` : '';
    card.innerHTML = `
        <div class="acc-head">
            <input type="checkbox" class="rc_enabled" title="Açık / kapalı" ${rule.enabled ? 'checked' : ''} />
            <div class="acc-head-txt">
                <span class="acc-t rc_title"></span>
                <span class="acc-s rc_sum"></span>
            </div>
        </div>
        <div class="acc-body">
            <div class="row">
                <div class="field">
                    <label>Ne zaman gitsin?</label>
                    <select class="rc_docType">${WC_DOCTYPES.map(d => `<option value="${d.v}">${esc(WC_DOC_WHEN[d.v] || d.t)}</option>`).join('')}</select>
                    <div class="hint rc_docHint"></div>
                </div>
                <div class="field" style="flex:.7"><label>Adı</label><input class="rc_name" placeholder="örn. Satış faturası" value="${esc(rule.name || '')}" /></div>
            </div>
            <div class="field">
                <label>Mesaj</label>
                <textarea class="rc_template" placeholder="Sayın {firma}, ...">${esc(rule.template || '')}</textarea>
            </div>
            <label class="check rc_contentRow" style="display:none"><input type="checkbox" class="rc_includeContent" /> <span class="rc_contentLbl">Belgenin kalemlerini de yaz</span></label>
            <details class="adv">
                <summary>Gelişmiş</summary>
                <div class="field rc_minSimple"><label>En az tutar (TL)</label><input class="rc_min2" type="number" min="0" value="${Number(rule.minAmount) || 0}" /></div>
                <div class="rc_advanced" style="display:none">
                    <div class="row">
                        <div class="field"><label>Yön</label>
                            <select class="rc_dir">
                                <option value="alacak">Tahsilat / ödeme</option>
                                <option value="borc">Fatura / borçlandırma</option>
                                <option value="any">Her ikisi</option>
                            </select>
                        </div>
                        <div class="field" style="flex:.55"><label>En az tutar</label><input class="rc_min" type="number" min="0" value="${Number(rule.minAmount) || 0}" /></div>
                    </div>
                    <div class="field">
                        <label>IZAHAT kodları (virgülle)</label>
                        <input class="rc_codes" placeholder="örn: 13, 32, 83" value="${esc((rule.izahatCodes || []).join(', '))}" />
                        <div class="hint"><a href="#" class="rc_showCodes">Bu dönemdeki kodları göster</a></div>
                        <div class="rc_codesList muted" style="font-size:12px; margin-top:6px"></div>
                    </div>
                    <label class="check"><input type="checkbox" class="rc_excludeFatura" /> Fatura kaynaklı satırları dışla</label>
                </div>
                <div class="field">
                    <label>Görsel / video</label>
                    <input type="file" class="rc_media" accept="image/*,video/*" />
                    <div class="rc_mediaInfo hint" style="${mediaInfo ? '' : 'display:none'}">${mediaInfo}</div>
                </div>
            </details>
            <div class="acc-foot"><button class="link-danger rc_del" type="button">Bu mesajı sil</button></div>
        </div>`;
    card.querySelector('.rc_dir').value = dir;
    card.querySelector('.rc_docType').value = docType;
    card.querySelector('.rc_excludeFatura').checked = (rule.excludeFatura !== undefined) ? !!rule.excludeFatura : (dir === 'alacak');
    card.querySelector('.rc_includeContent').checked = rule.includeContent === true;
    // Kalemli (içeriği olan) belge tipleri — "kalemleri de yaz" yalnız bunlarda görünür.
    const CONTENT_DOCTYPES = new Set(['satisFaturasi', 'alisFaturasi', 'satisIrsaliyesi', 'alisIrsaliyesi', 'stokCikis', 'stokGiris']);

    const tpl = card.querySelector('.rc_template');
    const updateHead = () => {
        const dt = card.querySelector('.rc_docType').value;
        const name = card.querySelector('.rc_name').value.trim();
        card.querySelector('.rc_title').textContent = name || WC_DOC_WHEN[dt] || 'Yeni mesaj';
        const first = renderSample(tpl.value).split('\n')[0].trim();
        card.querySelector('.rc_sum').textContent = name && WC_DOC_WHEN[dt]
            ? `${WC_DOC_WHEN[dt]}${first ? ' · ' + first : ''}`
            : (first || 'Mesaj yazılmadı');
    };
    // Hazır tip → yön/kod/fatura otomatik (backend belirler), gizli; özel → göster.
    const applyDocTypeUI = () => {
        const dt = card.querySelector('.rc_docType').value;
        const custom = dt === 'custom';
        card.querySelector('.rc_advanced').style.display = custom ? '' : 'none';
        card.querySelector('.rc_minSimple').style.display = custom ? 'none' : '';
        card.querySelector('.rc_docHint').textContent = custom ? 'Vega IZAHAT kodlarını Gelişmiş bölümünden girin.' : '';
        card.querySelector('.rc_contentRow').style.display = CONTENT_DOCTYPES.has(dt) ? '' : 'none';
        // Stok fişinde fiyatsız ürün/miktar listesi gider (fatura dökümü değil).
        card.querySelector('.rc_contentLbl').textContent = (dt === 'stokCikis' || dt === 'stokGiris')
            ? 'Ürün ve miktarları da yaz' : 'Belgenin kalemlerini de yaz';
        updateHead();
    };
    applyDocTypeUI();
    card.querySelector('.rc_docType').onchange = applyDocTypeUI;
    card.querySelector('.rc_name').addEventListener('input', updateHead);
    tpl.addEventListener('input', updateHead);

    // Başlığa tıkla → aç/kapa. Aç/kapa kutusu satırı açmaz, yalnız etkinliği değiştirir.
    const head = card.querySelector('.acc-head');
    const enabled = card.querySelector('.rc_enabled');
    head.addEventListener('click', (e) => { if (e.target !== enabled) card.classList.toggle('open'); });
    enabled.addEventListener('change', () => card.classList.toggle('off', !enabled.checked));

    card.querySelector('.rc_del').onclick = () => {
        if (confirm(`"${card.querySelector('.rc_title').textContent}" silinsin mi? (Kaydet'e basınca kalıcı olur)`)) card.remove();
    };
    card.querySelector('.rc_showCodes').onclick = (e) => { e.preventDefault(); showRuleCodes(card); };
    const mc = card.querySelector('.rc_mediaClear');
    if (mc) mc.onclick = async (e) => {
        e.preventDefault();
        await api(`/watcher/rules/${id}/media/clear`, { method: 'POST' });
        const box = card.querySelector('.rc_mediaInfo'); box.style.display = 'none'; box.innerHTML = '';
    };
    mountTemplateEditor(tpl, WC_VARS, { presets: WC_PRESETS });
    // Hazır metin seçilince textarea 'input' olayı üretmez → başlık özetini ayrıca tazele.
    tpl.parentNode.addEventListener('change', updateHead);
    return card;
}

// Karttaki "kodları göster" — dönemin IZAHAT dağılımını listeler; koda tıkla ekle.
async function showRuleCodes(card) {
    const firmaNo = $('wc_firma').value, donemNo = $('wc_donem').value;
    const box = card.querySelector('.rc_codesList');
    if (!firmaNo || !donemNo) { box.textContent = 'Önce firma/dönem seçin.'; return; }
    box.textContent = 'Yükleniyor...';
    const r = await api(`/watcher/izahat-stats?firmaNo=${firmaNo}&donemNo=${donemNo}`);
    if (!r.success) { box.textContent = r.message; return; }
    if (!r.data.length) { box.textContent = 'Bu dönemde hareket yok.'; return; }
    const fmt = n => Number(n).toLocaleString('tr-TR');
    box.innerHTML = 'Koda tıkla ekle (A=alacak/tahsilat, B=borç/fatura):<br>' + r.data.map(d => {
        const borcAdet = (d.adet || 0) - (d.alacakAdet || 0);
        return `<span class="chip" data-code="${d.code}" style="cursor:pointer">${d.code}${d.label ? ' ' + esc(d.label) : ''}${d.devir ? ' ⚠devir' : ''} · ${d.alacakAdet || 0}A/${borcAdet}B</span>`;
    }).join(' ');
    box.querySelectorAll('[data-code]').forEach(ch => ch.onclick = () => {
        const inp = card.querySelector('.rc_codes');
        const cur = inp.value.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
        if (!cur.includes(ch.dataset.code)) cur.push(ch.dataset.code);
        inp.value = cur.join(', ');
    });
}

function renderWatcherState(s) {
    const on = s.running;
    $('wcDot').className = 'dot ' + (on ? 'on' : '');
    $('wcState').textContent = on ? 'Aktif' : 'Pasif';
    $('wc_save').textContent = on ? 'Ayarları Kaydet' : 'Kaydet ve Başlat';
    $('wc_stop').style.display = on ? '' : 'none';
    // Kısa durum satırı — tablo adı / IND gibi teknik bilgi ekranda gösterilmez.
    const parts = [];
    if (s.lastError) parts.push(`⚠ ${s.lastError}`);
    if (s.pendingCount > 0) parts.push(`${s.pendingCount} mesaj sırada bekliyor`);
    if (s.slow) {
        const hm = (iso) => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
        parts.push(s.slow.nextAt ? `Yoğun trafik modu · sıradaki gönderim ${hm(s.slow.nextAt)}`
            : s.slow.open ? 'Yoğun trafik modu' : `Yoğun trafik modu · ${s.slow.start}–${s.slow.end} arası gönderilir`);
    }
    if (s.lastPollAt) parts.push(`Son kontrol ${new Date(s.lastPollAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}`);
    if (s.lastResult?.note && !s.lastError) parts.push(s.lastResult.note);
    $('wc_status').textContent = parts.join(' · ') || (on ? 'Çalışıyor' : 'Kapalı — başlatmak için Kaydet ve Başlat');
    $('wc_info').textContent = '';
}

function collectRules() {
    return [...document.querySelectorAll('#wc_rules .rule-card')].map(card => {
        const docType = card.querySelector('.rc_docType').value;
        const custom = docType === 'custom';
        const minAmount = Math.max(0, +(custom ? card.querySelector('.rc_min').value : card.querySelector('.rc_min2').value) || 0);
        return {
            id: card.dataset.id,
            docType,
            name: card.querySelector('.rc_name').value.trim(),
            enabled: card.querySelector('.rc_enabled').checked,
            // Yön/kod/fatura-dışlama yalnız özel kuralda kullanıcıdan; hazır tipte backend belirler.
            direction: card.querySelector('.rc_dir').value,
            minAmount,
            izahatCodes: card.querySelector('.rc_codes').value.split(/[,\s]+/).map(s => s.trim()).filter(Boolean).map(Number).filter(n => !isNaN(n)),
            excludeFatura: card.querySelector('.rc_excludeFatura').checked,
            includeContent: card.querySelector('.rc_includeContent').checked,
            template: card.querySelector('.rc_template').value,
        };
    });
}

function collectWatcherConfig() {
    return {
        firmaNo: $('wc_firma').value,
        donemNo: $('wc_donem').value,
        intervalSec: Math.max(10, +$('wc_interval').value || 30),
        verifyOnWhatsApp: $('wc_verify').checked,
        simulateTyping: $('wc_typing').checked,
        sendAllPhones: $('wc_allPhones').checked,
        onlySmsGonder: $('wc_onlySms').checked,
        sendAlacakli: $('wc_sendAlacakli').checked,
        cariType: $('wc_cariType').value || 'hepsi',
        watchEdits: $('wc_watchEdits').checked,
        watchDeletes: $('wc_watchDeletes').checked,
        editTemplate: $('wc_editTemplate').value,
        slowMode: $('wc_slow').checked,
        slowMinMin: $('wc_slowMin').value,
        slowMaxMin: $('wc_slowMax').value,
        slowStart: $('wc_slowStart').value,
        slowEnd: $('wc_slowEnd').value,
        rules: collectRules(),
    };
}

$('wc_save').onclick = async () => {
    $('wc_err').textContent = '';
    const cfg = collectWatcherConfig();
    if (!cfg.firmaNo || !cfg.donemNo) { $('wc_err').textContent = 'Firma ve dönem seçin.'; return; }
    const bad = cfg.rules.find(r => r.enabled && !r.template.trim());
    if (bad) { $('wc_err').textContent = `"${bad.name || 'Mesaj türü'}" etkin ama şablonu boş.`; return; }
    $('wc_save').disabled = true;
    try {
        await api('/watcher', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        // Her kartın seçili görsel/videosunu ilgili kurala yükle.
        for (const card of document.querySelectorAll('#wc_rules .rule-card')) {
            const f = card.querySelector('.rc_media').files[0];
            if (f) {
                const fd = new FormData(); fd.append('media', f);
                await fetch(`/api/watcher/rules/${card.dataset.id}/media`, { method: 'POST', body: fd, headers: profileHeaders() });
                card.querySelector('.rc_media').value = '';
            }
        }
        if (cfg.rules.some(r => r.enabled)) {
            const r = await api('/watcher/start', { method: 'POST' });
            if (!r.success) $('wc_err').textContent = r.message || 'Başlatılamadı.';
        } else {
            await api('/watcher/stop', { method: 'POST' });
        }
        await loadWatcherConfig(); // kaydedilen kurallar + medya bilgisiyle tazele
    } catch (e) { $('wc_err').textContent = 'Hata: ' + e.message; }
    $('wc_save').disabled = false;
};

$('wc_stop').onclick = async () => {
    const r = await api('/watcher/stop', { method: 'POST' });
    renderWatcherState(r.status);
};

let wcLogEntries = []; // popup'ta mesaj gösterimi için son log (index ile erişilir)

async function refreshWatcherLog() {
    try {
        const r = await api('/watcher/log');
        if (!r.success) return;
        renderWatcherState(r.status);
        const box = $('wc_log');
        if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:10px">Henüz otomatik gönderim yok.</div>'; return; }
        wcLogEntries = r.log;
        const labels = { sent: 'Gönderildi', failed: 'Başarısız', noPhone: 'Telefon yok', noSmsConsent: 'SMS izni yok', notOnWhatsApp: 'WA yok', waOffline: 'WA kapalı', queued: 'Kuyrukta', pasif: 'Cari pasif', wrongType: 'Tip dışı', alacakli: 'Alacaklı (atlandı)', dropped: 'Düşürüldü', edited: 'Güncellendi', recalled: 'Geri çekildi', cancelled: 'İptal bildirildi', recallExpired: 'Geri çekilemedi (2 gün)', cleared: 'Temizlendi', info: 'Bilgi' };
        box.innerHTML = r.log.map((e, i) => `
            <div class="logline">
                <span>${esc(e.name || '')} <span class="muted">${esc(e.phone || '')}</span>
                    ${e.tutar ? `<b>${esc(e.tutar)} TL</b>` : ''}
                    ${e.bakiye ? `<span class="muted">bakiye: ${esc(e.bakiye)} TL${e.bakiyeDurum ? ` <b>${esc(e.bakiyeDurum)}</b>` : ''}</span>` : ''}
                    ${e.evrak ? `<span class="muted">(${esc(e.evrak)})</span>` : ''}
                    ${e.error ? `<span class="muted">— ${esc(e.error)}</span>` : ''}
                    <span class="muted" style="font-size:11px">${e.at ? new Date(e.at).toLocaleTimeString('tr-TR') : ''}</span>
                    ${e.message ? `<a href="#" class="wc_msg" data-i="${i}">mesajı gör</a>` : ''}
                </span>
                <span class="st ${['sent', 'edited', 'recalled', 'cancelled'].includes(e.status) ? 'sent' : (['failed', 'recallExpired'].includes(e.status) ? 'failed' : 'info')}">${labels[e.status] || e.status}</span>
            </div>`).join('');
        box.querySelectorAll('.wc_msg').forEach(a => a.onclick = (ev) => {
            ev.preventDefault();
            showSentMessage(wcLogEntries[+a.dataset.i]);
        });
    } catch { /* yok say */ }
}

// ─── Sipariş bildirimi (cariye değil, tek sabit numaraya) ────────────────────
// Firma/dönem yukarıdaki Belge Mesajları seçimini paylaşır; ayrı zamanlayıcı.

// Sunucudaki phone.js normalizePhone'un tarayıcı ikizi — kullanıcı yazarken
// numaraların nasıl yorumlandığını anında göstermek için (0 / +90 / 90 / çıplak).
function spNormalize(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('0')) d = '90' + d.slice(1);
    else if (d.length === 10 && d.startsWith('5')) d = '90' + d;
    return d;
}
const spSplit = (raw) => String(raw || '').split(/[,;\n\r/|]+/).map(s => s.trim()).filter(Boolean);

// Girilen listeyi ayrıştırıp "şuna gidecek / bunu anlayamadım" önizlemesi yaz.
function renderSiparisPhonePreview() {
    const box = $('sp_phonePreview');
    const parts = spSplit($('sp_phone').value);
    if (!parts.length) { box.textContent = ''; box.className = 'hint'; return; }
    const ok = [], bad = [];
    parts.forEach(p => {
        const n = spNormalize(p);
        if (/^905\d{9}$/.test(n) && !ok.includes(n)) ok.push(n);
        else if (!/^905\d{9}$/.test(n)) bad.push(p);
    });
    const fmt = (n) => `0${n.slice(2, 5)} ${n.slice(5, 8)} ${n.slice(8, 10)} ${n.slice(10)}`;
    const bits = [];
    if (ok.length) bits.push(`✓ ${ok.length} numaraya gidecek: ${ok.map(fmt).join(', ')}`);
    if (bad.length) bits.push(`⚠ anlaşılmadı: ${bad.join(', ')}`);
    box.textContent = bits.join('  •  ');
    box.className = 'hint' + (bad.length ? '' : ' ok');
}

async function loadSiparisConfig() {
    const r = await api('/siparis');
    if (!r.success) return;
    const s = r.status;
    $('sp_phone').value = s.phone || '';
    $('sp_phone').oninput = renderSiparisPhonePreview;
    renderSiparisPhonePreview();
    $('sp_min').value = s.minAmount || 0;
    $('sp_includeContent').checked = s.includeContent !== false;
    $('sp_watchCancel').checked = s.watchCancel !== false;
    $('sp_template').value = s.template || '';
    $('sp_cancelTemplate').value = s.cancelTemplate || '';
    const SP_FIELDS = ['{firma}', '{kod}', '{evrak}', '{tarih}', '{saat}', '{tutar}', '{firmaadi}'];
    mountTemplateEditor($('sp_template'), SP_FIELDS, { caption: 'Size böyle gelecek' });
    mountTemplateEditor($('sp_cancelTemplate'), SP_FIELDS, { caption: 'Size böyle gelecek' });
    $('sp_interval').value = s.intervalSec || 30;
    $('sp_respectWindow').checked = s.respectSendWindow === true;
    $('sp_typing').checked = s.simulateTyping === true;
    renderSiparisState(s);
}

function renderSiparisState(s) {
    const on = s.running;
    $('spDot').className = 'dot ' + (on ? 'on' : '');
    $('spState').textContent = on ? `Açık · ${s.phones?.length || 0} numara` : 'Kapalı';
    $('sp_save').textContent = on ? 'Kaydet' : 'Kaydet ve Başlat';
    $('sp_stop').style.display = on ? '' : 'none';
    const parts = [];
    if (s.lastError) parts.push(`⚠ ${s.lastError}`);
    if (s.invalidPhones?.length) parts.push(`⚠ anlaşılmayan numara: ${s.invalidPhones.join(', ')}`);
    if (s.pendingCount > 0) parts.push(`${s.pendingCount} bildirim sırada`);
    if (s.lastPollAt) parts.push(`Son kontrol ${new Date(s.lastPollAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}`);
    if (s.lastResult?.note && !s.lastError) parts.push(s.lastResult.note);
    $('sp_status').textContent = parts.join(' · ') || '—';
    $('sp_info').textContent = '';
}

function collectSiparisConfig() {
    return {
        firmaNo: $('wc_firma').value,      // firma/dönem Belge Mesajları kartından
        donemNo: $('wc_donem').value,
        phone: $('sp_phone').value.trim(),
        minAmount: Math.max(0, +$('sp_min').value || 0),
        includeContent: $('sp_includeContent').checked,
        watchCancel: $('sp_watchCancel').checked,
        template: $('sp_template').value,
        cancelTemplate: $('sp_cancelTemplate').value,
        intervalSec: Math.max(10, +$('sp_interval').value || 30),
        respectSendWindow: $('sp_respectWindow').checked,
        simulateTyping: $('sp_typing').checked,
    };
}

$('sp_save').onclick = async () => {
    $('sp_err').textContent = '';
    const cfg = collectSiparisConfig();
    if (!cfg.firmaNo || !cfg.donemNo) { $('sp_err').textContent = 'Önce Belge Mesajları ekranında firma ve dönem seçin.'; return; }
    if (!cfg.phone) { $('sp_err').textContent = 'En az bir bildirim numarası girin.'; return; }
    if (!cfg.template.trim()) { $('sp_err').textContent = 'Sipariş mesajı boş olamaz.'; return; }
    $('sp_save').disabled = true;
    try {
        await api('/siparis', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        const r = await api('/siparis/start', { method: 'POST' });
        if (!r.success) $('sp_err').textContent = r.message || 'Başlatılamadı.';
        await loadSiparisConfig();
    } catch (e) { $('sp_err').textContent = 'Hata: ' + e.message; }
    $('sp_save').disabled = false;
};

$('sp_stop').onclick = async () => {
    const r = await api('/siparis/stop', { method: 'POST' });
    renderSiparisState(r.status);
};

$('sp_test').onclick = async () => {
    $('sp_err').textContent = '';
    const cfg = collectSiparisConfig();
    if (!cfg.phone) { $('sp_err').textContent = 'Önce bildirim numarası girin.'; return; }
    $('sp_test').disabled = true;
    try {
        // Test gerçek şablonla gider → önce ekrandaki ayarları kaydet.
        await api('/siparis', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        const r = await api('/siparis/test', { method: 'POST' });
        $('sp_err').textContent = r.success ? '' : (r.message || 'Test gönderilemedi.');
        if (r.success) $('sp_status').textContent = r.message || 'Test mesajı gönderildi.';
        refreshSiparisLog();
    } catch (e) { $('sp_err').textContent = 'Hata: ' + e.message; }
    $('sp_test').disabled = false;
};

let spLogEntries = [];

async function refreshSiparisLog() {
    try {
        const r = await api('/siparis/log');
        if (!r.success) return;
        renderSiparisState(r.status);
        const box = $('sp_log');
        if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:10px">Henüz sipariş bildirimi yok.</div>'; return; }
        spLogEntries = r.log;
        const labels = { sent: 'Gönderildi', cancelled: 'İptal bildirildi', queued: 'Kuyrukta', failed: 'Başarısız', noPhone: 'Numara yok', skipped: 'Atlandı', cleared: 'Temizlendi' };
        box.innerHTML = r.log.map((e, i) => `
            <div class="logline">
                <span>${esc(e.firma || '')}
                    ${e.tutar ? `<b>${esc(e.tutar)} TL</b>` : ''}
                    ${e.evrak ? `<span class="muted">(${esc(e.evrak)})</span>` : ''}
                    ${e.error ? `<span class="muted">— ${esc(e.error)}</span>` : ''}
                    <span class="muted" style="font-size:11px">${e.at ? new Date(e.at).toLocaleTimeString('tr-TR') : ''}</span>
                    ${e.message ? `<a href="#" class="sp_msg" data-i="${i}">mesajı gör</a>` : ''}
                </span>
                <span class="st ${e.status === 'sent' ? 'sent' : (e.status === 'failed' ? 'failed' : 'info')}">${labels[e.status] || e.status}</span>
            </div>`).join('');
        box.querySelectorAll('.sp_msg').forEach(a => a.onclick = (ev) => {
            ev.preventDefault();
            showSentMessage(spLogEntries[+a.dataset.i]);
        });
    } catch { /* yok say */ }
}

// ═══════════════════════════════════════════════════════════════════════════
//  VADE TAKİBİ — çek / senet / vadeli visa (tek sabit numaraya bildirim)
//  Sipariş kartıyla aynı desen: firma/dönem Belge Mesajları kartından alınır.
// ═══════════════════════════════════════════════════════════════════════════
function renderVadePhonePreview() {
    const box = $('vd_phonePreview');
    const parts = String($('vd_phone').value || '').split(/[,;\n\r/|]+/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) { box.textContent = ''; box.className = 'hint'; return; }
    const ok = [], bad = [];
    parts.forEach(p => {
        const n = spNormalize(p);
        if (/^905\d{9}$/.test(n) && !ok.includes(n)) ok.push(n);
        else if (!/^905\d{9}$/.test(n)) bad.push(p);
    });
    const fmt = (n) => `0${n.slice(2, 5)} ${n.slice(5, 8)} ${n.slice(8, 10)} ${n.slice(10)}`;
    const bits = [];
    if (ok.length) bits.push(`✓ ${ok.length} numaraya gidecek: ${ok.map(fmt).join(', ')}`);
    if (bad.length) bits.push(`⚠ anlaşılmadı: ${bad.join(', ')}`);
    box.textContent = bits.join('  •  ');
    box.className = 'hint' + (bad.length ? '' : ' ok');
}

async function loadVadeConfig() {
    const r = await api('/vade');
    if (!r.success) return;
    const s = r.status;
    $('vd_phone').value = s.phone || '';
    $('vd_phone').oninput = renderVadePhonePreview;
    renderVadePhonePreview();
    $('vd_days').value = (s.days || []).join(', ');
    $('vd_t_cek').checked = s.types?.cek !== false;
    $('vd_t_senet').checked = s.types?.senet !== false;
    $('vd_t_visa').checked = s.types?.visa === true;
    $('vd_visaTaksit').checked = s.visaOnlyTaksit !== false;
    $('vd_ruleFirst').value = s.visaRuleFirst ?? '';
    $('vd_ruleEvery').value = s.visaRuleEvery ?? 30;
    $('vd_t_taksit').checked = s.types?.taksit === true;
    $('vd_direction').value = s.direction || 'ikisi';
    $('vd_min').value = s.minAmount || 0;
    $('vd_group').checked = s.groupMessages !== false;
    $('vd_template').value = s.template || '';
    $('vd_headerTemplate').value = s.headerTemplate || '';
    $('vd_lineTemplate').value = s.lineTemplate || '';
    const VD_FIELDS = ['{tur}', '{belgeno}', '{firma}', '{banka}', '{taksit}', '{vade}', '{kalan}', '{tutar}', '{yon}', '{kod}', '{firmaadi}'];
    const VD_OPTS = { caption: 'Size böyle gelecek', labels: { '{kalan}': 'Kalan süre' }, overrides: { '{kalan}': '3 gün kaldı', '{firma}': 'ÖRNEK MÜŞTERİ A.Ş.', '{tutar}': '125.000,00' } };
    mountTemplateEditor($('vd_template'), VD_FIELDS, {
        ...VD_OPTS,
        presets: [
            { t: 'Ayrıntılı', v: '⏰ *Vade Hatırlatma* — {kalan}\n{tur} {belgeno} • {yon}\nCari: {firma}\nVade: {vade}\nTutar: {tutar} TL' },
            { t: 'Tek satır', v: '⏰ {kalan}: {firma} — {tur} {belgeno} — {tutar} TL ({vade})' },
        ],
    });
    mountTemplateEditor($('vd_lineTemplate'), VD_FIELDS, VD_OPTS);
    $('vd_portfoy').checked = s.onlyPortfoy !== false;
    $('vd_cust').checked = s.customer?.enabled === true;
    $('vd_cust').onchange = () => { $('vd_custBox').style.display = $('vd_cust').checked ? '' : 'none'; };
    $('vd_cust').onchange();
    $('vd_custDays').value = (s.customer?.days || [3]).join(', ');
    $('vd_custTemplate').value = s.customer?.template || '';
    mountTemplateEditor($('vd_custTemplate'), ['{firma}', '{liste}', '{tur}', '{belgeno}', '{vade}', '{kalan}', '{tutar}', '{adet}', '{toplam}', '{firmaadi}'], {
        caption: 'Müşteri böyle görecek', labels: { '{kalan}': 'Kalan süre' },
        overrides: { '{kalan}': '3 gün kaldı', '{firma}': 'ÖRNEK MÜŞTERİ A.Ş.', '{tutar}': '125.000,00' },
    });
    $('vd_fromHour').value = s.sendFromHour ?? 9;
    $('vd_toHour').value = s.sendToHour ?? 20;
    $('vd_interval').value = s.intervalSec || 900;
    $('vd_respectWindow').checked = s.respectSendWindow === true;
    $('vd_typing').checked = s.simulateTyping === true;
    renderVadeState(s);
}

function renderVadeState(s) {
    const on = s.running;
    $('vdDot').className = 'dot ' + (on ? 'on' : '');
    const kinds = [s.types?.cek && 'çek', s.types?.senet && 'senet', s.types?.visa && 'visa', s.types?.taksit && 'taksit'].filter(Boolean).join(', ');
    $('vdState').textContent = on ? `Açık · ${(s.days || []).join(', ')} gün kala · ${kinds}${s.customer?.enabled ? ' · müşteriye' : ''}` : 'Kapalı';
    $('vd_save').textContent = on ? 'Kaydet' : 'Kaydet ve Başlat';
    $('vd_stop').style.display = on ? '' : 'none';
    const parts = [];
    if (s.lastError) parts.push(`⚠ ${s.lastError}`);
    if (s.invalidPhones?.length) parts.push(`⚠ anlaşılmayan numara: ${s.invalidPhones.join(', ')}`);
    if (s.pendingCount > 0) parts.push(`${s.pendingCount} bildirim sırada`);
    if (s.lastPollAt) parts.push(`Son kontrol ${new Date(s.lastPollAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}`);
    if (s.lastResult?.note && !s.lastError) parts.push(s.lastResult.note);
    $('vd_status').textContent = parts.join(' · ') || '—';
    $('vd_info').textContent = '';
}

function collectVadeConfig() {
    return {
        firmaNo: $('wc_firma').value,      // firma/dönem Belge Mesajları kartından
        donemNo: $('wc_donem').value,
        phone: $('vd_phone').value.trim(),
        days: $('vd_days').value,
        types: {
            cek: $('vd_t_cek').checked,
            senet: $('vd_t_senet').checked,
            visa: $('vd_t_visa').checked,
            taksit: $('vd_t_taksit').checked,
        },
        visaOnlyTaksit: $('vd_visaTaksit').checked,
        visaRuleFirst: $('vd_ruleFirst').value.trim(),
        visaRuleEvery: $('vd_ruleEvery').value.trim(),
        direction: $('vd_direction').value,
        onlyPortfoy: $('vd_portfoy').checked,
        customer: {
            enabled: $('vd_cust').checked,
            days: $('vd_custDays').value,
            template: $('vd_custTemplate').value,
        },
        minAmount: Math.max(0, +$('vd_min').value || 0),
        groupMessages: $('vd_group').checked,
        template: $('vd_template').value,
        headerTemplate: $('vd_headerTemplate').value,
        lineTemplate: $('vd_lineTemplate').value,
        sendFromHour: Math.min(23, Math.max(0, +$('vd_fromHour').value || 0)),
        sendToHour: Math.min(23, Math.max(0, +$('vd_toHour').value || 23)),
        intervalSec: Math.max(60, +$('vd_interval').value || 900),
        respectSendWindow: $('vd_respectWindow').checked,
        simulateTyping: $('vd_typing').checked,
    };
}

function vadeValidate(cfg) {
    if (!cfg.firmaNo || !cfg.donemNo) return 'Sayfanın üstünden firma ve dönem seçin.';
    if (!cfg.phone && !cfg.customer.enabled) return 'Haber verilecek numarayı girin.';
    if (!/\d/.test(cfg.days)) return 'Kaç gün kala haber verileceğini girin (ör. 3, 0).';
    if (cfg.phone && !Object.values(cfg.types).some(Boolean)) return 'Çek, senet veya visadan en az birini seçin.';
    if (cfg.phone && !cfg.template.trim()) return 'Mesaj boş olamaz.';
    if (cfg.customer.enabled && !/\d/.test(cfg.customer.days)) return 'Müşteriye kaç gün kala gideceğini girin (ör. 3).';
    if (cfg.customer.enabled && !cfg.customer.template.trim()) return 'Müşteri mesajı boş olamaz.';
    return '';
}

$('vd_save').onclick = async () => {
    $('vd_err').textContent = '';
    const cfg = collectVadeConfig();
    const err = vadeValidate(cfg);
    if (err) { $('vd_err').textContent = err; return; }
    $('vd_save').disabled = true;
    try {
        await api('/vade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        const r = await api('/vade/start', { method: 'POST' });
        if (!r.success) $('vd_err').textContent = r.message || 'Başlatılamadı.';
        await loadVadeConfig();
    } catch (e) { $('vd_err').textContent = 'Hata: ' + e.message; }
    $('vd_save').disabled = false;
};

$('vd_stop').onclick = async () => {
    const r = await api('/vade/stop', { method: 'POST' });
    renderVadeState(r.status);
};

// Kart satışı dökümü — visa neden gelmiyor sorusunun cevabı (önizlemenin üstünde).
function vadeVisaNote(v) {
    if (!v) return '';
    const lines = [];
    if (!v.acik) lines.push('Kredi kartı: bu dönemde tahsil edilmemiş kart satışı yok.');
    else {
        lines.push(`Kredi kartı — tahsil edilmemiş: ${v.acik} · Vega'da vadeli: ${v.vadeli} (ileri tarihli: ${v.ileri}) · vadesiz: ${v.vadesiz}`);
        if (v.vadesiz && !v.rule) lines.push("Vadesizler alınmıyor: Vega'da banka anlaşması (blokaj günü / taksit aralığı) girilmemiş. Gelişmiş'ten ödeme kuralı girilirse hesaplanır.");
        if (v.vadesiz && v.rule) lines.push(`Vadesizler kuralla hesaplanıyor: ilk ödeme ${v.rule.first} gün sonra, ${v.rule.every ? `taksitler ${v.rule.every} gün arayla` : 'hepsi birden'}.`);
        if (v.onlyTaksit && v.pesin) lines.push(`Peşin satış: ${v.pesin} — "yalnız taksitli" açık olduğu için alınmıyor.`);
    }
    return `<div class="muted" style="padding:8px 10px">${lines.map(esc).join('<br>')}</div>`;
}

// Önizleme: hangi belgeleri okuduğumuzu göster (mesaj göndermez).
$('vd_preview').onclick = async () => {
    $('vd_err').textContent = '';
    const cfg = collectVadeConfig();
    if (!cfg.firmaNo || !cfg.donemNo) { $('vd_err').textContent = 'Önce Belge Mesajları ekranında firma ve dönem seçin.'; return; }
    $('vd_preview').disabled = true;
    const box = $('vd_upcoming');
    box.style.display = '';
    box.innerHTML = '<div class="muted" style="padding:10px">Aranıyor…</div>';
    try {
        await api('/vade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        const r = await api('/vade/upcoming?days=60');
        const note = r.success ? vadeVisaNote(r.visa) : '';
        if (!r.success) { box.innerHTML = `<div class="muted" style="padding:10px">${esc(r.message || 'Okunamadı.')}</div>`; }
        else if (!r.docs.length) { box.innerHTML = note + '<div class="muted" style="padding:10px">Önümüzdeki 60 günde vadesi gelen çek/senet/visa yok.</div>'; }
        else {
            box.innerHTML = note + r.docs.map(d => `
                <div class="logline">
                    <span>${esc(d.kalan)} — <b>${esc(d.turAdi)}</b> ${esc(d.belgeno || '')}
                        ${d.taksitStr ? `<span class="muted">${esc(d.taksitStr)}</span>` : ''}${d.kural ? ` <span class="muted" title="Vega'da vade yok; Gelişmiş'teki ödeme kuralıyla hesaplandı">(kural)</span>` : ''}
                        <span class="muted">${esc(d.yonAdi)}</span>
                        — ${esc(d.firma)} <b>${esc(d.tutarStr)} TL</b>
                        <span class="muted">(${esc(d.vadeStr || '')})</span>
                        ${d.hedef === 'musteri' ? '<span class="muted">· müşteriye</span>' : ''}
                    </span>
                    <span class="st ${d.bildirildi ? 'sent' : 'info'}">${d.bildirildi ? 'Bildirildi' : 'Bekliyor'}</span>
                </div>`).join('');
        }
    } catch (e) { box.innerHTML = `<div class="muted" style="padding:10px">Hata: ${esc(e.message)}</div>`; }
    $('vd_preview').disabled = false;
};

$('vd_test').onclick = async () => {
    $('vd_err').textContent = '';
    const cfg = collectVadeConfig();
    if (!cfg.phone) { $('vd_err').textContent = 'Önce bildirim numarası girin.'; return; }
    $('vd_test').disabled = true;
    try {
        await api('/vade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
        const r = await api('/vade/test', { method: 'POST' });
        $('vd_err').textContent = r.success ? '' : (r.message || 'Test gönderilemedi.');
        if (r.success) $('vd_status').textContent = r.message || 'Test mesajı gönderildi.';
        refreshVadeLog();
    } catch (e) { $('vd_err').textContent = 'Hata: ' + e.message; }
    $('vd_test').disabled = false;
};

let vdLogEntries = [];

async function refreshVadeLog() {
    try {
        const r = await api('/vade/log');
        if (!r.success) return;
        renderVadeState(r.status);
        const box = $('vd_log');
        if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:10px">Henüz vade bildirimi yok.</div>'; return; }
        vdLogEntries = r.log;
        const labels = { sent: 'Gönderildi', queued: 'Kuyrukta', failed: 'Başarısız', noPhone: 'Numara yok', skipped: 'Atlandı', cleared: 'Temizlendi' };
        box.innerHTML = r.log.map((e, i) => `
            <div class="logline">
                <span>${esc(e.firma || '')}
                    ${e.hedef === 'musteri' ? '<span class="muted">· müşteriye</span>' : ''}
                    ${e.tur ? `<span class="muted">${esc(e.tur)}</span>` : ''}
                    ${e.tutar ? `<b>${esc(e.tutar)} TL</b>` : ''}
                    ${e.kalan ? `<span class="muted">— ${esc(e.kalan)}</span>` : ''}
                    ${e.evrak ? `<span class="muted">(${esc(e.evrak)})</span>` : ''}
                    ${e.error ? `<span class="muted">— ${esc(e.error)}</span>` : ''}
                    <span class="muted" style="font-size:11px">${e.at ? new Date(e.at).toLocaleTimeString('tr-TR') : ''}</span>
                    ${e.message ? `<a href="#" class="vd_msg" data-i="${i}">mesajı gör</a>` : ''}
                </span>
                <span class="st ${e.status === 'sent' ? 'sent' : (e.status === 'failed' ? 'failed' : 'info')}">${labels[e.status] || e.status}</span>
            </div>`).join('');
        box.querySelectorAll('.vd_msg').forEach(a => a.onclick = (ev) => {
            ev.preventDefault();
            showSentMessage(vdLogEntries[+a.dataset.i]);
        });
    } catch { /* yok say */ }
}

// Mesaj/değişken yer tutucuları client tarafında doldur (toplu log popup'ı için).
// Sunucudaki renderMessage ile aynı: {ad}/{unvan}/{firma}/{kod}.
function renderClientMessage(tpl, r) {
    return String(tpl || '')
        .replace(/\{ad\}/gi, r.name || r.unvan || '')
        .replace(/\{unvan\}/gi, r.unvan || r.name || '')
        .replace(/\{firma\}/gi, r.firma || r.unvan || r.name || '')
        .replace(/\{kod\}/gi, r.kod || '');
}

// Popup'taki firma/cari bilgi bloğunu doldur (boş alanlar gizlenir).
function fillCariInfo(pairs) {
    const box = $('msgModalCari');
    const rows = pairs.filter(([, v]) => v != null && String(v).trim() !== '');
    box.innerHTML = rows.map(([k, v]) => `<div><span class="ci-k">${esc(k)}</span><span class="ci-v">${esc(v)}</span></div>`).join('');
    box.style.display = rows.length ? '' : 'none';
}

// Otomatik tahsilat log'undan: gönderilen mesaj + cari/firma bilgileri.
function showSentMessage(e) {
    if (!e || !e.message) return;
    $('msgModalMeta').textContent = [e.phone, e.at ? new Date(e.at).toLocaleString('tr-TR') : ''].filter(Boolean).join('  ·  ');
    fillCariInfo([
        ['Firma', e.firma || e.name],
        ['Ünvan', e.name],
        ['Kod', e.kod],
        ['Telefon', e.phone],
        ['Ödenen', e.tutar ? e.tutar + ' TL' : ''],
        ['Bakiye', e.bakiye ? e.bakiye + ' TL' + (e.bakiyeDurum ? ` (${e.bakiyeDurum})` : '') : ''],
        ['Evrak', e.evrak],
    ]);
    $('msgModalText').textContent = e.message;
    $('msgModal').classList.remove('hidden');
}

// Toplu gönderim log'undan: şablonu cariye göre doldur + cari/firma bilgileri.
function showBulkMessage(r, status) {
    const stLabel = { sent: 'Gönderildi', failed: 'Başarısız', invalid: 'Geçersiz no', notOnWhatsApp: 'WA yok', optedOut: 'DUR listesinde' }[status] || status;
    $('msgModalMeta').textContent = [r.phone, stLabel].filter(Boolean).join('  ·  ');
    fillCariInfo([
        ['Firma', r.firma || r.unvan],
        ['Ünvan', r.unvan],
        ['Kod', r.kod],
        ['Telefon', r.phone],
        ['Geçerli numara', r.valid ? 'Evet' : 'Hayır'],
        ['SMS Gönder izni', r.smsGonder ? 'Var' : 'Yok'],
    ]);
    $('msgModalText').textContent = renderClientMessage(state.jobMessage, r);
    $('msgModal').classList.remove('hidden');
}
$('msgModalClose').onclick = () => $('msgModal').classList.add('hidden');

// ═══════════════════════════════════════════════════════════════════════════
//  Bakiye / Borç Hatırlatma (periyodik)
// ═══════════════════════════════════════════════════════════════════════════
const RM_VARS = ['{firma}', '{ad}', '{bakiye}', '{kalan}', '{durum}', '{vade}', '{vadeNot}', '{gecikmeGun}', '{enEskiVade}'];
const RM_TYPE_LABEL = { anyBalance: 'Borcu olanlara hatırlat', overdueBuyer: 'Geciken borç hatırlatma (borçlular)' };
let rmLoaded = false;
let rmLogTimer = null;

async function initRemindersView() {
    if (!rmLoaded) {
        const fr = await api('/firmalar');
        const sel = $('rm_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        sel.onchange = () => loadRemindersDonemler();
        $('rm_save').onclick = saveReminders;
        rmLoaded = true;
    }
    await loadRemindersConfig();
    if (rmLogTimer) clearInterval(rmLogTimer);
    refreshRemindersLog();
    rmLogTimer = setInterval(refreshRemindersLog, 5000);
}

async function loadRemindersDonemler(selectDonem) {
    const firmaNo = $('rm_firma').value;
    const sel = $('rm_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo; o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

async function loadRemindersConfig() {
    const r = await api('/reminders');
    if (!r.success) return;
    const s = r.status;
    const ctx = localContext();
    if (s.firmaNo) $('rm_firma').value = s.firmaNo;
    else if (ctx.firmaNo) $('rm_firma').value = ctx.firmaNo;
    await loadRemindersDonemler(s.donemNo || ctx.donemNo);
    renderReminderCards(s.reminders || []);
    renderRemindersStatus(s);
}

function renderReminderCards(reminders) {
    const box = $('rm_cards');
    box.innerHTML = '';
    reminders.forEach(rem => box.appendChild(createReminderCard(rem)));
}

const RM_PRESETS = [
    { t: 'Nazik bilgilendirme', v: 'Sayın {firma}, cari hesabınızda {bakiye} TL bakiye bulunmaktadır. Bilginize sunar, iyi çalışmalar dileriz.' },
    { t: 'Ödeme ricası', v: 'Sayın {firma}, {bakiye} TL tutarındaki bakiyenizin ödemesini rica ederiz. Ödeme yaptıysanız bu mesajı dikkate almayınız.' },
];

// Akordeon satırı: kapalıyken "ad · her N günde bir, saat", tıklayınca ayarlar.
// Sınıf adları collectReminders ile sözleşmelidir.
function createReminderCard(rem) {
    const card = document.createElement('div');
    card.className = 'rule-card acc-item' + (rem.enabled ? '' : ' off');
    card.dataset.id = rem.id;
    card.dataset.type = rem.type;
    const isOverdue = rem.type === 'overdueBuyer';
    // Normal bakiye: vade YOK (sadece kalan borç). Geciken (askıda): gecikmeGun/enEskiVade.
    const vars = RM_VARS.filter(v => isOverdue
        ? (v !== '{vade}' && v !== '{vadeNot}')
        : (v !== '{gecikmeGun}' && v !== '{enEskiVade}' && v !== '{vade}' && v !== '{vadeNot}'));
    const mediaInfo = (rem.media && rem.media.name)
        ? `Kayıtlı: <b>${esc(rem.media.name)}</b>${rem.media.kind ? ` (${esc(rem.media.kind)})` : ''} <a href="#" class="rm_mediaClear">Kaldır</a>` : '';
    const startVal = rem.startDate ? String(rem.startDate).slice(0, 10) : '';
    card.innerHTML = `
        <div class="acc-head">
            <input type="checkbox" class="rm_enabled" title="Açık / kapalı" ${rem.enabled ? 'checked' : ''} />
            <div class="acc-head-txt">
                <span class="acc-t rm_title"></span>
                <span class="acc-s rm_sum"></span>
            </div>
        </div>
        <div class="acc-body">
            <div class="field">
                <label>Mesaj</label>
                <textarea class="rm_template" placeholder="Sayın {firma}, ...">${esc(rem.template || '')}</textarea>
            </div>
            <div class="grid2">
                <div><label>Kaç günde bir?</label><input class="rm_interval" type="number" min="1" value="${Number(rem.intervalDays) || 7}" /></div>
                <div><label>Saat</label><input class="rm_time" type="time" value="${esc(rem.sendTime || '10:00')}" /></div>
            </div>
            <details class="adv">
                <summary>Gelişmiş</summary>
                <div class="field"><label>Adı</label><input class="rm_name" value="${esc(rem.name || RM_TYPE_LABEL[rem.type] || '')}" /></div>
                <div class="grid2">
                    <div><label>Başlangıç tarihi</label><input class="rm_start" type="date" value="${esc(startVal)}" /></div>
                    <div><label>En az tutar (TL)</label><input class="rm_min" type="number" min="0" value="${Number(rem.minAmount) || 0}" /></div>
                    <div><label>Varsayılan vade günü</label><input class="rm_vade" type="number" min="0" value="${Number(rem.vadeGunDefault) || 90}" /></div>
                </div>
                <label class="check" style="margin-top:8px"><input type="checkbox" class="rm_onlySms" ${rem.onlySmsGonder ? 'checked' : ''} /> Yalnız mesaj izni olanlara</label>
                <label class="check"><input type="checkbox" class="rm_verify" ${rem.verifyOnWhatsApp !== false ? 'checked' : ''} /> Numara WhatsApp'ta mı kontrol et</label>
                <div class="field" style="margin-top:8px">
                    <label>Görsel / video</label>
                    <input type="file" class="rm_media" accept="image/*,video/*" />
                    <div class="rm_mediaInfo hint" style="${mediaInfo ? '' : 'display:none'}">${mediaInfo}</div>
                </div>
            </details>
            <div class="acc-foot">
                <button class="btn ghost sm rm_preview" type="button" title="Göndermeden: kime ne gidecek">Kime gidecek?</button>
                <button class="btn ghost sm rm_test" type="button" title="Şimdi bir kez gönder">Şimdi gönder</button>
            </div>
        </div>`;

    const tpl = card.querySelector('.rm_template');
    const updateHead = () => {
        card.querySelector('.rm_title').textContent = card.querySelector('.rm_name').value.trim() || RM_TYPE_LABEL[rem.type] || 'Hatırlatma';
        const n = +card.querySelector('.rm_interval').value || 7;
        card.querySelector('.rm_sum').textContent = `Her ${n} günde bir · saat ${card.querySelector('.rm_time').value || '10:00'}`;
    };
    updateHead();
    ['.rm_name', '.rm_interval', '.rm_time'].forEach(s => card.querySelector(s).addEventListener('input', updateHead));

    const head = card.querySelector('.acc-head');
    const enabled = card.querySelector('.rm_enabled');
    head.addEventListener('click', (e) => { if (e.target !== enabled) card.classList.toggle('open'); });
    enabled.addEventListener('change', () => card.classList.toggle('off', !enabled.checked));

    card.querySelector('.rm_test').onclick = () => testReminder(card);
    card.querySelector('.rm_preview').onclick = () => previewReminderCard(card);
    // overdueBuyer (geciken/vade) ŞU AN ASKIDA: kart gizli ama DOM'da kalır →
    // collectReminders config'te korur (pasif). Vade düzeltilince bu satır kalkar.
    if (isOverdue) card.style.display = 'none';
    const mc = card.querySelector('.rm_mediaClear');
    if (mc) mc.onclick = async (e) => {
        e.preventDefault();
        await api(`/reminders/${rem.id}/media/clear`, { method: 'POST' });
        const box = card.querySelector('.rm_mediaInfo'); box.style.display = 'none'; box.innerHTML = '';
    };
    mountTemplateEditor(tpl, vars, { presets: RM_PRESETS, labels: { '{kalan}': 'Geciken tutar' } });
    return card;
}

function collectReminders() {
    return [...document.querySelectorAll('#rm_cards .rule-card')].map(card => {
        const rem = {
            id: card.dataset.id, type: card.dataset.type,
            name: card.querySelector('.rm_name').value.trim(),
            enabled: card.querySelector('.rm_enabled').checked,
            template: card.querySelector('.rm_template').value,
            intervalDays: Math.max(1, +card.querySelector('.rm_interval').value || 7),
            sendTime: card.querySelector('.rm_time').value || '10:00',
            startDate: card.querySelector('.rm_start').value || null,
            minAmount: Math.max(0, +card.querySelector('.rm_min').value || 0),
            onlySmsGonder: card.querySelector('.rm_onlySms').checked,
            verifyOnWhatsApp: card.querySelector('.rm_verify').checked,
        };
        const vade = card.querySelector('.rm_vade');
        if (vade) rem.vadeGunDefault = Math.max(0, +vade.value || 90);
        return rem;
    });
}

async function saveRemindersConfig() {
    const cfg = { firmaNo: $('rm_firma').value, donemNo: $('rm_donem').value, reminders: collectReminders() };
    await api('/reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
    // kart medyalarını yükle
    for (const card of document.querySelectorAll('#rm_cards .rule-card')) {
        const f = card.querySelector('.rm_media').files[0];
        if (f) {
            const fd = new FormData(); fd.append('media', f);
            await fetch(`/api/reminders/${card.dataset.id}/media`, { method: 'POST', body: fd, headers: profileHeaders() });
            card.querySelector('.rm_media').value = '';
        }
    }
}

async function saveReminders() {
    $('rm_err').textContent = '';
    const cfg = collectReminders();
    const bad = cfg.find(r => r.enabled && !r.template.trim());
    if (bad) { $('rm_err').textContent = `"${bad.name}" etkin ama şablonu boş.`; return; }
    if (!$('rm_firma').value) { $('rm_err').textContent = 'Firma seçin.'; return; }
    $('rm_save').disabled = true;
    try { await saveRemindersConfig(); await loadRemindersConfig(); }
    catch (e) { $('rm_err').textContent = 'Hata: ' + e.message; }
    $('rm_save').disabled = false;
}

async function testReminder(card) {
    $('rm_err').textContent = '';
    if (!confirm('Bu kategoriye uyan TÜM carilere şimdi hatırlatma gönderilecek (zaten yakın zamanda gönderilenler atlanır). Devam edilsin mi?')) return;
    const btn = card.querySelector('.rm_test');
    btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        await saveRemindersConfig(); // önce kaydet (firma/dönem + şablon güncel)
        const r = await api('/reminders/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: card.dataset.id }) });
        if (!r.success) $('rm_err').textContent = r.message || 'Gönderilemedi.';
        if (r.status) renderRemindersStatus(r.status);
        refreshRemindersLog();
    } catch (e) { $('rm_err').textContent = 'Hata: ' + e.message; }
    btn.disabled = false; btn.textContent = 'Şimdi gönder';
}

// ─── Önizleme (göndermeden: kime ne gidecek) ─────────────────────────────────
let rmPreviewId = null;
async function previewReminderCard(card) {
    $('rm_err').textContent = '';
    const btn = card.querySelector('.rm_preview');
    btn.disabled = true; const old = btn.textContent; btn.textContent = 'Hazırlanıyor...';
    try {
        await saveRemindersConfig(); // firma/dönem + güncel şablonla önizle
        const r = await api('/reminders/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: card.dataset.id }) });
        if (!r.success) { $('rm_err').textContent = r.message || 'Önizlenemedi.'; return; }
        rmPreviewId = card.dataset.id;
        renderReminderPreview(r);
        $('rmPreviewModal').classList.remove('hidden');
    } catch (e) { $('rm_err').textContent = 'Hata: ' + e.message; }
    finally { btn.disabled = false; btn.textContent = old; }
}

function renderReminderPreview(r) {
    const rows = r.rows || [];
    const willSend = r.willSend || 0;
    $('rmpvMeta').innerHTML = `Toplam aday: <b>${r.total || 0}</b> &nbsp;•&nbsp; Gönderilecek: <b>${willSend}</b> &nbsp;•&nbsp; Atlanacak: <b>${(r.total || 0) - willSend}</b>${r.donemNo ? ` &nbsp;•&nbsp; Dönem: ${esc(String(r.donemNo))}` : ''} &nbsp;—&nbsp; <span class="muted">hiçbiri henüz GÖNDERİLMEDİ</span>`;
    if (!rows.length) { $('rmpvBody').innerHTML = `<div class="muted" style="padding:12px">${esc(r.note || 'Aday cari yok.')}</div>`; $('rmpvConfirm').disabled = true; return; }
    $('rmpvConfirm').disabled = willSend === 0;
    $('rmpvBody').innerHTML = rows.map(x => {
        const ind = esc(String(x.ind));
        const hasPhone = x.phone && x.valid;
        const phoneLabel = hasPhone
            ? `<span class="muted">${esc(x.phone)}${x.phoneManual ? ' <b>(elle)</b>' : ''}</span>`
            : `<span class="muted" style="color:#d33">telefon yok</span> <button class="btn ghost xs" data-act="edit" data-ind="${ind}" title="Elle telefon ekle">✎ No. ekle</button>`;
        const sendBtn = hasPhone
            ? `<button class="btn ghost xs" data-act="send" data-ind="${ind}" title="Bu cariye şimdi gönder">${x.willSend ? 'Gönder' : 'Yine de gönder'}</button>`
            : '';
        return `
        <div class="logline" data-ind="${ind}" style="display:block; padding:10px 12px; opacity:${(x.willSend || hasPhone) ? '1' : '0.6'}">
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
                <b>${esc(x.name)}</b>
                ${phoneLabel}
                ${x.bakiyeStr ? `<span><b>${esc(x.bakiyeStr)} TL</b>${x.durum ? ` ${esc(x.durum)}` : ''}</span>` : ''}
                ${x.vade ? `<span class="muted">son ödeme: ${esc(x.vade)}</span>` : ''}
                ${x.gecikmeGun != null ? `<span class="muted">${esc(String(x.gecikmeGun))} gün gecikme</span>` : ''}
                <span class="st ${x.willSend ? 'sent' : 'info'}" style="margin-left:auto">${x.willSend ? 'Gönderilecek' : 'Atlanacak: ' + esc(x.skipReason || '')}</span>
                ${sendBtn}
            </div>
            <div class="rmpv_editor" data-ind="${ind}" style="display:none; margin-top:6px; gap:6px; align-items:center; flex-wrap:wrap">
                <input type="text" class="rmpv_phone" placeholder="05xx xxx xx xx" style="max-width:200px" />
                <button class="btn xs" data-act="save" data-ind="${ind}">Kaydet</button>
                <span class="muted" style="font-size:11px">DB'ye yazılmaz, uygulamada saklanır</span>
            </div>
            <div style="white-space:pre-wrap; font-size:13px; line-height:1.5; margin-top:6px; padding:8px 10px; border:1px solid var(--border); border-radius:8px; background:var(--bg3)">${esc(x.message)}</div>
        </div>`;
    }).join('');
}

// Önizlemeyi yeniden çek (elle numara / gönderim sonrası willSend güncellensin).
async function reloadPreview() {
    if (!rmPreviewId) return;
    try { const r = await api('/reminders/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: rmPreviewId }) });
        if (r.success) renderReminderPreview(r);
    } catch { /* yok say */ }
}

// Satır içi aksiyonlar: pencil (düzenle) / Kaydet (elle no) / Gönder (tek cari).
$('rmpvBody').onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act, ind = btn.dataset.ind;
    if (act === 'edit') {
        const ed = $('rmpvBody').querySelector(`.rmpv_editor[data-ind="${ind}"]`);
        if (ed) { ed.style.display = ed.style.display === 'none' ? 'flex' : 'none'; const inp = ed.querySelector('.rmpv_phone'); if (inp) inp.focus(); }
        return;
    }
    if (act === 'save') {
        const ed = $('rmpvBody').querySelector(`.rmpv_editor[data-ind="${ind}"]`);
        const phone = ed ? ed.querySelector('.rmpv_phone').value.trim() : '';
        if (!phone) return;
        btn.disabled = true;
        try {
            const r = await api('/reminders/manual-phone', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ind, phone }) });
            if (!r.success) { alert(r.message || 'Numara kaydedilemedi.'); btn.disabled = false; return; }
            await reloadPreview(); // numara artık görünür + Gönder çıkar
        } catch (err) { alert('Hata: ' + err.message); btn.disabled = false; }
        return;
    }
    if (act === 'send') {
        btn.disabled = true; const old = btn.textContent; btn.textContent = 'Gönderiliyor...';
        try {
            const r = await api('/reminders/send-one', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: rmPreviewId, ind }) });
            btn.textContent = r.success ? '✓ Gönderildi' : 'Başarısız';
            if (!r.success) { btn.disabled = false; alert(r.message || 'Gönderilemedi.'); }
            refreshRemindersLog();
        } catch (err) { btn.disabled = false; btn.textContent = old; alert('Hata: ' + err.message); }
        return;
    }
};

$('rmpvClose').onclick = () => { $('rmPreviewModal').classList.add('hidden'); rmPreviewId = null; };
$('rmpvConfirm').onclick = async () => {
    if (!rmPreviewId) return;
    const btn = $('rmpvConfirm'); btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        const r = await api('/reminders/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: rmPreviewId }) });
        if (!r.success) $('rm_err').textContent = r.message || 'Gönderilemedi.';
        if (r.status) renderRemindersStatus(r.status);
        refreshRemindersLog();
    } catch (e) { $('rm_err').textContent = 'Hata: ' + e.message; }
    $('rmPreviewModal').classList.add('hidden'); rmPreviewId = null;
    btn.disabled = false; btn.textContent = 'Onayla ve gönder';
};

function renderRemindersStatus(s) {
    const active = (s.reminders || []).filter(r => r.enabled).length;
    const parts = [];
    if (active) parts.push(`${active} kategori aktif`);
    else parts.push('Hiç kategori aktif değil');
    if (s.lastResult?.note) parts.push(`Son: ${s.lastResult.note}`);
    if (s.lastTickAt) parts.push(`Son denetim: ${new Date(s.lastTickAt).toLocaleTimeString('tr-TR')}`);
    if (s.lastError) parts.push(`⚠ ${s.lastError}`);
    $('rm_status').textContent = parts.join(' · ') || '—';
    $('rm_info').textContent = '';   // aynı bilgi durum satırında — iki kez yazılmasın
}

async function refreshRemindersLog() {
    try {
        const r = await api('/reminders/log');
        if (!r.success) return;
        renderRemindersStatus(r.status);
        const box = $('rm_log');
        if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:10px">Henüz hatırlatma gönderilmedi.</div>'; return; }
        const labels = { sent: 'Gönderildi', failed: 'Başarısız', noPhone: 'Telefon yok', notOnWhatsApp: 'WA yok', pasif: 'Cari pasif' };
        box.innerHTML = r.log.map(e => {
            const meta = `<span>${esc(e.name || '')} <span class="muted">${esc(e.phone || '')}</span>
                    ${e.reminder ? `<span class="muted">[${esc(e.reminder)}]</span>` : ''}
                    ${e.bakiye ? `<b>${esc(e.bakiye)} TL${e.bakiyeDurum ? ` ${esc(e.bakiyeDurum)}` : ''}</b>` : ''}
                    ${e.gecikmeGun != null ? `<span class="muted">${esc(e.gecikmeGun)} gün gecikme</span>` : ''}
                    ${e.error ? `<span class="muted">— ${esc(e.error)}</span>` : ''}
                    <span class="muted" style="font-size:11px">${e.at ? new Date(e.at).toLocaleTimeString('tr-TR') : ''}</span>
                </span>`;
            const badge = `<span class="st ${e.status === 'sent' ? 'sent' : (e.status === 'failed' ? 'failed' : 'info')}">${labels[e.status] || e.status}</span>`;
            // Gönderilemeyen/atlanan kayıt → OTOMATİK denenmez; elle "Yeniden dene".
            // noPhone ayrıca "No. ekle" (manuel numara) sunar.
            const retryable = ['noPhone', 'failed', 'notOnWhatsApp', 'pasif'];
            if (retryable.includes(e.status) && e.ind != null) {
                const ind = esc(String(e.ind));
                const rid = e.id != null ? esc(String(e.id)) : '';
                const done = rmResentKeys.has(rid + ':' + ind);
                const noPhoneBtn = e.status === 'noPhone' ? `<button class="btn ghost xs" data-act="edit" data-ind="${ind}" title="Elle telefon ekle">✎ No. ekle</button>` : '';
                const retryBtn = rid ? `<button class="btn ghost xs" data-act="send" data-id="${rid}" data-ind="${ind}" title="Şimdi yeniden gönder">Yeniden dene</button>` : '';
                const actions = done
                    ? `<span class="st sent">✓ yeniden gönderildi</span>`
                    : `${noPhoneBtn}${retryBtn}`;
                return `
            <div class="logline" data-ind="${ind}" style="display:block">
                <div style="display:flex; justify-content:space-between; gap:10px; align-items:baseline; flex-wrap:wrap">${meta}${badge}</div>
                <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-top:6px">${actions}</div>
                <div class="rmlog_editor" data-ind="${ind}" style="display:none; gap:6px; align-items:center; flex-wrap:wrap; margin-top:6px">
                    <input type="text" class="rmlog_phone" placeholder="05xx xxx xx xx" style="max-width:200px" />
                    <button class="btn xs" data-act="save" data-id="${rid}" data-ind="${ind}">Kaydet</button>
                    <span class="muted" style="font-size:11px">DB'ye yazılmaz, uygulamada saklanır</span>
                </div>
            </div>`;
            }
            return `
            <div class="logline">${meta}${badge}</div>`;
        }).join('');
    } catch { /* yok say */ }
}

// Log satırında elle numara ekle + yeniden dene (Önizle modalıyla aynı akış).
let rmResentKeys = new Set();
$('rm_log').onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act, ind = btn.dataset.ind, id = btn.dataset.id;
    const line = btn.closest('.logline');
    if (act === 'edit') {
        const ed = line && line.querySelector('.rmlog_editor');
        if (ed) { ed.style.display = ed.style.display === 'none' ? 'flex' : 'none'; const inp = ed.querySelector('.rmlog_phone'); if (inp) inp.focus(); }
        return;
    }
    if (act === 'save') {
        const ed = line && line.querySelector('.rmlog_editor');
        const phone = ed ? ed.querySelector('.rmlog_phone').value.trim() : '';
        if (!phone) return;
        btn.disabled = true;
        try {
            const r = await api('/reminders/manual-phone', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ind, phone }) });
            if (!r.success) { alert(r.message || 'Numara kaydedilemedi.'); btn.disabled = false; return; }
            refreshRemindersLog(); // numara saklandı → "Yeniden dene" ile gönder
        } catch (err) { alert('Hata: ' + err.message); btn.disabled = false; }
        return;
    }
    if (act === 'send') {
        if (!id) { alert('Bu kayıt için hatırlatma kimliği yok; Önizle ekranından gönderin.'); return; }
        btn.disabled = true; const old = btn.textContent; btn.textContent = 'Gönderiliyor...';
        try {
            const r = await api('/reminders/send-one', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ind }) });
            if (r.success) { rmResentKeys.add(id + ':' + ind); refreshRemindersLog(); }
            else { btn.disabled = false; btn.textContent = old; alert(r.message || 'Gönderilemedi.'); }
        } catch (err) { btn.disabled = false; btn.textContent = old; alert('Hata: ' + err.message); }
        return;
    }
};

// ═══════════════════════════════════════════════════════════════════════════
//  Lisans (çevrimdışı — imzalı .lic dosyası + 15 gün deneme)
//  Geçersizken sunucu tüm /api/* uçlarını kapatır; burası kapı ekranı + rozet.
// ═══════════════════════════════════════════════════════════════════════════
const LIC_REASONS = {
    TRIAL_EXPIRED: 'Deneme Süresi Doldu',
    LICENSE_EXPIRED: 'Lisans Süresi Doldu',
    LICENSE_HARDWARE_MISMATCH: 'Lisans Bu Bilgisayara Ait Değil',
    LICENSE_INVALID: 'Geçersiz Lisans',
    LICENSE_WRONG_PRODUCT: 'Yanlış Ürün Lisansı',
    LICENSE_CORRUPT: 'Bozuk Lisans Dosyası',
    LICENSE_NOT_YET_VALID: 'Lisans Henüz Geçerli Değil',
    CLOCK_TAMPERED: 'Sistem Saati Hatalı',
};

// Seçilen .lic dosyasını metne çevir.
function readLicFile(input) {
    const f = input.files && input.files[0];
    if (!f) return Promise.resolve(null);
    return f.text();
}

// Uygulamayı kilitle: tam ekran lisans kapısı.
function showLicenseGate(L) {
    show('licenseScreen');
    if (!L) return;
    $('lg_title').textContent = LIC_REASONS[L.reason] || 'Lisans Gerekli';
    $('lg_msg').textContent = L.detail
        || (L.reason === 'TRIAL_EXPIRED'
            ? `${L.trialDays} günlük ücretsiz deneme sona erdi. Kullanmaya devam etmek için lisansınızı tanımlatın.`
            : 'Devam etmek için lisansınızı tanımlatın.');
    $('lg_hwid').value = L.hardwareId || '';
    // Donanım okunamadıysa kimlik geçicidir — elle iletilirse sonra değişebilir.
    const hw = $('lg_hwWarn');
    if (hw) {
        hw.hidden = !L.hardwareIdWeak;
        hw.textContent = '⚠ Bilgisayarın donanım bilgisi şu an okunamadı; bu kimlik geçici olabilir. '
            + 'Birkaç dakika içinde kendiliğinden düzelir — kimliği iletmeden önce "Yeniden Denetle"ye basın.';
    }
    // Lisans tanımlandığı an ekranın kendiliğinden açılması için arka plan yoklaması.
    startLicenseGatePolling();
}

// Sidebar rozeti: deneme sayacı / lisans durumu.
function renderLicense(L) {
    if (!L) return;
    const pill = $('licPill');
    if (pill) pill.classList.remove('hidden');

    let label, on;
    if (!L.valid) { label = LIC_REASONS[L.reason] || 'Lisanssız'; on = false; }
    else if (L.trial) { label = `Deneme — ${L.daysLeft} gün`; on = L.daysLeft > 3; }
    else if (L.daysLeft === null) { label = 'Lisanslı (süresiz)'; on = true; }
    else { label = `Lisanslı — ${L.daysLeft} gün`; on = L.daysLeft > 15; }

    $('licLabel').textContent = label;
    $('licDot').className = 'dot ' + (on ? 'on' : 'wait');

    // Lisans modalı (rozete tıklayınca açılır).
    $('lic_machine').value = L.hardwareId || '';
    const bits = [];
    if (L.valid && L.trial) bits.push(`Deneme sürümü — ${L.daysLeft} gün kaldı`);
    else if (L.valid) bits.push(`Lisanslı: ${L.customerName || '—'}`);
    else bits.push(LIC_REASONS[L.reason] || 'Lisanssız');
    if (L.expiresAt) bits.push(`Bitiş: ${new Date(L.expiresAt * 1000).toLocaleDateString('tr-TR')}`);
    else if (L.valid && !L.trial) bits.push('Süresiz');
    if (L.detail) bits.push(L.detail);
    $('lic_state').textContent = bits.join('  ·  ');
}

async function loadLicense() {
    try { const r = await api('/license'); if (r.success) renderLicense(r.license); }
    catch { /* yok say */ }
}

// Lisans dosyasını sunucuya gönder. Geçerliyse uygulamaya gir.
// errEl / btnEl: kapı ekranı ile modal aynı mantığı paylaşır.
async function activateLicense(content, errEl, btnEl) {
    if (!content) { $(errEl).textContent = 'Önce bir .lic dosyası seçin.'; return false; }
    $(errEl).textContent = '';
    $(btnEl).disabled = true;
    try {
        const r = await fetch('/api/license/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }),
        }).then(x => x.json());

        if (!r.success) { $(errEl).textContent = r.message || 'Etkinleştirilemedi.'; return false; }
        renderLicense(r.license);
        return true;
    } catch (e) {
        $(errEl).textContent = 'Hata: ' + e.message;
        return false;
    } finally {
        $(btnEl).disabled = false;
    }
}

async function copyHwid(inputId, btnId) {
    try {
        await navigator.clipboard.writeText($(inputId).value);
        const b = $(btnId), old = b.textContent;
        b.textContent = '✓ Kopyalandı';
        setTimeout(() => { b.textContent = old; }, 1600);
    } catch { /* pano yoksa kullanıcı elle seçer */ }
}

// ─── Kapı ekranı ───
$('lg_copy').onclick = () => copyHwid('lg_hwid', 'lg_copy');
$('lg_activate').onclick = async () => {
    const content = await readLicFile($('lg_file'));
    if (await activateLicense(content, 'lg_err', 'lg_activate')) {
        await boot();   // lisans geldi → normal açılış akışı (kurulum ya da uygulama)
    }
};
// Yeniden Denetle artık sunucuya da sorar (panelden yeni verilen lisansı indirir).
$('lg_recheck').onclick = async () => {
    const btn = $('lg_recheck'), old = btn.textContent;
    $('lg_err').textContent = '';
    btn.disabled = true; btn.textContent = 'Denetleniyor...';
    try {
        const r = await fetch('/api/license/recheck', { method: 'POST' }).then(x => x.json());
        if (r.license && r.license.valid) { await boot(); return; }
        showLicenseGate(r.license);
        const f = r.fetch;
        $('lg_err').textContent = (f && (LG_FETCH_MSG[f.reason] || f.error)) || 'Lisans hâlâ geçersiz.';
    } catch (e) {
        $('lg_err').textContent = 'Denetlenemedi: ' + e.message;
    } finally {
        btn.disabled = false; btn.textContent = old;
    }
};

// ─── Uzaktan lisans alma ───
// Tedarikçi panelden lisansı tanımlar; uygulama kendi donanım kimliğiyle çeker.
// Müşteriye dosya göndermeye gerek yok. Ekran açıkken arka planda da yoklanır.
const LG_FETCH_MSG = {
    NOT_FOUND: 'Bu bilgisayara henüz lisans tanımlanmamış. Donanım kimliğini tedarikçinize ilettiyseniz birkaç dakika içinde otomatik gelecektir.',
    NETWORK: 'Lisans sunucusuna ulaşılamadı. İnternet bağlantınızı kontrol edin ya da lisans dosyanızı elle yükleyin.',
    SAME: 'Sunucudaki lisans zaten kurulu.',
};

async function fetchLicenseFromServer(silent) {
    const btn = $('lg_fetch');
    if (!silent && btn) { btn.disabled = true; btn.textContent = 'Alınıyor...'; }
    try {
        const r = await fetch('/api/license/fetch', { method: 'POST' }).then(x => x.json());
        if (r.success) { await boot(); return true; }
        if (!silent) $('lg_err').textContent = LG_FETCH_MSG[r.reason] || r.message || 'Lisans alınamadı.';
        return false;
    } catch (e) {
        if (!silent) $('lg_err').textContent = 'Lisans alınamadı: ' + e.message;
        return false;
    } finally {
        if (!silent && btn) { btn.disabled = false; btn.textContent = 'Lisansımı Al'; }
    }
}

$('lg_fetch').onclick = () => fetchLicenseFromServer(false);

// Kapı ekranı açıkken sessiz yoklama: lisans tanımlandığı an ekran kendiliğinden
// açılsın, müşteri hiçbir şeye basmasın. Ekran kapanınca zamanlayıcı durur.
let lgPollTimer = null;
function startLicenseGatePolling() {
    if (lgPollTimer) return;
    lgPollTimer = setInterval(async () => {
        const gate = $('licenseScreen');
        if (!gate || gate.classList.contains('hidden')) { clearInterval(lgPollTimer); lgPollTimer = null; return; }
        await fetchLicenseFromServer(true);
    }, 20000);
}

// ─── Modal (uygulama içi lisans bilgisi) ───
$('licBtn').onclick = async () => { await loadLicense(); $('licModal').classList.remove('hidden'); };
$('licPill').onclick = async () => { await loadLicense(); $('licModal').classList.remove('hidden'); };
$('lic_close').onclick = () => $('licModal').classList.add('hidden');
$('lic_copy').onclick = () => copyHwid('lic_machine', 'lic_copy');
$('lic_activate').onclick = async () => {
    const content = await readLicFile($('lic_file'));
    if (await activateLicense(content, 'lic_err', 'lic_activate')) {
        $('lic_err').textContent = '';
        $('lic_hint').textContent = '✓ Lisans etkinleştirildi.';
    }
};
$('lic_recheck').onclick = async () => {
    $('lic_err').textContent = '';
    const r = await fetch('/api/license/recheck', { method: 'POST' }).then(x => x.json());
    if (r.license && !r.license.valid) showLicenseGate(r.license);
    else renderLicense(r.license);
};

// ─── Gece / gündüz modu ───
function applyTheme(t) {
    const dark = t === 'dark';
    document.documentElement.classList.toggle('dark', dark);
    const b = $('themeBtn');
    if (b) b.textContent = dark ? '☀️' : '🌙';
}
(function initTheme() {
    let t = 'light';
    try { t = localStorage.getItem('vega.theme') || 'light'; } catch { /* yok say */ }
    applyTheme(t);
    const b = $('themeBtn');
    if (b) b.onclick = () => {
        const next = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
        try { localStorage.setItem('vega.theme', next); } catch { /* yok say */ }
        applyTheme(next);
    };
})();

// ═══════════════════════════════════════════════════════════════════════════
//  Hesap Extresi (manuel, tek tek PDF gönderim)
// ═══════════════════════════════════════════════════════════════════════════
let exLoaded = false;
let exRows = [];
let exPv = null; // önizlemedeki cari (satır objesi)
let exSeq = 0;            // son liste isteğinin sıra numarası (eski yanıt yenisini ezmesin)
let exAbort = null;       // süren liste isteği (yenisi başlayınca iptal edilir)
let exKeyDone = '';       // en son BAŞARIYLA yüklenen filtre (firma|dönem|arama)
let exCtxApplied = '';    // ekrana en son uygulanan uygulama bağlamı (firma|dönem)
let exSearchTimer = null; // arama kutusu gecikmesi
const exKey = () => $('ex_firma').value + '|' + $('ex_donem').value + '|' + $('ex_search').value.trim();

const exFmt = (n) => (Number(n) || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const exDate = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x.getTime()) ? String(d) : x.toLocaleDateString('tr-TR'); };

async function initExtreView() {
    if (!exLoaded) {
        const fr = await api('/firmalar');
        const sel = $('ex_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        // "Listele" düğmesi yok: filtre değişince liste kendiliğinden yenilenir.
        sel.onchange = async () => { await loadExtreDonemler(); loadExtreList(); };
        $('ex_donem').onchange = () => loadExtreList();
        $('ex_search').oninput = () => { clearTimeout(exSearchTimer); exSearchTimer = setTimeout(loadExtreList, 400); };
        $('ex_search').onkeydown = (e) => { if (e.key === 'Enter') loadExtreList(); };
        $('ex_refresh').onclick = () => loadExtreList();
        $('exPvClose').onclick = () => $('exPreviewModal').classList.add('hidden');
        $('exPvSend').onclick = sendExtreFromPreview;
        exLoaded = true;
    }
    // Uygulama bağlamı (Ayarlar'daki firma/dönem) değişmediyse kullanıcının ekrandaki seçimine dokunma.
    const ctx = localContext();
    const wantFirma = state.firmaNo || ctx.firmaNo || '';
    const wantDonem = state.donemNo || ctx.donemNo || '';
    const ctxKey = wantFirma + '|' + wantDonem;
    if (ctxKey !== exCtxApplied || !$('ex_donem').value) {
        exCtxApplied = ctxKey;
        if (wantFirma) $('ex_firma').value = wantFirma;
        await loadExtreDonemler(wantDonem);
    }
    exStatus();
    // Büyük veritabanında liste saniyeler sürebilir: filtre aynıysa ve liste doluysa tekrar yükleme.
    // (Beklenmez: ekran hemen açılır, liste arkadan dolar.)
    if (!exRows.length || exKeyDone !== exKey()) loadExtreList();
}

async function loadExtreDonemler(selectDonem) {
    const firmaNo = $('ex_firma').value;
    const sel = $('ex_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo;
            o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
        // Kayıtlı dönem bu firmada yoksa boş kalmasın: son dönem seçilir.
        if (!sel.value) sel.value = r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

function exStatus(msg) {
    const el = $('ex_status'); if (!el) return;
    el.textContent = msg || (state.waReady ? 'Hazır.' : 'WhatsApp bağlı değil — gönderim için QR okutun.');
}

async function loadExtreList() {
    clearTimeout(exSearchTimer);
    const firmaNo = $('ex_firma').value, donemNo = $('ex_donem').value;
    const search = $('ex_search').value.trim();
    const key = exKey();
    $('ex_err').textContent = '';
    const body = $('ex_body');
    if (!firmaNo || !donemNo) {
        // Süren istek varsa sonucu artık ekrana yazmasın; tablo "Yükleniyor..."da kalmasın.
        ++exSeq;
        if (exAbort) { try { exAbort.abort(); } catch { /* yok say */ } exAbort = null; }
        exRows = []; exKeyDone = '';
        body.innerHTML = `<tr><td colspan="5" class="muted" style="padding:18px">${donemNo || !firmaNo ? 'Firma ve dönem seçin.' : 'Bu firmanın dönemi yok.'}</td></tr>`;
        $('ex_info').textContent = '';
        return;
    }
    // Önceki istek hâlâ sürüyorsa bırak; yalnız en son istek ekrana yazar.
    const seq = ++exSeq;
    if (exAbort) { try { exAbort.abort(); } catch { /* yok say */ } }
    const ac = exAbort = (typeof AbortController === 'function') ? new AbortController() : null;
    body.innerHTML = `<tr><td colspan="5" class="muted" style="padding:18px">Yükleniyor...</td></tr>`;
    $('ex_info').textContent = '';
    let r;
    try {
        r = await api(`/extre/list?firmaNo=${firmaNo}&donemNo=${donemNo}${search ? `&search=${encodeURIComponent(search)}` : ''}`, ac ? { signal: ac.signal } : undefined);
    } catch (e) {
        if (seq !== exSeq) return;           // iptal edildi / yenisi başladı
        r = { success: false, message: 'Listelenemedi: ' + e.message };
    }
    if (seq !== exSeq) return;
    if (!r.success) { exRows = []; exKeyDone = ''; body.innerHTML = ''; $('ex_err').textContent = r.message || 'Listelenemedi.'; return; }
    exRows = r.data || [];
    exKeyDone = key;
    renderExtreList();
}

function renderExtreList() {
    const body = $('ex_body');
    if (!exRows.length) { body.innerHTML = `<tr><td colspan="5" class="muted" style="padding:18px">Bakiyesi olan cari bulunamadı.</td></tr>`; $('ex_info').textContent = ''; return; }
    body.innerHTML = '';
    for (const row of exRows) {
        const tr = document.createElement('tr');
        const bal = `<span class="bakiye ${row.bakiye > 0 ? 'borc' : (row.bakiye < 0 ? 'alacak' : '')}">${exFmt(row.bakiye)} ₺</span>`;
        tr.innerHTML = `
            <td>${esc(row.name)}${row.smsGonder ? ' <span class="smsbadge">SMS</span>' : ''}</td>
            <td class="muted">${esc(row.kod)}</td>
            <td>${row.phone ? `${esc(row.phone)}${row.valid ? '' : ' <span class="nophone">?</span>'}` : '<span class="nophone">telefon yok</span>'}</td>
            <td class="c">${bal}</td>
            <td class="c"></td>
        `;
        const cell = tr.lastElementChild;
        cell.style.whiteSpace = 'nowrap';
        const pv = document.createElement('button');
        pv.className = 'btn ghost xs';
        pv.textContent = 'Önizle';
        pv.title = 'Ekstreyi göndermeden gör';
        pv.onclick = () => openExtrePreview(row);
        const btn = document.createElement('button');
        btn.className = 'btn green xs';
        btn.style.marginLeft = '6px';
        btn.textContent = 'Extre Gönder';
        btn.disabled = !row.phone || !row.valid;
        btn.title = btn.disabled ? 'Geçerli telefon yok' : 'PDF ekstreyi gönder';
        btn.onclick = () => sendExtreRow(row, btn);
        cell.appendChild(pv);
        cell.appendChild(btn);
        body.appendChild(tr);
    }
    $('ex_info').textContent = `${exRows.length} cari listelendi`;
}

// Önizleme = gönderilecek PDF'in birebir kendisi (iframe'de Chromium PDF görüntüleyici).
function openExtrePreview(row) {
    exPv = row;
    const firmaNo = $('ex_firma').value, donemNo = $('ex_donem').value;
    $('exPvErr').textContent = '';
    $('exPvMeta').innerHTML = `<b>${esc(row.name)}</b> · Kod: ${esc(row.kod)} · Tel: ${esc(row.phone || '—')} · Bakiye: <b>${exFmt(row.bakiye)} ₺</b> (${esc(row.durum)})`;
    const src = `/api/extre/pdf?firmaNo=${firmaNo}&donemNo=${donemNo}&ind=${row.ind}&t=${Date.now()}`;
    $('exPvBody').innerHTML = `<iframe title="Ekstre PDF" src="${src}" style="width:100%; height:62vh; border:1px solid var(--border); border-radius:8px; background:#fff"></iframe>`;
    $('exPreviewModal').classList.remove('hidden');
}

async function doExtreSend(ind) {
    const firmaNo = $('ex_firma').value, donemNo = $('ex_donem').value;
    return api('/extre/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firmaNo, donemNo, ind }) });
}

// Satırdaki "Extre Gönder" — önizleme olmadan doğrudan gönder (confirm ile).
async function sendExtreRow(row, btn) {
    if (!row.phone || !row.valid) return;
    if (!confirm(`${row.name} carisine PDF hesap ekstresi gönderilsin mi?`)) return;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        const r = await doExtreSend(row.ind);
        exLog(r.success ? `✓ ${row.name} (${row.phone}) — ekstre gönderildi` : `✗ ${row.name} — ${r.message || 'hata'}`);
    } catch (e) {
        exLog(`✗ ${row.name} — ${e.message}`);
    }
    btn.disabled = false; btn.textContent = old;
}

// Önizleme modalındaki "Extreyi Gönder".
async function sendExtreFromPreview() {
    if (!exPv) return;
    const btn = $('exPvSend');
    $('exPvErr').textContent = '';
    btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        const r = await doExtreSend(exPv.ind);
        if (r.success) {
            exLog(`✓ ${exPv.name} (${exPv.phone}) — ekstre gönderildi`);
            $('exPreviewModal').classList.add('hidden');
        } else {
            $('exPvErr').textContent = r.message || 'Gönderilemedi.';
            exLog(`✗ ${exPv.name} — ${r.message || 'hata'}`);
        }
    } catch (e) {
        $('exPvErr').textContent = 'Hata: ' + e.message;
    }
    btn.disabled = false; btn.textContent = 'Extreyi Gönder';
}

function exLog(line) {
    const box = $('ex_log'); if (!box) return;
    const div = document.createElement('div');
    div.style.cssText = 'padding:6px 8px; border-bottom:1px solid var(--border); font-size:13px';
    div.textContent = `${new Date().toLocaleTimeString('tr-TR')}  ${line}`;
    box.prepend(div);
}

// ═══════════════════════════════════════════════════════════════════════════
//  AI Oto-Yanıt Botu
// ═══════════════════════════════════════════════════════════════════════════
let abLoaded = false;
let abLogTimer = null;

async function initAiBotView() {
    if (!abLoaded) {
        const fr = await api('/firmalar');
        const sel = $('ab_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        sel.onchange = () => loadAbDonemler();
        $('ab_save').onclick = saveAiBot;
        $('ab_test').onclick = testAiBotKey;
        $('ab_provider').onchange = () => abApplyProvider(true);
        $('ab_replyMode').onchange = abApplyReplyMode;
        $('ab_kontorRefresh').onclick = () => abRefreshKontor(true);
        abLoaded = true;
    }
    await loadAiBotConfig();
    abRefreshLog();
    if (abLogTimer) clearInterval(abLogTimer);
    abLogTimer = setInterval(() => { if ($('viewAiBot').style.display !== 'none') abRefreshLog(); else { clearInterval(abLogTimer); abLogTimer = null; } }, 5000);
}

async function loadAbDonemler(selectDonem) {
    const firmaNo = $('ab_firma').value;
    const sel = $('ab_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo;
            o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

// Sağlayıcı meta: varsayılan model, anahtar placeholder, "anahtar al" linki.
// vega = kontörlü: anahtar yok, ücret gönderilen mesaj başına kontör.
const AB_PROVIDERS = {
    vega:      { model: 'claude-haiku-4-5', metered: true },
    anthropic: { model: 'claude-haiku-4-5', keyPh: 'sk-ant-...', link: 'https://console.anthropic.com/settings/keys', linkT: 'console.anthropic.com' },
    openai:    { model: 'gpt-4o-mini',      keyPh: 'sk-...',     link: 'https://platform.openai.com/api-keys',       linkT: 'platform.openai.com' },
    gemini:    { model: 'gemini-2.0-flash', keyPh: 'AIza...',    link: 'https://aistudio.google.com/app/apikey',      linkT: 'aistudio.google.com' },
};

// Sağlayıcı değişince placeholder/link + kontör paneli görünürlüğü güncellenir.
// resetModel=true → model kutusunu varsayılana çek.
function abApplyProvider(resetModel) {
    const p = AB_PROVIDERS[$('ab_provider').value] || AB_PROVIDERS.vega;
    $('ab_model').placeholder = p.model;
    // Kontörlü modda anahtar alanı anlamsız → gizle, yerine açıklama göster.
    $('ab_keyBox').style.display = p.metered ? 'none' : '';
    $('ab_meteredNote').style.display = p.metered ? '' : 'none';
    $('ab_kontorCard').style.display = p.metered ? '' : 'none';
    $('ab_test').textContent = p.metered ? 'Kontör Sunucusunu Sına' : 'Anahtarı Sına';
    if (!p.metered) {
        $('ab_apiKey').placeholder = p.keyPh + ' (değişmeyecekse boş bırak)';
        const link = $('ab_keyLink');
        if (link) { link.href = p.link; link.textContent = p.linkT + ' → anahtar al'; }
    }
    if (resetModel) $('ab_model').value = p.model;
    if (p.metered) abRefreshKontor();
}

// ─── Yanıt modu (Nöbetçi / Yapay zekâ) ──────────────────────────────────────
// Nöbetçi modda model hiç çağrılmaz → sağlayıcı/anahtar/kontör/sohbet ayarları
// anlamsızdır, gizlenir. Ekranda yalnız gerçekten işleyen alanlar kalsın.
const AB_AI_ONLY = [
    'ab_provider', 'ab_keyBox', 'ab_meteredNote', 'ab_test', 'ab_kontorCard', 'ab_chatMode',
    'ab_history', 'ab_maxTokens', 'ab_businessName', 'ab_paymentInfo', 'ab_extra',
    'ab_startHour', 'ab_endHour', 'ab_minGap', 'ab_onlySms', 'ab_movements',
    'ab_maxThread', 'ab_closeCooldown', 'ab_closingMsg',
];
function abApplyReplyMode() {
    const ack = $('ab_replyMode').value === 'ack';
    $('ab_ackBox').style.display = ack ? '' : 'none';
    for (const id of AB_AI_ONLY) {
        const el = $(id);
        if (!el) continue;
        // Kutu (div) ise kendisi, alan (input/select) ise etiketiyle birlikte
        // sarmalayıcısı gizlenir. DİKKAT: closest'a .card KOYMA — sarmalayıcı
        // bulunamayınca tüm ayar kartını gizler.
        const box = (el.tagName === 'DIV') ? el : (el.closest('.field, .row, .toolbar, .check') || el);
        box.style.display = ack ? 'none' : '';
    }
    if (!ack) abApplyProvider(false);
}

// ─── Kontör paneli ──────────────────────────────────────────────────────────
// Bakiye kontör sunucusundadır; burada yalnız gösterilir. Yükleme uzaktan yapılır.
async function abRefreshKontor(force) {
    const card = $('ab_kontorCard');
    if (!card || card.style.display === 'none') return;
    const r = await api(force === true ? '/credits/refresh' : '/credits', force === true ? { method: 'POST' } : {});
    const c = r && r.credits;
    if (!c) return;
    abPaintKontor(c);
}

function abPaintKontor(c) {
    const bal = $('ab_kontorBalance');
    if (!bal) return;
    bal.textContent = (c.balance != null && c.known) ? c.balance : '—';
    bal.style.color = c.low ? 'var(--danger, #dc2626)' : '';

    const parts = [];
    if (c.sentToday != null) parts.push(`bugün ${c.sentToday} mesaj`);
    if (c.dailyCap) parts.push(`günlük çağrı ${c.callsToday ?? 0}/${c.dailyCap}`);
    if (c.lastSync) parts.push('son kontrol ' + new Date(c.lastSync).toLocaleTimeString('tr-TR'));
    $('ab_kontorInfo').textContent = parts.join(' · ') || '—';
    $('ab_kontorHw').textContent = c.hardwareId ? 'Kimlik: ' + c.hardwareId : '';

    const warn = $('ab_kontorWarnBox');
    let msg = '';
    if (!c.hasIdentity) msg = 'Kontörlü AI için lisans gerekli — deneme sürümünde kapalıdır.';
    else if (c.blocked) msg = 'Kontör hesabınız kapalı. Tedarikçinizle görüşün.';
    else if (c.lastError) msg = c.lastError;
    else if (c.known && c.balance <= 0) msg = 'Kontör bitti — bot cevap veremez. Kontör yüklenmesi için tedarikçinizle görüşün.';
    else if (c.low) msg = `Kontör azaldı (${c.balance}). Tedarikçinizden yükleme isteyin.`;
    warn.textContent = msg;
    warn.style.display = msg ? '' : 'none';
}

async function loadAiBotConfig() {
    const r = await api('/aibot');
    if (!r.success) return;
    const c = r.config;
    $('ab_enabled').checked = !!c.enabled;
    $('ab_chatMode').checked = c.chatMode !== false;
    $('ab_replyMode').value = c.replyMode || 'ai';
    $('ab_ackMessage').value = c.ackMessage || '';
    $('ab_notifyPhone').value = c.notifyPhone || '';
    $('ab_notifyGapMin').value = c.notifyGapMin ?? 5;
    $('ab_ackCooldownHours').value = c.ackCooldownHours ?? 6;
    $('ab_ackUnknown').checked = c.ackUnknown !== false;
    $('ab_provider').value = c.provider || 'vega';
    $('ab_model').value = c.model || '';
    $('ab_baseUrl').value = c.baseUrl || '';
    $('ab_history').value = c.historyTurns ?? 10;
    $('ab_maxTokens').value = c.maxReplyTokens ?? 800;
    abApplyProvider(false);
    // Kontör ayarları ayrı uçtan gelir (bakiye sunucuda tutulur).
    const kr = await api('/credits');
    if (kr && kr.credits) {
        $('ab_kontorUrl').value = kr.credits.endpointCustom ? kr.credits.endpoint : '';
        $('ab_kontorUrl').placeholder = kr.credits.endpoint || 'https://vega-kontor.workers.dev';
        $('ab_kontorWarn').value = kr.credits.lowWarn ?? 50;
        abPaintKontor(kr.credits);
    }
    $('ab_apiKey').value = '';
    $('ab_keyState').textContent = c.hasApiKey ? '(kayıtlı ✓)' : '(girilmedi)';
    const ctx = (typeof localContext === 'function') ? localContext() : {};
    const firma = c.firmaNo || state.firmaNo || ctx.firmaNo;
    if (firma) $('ab_firma').value = firma;
    await loadAbDonemler(c.donemNo || state.donemNo || ctx.donemNo);
    $('ab_businessName').value = c.businessName || '';
    $('ab_paymentInfo').value = c.paymentInfo || '';
    $('ab_extra').value = c.extraInstructions || '';
    $('ab_startHour').value = c.startHour ?? 9;
    $('ab_endHour').value = c.endHour ?? 21;
    $('ab_dailyCap').value = c.dailyCap ?? 100;
    $('ab_minGap').value = c.minGapSec ?? 30;
    $('ab_onlySms').checked = !!c.onlySmsGonder;
    $('ab_movements').checked = c.includeMovements !== false;
    $('ab_maxThread').value = c.maxThreadReplies ?? 4;
    $('ab_closeCooldown').value = c.closeCooldownHours ?? 6;
    $('ab_closingMsg').value = c.closingMessage || '';
    // Mod uygulaması EN SONDA: abApplyProvider anahtar/kontör kutularını yeniden
    // görünür yapıyor → nöbetçi modda gizleme ondan sonra çalışmalı.
    abApplyReplyMode();
    abStatus(r.status);
}

async function saveAiBot() {
    $('ab_err').textContent = '';
    const patch = {
        enabled: $('ab_enabled').checked,
        chatMode: $('ab_chatMode').checked,
        replyMode: $('ab_replyMode').value,
        ackMessage: $('ab_ackMessage').value.trim(),
        notifyPhone: $('ab_notifyPhone').value.trim(),
        notifyGapMin: Number($('ab_notifyGapMin').value) || 0,
        ackCooldownHours: Number($('ab_ackCooldownHours').value) || 0,
        ackUnknown: $('ab_ackUnknown').checked,
        provider: $('ab_provider').value,
        model: $('ab_model').value.trim(),
        baseUrl: $('ab_baseUrl').value.trim(),
        historyTurns: Number($('ab_history').value) || 0,
        maxReplyTokens: Number($('ab_maxTokens').value) || 800,
        firmaNo: $('ab_firma').value || null,
        donemNo: $('ab_donem').value || null,
        businessName: $('ab_businessName').value.trim(),
        paymentInfo: $('ab_paymentInfo').value.trim(),
        extraInstructions: $('ab_extra').value.trim(),
        startHour: Number($('ab_startHour').value) || 0,
        endHour: Number($('ab_endHour').value) || 0,
        dailyCap: Number($('ab_dailyCap').value) || 0,
        minGapSec: Number($('ab_minGap').value) || 0,
        onlySmsGonder: $('ab_onlySms').checked,
        includeMovements: $('ab_movements').checked,
        maxThreadReplies: Number($('ab_maxThread').value) || 0,
        closeCooldownHours: Number($('ab_closeCooldown').value) || 0,
        closingMessage: $('ab_closingMsg').value.trim(),
    };
    const key = $('ab_apiKey').value.trim();
    if (key) patch.apiKey = key;

    // Kontör ayarları ayrı uçta (bakiye sunucuda; burada yalnız adres/uyarı eşiği).
    const kr = await api('/credits/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            endpoint: $('ab_kontorUrl').value.trim(),
            lowWarn: Number($('ab_kontorWarn').value) || 0,
            // Model yalnız kontörlü modda kontör sunucusuna geçer; BYOK modelini
            // oraya yazmak sunucudaki izinli model listesini bozar.
            ...($('ab_provider').value === 'vega' ? { model: $('ab_model').value.trim() || undefined } : {}),
        }),
    });
    if (kr && kr.credits) abPaintKontor(kr.credits);

    const r = await api('/aibot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    if (r.success) {
        $('ab_apiKey').value = '';
        $('ab_keyState').textContent = r.config.hasApiKey ? '(kayıtlı ✓)' : '(girilmedi)';
        abStatus(r.status);
        const btn = $('ab_save'); const old = btn.textContent;
        btn.textContent = 'Kaydedildi ✓'; setTimeout(() => btn.textContent = old, 1500);
    } else {
        $('ab_err').textContent = r.message || 'Kaydedilemedi.';
    }
}

async function testAiBotKey() {
    const el = $('ab_testResult');
    el.style.display = ''; el.textContent = 'Sınanıyor...';
    const key = $('ab_apiKey').value.trim();
    // Kaydetmeden sınamada da seçili sağlayıcı/model/uç kullanılsın.
    const body = { provider: $('ab_provider').value, model: $('ab_model').value.trim(), baseUrl: $('ab_baseUrl').value.trim() };
    if (key) body.apiKey = key;
    const r = await api('/aibot/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    el.textContent = r.success ? `Anahtar geçerli ✓ (${r.sample || 'yanıt alındı'})` : `Hata: ${r.message || 'geçersiz'}`;
    el.style.color = r.success ? 'var(--green, #16a34a)' : 'var(--danger, #dc2626)';
}

function abStatus(st) {
    if (!st) return;
    const on = st.enabled ? 'AÇIK' : 'kapalı';
    const prov = st.metered ? ' · kontörlü' : (st.provider ? ` · ${st.provider}` : '');
    const key = st.metered
        ? (st.credits && st.credits.known ? `${st.credits.balance} kontör` : 'kontör okunamadı')
        : (st.hasApiKey ? 'anahtar var' : 'anahtar YOK');
    const mode = st.chatMode ? 'sohbet modu' : 'dar kapsam';
    $('ab_status').textContent = `Bot: ${on}${prov} · ${key} · ${mode} · bugün ${st.sentToday}/${st.dailyCap} cevap · saat ${st.startHour}:00–${st.endHour}:00`;
    // Kontör bakiyesi durum akışıyla birlikte tazelenir (uzaktan yükleme görünür olsun).
    if (st.metered && st.credits) abPaintKontor(st.credits);
}

const AB_KIND = {
    reply: { t: 'Cevap', c: 'var(--green, #16a34a)' },
    silent: { t: 'Sessiz', c: '#64748b' },
    skip: { t: 'Atlandı', c: '#b45309' },
    error: { t: 'Hata', c: 'var(--danger, #dc2626)' },
};

async function abRefreshLog() {
    const r = await api('/aibot/log');
    if (!r.success) return;
    abStatus(r.status);
    const box = $('ab_log'); if (!box) return;
    if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:12px">Henüz gelen mesaj yok.</div>'; return; }
    box.innerHTML = r.log.map(e => {
        const k = AB_KIND[e.kind] || { t: e.kind, c: '#64748b' };
        const time = new Date(e.at).toLocaleTimeString('tr-TR');
        const who = esc(e.name || e.phone || '');
        const detail = e.kind === 'reply'
            ? `<div style="font-size:12px;color:#64748b">↩ ${esc(e.incoming || '')}</div><div style="font-size:13px;margin-top:2px">${esc(e.reply || '')}</div>`
            : e.kind === 'silent'
                ? `<div style="font-size:12px;color:#64748b">↩ ${esc(e.incoming || '')}</div>`
                : `<div style="font-size:12px;color:#64748b">${esc(e.reason || '')}</div>`;
        // Kontörlü modda düşen kontör + kalan bakiye rozeti.
        const credit = (e.credit != null)
            ? ` <span class="muted" style="font-size:11px">· −${e.credit} kontör${e.balance != null ? ` (kalan ${e.balance})` : ''}</span>`
            : '';
        return `<div style="padding:8px; border-bottom:1px solid var(--border)">
            <div style="font-size:13px"><b style="color:${k.c}">${k.t}</b> · ${who} <span class="muted" style="font-size:11px">${time}</span>${credit}</div>
            ${detail}
        </div>`;
    }).join('');
}

// ═══════════════════════════════════════════════════════════════════════════
//  Firma Bilgileri (ekstre/belge başlığı + logo)
// ═══════════════════════════════════════════════════════════════════════════
let fiLoaded = false;

async function initFirmaView() {
    if (!fiLoaded) {
        const fr = await api('/firmalar');
        const sel = $('fi_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        sel.onchange = () => loadFirmaInfo();
        $('fi_save').onclick = saveFirmaInfo;
        $('fi_logoPick').onclick = () => $('fi_logoFile').click();
        $('fi_logoFile').onchange = uploadFirmaLogo;
        $('fi_logoClear').onclick = clearFirmaLogo;
        $('fi_logoUrlBtn').onclick = fetchFirmaLogoUrl;
        fiLoaded = true;
    }
    const ctx = (typeof localContext === 'function') ? localContext() : {};
    const firma = state.firmaNo || ctx.firmaNo;
    if (firma) $('fi_firma').value = firma;
    await loadFirmaInfo();
}

async function loadFirmaInfo() {
    const firmaNo = $('fi_firma').value;
    if (!firmaNo) return;
    const r = await api(`/firma/info?firmaNo=${firmaNo}`);
    if (!r.success) return;
    const i = r.info || {};
    $('fi_name').value = i.name || '';
    $('fi_legal').value = i.legalTerms || '';
    renderFirmaLogo(r.hasLogo, firmaNo);
}

function renderFirmaLogo(hasLogo, firmaNo) {
    const box = $('fi_logoBox');
    if (hasLogo) {
        box.innerHTML = `<img src="/api/firma/logo?firmaNo=${firmaNo}&t=${Date.now()}" style="max-width:100%; max-height:100%; object-fit:contain" />`;
    } else {
        box.innerHTML = '<span class="muted" style="font-size:12px">logo yok</span>';
    }
}

async function saveFirmaInfo() {
    $('fi_err').textContent = '';
    const body = {
        firmaNo: $('fi_firma').value,
        name: $('fi_name').value.trim(),
        legalTerms: $('fi_legal').value.trim(),
    };
    const r = await api('/firma/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r.success) {
        const btn = $('fi_save'); const old = btn.textContent;
        btn.textContent = 'Kaydedildi ✓'; setTimeout(() => btn.textContent = old, 1500);
    } else {
        $('fi_err').textContent = r.message || 'Kaydedilemedi.';
    }
}

async function uploadFirmaLogo(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('firmaNo', $('fi_firma').value);
    fd.append('logo', file);
    const r = await fetch('/api/firma/logo', { method: 'POST', body: fd }).then(x => x.json()).catch(() => ({ success: false }));
    firmaLogoMsg(r.success ? 'Logo yüklendi ✓' : (r.message || 'Yüklenemedi'), r.success);
    if (r.success) renderFirmaLogo(true, $('fi_firma').value);
    e.target.value = '';
}

async function fetchFirmaLogoUrl() {
    const url = $('fi_logoUrl').value.trim();
    if (!url) return;
    const r = await api('/firma/logo/url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firmaNo: $('fi_firma').value, url }) });
    firmaLogoMsg(r.success ? 'Logo getirildi ✓' : (r.message || 'Getirilemedi'), r.success);
    if (r.success) { $('fi_logoUrl').value = ''; renderFirmaLogo(true, $('fi_firma').value); }
}

async function clearFirmaLogo() {
    const r = await api('/firma/logo/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firmaNo: $('fi_firma').value }) });
    if (r.success) renderFirmaLogo(false, $('fi_firma').value);
}

function firmaLogoMsg(msg, ok) {
    const el = $('fi_logoMsg');
    el.style.display = ''; el.textContent = msg;
    el.style.color = ok ? 'var(--green, #16a34a)' : 'var(--danger, #dc2626)';
}

// ─── yardımcı ───
function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

boot();

// ═══════════════════════════════════════════════════════════════════════════
//  SHOPSTAR — Taksit Takibi (tahsilat bildirimi + geciken taksit hatırlatması)
//  Sınıf/ID sözleşmesi: index.html#viewShopstar. Mesaj müşteriye (cariye) gider.
// ═══════════════════════════════════════════════════════════════════════════
Object.assign(TPL_FIELDS, {
    '{odenen}': ['Ödenen', '1.500,00'],
    '{odemeTuru}': ['Ödeme türü', 'Kasa'],
    '{kalanTaksit}': ['Kalan taksit sayısı', '5'],
    '{sonrakiVade}': ['Sonraki vade', '30.04.2026'],
    '{sonrakiTutar}': ['Sonraki taksit tutarı', '1.400,00'],
    '{gecikenTaksit}': ['Geciken taksit sayısı', '2'],
    '{gecikenTutar}': ['Geciken tutar', '2.800,00'],
    '{taksitListesi}': ['Taksit listesi', '• 30.04.2026 — 1.400,00 TL\n• 30.05.2026 — 1.400,00 TL'],
});
const SS_PAY_VARS = ['{ad}', '{odenen}', '{tarih}', '{kalan}', '{kalanTaksit}', '{sonrakiVade}', '{sonrakiTutar}', '{gecikenTaksit}', '{taksitListesi}', '{odemeTuru}', '{evrak}', '{firmaadi}'];
const SS_OD_VARS = ['{ad}', '{gecikenTaksit}', '{gecikenTutar}', '{enEskiVade}', '{gecikmeGun}', '{kalan}', '{kalanTaksit}', '{taksitListesi}', '{firmaadi}'];
const SS_PAY_OVR = { '{kalan}': '7.000,00', '{tarih}': SAMPLE_TODAY };
const SS_OD_OVR = { '{kalan}': '7.000,00' };
const SS_PAY_PRESETS = [
    { t: 'Kısa', v: 'Sayın {ad}, {odenen} TL ödemeniz alınmıştır. Kalan borcunuz {kalan} TL ({kalanTaksit} taksit). Sonraki taksit: {sonrakiVade} — {sonrakiTutar} TL.\n\n{firmaadi}' },
    { t: 'Taksit listeli', v: 'Sayın {ad}, {tarih} tarihli {odenen} TL ödemeniz alınmıştır, teşekkür ederiz.\nKalan borcunuz: {kalan} TL\nKalan taksitleriniz:\n{taksitListesi}\n\n{firmaadi}' },
];
const SS_OD_PRESETS = [
    { t: 'Nazik', v: 'Sayın {ad}, {enEskiVade} vadeli taksidinizin ödemesini henüz alamadık. Ödeme yaptıysanız bu mesajı dikkate almayınız.\n\n{firmaadi}' },
    { t: 'Ayrıntılı', v: 'Sayın {ad}, vadesi geçmiş {gecikenTaksit} taksit ödemeniz bulunmaktadır:\n{taksitListesi}\nToplam kalan borcunuz: {kalan} TL\n\n{firmaadi}' },
];
let ssLoaded = false;
let ssLogTimer = null;
let ssLogEntries = [];
let ssPvKind = null;

async function initShopstarView() {
    if (!ssLoaded) {
        const fr = await api('/firmalar');
        const sel = $('ss_firma');
        sel.innerHTML = '';
        if (fr.success) fr.data.forEach(f => {
            const o = document.createElement('option');
            o.value = f.FIRMANO; o.textContent = `${f.FIRMANO} — ${f.FIRMAADI}`;
            sel.appendChild(o);
        });
        sel.onchange = () => loadShopstarDonemler();
        for (const id of ['ss_payCard', 'ss_odCard']) {
            const card = $(id);
            const chk = card.querySelector('.acc-head input[type=checkbox]');
            card.querySelector('.acc-head').addEventListener('click', (e) => { if (e.target !== chk) card.classList.toggle('open'); });
            chk.addEventListener('change', () => { card.classList.toggle('off', !chk.checked); ssUpdateHeads(); });
        }
        ['ss_odGrace', 'ss_odRepeat', 'ss_odTime'].forEach(id => $(id).addEventListener('input', ssUpdateHeads));
        ['ss_payKasa', 'ss_payHavale'].forEach(id => $(id).addEventListener('change', ssUpdateHeads));
        try { $('ss_testPhone').value = localStorage.getItem('vega.ssTestPhone') || ''; } catch { /* yok say */ }
        ssLoaded = true;
    }
    await loadShopstarConfig();
    if (ssLogTimer) clearInterval(ssLogTimer);
    refreshShopstarLog();
    ssLogTimer = setInterval(() => { if ($('viewShopstar').style.display !== 'none') refreshShopstarLog(); }, 5000);
}

async function loadShopstarDonemler(selectDonem) {
    const firmaNo = $('ss_firma').value;
    const sel = $('ss_donem');
    sel.innerHTML = '<option>...</option>';
    const r = await api(`/donemler?firmaNo=${firmaNo}`);
    sel.innerHTML = '';
    if (r.success && r.data.length) {
        r.data.forEach(d => {
            const o = document.createElement('option');
            o.value = d.donemNo; o.textContent = d.donem ? `${d.donemNo} — ${d.donem}` : d.donemNo;
            sel.appendChild(o);
        });
        sel.value = selectDonem || r.data[r.data.length - 1].donemNo;
    } else {
        sel.innerHTML = '<option value="">dönem yok</option>';
    }
}

async function loadShopstarConfig() {
    const r = await api('/shopstar');
    if (!r.success) return;
    const s = r.status;
    // Kayıtlı seçim yoksa ShopStar verisi olan son firma/dönemi öner (yoksa genel bağlam).
    let pick = s.firmaNo ? { firmaNo: s.firmaNo, donemNo: s.donemNo } : null;
    if (!pick) { try { const d = await api('/shopstar/detect'); pick = d.found || null; } catch { /* yok say */ } }
    if (!pick) pick = localContext();
    if (pick.firmaNo) $('ss_firma').value = pick.firmaNo;
    await loadShopstarDonemler(pick.donemNo);
    const p = s.payment || {}, o = s.overdue || {};
    $('ss_payEnabled').checked = !!p.enabled;
    $('ss_payTemplate').value = p.template || '';
    $('ss_paidOffTemplate').value = p.paidOffTemplate || '';
    $('ss_payKasa').checked = p.types?.kasa !== false;
    $('ss_payHavale').checked = p.types?.havale !== false;
    $('ss_payMin').value = p.minAmount || 0;
    $('ss_odEnabled').checked = !!o.enabled;
    $('ss_odGrace').value = o.graceDays ?? 7;
    $('ss_odRepeat').value = o.repeatDays || 7;
    $('ss_odTime').value = o.sendTime || '10:00';
    $('ss_odMaxAge').value = o.maxAgeDays || 180;
    $('ss_odMin').value = o.minAmount || 0;
    $('ss_odTemplate').value = o.template || '';
    $('ss_onlySms').checked = s.onlySmsGonder === true;
    $('ss_allPhones').checked = s.sendAllPhones === true;
    $('ss_verify').checked = s.verifyOnWhatsApp !== false;
    $('ss_payCard').classList.toggle('off', !p.enabled);
    $('ss_odCard').classList.toggle('off', !o.enabled);
    mountTemplateEditor($('ss_payTemplate'), SS_PAY_VARS, { presets: SS_PAY_PRESETS, overrides: SS_PAY_OVR, labels: { '{kalan}': 'Kalan borç' } });
    mountTemplateEditor($('ss_paidOffTemplate'), SS_PAY_VARS, { overrides: { ...SS_PAY_OVR, '{kalan}': '0,00' }, labels: { '{kalan}': 'Kalan borç' } });
    mountTemplateEditor($('ss_odTemplate'), SS_OD_VARS, { presets: SS_OD_PRESETS, overrides: SS_OD_OVR, labels: { '{kalan}': 'Kalan borç' } });
    ssUpdateHeads();
    renderShopstarStatus(s);
}

function ssUpdateHeads() {
    const kinds = [$('ss_payKasa').checked && 'kasa', $('ss_payHavale').checked && 'havale'].filter(Boolean).join(' + ');
    $('ss_paySum').textContent = $('ss_payEnabled').checked ? `Açık · ${kinds || 'tahsilat türü seçilmedi'}` : 'Kapalı';
    $('ss_odSum').textContent = $('ss_odEnabled').checked
        ? `Açık · ${+$('ss_odGrace').value || 0} gün gecikince · ${+$('ss_odRepeat').value || 7} günde bir · saat ${$('ss_odTime').value || '10:00'}`
        : 'Kapalı';
}

function collectShopstarConfig() {
    return {
        firmaNo: $('ss_firma').value,
        donemNo: $('ss_donem').value,
        onlySmsGonder: $('ss_onlySms').checked,
        sendAllPhones: $('ss_allPhones').checked,
        verifyOnWhatsApp: $('ss_verify').checked,
        payment: {
            enabled: $('ss_payEnabled').checked,
            template: $('ss_payTemplate').value,
            paidOffTemplate: $('ss_paidOffTemplate').value,
            types: { kasa: $('ss_payKasa').checked, havale: $('ss_payHavale').checked },
            minAmount: Math.max(0, +$('ss_payMin').value || 0),
        },
        overdue: {
            enabled: $('ss_odEnabled').checked,
            graceDays: Math.max(0, +$('ss_odGrace').value || 0),
            repeatDays: Math.max(1, +$('ss_odRepeat').value || 7),
            sendTime: $('ss_odTime').value || '10:00',
            maxAgeDays: Math.max(1, +$('ss_odMaxAge').value || 180),
            minAmount: Math.max(0, +$('ss_odMin').value || 0),
            template: $('ss_odTemplate').value,
        },
    };
}

function shopstarValidate(cfg) {
    if (!cfg.firmaNo || !cfg.donemNo) return 'Firma ve dönem seçin.';
    if (cfg.payment.enabled && !cfg.payment.template.trim()) return 'Tahsilat mesajı boş olamaz.';
    if (cfg.payment.enabled && !cfg.payment.types.kasa && !cfg.payment.types.havale) return 'En az bir tahsilat türü seçin (kasa / havale).';
    if (cfg.overdue.enabled && !cfg.overdue.template.trim()) return 'Hatırlatma mesajı boş olamaz.';
    return '';
}

async function saveShopstarConfig() {
    const cfg = collectShopstarConfig();
    const r = await api('/shopstar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
    if (r.status) renderShopstarStatus(r.status);
    return r;
}

$('ss_save').onclick = async () => {
    $('ss_err').textContent = '';
    const err = shopstarValidate(collectShopstarConfig());
    if (err) { $('ss_err').textContent = err; return; }
    $('ss_save').disabled = true;
    try { await saveShopstarConfig(); await loadShopstarConfig(); }
    catch (e) { $('ss_err').textContent = 'Hata: ' + e.message; }
    $('ss_save').disabled = false;
};

function renderShopstarStatus(s) {
    const parts = [];
    if (s.lastError) parts.push(`⚠ ${s.lastError}`);
    if (s.payment?.enabled) {
        const bits = [];
        if (s.payQueue > 0) bits.push(`${s.payQueue} bekliyor`);
        if (s.lastPayResult?.note) bits.push(s.lastPayResult.note);
        parts.push(`Tahsilat: ${bits.join(', ') || 'izleniyor'}`);
    }
    if (s.overdue?.enabled) {
        parts.push(`Hatırlatma: ${s.lastOverdueResult?.note || s.overdueDue || 'bugün sırada'}`);
    }
    if (!s.payment?.enabled && !s.overdue?.enabled) parts.push('İkisi de kapalı');
    if (s.lastTickAt) parts.push(`Son kontrol ${new Date(s.lastTickAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}`);
    $('ss_status').textContent = parts.join(' · ') || '—';
    $('ss_info').textContent = '';
}

async function refreshShopstarLog() {
    try {
        const r = await api('/shopstar/log');
        if (!r.success) return;
        renderShopstarStatus(r.status);
        const box = $('ss_log');
        if (!r.log.length) { box.innerHTML = '<div class="muted" style="padding:10px">Henüz gönderim yok.</div>'; return; }
        ssLogEntries = r.log;
        const labels = { sent: 'Gönderildi', failed: 'Başarısız', skipped: 'Atlandı', notOnWhatsApp: 'WA yok', cleared: 'Düştü' };
        box.innerHTML = r.log.map((e, i) => `
            <div class="logline">
                <span>${esc(e.name || e.phone || '')}
                    <span class="muted">${e.kind === 'overdue' ? 'Hatırlatma' : 'Tahsilat'}</span>
                    ${e.odenen ? `<b>${esc(e.odenen)} TL</b>` : ''}
                    ${e.geciken ? `<b>${esc(e.geciken)} TL gecikmiş</b>` : ''}
                    ${e.kalan ? `<span class="muted">kalan ${esc(e.kalan)} TL</span>` : ''}
                    ${e.error ? `<span class="muted">— ${esc(e.error)}</span>` : ''}
                    <span class="muted" style="font-size:11px">${e.at ? new Date(e.at).toLocaleString('tr-TR') : ''}</span>
                    ${e.message ? `<a href="#" class="ss_msg" data-i="${i}">mesajı gör</a>` : ''}
                </span>
                <span class="st ${e.status === 'sent' ? 'sent' : (e.status === 'failed' ? 'failed' : 'info')}">${labels[e.status] || e.status}</span>
            </div>`).join('');
        box.querySelectorAll('.ss_msg').forEach(a => a.onclick = (ev) => {
            ev.preventDefault();
            const e = ssLogEntries[+a.dataset.i];
            showSentMessage({ ...e, tutar: e.odenen, bakiye: e.kalan });
        });
    } catch { /* yok say */ }
}

// ─── Önizleme (göndermez) ────────────────────────────────────────────────────
function ssMsgBox(text) {
    return `<div style="white-space:pre-wrap; font-size:13px; line-height:1.5; margin-top:6px; padding:8px 10px; border:1px solid var(--border); border-radius:8px; background:var(--bg3)">${esc(text || '')}</div>`;
}

async function ssOpenPreview(kind) {
    $('ss_err').textContent = '';
    const cfg = collectShopstarConfig();
    if (!cfg.firmaNo || !cfg.donemNo) { $('ss_err').textContent = 'Firma ve dönem seçin.'; return; }
    const btn = kind === 'overdue' ? $('ss_odPreview') : $('ss_payPreview');
    btn.disabled = true; const old = btn.textContent; btn.textContent = 'Hazırlanıyor...';
    try {
        await saveShopstarConfig();   // güncel şablon/firma ile önizle
        ssPvKind = kind;
        await ssRenderPreview();
        $('ssPreviewModal').classList.remove('hidden');
    } catch (e) { $('ss_err').textContent = 'Hata: ' + e.message; }
    finally { btn.disabled = false; btn.textContent = old; }
}

async function ssRenderPreview() {
    const body = $('sspvBody');
    if (ssPvKind === 'overdue') {
        $('sspvTitle').textContent = 'Geciken taksit — kime ne gidecek';
        const r = await api('/shopstar/overdue/preview');
        if (!r.success) { $('sspvMeta').textContent = r.message || 'Okunamadı.'; body.innerHTML = ''; return; }
        $('sspvMeta').innerHTML = `Geciken müşteri: <b>${r.total}</b> &nbsp;•&nbsp; Gönderilecek: <b>${r.willSend}</b> &nbsp;—&nbsp; <span class="muted">hiçbiri henüz GÖNDERİLMEDİ. Hatırlatmalar ban riskine karşı tek tek, 20–40 dakika arayla gider; o gün gitmeyenler ertesi gün sürer.</span>`;
        $('sspvConfirm').style.display = r.willSend ? '' : 'none';
        body.innerHTML = r.rows.length ? r.rows.slice(0, 300).map(x => `
            <div class="logline" style="display:block; padding:10px 12px; opacity:${x.willSend ? 1 : 0.6}">
                <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
                    <b>${esc(x.name)}</b>
                    <span class="muted">${x.phone ? esc(x.phone) : 'telefon yok'}</span>
                    <span><b>${esc(x.gecikenTutar)} TL</b> · ${esc(String(x.gecikenTaksit))} taksit · ${esc(String(x.gecikmeGun))} gün</span>
                    <span class="st ${x.willSend ? 'sent' : 'info'}" style="margin-left:auto">${x.willSend ? 'Gönderilecek' : 'Atlanacak: ' + esc(x.skipReason || '')}</span>
                    ${x.phone && x.valid ? `<button class="btn ghost xs" data-act="send" data-ind="${esc(String(x.ind))}">Gönder</button>` : ''}
                </div>
                ${ssMsgBox(x.message)}
            </div>`).join('') + (r.rows.length > 300 ? `<div class="muted" style="padding:10px">… ${r.rows.length - 300} müşteri daha</div>` : '')
            : '<div class="muted" style="padding:12px">Ayara uyan geciken taksit yok.</div>';
    } else {
        $('sspvTitle').textContent = 'Son tahsilatlar — giden / gidecek mesaj';
        $('sspvConfirm').style.display = 'none';
        const r = await api('/shopstar/payments/preview?limit=20');
        if (!r.success) { $('sspvMeta').textContent = r.message || 'Okunamadı.'; body.innerHTML = ''; return; }
        $('sspvMeta').innerHTML = 'Bu dönemin son 20 tahsilatı. <span class="muted">Açılıştan ÖNCEKİ tahsilatlara mesaj gitmez; yalnız bundan sonrakiler bildirilir.</span>';
        body.innerHTML = r.rows.length ? r.rows.map(x => {
            const st = x.bildirildi ? ['sent', 'Bildirildi'] : x.eski ? ['info', 'Eski — gönderilmez'] : x.block ? ['info', 'Atlanacak: ' + x.block] : ['sent', 'Gönderilecek'];
            return `
            <div class="logline" style="display:block; padding:10px 12px">
                <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
                    <b>${esc(x.name)}</b>
                    <span class="muted">${x.phone ? esc(x.phone) : 'telefon yok'}</span>
                    <span><b>${esc(x.odenen)} TL</b> ${esc(x.tur)} · ${esc(x.tarih)}</span>
                    <span class="muted">kalan ${esc(x.kalan)} TL · ${esc(String(x.kalanTaksit))} taksit</span>
                    <span class="st ${st[0]}" style="margin-left:auto">${esc(st[1])}</span>
                </div>
                ${ssMsgBox(x.message)}
            </div>`;
        }).join('') : '<div class="muted" style="padding:12px">Bu dönemde tahsilat yok.</div>';
    }
}

$('ss_payPreview').onclick = () => ssOpenPreview('payment');
$('ss_odPreview').onclick = () => ssOpenPreview('overdue');
$('sspvClose').onclick = () => { $('ssPreviewModal').classList.add('hidden'); ssPvKind = null; };

$('sspvBody').onclick = async (e) => {
    const btn = e.target.closest('button[data-act="send"]');
    if (!btn) return;
    btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        const r = await api('/shopstar/overdue/send-one', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ind: btn.dataset.ind }) });
        btn.textContent = r.success ? '✓ Gönderildi' : 'Başarısız';
        if (!r.success) { btn.disabled = false; alert(r.message || 'Gönderilemedi.'); }
        refreshShopstarLog();
    } catch (err) { btn.disabled = false; btn.textContent = 'Gönder'; alert('Hata: ' + err.message); }
};

$('sspvConfirm').onclick = async () => {
    if (!confirm('Listede "Gönderilecek" görünen ilk müşteriye şimdi hatırlatma gönderilecek; kalanlar 20–40 dakika arayla, sırayla otomatik gider (Geciken taksit hatırlatması açıksa). Devam edilsin mi?')) return;
    const btn = $('sspvConfirm'); btn.disabled = true; btn.textContent = 'Gönderiliyor...';
    try {
        const r = await api('/shopstar/overdue/run', { method: 'POST' });
        if (!r.success) $('ss_err').textContent = r.message || 'Gönderilemedi.';
        else $('ss_status').textContent = r.message || '';
        refreshShopstarLog();
    } catch (e) { $('ss_err').textContent = 'Hata: ' + e.message; }
    $('ssPreviewModal').classList.add('hidden'); ssPvKind = null;
    btn.disabled = false; btn.textContent = 'Şimdi gönder';
};

async function ssSendTest(kind) {
    $('ss_err').textContent = '';
    const phone = $('ss_testPhone').value.trim();
    if (!phone) {
        $('ss_err').textContent = 'Önce "Diğer ayarlar" altından test numarası girin.';
        document.querySelector('#viewShopstar details.acc').open = true;
        $('ss_testPhone').focus();
        return;
    }
    try { localStorage.setItem('vega.ssTestPhone', phone); } catch { /* yok say */ }
    const btn = kind === 'overdue' ? $('ss_odTest') : $('ss_payTest');
    btn.disabled = true;
    try {
        await saveShopstarConfig();
        const r = await api('/shopstar/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, phone }) });
        if (r.success) $('ss_status').textContent = r.message || 'Test gönderildi.';
        else $('ss_err').textContent = r.message || 'Test gönderilemedi.';
        refreshShopstarLog();
    } catch (e) { $('ss_err').textContent = 'Hata: ' + e.message; }
    btn.disabled = false;
}
$('ss_payTest').onclick = () => ssSendTest('payment');
$('ss_odTest').onclick = () => ssSendTest('overdue');

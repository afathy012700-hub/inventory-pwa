/* =====================================================================
   sync.js — automatic cloud sync for the ledger app (Supabase)

   Model: the app keeps working on localStorage exactly as before (fast,
   offline). This layer mirrors that data to one row per user in the cloud:
     - every save  -> marks "dirty" and pushes ~1.5s later (when online)
     - other device edits -> arrive live (realtime) and on focus / reconnect
     - a version number prevents one device silently overwriting another;
       a real conflict asks the user which copy to keep, and the copy that
       is replaced is kept locally ("restore previous copy").
   ===================================================================== */
(function () {
  'use strict';

  var cfg = window.APP_CONFIG || {};
  var META_KEY = 'exec_sync_meta_v1';
  var PREV_KEY = 'exec_sync_prev_v1';
  var configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && !/YOUR/i.test(cfg.SUPABASE_URL + cfg.SUPABASE_ANON_KEY));

  var sb = null, session = null, channel = null;
  var meta = loadMeta();
  var editSeq = 0, paused = false, status = 'local', statusDetail = '', lastSyncAt = null;
  var pushTimer = null, pullTimer = null, retryTimer = null, pillEl = null;
  var chain = Promise.resolve();

  // ---------------------------------------------------------------- utils
  function loadMeta() {
    try {
      var m = JSON.parse(localStorage.getItem(META_KEY) || 'null');
      if (m && typeof m === 'object') return { uid: m.uid || null, version: m.version == null ? null : m.version, dirty: !!m.dirty };
    } catch (e) {}
    return { uid: null, version: null, dirty: false };
  }
  function saveMeta() { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) {} }
  function bridge() { return window.__ledgerBridge; }
  function toast(msg, type) { if (typeof window.showToast === 'function') window.showToast(msg, type || 'info'); }
  function linked() { return !!(session && meta.uid === session.user.id && meta.version != null); }
  function exclusive(fn) { var p = chain.then(fn); chain = p.catch(function () {}); return p; }
  function $(id) { return document.getElementById(id); }

  function backupPrev(payload) {
    try { localStorage.setItem(PREV_KEY, JSON.stringify({ savedAt: Date.now(), payload: payload })); } catch (e) {}
  }
  function readPrev() {
    try { return JSON.parse(localStorage.getItem(PREV_KEY) || 'null'); } catch (e) { return null; }
  }

  function friendlyError(e) {
    var m = (e && e.message) || String(e || '');
    if (/Invalid login credentials/i.test(m)) return 'البريد الإلكتروني أو كلمة المرور غير صحيحة';
    if (/Email not confirmed/i.test(m)) return 'يرجى تأكيد بريدك الإلكتروني من الرسالة المرسلة إليك أولاً';
    if (/already registered/i.test(m)) return 'هذا البريد مسجل بالفعل، استخدم تسجيل الدخول';
    if (/Password should be at least/i.test(m)) return 'كلمة المرور قصيرة، استخدم 6 أحرف على الأقل';
    if (/rate limit/i.test(m)) return 'محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة';
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'تعذر الاتصال بالإنترنت';
    return m || 'حدث خطأ غير متوقع';
  }

  // ---------------------------------------------------------------- UI
  var STATUS_TEXT = {
    notconfigured: ['💾 محلي', 'المزامنة السحابية غير مفعلة بعد — البيانات محفوظة على هذا الجهاز فقط.', '#94A3B8'],
    local: ['💾 محلي', 'البيانات محفوظة على هذا الجهاز فقط.', '#94A3B8'],
    signedout: ['☁️ سجّل الدخول', 'سجّل الدخول لتتزامن بياناتك تلقائياً مع كل أجهزتك.', '#38BDF8'],
    syncing: ['⏳ مزامنة…', 'جاري المزامنة…', '#38BDF8'],
    synced: ['✅ متزامن', 'جميع بياناتك متزامنة مع السحابة.', '#10B981'],
    offline: ['📴 بدون إنترنت', 'لا يوجد اتصال — تعمل بشكل طبيعي وستتم المزامنة تلقائياً عند عودة الإنترنت.', '#F59E0B'],
    error: ['⚠️ تعذرت المزامنة', 'تعذرت المزامنة، ستتم إعادة المحاولة تلقائياً. بياناتك محفوظة على هذا الجهاز.', '#F43F5E'],
    conflict: ['⚠️ تعارض', 'يوجد تعارض بين هذا الجهاز والسحابة. اضغط «مزامنة الآن» لحله.', '#F59E0B']
  };

  function setStatus(s, detail) {
    status = s; statusDetail = detail || '';
    if (s === 'synced') lastSyncAt = new Date();
    render();
  }

  function render() {
    var t = STATUS_TEXT[status] || STATUS_TEXT.local;
    if (pillEl) {
      pillEl.textContent = t[0];
      pillEl.style.color = t[2];
      pillEl.style.borderColor = t[2];
    }
    var txt = $('cloudSyncStatusText');
    if (txt) {
      var line = t[1];
      if (status === 'synced' && lastSyncAt) line += ' (آخر مزامنة ' + lastSyncAt.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) + ')';
      if (statusDetail) line += ' — ' + statusDetail;
      txt.textContent = line;
    }
    var nc = $('cloudNotConfigured'), form = $('cloudAuthForm'), box = $('cloudAuthedBox');
    if (nc) nc.classList.toggle('hidden', configured && !!sb);
    if (form) form.classList.toggle('hidden', !(sb && !session));
    if (box) box.classList.toggle('hidden', !(sb && session));
    var em = $('cloudUserEmail');
    if (em) em.textContent = session ? session.user.email : '';
    var rp = $('cloudRestorePrevBtn');
    if (rp) rp.classList.toggle('hidden', !readPrev());
  }

  function ensurePill() {
    if (pillEl || !document.body) return;
    pillEl = document.createElement('button');
    pillEl.type = 'button';
    pillEl.className = 'no-print';
    pillEl.setAttribute('aria-label', 'حالة المزامنة');
    pillEl.style.cssText = 'position:fixed;left:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:9000;' +
      'padding:6px 12px;border-radius:999px;border:1px solid;font-size:11px;font-weight:800;cursor:pointer;' +
      'background:var(--bg-panel,#0d1320);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);font-family:inherit;';
    pillEl.onclick = function () { if (typeof window.openInstallSyncModal === 'function') window.openInstallSyncModal(); };
    document.body.appendChild(pillEl);
    render();
  }

  function askChoice(message, options) {
    return new Promise(function (resolve) {
      var ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.72);';
      var box = document.createElement('div');
      box.setAttribute('dir', 'rtl');
      box.style.cssText = 'max-width:420px;width:100%;border-radius:20px;padding:20px;border:1px solid var(--border-strong,#334155);' +
        'background:var(--bg-panel,#0d1320);color:var(--text-primary,#f8fafc);font-family:inherit;';
      var p = document.createElement('p');
      p.style.cssText = 'font-size:13px;line-height:1.8;font-weight:700;margin:0 0 14px;white-space:pre-line;';
      p.textContent = message;
      box.appendChild(p);
      options.forEach(function (o) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = o.label;
        b.style.cssText = 'display:block;width:100%;margin-top:8px;padding:10px 12px;border-radius:12px;font-size:12px;font-weight:800;cursor:pointer;font-family:inherit;border:1px solid ' +
          (o.primary ? '#38BDF8' : 'var(--border-color,#334155)') + ';background:' + (o.primary ? '#38BDF8' : 'transparent') + ';color:' + (o.primary ? '#020617' : 'inherit') + ';';
        b.onclick = function () { ov.remove(); resolve(o.id); };
        box.appendChild(b);
      });
      ov.appendChild(box);
      document.body.appendChild(ov);
    });
  }

  // ---------------------------------------------------------------- cloud ops
  async function fetchRow() {
    var r = await sb.from('ledgers').select('data,version').eq('user_id', session.user.id).maybeSingle();
    if (r.error) throw r.error;
    return r.data;
  }

  async function applyRemote(row) {
    var B = bridge();
    backupPrev(B.getPayload());
    B.applyPayload(row.data);
    meta = { uid: session.user.id, version: row.version, dirty: false };
    saveMeta();
    setStatus('synced');
  }

  // optimistic update: only succeeds if the cloud is still at our base version
  async function doUpdate(seq) {
    var nv = meta.version + 1;
    var res = await sb.from('ledgers')
      .update({ data: bridge().getPayload(), version: nv, updated_at: new Date().toISOString() })
      .eq('user_id', session.user.id).eq('version', meta.version).select('version');
    if (res.error) throw res.error;
    if (!res.data || !res.data.length) return 'conflict';
    meta.version = nv;
    if (seq === editSeq) meta.dirty = false;
    saveMeta();
    return 'ok';
  }

  async function firstLink() {
    var uid = session.user.id;
    var row = await fetchRow();
    if (!row) {
      var ins = await sb.from('ledgers').insert({ user_id: uid, data: bridge().getPayload(), version: 1 }).select('version').single();
      if (ins.error) {
        if (ins.error.code === '23505') return firstLink(); // created by another device a moment ago
        throw ins.error;
      }
      meta = { uid: uid, version: 1, dirty: false };
      saveMeta();
      setStatus('synced');
      toast('تم رفع بياناتك إلى السحابة، وستتزامن تلقائياً من الآن', 'success');
      return;
    }
    var choice = await askChoice(
      'توجد بيانات محفوظة بالفعل في حسابك السحابي.\n\nماذا تريد أن تفعل بهذا الجهاز؟\n(النسخة التي سيتم استبدالها تُحفظ هنا ويمكن استرجاعها من نافذة المزامنة.)',
      [
        { id: 'cloud', label: 'استخدام بيانات السحابة (استبدال بيانات هذا الجهاز)', primary: true },
        { id: 'local', label: 'رفع بيانات هذا الجهاز (استبدال بيانات السحابة)' },
        { id: 'later', label: 'لاحقاً' }
      ]);
    if (choice === 'cloud') {
      await applyRemote(row);
      toast('تم تحميل بيانات السحابة على هذا الجهاز', 'success');
    } else if (choice === 'local') {
      backupPrev(row.data);
      meta = { uid: uid, version: row.version, dirty: true };
      saveMeta();
      if ((await doUpdate(editSeq)) === 'conflict') return handleConflict();
      setStatus('synced');
      toast('تم رفع بيانات هذا الجهاز إلى السحابة', 'success');
    } else {
      paused = true;
      setStatus('conflict');
    }
  }

  async function handleConflict(row) {
    if (!row) {
      row = await fetchRow();
      if (!row) { meta.version = null; saveMeta(); return firstLink(); }
    }
    var choice = await askChoice(
      'تم تعديل بياناتك على جهاز آخر، وقمت أنت أيضاً بتعديلات على هذا الجهاز لم تُرفع بعد.\n\nأي نسخة تريد الاحتفاظ بها؟\n(النسخة التي سيتم استبدالها تُحفظ هنا ويمكن استرجاعها.)',
      [
        { id: 'cloud', label: 'نسخة السحابة (الأحدث من الجهاز الآخر)', primary: true },
        { id: 'local', label: 'نسخة هذا الجهاز' },
        { id: 'later', label: 'لاحقاً' }
      ]);
    if (choice === 'cloud') {
      await applyRemote(row);
      toast('تم تحميل نسخة السحابة', 'success');
    } else if (choice === 'local') {
      backupPrev(row.data);
      meta.version = row.version;
      meta.dirty = true;
      saveMeta();
      if ((await doUpdate(editSeq)) === 'conflict') return handleConflict();
      setStatus('synced');
      toast('تم رفع نسخة هذا الجهاز', 'success');
    } else {
      paused = true;
      setStatus('conflict');
    }
  }

  async function pullInner() {
    if (!linked()) return;
    var row = await fetchRow();
    if (!row) { meta.version = null; saveMeta(); return; }
    if (row.version === meta.version) return;
    if (meta.dirty) await handleConflict(row);
    else {
      await applyRemote(row);
      toast('تم تحديث بياناتك من جهاز آخر', 'success');
    }
  }

  async function pushInner() {
    if (!linked()) return firstLink();
    var seq = editSeq;
    if ((await doUpdate(seq)) === 'conflict') return handleConflict();
    setStatus('synced');
    if (seq !== editSeq) schedulePush();
  }

  async function syncNowInner() {
    if (!sb || !session) return;
    if (!navigator.onLine) { setStatus('offline'); return; }
    setStatus('syncing');
    try {
      if (!linked()) await firstLink();
      else {
        await pullInner();
        if (!paused && linked() && meta.dirty) await pushInner();
      }
      if (status === 'syncing') setStatus('synced');
    } catch (e) { fail(e); }
  }

  function fail(e) {
    console.warn('[sync]', e);
    if (!navigator.onLine) setStatus('offline');
    else setStatus('error', friendlyError(e));
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () { if (session && !paused) exclusive(syncNowInner); }, 30000);
  }

  function schedulePush() {
    if (!session || paused) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      exclusive(async function () {
        if (!session || paused) return;
        if (!navigator.onLine) { setStatus('offline'); return; }
        try {
          if (!linked()) { await syncNowInner(); return; }
          setStatus('syncing');
          await pushInner();
        } catch (e) { fail(e); }
      });
    }, 1500);
  }

  function schedulePull() {
    if (!session || paused) return;
    clearTimeout(pullTimer);
    pullTimer = setTimeout(function () {
      exclusive(async function () {
        if (!session || paused || !navigator.onLine) return;
        try { await pullInner(); if (status !== 'conflict' && status !== 'error') setStatus('synced'); } catch (e) { fail(e); }
      });
    }, 400);
  }

  function startRealtime() {
    stopRealtime();
    try {
      channel = sb.channel('ledger-' + session.user.id)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'ledgers', filter: 'user_id=eq.' + session.user.id }, schedulePull)
        .subscribe();
    } catch (e) { console.warn('[sync] realtime unavailable', e); }
  }
  function stopRealtime() {
    try { if (channel) sb.removeChannel(channel); } catch (e) {}
    channel = null;
  }

  // ---------------------------------------------------------------- auth
  async function onAuth(event, s) {
    session = s || null;
    if (event === 'PASSWORD_RECOVERY') {
      var np = window.prompt('أدخل كلمة المرور الجديدة (6 أحرف على الأقل):');
      if (np && np.length >= 6) {
        var u = await sb.auth.updateUser({ password: np });
        toast(u.error ? friendlyError(u.error) : 'تم تغيير كلمة المرور بنجاح', u.error ? 'error' : 'success');
      }
    }
    if (!session) { stopRealtime(); setStatus('signedout'); return; }
    render();
    if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'PASSWORD_RECOVERY') {
      startRealtime();
      exclusive(syncNowInner);
    }
  }

  function readCreds() {
    var email = (($('cloudEmail') || {}).value || '').trim();
    var pw = ($('cloudPassword') || {}).value || '';
    if (!email || !pw) { toast('أدخل البريد الإلكتروني وكلمة المرور', 'error'); return null; }
    return { email: email, password: pw };
  }

  async function uiSignIn() {
    var c = readCreds(); if (!c || !sb) return;
    var r = await sb.auth.signInWithPassword(c);
    if (r.error) return toast(friendlyError(r.error), 'error');
    $('cloudPassword').value = '';
  }

  async function uiSignUp() {
    var c = readCreds(); if (!c || !sb) return;
    var r = await sb.auth.signUp(c);
    if (r.error) return toast(friendlyError(r.error), 'error');
    $('cloudPassword').value = '';
    if (!r.data.session) toast('تم إنشاء الحساب. افتح رسالة التأكيد في بريدك ثم سجّل الدخول', 'success');
  }

  async function uiReset() {
    var email = (($('cloudEmail') || {}).value || '').trim();
    if (!email || !sb) return toast('اكتب بريدك الإلكتروني أولاً ثم اضغط «نسيت كلمة المرور»', 'error');
    var r = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    toast(r.error ? friendlyError(r.error) : 'تم إرسال رابط إعادة تعيين كلمة المرور إلى بريدك', r.error ? 'error' : 'success');
  }

  async function uiSignOut() {
    if (!sb) return;
    if (meta.dirty && !confirm('توجد تعديلات لم تتم مزامنتها بعد. ستبقى محفوظة على هذا الجهاز، لكن لن تصل لأجهزتك الأخرى حتى تسجل الدخول مجدداً. هل تريد تسجيل الخروج؟')) return;
    await sb.auth.signOut();
    toast('تم تسجيل الخروج. بياناتك ما زالت محفوظة على هذا الجهاز', 'info');
  }

  function uiSyncNow() {
    paused = false;
    clearTimeout(retryTimer);
    return exclusive(syncNowInner);
  }

  function uiRestorePrev() {
    var prev = readPrev();
    if (!prev || !prev.payload) return toast('لا توجد نسخة سابقة محفوظة', 'error');
    var when = new Date(prev.savedAt).toLocaleString('ar-EG');
    if (!confirm('سيتم استرجاع النسخة التي استُبدلت بتاريخ ' + when + ' وستحل محل بيانات هذا الجهاز الحالية (والتي ستُحفظ كنسخة سابقة بدورها). متابعة؟')) return;
    var B = bridge();
    backupPrev(B.getPayload());
    B.applyPayload(prev.payload);
    markDirty();
    toast('تم استرجاع النسخة السابقة', 'success');
  }

  // ---------------------------------------------------------------- public
  function markDirty() {
    editSeq++;
    meta.dirty = true;
    saveMeta();
    schedulePush();
  }

  window.CloudSync = {
    markDirty: markDirty,
    uiSignIn: function () { return uiSignIn().catch(function (e) { toast(friendlyError(e), 'error'); }); },
    uiSignUp: function () { return uiSignUp().catch(function (e) { toast(friendlyError(e), 'error'); }); },
    uiReset: function () { return uiReset().catch(function (e) { toast(friendlyError(e), 'error'); }); },
    uiSignOut: function () { return uiSignOut().catch(function (e) { toast(friendlyError(e), 'error'); }); },
    uiSyncNow: uiSyncNow,
    uiRestorePrev: uiRestorePrev
  };

  function init() {
    ensurePill();
    window.addEventListener('online', function () { if (session) exclusive(syncNowInner); });
    window.addEventListener('offline', function () { if (session) setStatus('offline'); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && session && !paused) exclusive(syncNowInner); });
    setInterval(function () { if (!document.hidden && session && !paused) schedulePull(); }, 60000);

    if (!configured) { setStatus('notconfigured'); return; }
    if (!window.supabase || !window.supabase.createClient) { setStatus('local', 'تعذر تحميل مكتبة المزامنة (تحتاج اتصالاً بالإنترنت أول مرة)'); return; }
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    // callback must not await supabase calls directly, so hop out of it
    sb.auth.onAuthStateChange(function (event, s) { setTimeout(function () { onAuth(event, s); }, 0); });
    setStatus('signedout');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

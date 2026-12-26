/* Gatekeeper front-end (vanilla JS, no build step) */
'use strict';

const S = {
  token: localStorage.getItem('gk_token'),
  user: null,
  vapidKey: null,
  units: [],
  tab: null,
  entries: {},          // id -> entry (live cache)
  stats: null,
  report: { rows: [], filters: null },
  users: [],
  socket: null,
  connected: false,
  draft: { category: 'STAFF', photo: null, person_id: null, search: '' },
  people: [],           // saved staff & vendors
  decisionQueue: [],    // admin: pending request ids to pop up
  pushOn: false,
};

// ------------------------------------------------------------ utils
const $ = (sel, root = document) => root.querySelector(sel);
// Set when running inside the Gatekeeper Android app (full-screen alerts come from the phone app)
const Native = window.GatekeeperAndroid && window.GatekeeperAndroid.isApp ? window.GatekeeperAndroid : null;
function nativeStatus() {
  if (!Native) return null;
  try { return JSON.parse(Native.alertStatus()); } catch { return null; }
}
const NATIVE_STEPS = [
  ['registered', 'Phone connected to server for alerts', null],
  ['notifications', 'Notifications allowed (Pop on screen)', 'notifications'],
  ['fullScreen', 'Full-screen alerts allowed (shows on lock screen)', 'fullscreen'],
  ['overlay', 'Display over other apps (popup while phone is in use)', 'overlay'],
  ['battery', 'Battery: not optimised (alerts while phone sleeps)', 'battery'],
];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isAdmin = () => S.user?.role === 'admin';
const isSuper = () => isAdmin() && S.user.unit_id == null;
// may approve / reject: main admin, or a unit admin given "Can approve"
const isApprover = () => isAdmin() && (S.user.unit_id == null || !!S.user.can_approve);

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? t : `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })} ${t}`;
}
function fmtFull(iso) { return iso ? new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''; }
function fmtDur(ms) {
  if (ms == null || ms < 0) return '—';
  const m = Math.floor(ms / 60000);
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? `${d}d ${h}h ${mm}m` : h ? `${h}h ${mm}m` : `${mm}m`;
}
const insideMs = (e) => e.in_time ? (e.out_time ? new Date(e.out_time) : new Date()) - new Date(e.in_time) : null;
const dayStart = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && path !== '/api/login') { logout(true); throw new Error('Session expired, please log in again'); }
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

// ---- sound (unlocked on first tap, browsers block audio before that)
let audioCtx = null;
document.addEventListener('pointerdown', () => {
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* no audio */ } }
  audioCtx?.resume?.();
}, { capture: true });
// ---- Alert sound mode (per phone / browser): follow phone, always ring, vibrate only, silent
const ALERT_MODES = [
  ['auto', '📱 Follow phone', 'Rings when the phone is on sound, vibrates on vibrate, quiet on silent'],
  ['ring', '🔔 Always ring', 'Rings even when the phone is on silent – best for gate phones'],
  ['vibrate', '📳 Vibrate only', 'Never rings, only vibrates'],
  ['silent', '🔕 Silent', 'No sound or vibration – the pop-up still appears'],
];
const nativeHasModes = () => !!(Native && typeof Native.getAlertMode === 'function');
function getAlertMode() {
  if (nativeHasModes()) { try { return Native.getAlertMode(); } catch { /* old app */ } }
  try { return localStorage.getItem('gk_alert_mode') || 'auto'; } catch { return 'auto'; }
}
function setAlertMode(m) {
  if (nativeHasModes()) Native.setAlertMode(m);
  else { try { localStorage.setItem('gk_alert_mode', m); } catch { /* ignore */ } }
}
// browser only: what to do instead of a sound (a website cannot see the phone's silent switch)
function webSoundAllowed() {
  const m = getAlertMode();
  if (m === 'silent') return false;
  if (m === 'vibrate') { vibrate([300, 120, 300]); return false; }
  return true;
}
function alertModeHTML() {
  if (Native && !nativeHasModes()) return '<p class="small muted">Update the app to choose Ring / Vibrate / Silent.</p>';
  const cur = getAlertMode();
  const phone = nativeHasModes() && typeof Native.phoneRingerMode === 'function' ? Native.phoneRingerMode() : null;
  return `<div class="card" style="margin-bottom:14px">
    <b>🔔 Alert sound mode on this ${Native ? 'phone' : 'browser'}</b>
    ${phone ? `<div class="small muted" style="margin-top:4px">Phone is now on: <b>${{ normal: '🔊 Sound', vibrate: '📳 Vibrate', silent: '🔕 Silent' }[phone] || phone}</b></div>` : ''}
    <div class="modes">${ALERT_MODES.filter(([k]) => Native || k !== 'auto').map(([k, t, d]) => `<label class="mode ${cur === k || (!Native && cur === 'auto' && k === 'ring') ? 'on' : ''}">
      <input type="radio" name="alert-mode" value="${k}" ${cur === k || (!Native && cur === 'auto' && k === 'ring') ? 'checked' : ''}>
      <span><b>${t}</b><small>${d}</small></span></label>`).join('')}</div>
  </div>`;
}
function beep(pattern) {
  if (Native || !audioCtx) return; // inside the Android app the phone plays its own alarm sound
  if (!webSoundAllowed()) return;
  let t = audioCtx.currentTime;
  for (const [freq, dur] of pattern) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.4, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + dur + 0.02);
    t += dur + 0.08;
  }
}
const SOUND = {
  request: [[880, 0.18], [1100, 0.18], [880, 0.18], [1100, 0.25]],
  approved: [[660, 0.15], [990, 0.3]],
  rejected: [[400, 0.25], [260, 0.4]],
};
// each unit has its own alert sound (1-6), so the admin knows which unit is calling
const UNIT_SOUNDS = ['Siren', 'Rising', 'Ding-dong', 'Fast beep', 'Horn', 'Trill'];
let unitAudio = null;
function playUnitSound(n, short = false, force = false) {
  if (Native && !force) return; // the Android app plays it itself
  if (!force && !webSoundAllowed()) return;
  n = Math.min(6, Math.max(1, Number(n) || 1));
  try {
    if (unitAudio) unitAudio.pause();
    unitAudio = new Audio(`/sounds/s${n}${short ? '_short' : ''}.wav`);
    unitAudio.play().catch(() => beep(short ? SOUND.approved : SOUND.request));
  } catch { beep(short ? SOUND.approved : SOUND.request); }
}
function vibrate(p) { try { navigator.vibrate?.(p); } catch { /* ignore */ } }

// local notification when the tab is in the background and push is not set up
async function localNotify(title, body, tag) {
  if (S.pushOn || !document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) reg.showNotification(title, { body, tag, icon: '/icon-192.png', badge: '/badge.png', renotify: true });
  else new Notification(title, { body, tag });
}

// ------------------------------------------------------------ push notifications
function urlB64ToUint8(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function checkPush() {
  if (!pushSupported()) return;
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (Notification.permission === 'granted' && !sub && S.vapidKey) {
    // permission was given before but the subscription was lost (browser cleanup / update): renew silently
    try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(S.vapidKey) }); } catch { /* ignore */ }
  }
  S.pushOn = !!sub && Notification.permission === 'granted';
  if (sub && S.pushOn) await api('/api/push/subscribe', { body: sub.toJSON() }).catch(() => {}); // re-link to current user
  try { S.pushDevices = (await api('/api/push/status')).devices; } catch { /* ignore */ }
}
async function testPush(btn) {
  btn && (btn.disabled = true);
  try {
    if (Native) Native.retryRegister();
    else if (!S.pushOn) await enablePush();
    toast('🔒 Lock the phone now – the test comes in 5 seconds', 'ok');
    const r = await api('/api/push/test', { body: { delay: 5 } });
    showTestResult(r);
  } catch (e) { toast(e.message, 'err'); }
  btn && (btn.disabled = false);
}
// Explains exactly why a test did or did not reach this phone
function showTestResult(r) {
  const a = r.android || {}, w = r.web || {};
  const lines = [];
  let ok = false;
  if (Native) {
    const st = nativeStatus() || {};
    if (!a.appConfig) lines.push('❌ <b>Server is missing google-services.json.</b> In Render → Environment → Secret Files, add the file named <b>google-services.json</b> (step 2).');
    if (!a.serverReady) lines.push('❌ <b>Server is missing the Firebase private key.</b> In Render → Environment → Secret Files, add the file named <b>firebase-service-account.json</b> (step 2), then wait for the redeploy.');
    if (a.appConfig && a.serverReady && !a.devices) lines.push(`❌ <b>This phone is not connected for alerts yet.</b> ${st.error ? 'Reason: ' + esc(st.error) + '. ' : ''}Close the app fully, open it again, then retry.`);
    if (a.devices && !a.delivered) lines.push('❌ <b>Google refused the message.</b> The Firebase files on Render may be from different projects – download both again from the same Firebase project.');
    if (a.delivered) {
      ok = true;
      lines.push(`✅ Sent to ${a.delivered} Android phone(s) for your login.`);
      if (!st.fullScreen) lines.push('⚠️ <b>Full-screen alerts</b> not allowed – only a small notification will show. Tap Fix below.');
      if (!st.notifications) lines.push('⚠️ <b>Notifications</b> are off or silent for Gatekeeper. Tap Fix below.');
      if (!st.battery) lines.push('⚠️ <b>Battery optimisation</b> is on – alerts may be late when the phone sleeps.');
      lines.push('If nothing appeared on the lock screen: Phone Settings → Apps → Gatekeeper → Notifications → <b>Gate entry requests</b> → turn on <b>Lock screen</b>, <b>Pop on screen</b> and <b>Sound</b>.');
    }
  } else {
    if (!w.devices) lines.push('❌ <b>This browser is not registered for notifications.</b> Tap Enable notifications and allow.');
    else if (!w.delivered) lines.push('❌ Sending failed. Tap Re-enable, then test again.');
    else { ok = true; lines.push(`✅ Sent to ${w.delivered} browser/phone(s).`); }
    lines.push('📱 On Android, a website cannot show alerts on the <b>lock screen</b> reliably. Install the <b>Well Worth Gatekeeper Android app</b> for full-screen alerts.');
  }
  openModal(`
    <div class="result ${ok ? 'ok' : 'no'}" style="padding:18px"><div class="big" style="font-size:22px">${ok ? 'Test sent' : 'Test not delivered'}</div></div>
    ${lines.map((l) => `<p style="margin:8px 0">${l}</p>`).join('')}
    <button class="btn block primary" style="margin-top:12px" data-action="close">OK</button>`, { type: 'test' });
}
async function enablePush() {
  if (!pushSupported()) { toast('This browser does not support notifications. On iPhone, add the app to Home Screen first.', 'err'); return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Notifications are blocked. Allow them in browser settings.', 'err'); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(S.vapidKey) });
    await api('/api/push/subscribe', { body: sub.toJSON() });
    S.pushOn = true;
    try { S.pushDevices = (await api('/api/push/status')).devices; } catch { /* ignore */ }
    toast('Notifications enabled ✔', 'ok');
  } catch (e) {
    console.error(e);
    toast('Could not enable push (needs HTTPS). In-app alerts will still work while the app is open.', 'err');
  }
  render();
}

// ------------------------------------------------------------ session
async function login(username, password) {
  const r = await api('/api/login', { body: { username, password } });
  S.token = r.token; localStorage.setItem('gk_token', r.token);
  S.user = r.user; S.vapidKey = r.vapidPublicKey;
  await start();
}
async function logout(silent) {
  if (Native) {
    try {
      const t = Native.getFcmToken();
      if (t && S.token && !silent) await api('/api/push/fcm/remove', { body: { token: t } });
    } catch { /* ignore */ }
    Native.clearSession();
  }
  if (!silent && S.token) {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const sub = await reg?.pushManager?.getSubscription();
      if (sub) { await api('/api/push/unsubscribe', { body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      await api('/api/logout', { body: {} });
    } catch { /* ignore */ }
  }
  S.token = null; S.user = null; S.entries = {}; S.decisionQueue = []; S.pushOn = false;
  localStorage.removeItem('gk_token');
  S.socket?.disconnect(); S.socket = null;
  closeModal();
  render();
}

// ---- "Update available" notice for the Android app
const versionNewer = (a, b) => {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
};
let lastUpdateCheck = 0;
async function checkAppUpdate(force) {
  if (!Native || (!force && Date.now() - lastUpdateCheck < 30 * 60 * 1000)) return;
  lastUpdateCheck = Date.now();
  try { S.latestApp = await api('/api/android/latest'); render(); } catch { /* offline – try later */ }
}
const updateAvailable = () => !!(Native && S.latestApp && versionNewer(S.latestApp.version, Native.version()));
function updateBanner() {
  if (!updateAvailable()) return '';
  let snoozed = false;
  try { snoozed = localStorage.getItem('gk_update_later') === S.latestApp.version && Date.now() < Number(localStorage.getItem('gk_update_later_until') || 0); } catch { /* ignore */ }
  if (snoozed && S.tab !== 'account') return '';
  return `<div class="banner update"><span class="grow">🆕 <b>New app version ${esc(S.latestApp.version)} available</b><br><span class="small">You have ${esc(Native.version())}. Update to get the latest features and fixes.</span></span>
    <a class="btn primary sm" href="${esc(S.latestApp.url)}" style="text-decoration:none">⬇ Update now</a>
    ${S.tab === 'account' ? '' : '<button class="btn sm" data-action="update-later">Later</button>'}</div>`;
}
async function start() {
  checkAppUpdate(true);
  loadAuto();
  if (Native) { try { Native.setSession(S.token, JSON.stringify(S.user)); } catch { /* ignore */ } }
  S.tab = isAdmin() ? 'requests' : 'new';
  S.units = await api('/api/units');
  loadPeople();
  connectSocket();
  await refreshLive();
  checkPush().then(render);
  render();
  const id = new URLSearchParams(location.search).get('entry');
  if (id) { history.replaceState(null, '', '/'); openEntry(Number(id)); }
  else if (isApprover()) { S.decisionQueue = liveList('PENDING').map((e) => e.id).reverse(); showNextDecision(); }
}

// live data = pending + inside + last 24h
// ---- ⚡ Auto approve for a time limit
const AUTO_TIMES = [[15, '15 min'], [30, '30 min'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [480, '8 hours']];
async function loadAuto() {
  try { S.autoRules = await api('/api/auto-approve'); } catch { /* ignore */ }
}
const activeAuto = () => (S.autoRules || []).filter((r) => new Date(r.until) > new Date());
const minsLeft = (r) => Math.max(0, Math.ceil((new Date(r.until) - Date.now()) / 60000));
const leftText = (r) => { const m = minsLeft(r); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m} min left`; };
function autoBanner() {
  const act = activeAuto();
  if (!isAdmin() || !act.length || S.tab === 'requests') return ''; // guards are never shown auto approve
  return act.map((r) => `<div class="banner auto">⚡ <b>Auto approve ON</b> – ${esc(r.unit_name || 'All units')} until ${fmtTime(r.until)}
    (<span class="auto-left" data-until="${esc(r.until)}">${leftText(r)}</span>)${isAdmin() ? '' : ' – entries are approved instantly'}</div>`).join('');
}
function autoPanelHTML() {
  if (!isApprover()) return '';
  const act = activeAuto();
  const f = S.autoForm || (S.autoForm = { minutes: 60, unit_id: isSuper() ? '' : String(S.user.unit_id) });
  return `<div class="card auto-card">
    <div class="row"><b class="grow">⚡ Auto approve</b>${act.length ? '<span class="pill APPROVED">ON</span>' : '<span class="pill EXITED">OFF</span>'}</div>
    ${act.map((r) => `<div class="auto-on">
      <span class="grow">✅ <b>${esc(r.unit_name || 'All units')}</b>: every entry is approved instantly until <b>${fmtTime(r.until)}</b>
        (<span class="auto-left" data-until="${esc(r.until)}">${leftText(r)}</span>) · started by ${esc(r.by_name)}</span>
      <button class="btn red sm" data-action="auto-stop" data-id="${r.id}">■ Stop</button></div>`).join('')}
    <p class="small muted" style="margin:6px 0">${act.length ? 'Start again to change the time.' : 'Approve every entry automatically for a while (e.g. shift change, rush hour). Waiting requests are approved too.'}</p>
    ${isSuper() ? `<label>For</label><select id="auto-unit"><option value="">All units</option>${S.units.map((u) => `<option value="${u.id}" ${String(f.unit_id) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>` : ''}
    <label>For how long</label>
    <div class="chips auto-times">${AUTO_TIMES.map(([m, t]) => `<label class="chip"><input type="radio" name="auto-minutes" value="${m}" ${Number(f.minutes) === m ? 'checked' : ''}><span>${t}</span></label>`).join('')}</div>
    <button class="btn green block" style="margin-top:12px" data-action="auto-start">⚡ Start auto approve</button>
  </div>`;
}
async function refreshLive() {
  const since = new Date(Date.now() - 864e5).toISOString();
  const [open, recent, stats] = await Promise.all([
    api('/api/entries?status=PENDING,APPROVED&limit=2000'),
    api(`/api/entries?from=${encodeURIComponent(since)}&limit=2000`),
    api(`/api/stats?since=${encodeURIComponent(dayStart().toISOString())}`),
  ]);
  S.entries = {};
  for (const e of [...recent, ...open]) S.entries[e.id] = e;
  S.stats = stats;
}
const liveList = (...statuses) => Object.values(S.entries)
  .filter((e) => !statuses.length || statuses.includes(e.status))
  .filter((e) => !(isAdmin() && e.status === 'PENDING' && e.auto_waiting)) // being auto-approved: no popup for admins
  .sort((a, b) => b.requested_at.localeCompare(a.requested_at));

function connectSocket() {
  S.socket?.disconnect();
  const sock = io({ auth: { token: S.token } });
  S.socket = sock;
  sock.on('connect', () => { S.connected = true; catchUp(); });
  sock.on('disconnect', () => { S.connected = false; render(); });
  sock.on('connect_error', (err) => { S.connected = false; if (err.message === 'unauthorized') logout(true); render(); });
  sock.on('entry:new', onEntryNew);
  sock.on('entry:updated', onEntryUpdated);
  sock.on('auto:changed', () => loadAuto().then(render));
  sock.on('me:updated', (u) => {
    const had = isApprover();
    S.user = { ...S.user, ...u };
    if (had && !isApprover()) { S.decisionQueue = []; if (currentModal?.type === 'decision') closeModal(); }
    if (!had && isApprover()) { S.decisionQueue = liveList('PENDING').map((e) => e.id).reverse(); showNextDecision(); }
    toast(isApprover() ? '✅ You can now approve / reject entries for your unit' : 'ℹ️ Approval access turned off – the main admin approves', isApprover() ? 'ok' : '');
    render();
  });
  sock.on('entry:reminder', (e) => {
    if (!isApprover()) return;
    S.entries[e.id] = e;
    snoozed.delete(e.id);
    playUnitSound(e.unit_sound); vibrate([300, 100, 300]);
    if (!S.decisionQueue.includes(e.id)) S.decisionQueue.push(e.id);
    showNextDecision();
    render();
  });
}

// When the phone wakes up / app comes back to the screen / internet returns, the live connection may have
// been asleep. Reload and pop up anything that happened meanwhile so nothing is missed.
let catchingUp = false;
const snoozed = new Set(); // requests the admin chose to "decide later"
async function catchUp() {
  if (!S.user || catchingUp) return;
  catchingUp = true;
  try {
    const before = Object.fromEntries(Object.values(S.entries).map((e) => [e.id, e.status]));
    await refreshLive();
    if (isApprover()) {
      const fresh = liveList('PENDING').filter((e) => !S.decisionQueue.includes(e.id) && !snoozed.has(e.id)).reverse();
      const firstNew = fresh.find((e) => before[e.id] !== 'PENDING');
      if (firstNew) { playUnitSound(firstNew.unit_sound); vibrate([300, 100, 300]); }
      fresh.forEach((e) => S.decisionQueue.push(e.id));
      showNextDecision();
    } else {
      const decided = Object.values(S.entries)
        .filter((e) => before[e.id] === 'PENDING' && (e.status === 'APPROVED' || e.status === 'REJECTED'))
        .sort((a, b) => a.decided_at.localeCompare(b.decided_at));
      const last = decided[decided.length - 1];
      if (last && !(currentModal?.type === 'decision')) {
        beep(last.status === 'APPROVED' ? SOUND.approved : SOUND.rejected);
        showResult(last);
        if (decided.length > 1) toast(`${decided.length} requests were answered – see Inside / Last 24h`);
      }
    }
  } catch { /* offline – try again later */ } finally { catchingUp = false; }
  render();
}
window.gkCatchUp = () => { catchUp(); checkAppUpdate(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden) { catchUp(); checkPush().then(render); } });
window.addEventListener('online', catchUp);
setInterval(() => { if (!document.hidden) catchUp(); }, 60000);
async function refreshStats() {
  try { S.stats = await api(`/api/stats?since=${encodeURIComponent(dayStart().toISOString())}`); } catch { /* ignore */ }
}

function onEntryNew(e) {
  S.entries[e.id] = e;
  refreshStats().then(render);
  if (isAdmin() && e.status === 'APPROVED') {
    // ⚡ auto approve is ON: just a small notice
    playUnitSound(e.unit_sound, true);
    toast(`✅ Auto-approved – ${e.visitor_name} (${CAT[catOf(e)].label})${isSuper() ? ' · ' + e.unit_name : ''}`, 'ok');
  } else if (isAdmin() && !isApprover()) {
    // unit admin without approval access: just inform
    playUnitSound(e.unit_sound, true);
    toast(`🟡 IN request – ${e.visitor_name} (${CAT[catOf(e)].label}) is waiting for admin approval`);
  } else if (isAdmin()) {
    playUnitSound(e.unit_sound); vibrate([300, 100, 300, 100, 300]);
    localNotify(`🔔 Entry request – ${e.unit_name}`, `${e.visitor_name} ${e.purpose ? '– ' + e.purpose : ''}`, `entry-${e.id}`);
    if (!S.decisionQueue.includes(e.id)) S.decisionQueue.push(e.id);
    showNextDecision();
  }
  render();
}
function onEntryUpdated(e) {
  const prev = S.entries[e.id];
  S.entries[e.id] = e;
  refreshStats().then(render);
  const decidedNow = prev?.status === 'PENDING' || (!prev && e.status !== 'EXITED');
  if (S.user.role === 'guard' && decidedNow && (e.status === 'APPROVED' || e.status === 'REJECTED')) {
    const ok = e.status === 'APPROVED';
    beep(ok ? SOUND.approved : SOUND.rejected); vibrate(ok ? [200, 100, 200] : [600, 200, 600]);
    localNotify(ok ? '✅ APPROVED – allow entry' : '❌ REJECTED – do not allow', e.visitor_name, `entry-${e.id}`);
    showResult(e);
  }
  if (isAdmin() && e.auto_approved && e.status === 'APPROVED' && (!prev || prev.status === 'PENDING')) {
    // ⚡ auto approve: small notice only
    playUnitSound(e.unit_sound, true);
    toast(`✅ Auto-approved – ${e.visitor_name} (${CAT[catOf(e)].label})${isSuper() ? ' · ' + e.unit_name : ''}`, 'ok');
  }
  if (isAdmin() && e.status === 'EXITED' && prev && prev.status !== 'EXITED') {
    // small notice when the guard marks someone OUT
    playUnitSound(e.unit_sound, true);
    toast(`🚪 OUT – ${e.visitor_name} (${CAT[catOf(e)].label}${e.company ? ' · ' + e.company : ''}) · inside ${fmtDur(insideMs(e))}${isSuper() ? ' · ' + e.unit_name : ''}`);
    localNotify(`🚪 OUT – ${e.unit_name}`, `${e.visitor_name} went out · inside ${fmtDur(insideMs(e))}`, `out-${e.id}`);
  }
  if (isAdmin() && e.status !== 'PENDING') {
    S.decisionQueue = S.decisionQueue.filter((id) => id !== e.id);
    if (currentModal?.type === 'decision' && currentModal.id === e.id) {
      closeModal();
      if (e.decided_by_name !== S.user.name) toast(`${e.visitor_name}: ${e.status.toLowerCase()} by ${e.decided_by_name}`);
      showNextDecision();
    }
  }
  if (currentModal?.type === 'detail' && currentModal.id === e.id) openEntry(e.id);
  render();
}

// ------------------------------------------------------------ modals
let currentModal = null;
function openModal(html, meta = {}) {
  currentModal = meta;
  $('#modal-root').innerHTML = `<div class="overlay" data-action="overlay"><div class="modal" role="dialog">${html}</div></div>`;
}
function closeModal() { currentModal = null; $('#modal-root').innerHTML = ''; }

function entryDetailsHTML(e) {
  const rows = [
    ['Unit', e.unit_name],
    ['Category', catLabel(e)],
    [e.entry_type === 'PERSON' ? 'Name' : 'Party / Driver', e.visitor_name],
    ['Persons', e.entry_type === 'PERSON' && e.persons_count > 1 ? e.persons_count : null],
    ['Mobile', e.phone ? `<a href="tel:${esc(e.phone)}">${esc(e.phone)}</a>` : null, true],
    [catOf(e) === 'STAFF' ? 'Department' : catOf(e) === 'VENDOR' ? 'Vendor firm' : 'Company / From', e.company],
    ['Purpose', e.purpose],
    ['To meet', e.whom_to_meet],
    ['Material', e.material_desc],
    ['Quantity', e.material_qty],
    ['Challan / Invoice', e.challan_no],
    ['Vehicle no.', e.vehicle_no],
    ['ID proof', e.id_proof],
    ['Requested', `${fmtFull(e.requested_at)} by ${esc(e.requested_by_name || '')}`, true],
    ['Decision', e.decided_at ? `${e.status === 'REJECTED' ? 'Rejected' : 'Approved'} ${fmtFull(e.decided_at)} by ${esc(e.decided_by_name || '')}${e.auto_approved && isAdmin() ? ' <span class="pill auto">⚡ Auto-approved</span>' : ''}` : null, true],
    ['Admin remark', e.admin_remark],
    ['IN time', e.in_time ? fmtFull(e.in_time) : null],
    ['OUT time', e.out_time ? `${fmtFull(e.out_time)} by ${esc(e.out_by_name || '')}` : null, true],
    ['Time inside', e.in_time ? `<span class="timer" data-since="${esc(e.in_time)}" ${e.out_time ? `data-until="${esc(e.out_time)}"` : ''}>${fmtDur(insideMs(e))}</span>` : null, true],
    ['Out remark', e.out_remark],
  ];
  return `
    ${e.has_photo ? `<img class="photo" src="/api/entries/${e.id}/photo?t=${encodeURIComponent(S.token)}" alt="photo" data-photo="${e.id}">` : ''}
    <dl class="kv">${rows.filter((r) => r[1] != null && r[1] !== '').map(([k, v, raw]) => `<dt>${k}</dt><dd>${raw ? v : esc(v)}</dd>`).join('')}</dl>`;
}

// admin popup: approve (green) / reject (red)
function showNextDecision() {
  if (!isApprover() || currentModal) return;
  while (S.decisionQueue.length) {
    const id = S.decisionQueue[0];
    const e = S.entries[id];
    if (e && e.status === 'PENDING') { openDecision(e); return; }
    S.decisionQueue.shift();
  }
}
function openDecision(e) {
  const more = S.decisionQueue.filter((id) => id !== e.id && S.entries[id]?.status === 'PENDING').length;
  openModal(`
    <div class="alert-head pulse">🔔 ${CAT[catOf(e)].icon} ${CAT[catOf(e)].label} at gate – ${esc(e.unit_name)}</div>
    <h3>${esc(e.visitor_name)}</h3>
    <div class="muted small">Waiting since ${fmtTime(e.requested_at)}${more ? ` · ${more} more waiting` : ''}</div>
    ${entryDetailsHTML(e)}
    <label for="remark">Remark (optional)</label>
    <input id="remark" placeholder="e.g. Send to HR office / Wrong challan">
    <div class="row" style="margin-top:14px">
      <button class="btn red big" data-action="decide" data-id="${e.id}" data-decision="REJECTED">✖ Reject</button>
      <button class="btn green big" data-action="decide" data-id="${e.id}" data-decision="APPROVED">✔ Approve</button>
    </div>
    ${isSuper() ? `<div class="auto-quick">
      <div class="row"><b class="grow">⚡ Approve &amp; auto-approve</b>
        <select id="aq-scope" style="width:auto;padding:6px 8px"><option value="${e.unit_id}">This unit (${esc(e.unit_name)})</option><option value="">All units</option></select></div>
      <div class="aq-times">${AUTO_TIMES.map(([m, t]) => `<button type="button" class="btn sm" data-action="auto-quick" data-min="${m}" data-id="${e.id}">${t}</button>`).join('')}</div>
      <div class="small muted">Approves this request now and every new entry for the chosen time.</div>
    </div>` : ''}
    <button class="btn block" style="margin-top:10px" data-action="later">Decide later</button>`, { type: 'decision', id: e.id });
}
async function decide(id, decision, btn) {
  const remark = $('#remark')?.value || '';
  btn && (btn.disabled = true);
  try {
    const e = await api(`/api/entries/${id}/decision`, { body: { decision, remark } });
    S.entries[e.id] = e;
    S.decisionQueue = S.decisionQueue.filter((x) => x !== id);
    closeModal();
    toast(decision === 'APPROVED' ? `✔ ${e.visitor_name} approved – guard notified` : `✖ ${e.visitor_name} rejected – guard notified`, decision === 'APPROVED' ? 'ok' : 'err');
    await refreshStats();
    render();
    showNextDecision();
  } catch (err) {
    toast(err.message, 'err');
    btn && (btn.disabled = false);
    if (/already/i.test(err.message)) { closeModal(); await refreshLive(); render(); showNextDecision(); }
  }
}

// guard popup: big green / red result
function showResult(e) {
  const ok = e.status === 'APPROVED';
  openModal(`
    <div class="result ${ok ? 'ok' : 'no'}">
      <div class="icon">${ok ? '✅' : '⛔'}</div>
      <div class="big">${ok ? 'APPROVED' : 'REJECTED'}</div>
      <div>${ok ? 'Allow entry' : 'Do NOT allow entry'}</div>
    </div>
    <h3>${esc(e.visitor_name)}</h3>
    <div class="muted small">${ok ? 'Approved' : 'Rejected'} by ${esc(e.decided_by_name || 'admin')} at ${fmtTime(e.decided_at)}</div>
    ${e.admin_remark ? `<div class="banner" style="margin-top:10px">💬 ${esc(e.admin_remark)}</div>` : ''}
    <button class="btn ${ok ? 'green' : 'red'} block big" style="margin-top:14px" data-action="close">OK</button>`, { type: 'result', id: e.id });
}

async function openEntry(id) {
  let e = S.entries[id];
  if (!e) {
    try {
      const rows = await api(`/api/entries?limit=5000`);
      e = rows.find((r) => r.id === id);
    } catch { /* ignore */ }
  }
  if (!e) { toast('Entry not found', 'err'); return; }
  if (isApprover() && e.status === 'PENDING') { closeModal(); openDecision(e); return; }
  openModal(`
    <div class="row"><h3 class="grow">${esc(e.visitor_name)}</h3><span class="pill ${e.status}">${statusLabel(e.status)}</span></div>
    ${entryDetailsHTML(e)}
    ${e.status === 'APPROVED' ? `
      <label for="outremark">Out remark (optional)</label>
      <input id="outremark" placeholder="e.g. Returned visitor pass / material checked">
      <button class="btn dark block big" style="margin-top:12px" data-action="exit" data-id="${e.id}">🚪 Mark OUT now</button>` : ''}
    <button class="btn block" style="margin-top:10px" data-action="close">Close</button>`, { type: 'detail', id: e.id });
}
async function markExit(id, btn) {
  const e0 = S.entries[id];
  const remark = $('#outremark')?.value || '';
  if (!$('#outremark') && !confirm(`Mark ${e0?.visitor_name || 'this entry'} as OUT now?`)) return;
  btn && (btn.disabled = true);
  try {
    const e = await api(`/api/entries/${id}/exit`, { body: { remark } });
    S.entries[e.id] = e;
    closeModal();
    toast(`🚪 ${e.visitor_name} OUT – was inside ${fmtDur(insideMs(e))}`, 'ok');
    await refreshStats();
    render();
  } catch (err) { toast(err.message, 'err'); btn && (btn.disabled = false); }
}

// ------------------------------------------------------------ rendering
const statusLabel = (s) => ({ PENDING: 'WAITING', APPROVED: 'INSIDE', REJECTED: 'REJECTED', EXITED: 'OUT' }[s] || s);

function entryCard(e, { actions = true } = {}) {
  const icon = CAT[catOf(e)].icon;
  const img = e.has_photo
    ? `<img class="ph" loading="lazy" src="/api/entries/${e.id}/photo?t=${encodeURIComponent(S.token)}" alt="">`
    : `<div class="ph">${icon}</div>`;
  const line2 = [e.company, e.purpose, e.whom_to_meet && `meet ${e.whom_to_meet}`].filter(Boolean).map(esc).join(' · ');
  const line3 = [e.material_desc && `${e.material_desc}${e.material_qty ? ' × ' + e.material_qty : ''}`, e.vehicle_no && `🚚 ${e.vehicle_no}`, e.phone && `📞 ${e.phone}`].filter(Boolean).map(esc).join(' · ');
  let timeLine = `Req ${fmtTime(e.requested_at)}`;
  if (e.in_time) timeLine = `IN ${fmtTime(e.in_time)}`;
  if (e.out_time) timeLine += ` → OUT ${fmtTime(e.out_time)}`;
  let acts = '';
  if (actions) {
    if (e.status === 'PENDING' && isApprover()) {
      acts = `<div class="actions">
        <button class="btn red sm" data-action="quick-decide" data-id="${e.id}" data-decision="REJECTED">✖ Reject</button>
        <button class="btn green sm" data-action="quick-decide" data-id="${e.id}" data-decision="APPROVED">✔ Approve</button></div>`;
    } else if (e.status === 'APPROVED') {
      acts = `<div class="actions"><button class="btn dark sm" data-action="exit" data-id="${e.id}">🚪 Mark OUT</button></div>`;
    }
  }
  return `<div class="card entry ${e.status}" data-action="open" data-id="${e.id}">
    ${img}
    <div class="body">
      <div class="row" style="gap:6px"><span class="name grow">${esc(e.visitor_name)}${e.persons_count > 1 ? ` <span class="muted small">+${e.persons_count - 1}</span>` : ''}</span>
        <span class="pill ${e.status}">${statusLabel(e.status)}</span></div>
      <div class="meta"><span class="pill cat ${catOf(e)}">${catLabel(e)}</span></div>
      ${isSuper() ? `<div class="meta">🏭 ${esc(e.unit_name)}</div>` : ''}
      ${line2 ? `<div class="meta">${line2}</div>` : ''}
      ${line3 ? `<div class="meta">${line3}</div>` : ''}
      <div class="meta">${timeLine}${e.in_time ? ` · <span class="timer" data-since="${esc(e.in_time)}" ${e.out_time ? `data-until="${esc(e.out_time)}"` : ''}>${fmtDur(insideMs(e))}</span>` : ''}
        ${e.status === 'REJECTED' && e.admin_remark ? ` · 💬 ${esc(e.admin_remark)}` : ''}</div>
      ${acts}
    </div>
  </div>`;
}
const listOrEmpty = (list, emptyIcon, emptyText) => list.length
  ? `<div class="grid">${list.map((e) => entryCard(e)).join('')}</div>`
  : `<div class="empty"><div class="i">${emptyIcon}</div>${emptyText}</div>`;

function statsHTML() {
  const s = S.stats || {};
  return `<div class="stats">
    <div class="stat"><b style="color:var(--amber)">${s.pending ?? 0}</b><span>Waiting approval</span></div>
    <div class="stat"><b style="color:var(--green)">${s.inside ?? 0}</b><span>Inside now</span></div>
    <div class="stat"><b>${s.today ?? 0}</b><span>Requests today</span></div>
    <div class="stat"><b style="color:var(--red)">${s.rejected ?? 0}</b><span>Rejected today</span></div>
  </div>`;
}
function pushBanner() {
  if (Native) {
    const st = nativeStatus();
    const missing = st ? NATIVE_STEPS.filter(([k]) => !st[k]).length : 0;
    if (!missing) return '';
    return `<div class="banner" style="background:#fef3c7;border-color:#fcd34d;color:#78350f"><span class="grow">⚠️ Full-screen alerts are not fully set up on this phone (${missing} step${missing > 1 ? 's' : ''} left).</span>
      <button class="btn primary sm" data-action="tab" data-tab="account">Fix now</button></div>`;
  }
  if (S.pushOn || !pushSupported() || localStorage.getItem('gk_push_dismiss') === '1') return '';
  return `<div class="banner"><span class="grow">🔔 Turn on notifications so you get ${isAdmin() ? 'entry requests' : 'approvals'} even when the app is closed.</span>
    <button class="btn primary sm" data-action="enable-push">Enable</button>
    <button class="btn sm" data-action="dismiss-push">Later</button></div>`;
}

function tabsFor() {
  const pending = liveList('PENDING').length;
  const inside = liveList('APPROVED').length;
  if (isAdmin()) {
    const t = [['requests', 'Requests', pending], ['inside', 'Inside', inside], ['today', 'Last 24h'], ['reports', 'Reports']];
    t.push(['people', 'Staff & Vendors']);
    if (isSuper()) t.push(['units', 'Units'], ['users', 'Users']);
    t.push(['account', 'Account']);
    return t;
  }
  return [['new', '+ New Entry'], ['waiting', 'Waiting', pending], ['inside', 'Inside', inside], ['today', 'Last 24h'], ['account', 'Account']];
}

function render() {
  const app = $('#app');
  if (!S.user) { app.innerHTML = loginHTML(); return; }
  const tabs = tabsFor();
  if (!tabs.some((t) => t[0] === S.tab)) S.tab = tabs[0][0];
  const unitLabel = S.user.unit_name || (isAdmin() ? 'All units' : '');
  // keep form inputs while re-rendering the "new entry" tab
  const keep = S.tab === 'new' ? captureForm() : null;
  app.innerHTML = `
    <header class="topbar">
      <img class="logo" src="/icon-192.png" alt="Well Worth">
      <div class="grow"><div class="title">Well Worth Gatekeeper<span class="conn ${S.connected ? 'on' : ''}" title="${S.connected ? 'Live' : 'Offline'}"></span></div>
        <div class="sub">${esc(S.user.name)} · ${isAdmin() ? 'Admin' : 'Gate guard'} · ${esc(unitLabel)}</div></div>
      <button data-action="logout">Logout</button>
    </header>
    <nav class="tabs">${tabs.map(([k, label, n]) => `<button class="tab ${S.tab === k ? 'active' : ''}" data-action="tab" data-tab="${k}">${label}${n ? `<span class="badge">${n}</span>` : ''}</button>`).join('')}</nav>
    <main>${updateBanner()}${autoBanner()}${pushBanner()}${viewHTML()}</main>`;
  if (keep) restoreForm(keep);
  syncStaffRules();
  if (S.tab === 'reports' && !S.report.filters) runReport();
  if ((S.tab === 'users') && !S.users.length) loadUsers();
}

function viewHTML() {
  switch (S.tab) {
    case 'new': return newEntryHTML();
    case 'waiting': return `<h2>Waiting for admin approval</h2>${listOrEmpty(liveList('PENDING'), '⏳', 'No requests waiting')}`;
    case 'requests': return `${statsHTML()}${autoPanelHTML()}<h2>Pending requests</h2>${isApprover() ? '' : '<div class="banner">👁 View only – you are informed of every IN / OUT for your unit. The main admin approves (they can give you approval access).</div>'}${listOrEmpty(liveList('PENDING'), '✅', 'No pending requests. New requests will pop up here with a sound.')}`;
    case 'inside': return `${isAdmin() ? statsHTML() : ''}<h2>Inside now <span class="muted small">(tap Mark OUT when they leave)</span></h2>${listOrEmpty(liveList('APPROVED'), '🏭', 'Nobody is inside right now')}`;
    case 'today': return `<h2>Last 24 hours</h2>${listOrEmpty(liveList(), '📋', 'No entries in the last 24 hours')}`;
    case 'reports': return reportsHTML();
    case 'units': return unitsHTML();
    case 'people': return peopleHTML();
    case 'users': return usersHTML();
    case 'account': return accountHTML();
    default: return '';
  }
}

function loginHTML() {
  return `<div class="login"><form class="card" id="login-form">
    <img class="logo" src="/logo.png" alt="Well Worth">
    <h1>Well Worth Gatekeeper</h1>
    <p class="muted small" style="text-align:center;margin:4px 0 10px">Gate entry · approval · exit register</p>
    <label for="lu">Username</label><input id="lu" name="username" autocomplete="username" autocapitalize="none" required>
    <label for="lp">Password</label><div class="pw-wrap"><input id="lp" name="password" type="password" autocomplete="current-password" required><button type="button" class="pw-eye" data-action="toggle-pw" aria-label="Show password" title="Show password">👁</button></div>
    <button class="btn primary block big" style="margin-top:16px">Log in</button>
  </form></div>`;
}

// ---- guard: new entry form
const FIELDS = ['visitor_name', 'phone', 'persons_count', 'company', 'purpose', 'whom_to_meet', 'vehicle_no', 'id_proof', 'material_desc', 'material_qty', 'challan_no', 'unit_id'];
function captureForm() {
  const f = $('#entry-form');
  if (!f) return null;
  const det = f.querySelector('details.mat');
  if (det) S.draft.matOpen = det.open;
  const o = {};
  for (const k of FIELDS) if (f.elements[k]) o[k] = f.elements[k].value;
  return o;
}
function restoreForm(o) {
  const f = $('#entry-form');
  if (!f) return;
  for (const k of FIELDS) if (f.elements[k] && o[k] != null) f.elements[k].value = o[k];
  syncStaffRules();
}
const CAT = {
  VISITOR: { icon: '👤', label: 'Visitor' },
  STAFF: { icon: '🧑‍🔧', label: 'Staff' },
  VENDOR: { icon: '🚚', label: 'Vendor' },
  MATERIAL: { icon: '📦', label: 'Material' },
};
const catOf = (e) => e.category || (e.entry_type === 'MATERIAL' ? 'MATERIAL' : 'VISITOR');
const catLabel = (e) => `${CAT[catOf(e)].icon} ${CAT[catOf(e)].label}`;

async function loadPeople() {
  try { S.people = await api('/api/people' + (isAdmin() ? '?all=1' : '')); } catch { /* ignore */ }
}
// saved staff / vendors matching the search box, most used first
function peopleMatches(cat, q) {
  q = (q || '').trim().toLowerCase();
  return S.people
    .filter((p) => p.category === cat && p.active && (!q || `${p.name} ${p.phone || ''} ${p.company || ''} ${p.vehicle_no || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => (b.last_seen_at || '').localeCompare(a.last_seen_at || '') || a.name.localeCompare(b.name))
    .slice(0, 60);
}
const personPhotoUrl = (p) => `/api/people/${p.id}/photo?t=${encodeURIComponent(S.token)}&v=${encodeURIComponent(p.photo_at || '')}`;
// button that takes a new photo and replaces the saved photo of a staff member / vendor
const changePhotoBtn = (p, label) => `<label class="btn sm" style="margin:0;display:inline-block">📷 ${label}
  <input type="file" accept="image/*" capture="environment" class="hidden person-photo-input" data-id="${p.id}"></label>`;
function personListHTML() {
  const cat = S.draft.category;
  const list = peopleMatches(cat, S.draft.search);
  if (!list.length) {
    return `<div class="muted small" style="padding:8px 2px">${S.draft.search ? 'No match – fill the form below; the name will be saved automatically.' : `No ${CAT[cat].label.toLowerCase()} saved yet – fill the form below; the name will be saved for next time.`}</div>`;
  }
  return list.map((p) => `<button type="button" class="person ${S.draft.person_id === p.id ? 'on' : ''}" data-action="pick-person" data-id="${p.id}">
    ${p.has_photo ? `<img src="${personPhotoUrl(p)}" alt="">` : `<span class="pi">${CAT[cat].icon}</span>`}
    <span class="pt"><b>${esc(p.name)}</b><small>${esc([p.company, p.phone].filter(Boolean).join(' · '))}</small></span></button>`).join('');
}
const FORM_CATS = ['STAFF', 'VENDOR']; // categories the guard can choose

// ---- voice typing (for guards who find typing hard)
const VOICE_LANGS = [['hi-IN', 'हिंदी'], ['en-IN', 'English'], ['mr-IN', 'मराठी'], ['gu-IN', 'ગુજરાતી']];
function voiceLang() { try { return localStorage.getItem('gk_voice_lang') || 'hi-IN'; } catch { return 'hi-IN'; } }
function voiceField(name, label, placeholder, required) {
  return `<div class="voice-head"><label>${label}</label>
      <select class="voice-lang" data-action="voice-lang" aria-label="Voice language">${VOICE_LANGS.map(([v, t]) => `<option value="${v}" ${voiceLang() === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <div class="voice-box">
      <textarea name="${name}" rows="2" placeholder="${placeholder}"${required ? ' required' : ''}></textarea>
      <button type="button" class="mic" data-action="voice" data-field="${name}" aria-label="Speak">🎤<span>Speak</span></button>
    </div>`;
}
let voiceRec = null;
function setListening(field, on) {
  document.querySelectorAll('.mic').forEach((b) => b.classList.toggle('listening', on && b.dataset.field === field));
  document.querySelectorAll('.mic span').forEach((s) => { s.textContent = s.parentElement.classList.contains('listening') ? 'Listening…' : 'Speak'; });
}
// called with recognised text (from the browser or from the Android app)
window.gkVoiceResult = (field, text, error) => {
  setListening(field, false);
  if (error) { toast(error, 'err'); return; }
  const el = $(`#entry-form [name="${field}"]`);
  if (!el || !text) return;
  el.value = (el.value.trim() ? el.value.trim() + ' ' : '') + text.trim();
  el.dispatchEvent(new Event('input', { bubbles: true }));
  toast('✔ ' + text.trim(), 'ok');
};
function startVoice(field) {
  const lang = voiceLang();
  if (voiceRec) { try { voiceRec.stop(); } catch { /* ignore */ } voiceRec = null; setListening(field, false); return; }
  if (Native && typeof Native.startVoice === 'function') { setListening(field, true); Native.startVoice(field, lang); return; }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    toast(Native ? 'Please update the Gatekeeper app for voice typing (or use the 🎤 on your keyboard)' : 'Voice typing not supported here – use Chrome, or the 🎤 on your keyboard', 'err');
    return;
  }
  const r = new SR();
  r.lang = lang; r.interimResults = false; r.maxAlternatives = 1;
  r.onresult = (ev) => window.gkVoiceResult(field, ev.results[0][0].transcript);
  r.onerror = (ev) => window.gkVoiceResult(field, null, ev.error === 'not-allowed' ? 'Microphone permission is blocked – allow it in browser settings' : ev.error === 'no-speech' ? 'Did not hear anything – tap 🎤 and speak again' : 'Voice typing failed – try again');
  r.onend = () => { voiceRec = null; setListening(field, false); };
  voiceRec = r;
  setListening(field, true);
  try { r.start(); } catch { voiceRec = null; setListening(field, false); }
}
const STAFF_DEPTS = ['Fit', 'Fab', 'Driver', 'Contract'];
// Driver → vehicle number becomes mandatory
function syncStaffRules() {
  const f = $('#entry-form');
  if (!f || S.draft.category !== 'STAFF') return;
  const driver = f.elements.company?.value === 'Driver';
  const v = f.elements.vehicle_no;
  if (v) v.required = driver;
  const l = $('#veh-label');
  if (l) l.textContent = driver ? 'Vehicle no. *' : 'Vehicle no.';
}
function newEntryHTML() {
  if (!FORM_CATS.includes(S.draft.category)) S.draft.category = 'STAFF';
  const cat = S.draft.category;
  const isStaff = cat === 'STAFF';
  const picked = S.draft.person_id ? S.people.find((p) => p.id === S.draft.person_id) : null;
  return `<form id="entry-form" class="card" autocomplete="off">
    <div class="seg">
      ${FORM_CATS.map((k) => `<button type="button" class="${cat === k ? 'on' : ''}" data-action="etype" data-type="${k}">${CAT[k].icon} ${CAT[k].label}</button>`).join('')}
    </div>
    ${S.user.role !== 'guard' ? `<label>Unit</label><select name="unit_id">${S.units.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}</select>` : ''}
    <label>Select ${isStaff ? 'staff' : 'vendor'} <span class="muted">(tap a name – details fill in automatically)</span></label>
    <input id="person-search" type="search" placeholder="🔍 Search name, mobile, ${isStaff ? 'department' : 'company'}…" value="${esc(S.draft.search)}">
    <div id="person-list" class="person-list">${personListHTML()}</div>
    ${picked ? `<div class="banner picked" style="margin:10px 0 0">
      ${picked.has_photo ? `<img src="${personPhotoUrl(picked)}" alt="" class="picked-ph">` : '<span class="picked-ph pi">👤</span>'}
      <span class="grow">✔ Selected: <b>${esc(picked.name)}</b>${picked.has_photo && !isStaff ? '<br><span class="small">saved photo will be used</span>' : ''}<br>
        <span class="small muted">Wrong saved photo? Tap 📷 to correct it.</span></span>
      ${changePhotoBtn(picked, picked.has_photo ? 'Change saved photo' : 'Add saved photo')}
      <button type="button" class="btn sm" data-action="clear-person">Change person</button></div>` : ''}
    <div class="two">
      <div><label>${isStaff ? 'Staff name *' : 'Vendor / person name *'}</label><input name="visitor_name" required></div>
      <div><label>Mobile no.${isStaff ? ' *' : ''}</label><input name="phone" type="tel" inputmode="numeric" maxlength="13"${isStaff ? ' required pattern="[+0-9 ]{10,13}" placeholder="10-digit mobile"' : ''}></div>
    </div>
    ${isStaff ? `
    <label>Department *</label>
    <div class="chips">${STAFF_DEPTS.map((d) => `<label class="chip"><input type="radio" name="company" value="${d}" required><span>${d}</span></label>`).join('')}</div>
    <label id="veh-label">Vehicle no.</label><input name="vehicle_no" style="text-transform:uppercase" placeholder="Required for Driver">
    ${voiceField('purpose', 'Purpose of visit *', 'e.g. Duty, overtime, return from site, bank work…', true)}` : `
    <div class="two">
      <div><label>Vendor firm / company</label><input name="company" list="vendor-companies"></div>
      <div><label>Whom to meet / department</label><input name="whom_to_meet"></div>
    </div>
    ${voiceField('purpose', 'Purpose of visit *', 'e.g. Machine service, repair, delivery, payment collection…', true)}
    <div class="two">
      <div><label>No. of persons</label><input name="persons_count" type="number" min="1" value="1"></div>
      <div><label>Vehicle no.</label><input name="vehicle_no" style="text-transform:uppercase"></div>
    </div>
    <details class="mat" ${S.draft.matOpen ? 'open' : ''}>
      <summary>📦 Material with vendor (optional)</summary>
      ${voiceField('material_desc', 'Material description', 'e.g. Steel pipes 2 inch, compressor spares…', false)}
      <div class="two">
        <div><label>Quantity</label><input name="material_qty" placeholder="e.g. 20 nos / 2 boxes"></div>
        <div><label>Challan / invoice no.</label><input name="challan_no"></div>
      </div>
    </details>
    <label>ID proof (type / no.)</label><input name="id_proof" placeholder="Aadhaar / DL …">`}
    <datalist id="vendor-companies">${[...new Set(S.people.filter((p) => p.category === 'VENDOR' && p.active && p.company).map((p) => p.company))].map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
    <label>Photo${isStaff ? ' *' : ''}</label>
    <div class="photo-box">
      ${S.draft.photo ? `<img src="${S.draft.photo}" alt="photo"><button type="button" class="btn sm" data-action="clear-photo">Remove</button>` : ''}
      <label class="btn" style="margin:0;display:inline-block">📷 ${S.draft.photo ? 'Retake' : 'Take photo'}
        <input type="file" accept="image/*" capture="environment" id="photo-input" class="hidden"></label>
    </div>
    <button class="btn primary block big" style="margin-top:18px" id="send-btn">Send for approval ➜</button>
  </form>`;
}
async function resizeImage(file, max = 900) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.72);
  } finally { URL.revokeObjectURL(url); }
}
async function submitEntry(form) {
  const cat = S.draft.category;
  const body = { entry_type: cat === 'MATERIAL' ? 'MATERIAL' : 'PERSON', category: cat, person_id: S.draft.person_id, photo: S.draft.photo };
  for (const k of FIELDS) if (form.elements[k]) body[k] = form.elements[k].value;
  if (body.vehicle_no) body.vehicle_no = body.vehicle_no.toUpperCase();
  if (cat === 'STAFF') {
    const digits = String(body.phone || '').replace(/\D/g, '');
    if (digits.length < 10) { toast('Enter a valid 10-digit mobile number', 'err'); return; }
    if (!STAFF_DEPTS.includes(body.company)) { toast('Select the department', 'err'); return; }
    if (body.company === 'Driver' && !String(body.vehicle_no || '').trim()) { toast('Vehicle number is required for Driver', 'err'); return; }
    if (!S.draft.photo) { toast('📷 Photo is required – tap Take photo', 'err'); return; }
  }
  if (!String(body.purpose || '').trim()) { toast('Enter the purpose of visit – tap 🎤 Speak to say it', 'err'); return; }
  const btn = $('#send-btn'); btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const e = await api('/api/entries', { body });
    S.entries[e.id] = e;
    S.draft = { category: cat, photo: null, person_id: null, search: '' };
    form.reset();
    if (cat === 'STAFF' || cat === 'VENDOR') loadPeople();
    await refreshStats();
    if (e.status === 'APPROVED') {
      // ⚡ auto approve is ON
      S.tab = 'inside';
      render();
      beep(SOUND.approved); vibrate([200, 100, 200]);
      showResult(e);
    } else {
      toast(`Sent to admin ✔ – ${e.visitor_name}. You will be notified.`, 'ok');
      S.tab = 'waiting';
      render();
    }
  } catch (err) { toast(err.message, 'err'); btn.disabled = false; btn.textContent = 'Send for approval ➜'; }
}

// ---- reports
function reportsHTML() {
  const f = S.report.filters || defaultFilters();
  const rows = S.report.rows;
  const done = rows.filter((r) => r.in_time);
  const exited = rows.filter((r) => r.out_time);
  const avg = exited.length ? exited.reduce((a, r) => a + insideMs(r), 0) / exited.length : null;
  return `<h2>Entry / exit register</h2>
  <form id="report-form" class="card filters">
    ${isSuper() ? `<div><label>Unit</label><select name="unit_id"><option value="">All units</option>${S.units.map((u) => `<option value="${u.id}" ${String(f.unit_id) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></div>` : ''}
    <div><label>From</label><input type="date" name="from" value="${f.from}"></div>
    <div><label>To</label><input type="date" name="to" value="${f.to}"></div>
    <div><label>Category</label><select name="category"><option value="">All</option>${Object.entries(CAT).filter(([k]) => FORM_CATS.includes(k) || f.category === k || S.report.rows.some((r) => catOf(r) === k)).map(([k, c]) => `<option value="${k}" ${f.category === k ? 'selected' : ''}>${c.icon} ${c.label}</option>`).join('')}</select></div>
    <div><label>Status</label><select name="status"><option value="">All</option>${['PENDING', 'APPROVED', 'REJECTED', 'EXITED'].map((s) => `<option value="${s}" ${f.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}</select></div>
    <div><label>Search</label><input name="q" value="${esc(f.q)}" placeholder="name, phone, vehicle…"></div>
    <div class="row" style="flex-wrap:nowrap;grid-column:span 2"><button class="btn primary grow">Show</button><button type="button" class="btn" data-action="csv">⬇ Excel/CSV</button></div>
  </form>
  <p class="muted small">${rows.length} entries · ${done.length} went inside · ${exited.length} exited · average time inside: <b>${fmtDur(avg)}</b></p>
  ${rows.length ? `<div class="table-wrap"><table><thead><tr>
    <th>#</th>${isSuper() ? '<th>Unit</th>' : ''}<th>Category</th><th>Name</th><th>Mobile</th><th>Company</th><th>Purpose / Material</th><th>Vehicle</th>
    <th>Requested</th><th>Status</th><th>Decided by</th><th>IN</th><th>OUT</th><th>Time inside</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="click" data-action="open" data-id="${r.id}"><td>${r.id}</td>${isSuper() ? `<td>${esc(r.unit_name)}</td>` : ''}
      <td>${catLabel(r)}</td><td>${esc(r.visitor_name)}</td><td>${esc(r.phone)}</td><td>${esc(r.company)}</td>
      <td>${esc(r.entry_type === 'PERSON' ? r.purpose : `${r.material_desc || ''}${r.material_qty ? ' × ' + r.material_qty : ''}`)}</td><td>${esc(r.vehicle_no)}</td>
      <td>${fmtFull(r.requested_at)}</td><td><span class="pill ${r.status}">${statusLabel(r.status)}</span></td><td>${esc(r.decided_by_name)}${r.auto_approved ? ' ⚡' : ''}</td>
      <td>${fmtFull(r.in_time)}</td><td>${fmtFull(r.out_time)}</td><td>${r.in_time ? fmtDur(insideMs(r)) : ''}</td></tr>`).join('')}
  </tbody></table></div>` : '<div class="empty"><div class="i">🔍</div>No entries for these filters</div>'}`;
}
function defaultFilters() {
  const d = new Date();
  return { unit_id: '', from: ymd(new Date(d.getFullYear(), d.getMonth(), 1)), to: ymd(d), category: '', status: '', q: '' };
}
async function runReport(form) {
  const f = form ? Object.fromEntries(new FormData(form)) : (S.report.filters || defaultFilters());
  f.unit_id ??= ''; f.q ??= '';
  S.report.filters = f;
  const p = new URLSearchParams({ limit: '5000' });
  if (f.unit_id) p.set('unit_id', f.unit_id);
  if (f.from) p.set('from', new Date(`${f.from}T00:00:00`).toISOString());
  if (f.to) { const t = new Date(`${f.to}T00:00:00`); t.setDate(t.getDate() + 1); p.set('to', t.toISOString()); }
  if (f.category) p.set('category', f.category);
  if (f.status) p.set('status', f.status);
  if (f.q) p.set('q', f.q);
  try { S.report.rows = await api(`/api/entries?${p}`); } catch (e) { toast(e.message, 'err'); }
  if (S.tab === 'reports') render();
}
function downloadCSV() {
  const rows = S.report.rows;
  const head = ['ID', 'Unit', 'Category', 'Name', 'Mobile', 'Company', 'Persons', 'Purpose', 'Whom to meet', 'Material', 'Qty', 'Challan', 'Vehicle', 'ID proof',
    'Requested at', 'Requested by', 'Status', 'Decided at', 'Decided by', 'Auto-approved', 'Admin remark', 'IN time', 'OUT time', 'Out by', 'Out remark', 'Minutes inside', 'Time inside'];
  const t = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const lines = rows.map((r) => [r.id, r.unit_name, CAT[catOf(r)].label, r.visitor_name, r.phone, r.company, r.persons_count, r.purpose, r.whom_to_meet,
    r.material_desc, r.material_qty, r.challan_no, r.vehicle_no, r.id_proof, t(r.requested_at), r.requested_by_name, statusLabel(r.status), t(r.decided_at),
    r.decided_by_name, r.auto_approved ? 'Yes' : '', r.admin_remark, t(r.in_time), t(r.out_time), r.out_by_name, r.out_remark,
    r.in_time ? Math.round(insideMs(r) / 60000) : '', r.in_time ? fmtDur(insideMs(r)) : '']);
  const csv = [head, ...lines].map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  const f = S.report.filters || {};
  a.download = `gate-register_${f.from || ''}_to_${f.to || ''}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- units & users (main admin)
function unitsHTML() {
  return `<h2>Units / plants</h2>
  <form id="unit-form" class="card" style="margin-bottom:14px">
    <div class="two"><div><label>Unit name *</label><input name="name" required placeholder="e.g. Unit 2 – Bhiwandi"></div>
    <div><label>Short code</label><input name="code" placeholder="U2"></div></div>
    <label>Address</label><input name="address">
    <button class="btn primary" style="margin-top:12px">+ Add unit</button>
  </form>
  <div class="grid">${S.units.map((u) => `<div class="card">
    <div class="row"><b class="grow">${esc(u.name)}</b>${u.code ? `<span class="pill type">${esc(u.code)}</span>` : ''}${u.active ? '' : '<span class="pill REJECTED">INACTIVE</span>'}</div>
    <div class="muted small">${esc(u.address || '')}</div>
    <div class="muted small">${S.users.filter((x) => x.unit_id === u.id && x.role === 'guard').length} guard login(s)</div>
    <div class="row" style="margin-top:8px;gap:6px"><span class="small" style="font-weight:600">🔔 Alert sound</span>
      <select data-action="unit-sound" data-id="${u.id}" style="width:auto;padding:5px 8px">${UNIT_SOUNDS.map((n, i) => `<option value="${i + 1}" ${Number(u.sound) === i + 1 ? 'selected' : ''}>${i + 1}. ${n}</option>`).join('')}</select>
      <button class="btn sm" data-action="test-sound" data-sound="${u.sound}">▶ Test</button></div>
    <div class="actions row" style="margin-top:8px"><button class="btn sm" data-action="edit-unit" data-id="${u.id}">Rename</button>
    <button class="btn sm" data-action="toggle-unit" data-id="${u.id}">${u.active ? 'Deactivate' : 'Activate'}</button></div>
  </div>`).join('')}</div>`;
}
async function loadUsers() {
  try { S.users = await api('/api/users'); if (['users', 'units'].includes(S.tab)) render(); } catch (e) { toast(e.message, 'err'); }
}
function usersHTML() {
  const unitOpts = (sel) => S.units.map((u) => `<option value="${u.id}" ${String(sel) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('');
  return `<h2>Logins (guards &amp; admins)</h2>
  <form id="user-form" class="card" style="margin-bottom:14px" autocomplete="off">
    <div class="two">
      <div><label>Role</label><select name="role"><option value="guard">Gate guard (one unit)</option><option value="admin">Admin (unit admin if a unit is chosen)</option></select></div>
      <div><label>Unit</label><select name="unit_id"><option value="">— All units (admin only) —</option>${unitOpts('')}</select></div>
    </div>
    <div class="two">
      <div><label>Full name *</label><input name="name" required></div>
      <div><label>Mobile</label><input name="phone" type="tel"></div>
    </div>
    <div class="two">
      <div><label>Username *</label><input name="username" required autocapitalize="none"></div>
      <div><label>Password * (min 6)</label><input name="password" required minlength="6"></div>
    </div>
    <label class="row" style="gap:8px;font-weight:600;margin-top:12px"><input type="checkbox" name="can_approve" value="1" style="width:auto"> Unit admin can approve / reject (optional)</label>
    <button class="btn primary" style="margin-top:12px">+ Create login</button>
  </form>
  <div class="table-wrap"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Unit</th><th>Can approve</th><th>Mobile</th><th>Status</th><th></th></tr></thead><tbody>
  ${S.users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.username)}</td><td>${u.role === 'admin' ? 'Admin' : 'Guard'}</td>
    <td><select data-action="user-unit" data-id="${u.id}" style="padding:4px 6px;min-width:120px">${u.role === 'admin' ? '<option value="">All units</option>' : ''}${unitOpts(u.unit_id)}</select></td>
    <td>${u.role !== 'admin' ? '—' : u.unit_id == null ? '<b>Always</b> (main admin)'
      : `<button class="btn sm ${u.can_approve ? 'green' : ''}" data-action="toggle-approve" data-id="${u.id}">${u.can_approve ? '✔ ON' : 'OFF'}</button>`}</td>
    <td>${esc(u.phone)}</td><td>${u.active ? '<span class="pill APPROVED">ACTIVE</span>' : '<span class="pill REJECTED">DISABLED</span>'}</td>
    <td class="row" style="flex-wrap:nowrap"><button class="btn sm" data-action="reset-pw" data-id="${u.id}">Reset password</button>
    <button class="btn sm" data-action="toggle-user" data-id="${u.id}">${u.active ? 'Disable' : 'Enable'}</button></td></tr>`).join('')}
  </tbody></table></div>
  <p class="muted small"><b>Main admin</b> (unit = All units): gets IN / OUT alerts for every unit and always approves.<br>
  <b>Unit admin</b> (admin with a unit): gets IN / OUT alerts for that unit only. Turn <b>Can approve</b> ON when they should approve / reject (e.g. when you are away).</p>`;
}

function nativeAlertsHTML() {
  const st = nativeStatus() || {};
  const brand = String(st.brand || '').toLowerCase();
  const oemTip = /xiaomi|redmi|poco/.test(brand)
    ? 'Xiaomi/Redmi: App info → Other permissions → allow <b>Show on lock screen</b> and <b>Display pop-up windows while running in background</b>; also turn <b>Autostart</b> ON.'
    : /oppo|realme|oneplus|vivo|iqoo/.test(brand)
      ? 'Oppo/Realme/Vivo: App info → Battery → <b>Allow background activity</b> and <b>Allow auto launch</b>; Permissions → <b>Display over other apps</b>.'
      : /samsung/.test(brand) ? 'Samsung: Settings → Battery → Background usage limits → make sure Gatekeeper is <b>not</b> in Sleeping apps.' : '';
  return `<div class="card" style="margin-bottom:14px">
    <b>📱 Full-screen alerts on this phone</b>
    <div style="margin-top:8px">${NATIVE_STEPS.map(([k, label, setting]) => `<div class="row" style="padding:6px 0;border-bottom:1px solid var(--line)">
      <span class="grow">${st[k] ? '✅' : '❌'} ${label}</span>
      ${st[k] ? '' : setting ? `<button class="btn primary sm" data-action="native-fix" data-name="${setting}">Fix</button>` : '<button class="btn primary sm" data-action="native-retry">Retry</button>'}
    </div>`).join('')}</div>
    ${st.error ? `<p class="small" style="color:var(--red)">⚠️ ${esc(st.error)}</p>` : ''}
    ${oemTip ? `<p class="muted small">${oemTip} <button class="btn sm" data-action="native-fix" data-name="appinfo">Open app info</button></p>` : ''}
    <div class="row" style="margin-top:10px">
      <button class="btn" data-action="test-push">📨 Send test alert</button>
      <button class="btn" data-action="render">🔄 Re-check</button>
    </div>
    <p class="muted small" style="margin-bottom:0">Tap <b>Send test alert</b>, then lock the phone straight away – the full-screen alert should appear within a few seconds. App version ${esc(Native.version())}${S.latestApp ? (updateAvailable() ? ` – <b style="color:var(--brand)">version ${esc(S.latestApp.version)} available, see the update notice above</b>` : ' – ✅ latest version') : ''}</p>
  </div>`;
}
// ---- staff & vendors list (admin)
function peopleHTML() {
  const f = S.peopleFilter || (S.peopleFilter = { category: 'STAFF', q: '' });
  const q = f.q.trim().toLowerCase();
  const rows = S.people.filter((p) => p.category === f.category && (!q || `${p.name} ${p.phone || ''} ${p.company || ''} ${p.vehicle_no || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => b.active - a.active || a.name.localeCompare(b.name));
  const isStaff = f.category === 'STAFF';
  return `<h2>Staff &amp; Vendors</h2>
  <p class="muted small" style="margin-top:-6px">Names saved here appear as a tap-to-select list in the guard's entry form. Guards' new names are added automatically.</p>
  <div class="seg" style="max-width:420px">
    <button type="button" class="${isStaff ? 'on' : ''}" data-action="people-cat" data-cat="STAFF">🧑‍🔧 Staff (${S.people.filter((p) => p.category === 'STAFF' && p.active).length})</button>
    <button type="button" class="${!isStaff ? 'on' : ''}" data-action="people-cat" data-cat="VENDOR">🚚 Vendors (${S.people.filter((p) => p.category === 'VENDOR' && p.active).length})</button>
  </div>
  <form id="person-form" class="card" style="margin:10px 0 14px" autocomplete="off">
    <b>+ Add ${isStaff ? 'staff member' : 'vendor'}</b>
    <input type="hidden" name="category" value="${f.category}">
    <div class="two">
      <div><label>Name *</label><input name="name" required></div>
      <div><label>Mobile</label><input name="phone" type="tel"></div>
    </div>
    <div class="two">
      <div><label>${isStaff ? 'Department' : 'Vendor firm / company'}</label>${isStaff
        ? `<select name="company"><option value="">— select —</option>${STAFF_DEPTS.map((d) => `<option>${d}</option>`).join('')}</select>`
        : '<input name="company">'}</div>
      <div><label>Vehicle no.</label><input name="vehicle_no" style="text-transform:uppercase"></div>
    </div>
    ${isSuper() ? `<label>Unit</label><select name="unit_id"><option value="">All units</option>${S.units.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}</select>` : ''}
    <button class="btn primary" style="margin-top:12px">Save</button>
  </form>
  <input id="people-search" type="search" placeholder="🔍 Search" value="${esc(f.q)}" style="margin-bottom:10px">
  ${rows.length ? `<div class="table-wrap"><table><thead><tr><th>Photo</th><th>Name</th><th>Mobile</th><th>${isStaff ? 'Department' : 'Company'}</th><th>Vehicle</th>${isSuper() ? '<th>Unit</th>' : ''}<th>Visits</th><th>Last seen</th><th></th></tr></thead><tbody>
    ${rows.map((p) => `<tr style="${p.active ? '' : 'opacity:.5'}">
      <td><div class="row" style="flex-wrap:nowrap;gap:6px">${p.has_photo ? `<img src="${personPhotoUrl(p)}" alt="" class="tbl-ph">` : '<span class="tbl-ph pi">👤</span>'}${changePhotoBtn(p, 'Change')}</div></td>
      <td><b>${esc(p.name)}</b></td><td>${esc(p.phone)}</td><td>${esc(p.company)}</td><td>${esc(p.vehicle_no)}</td>
      ${isSuper() ? `<td>${esc(p.unit_name || 'All units')}</td>` : ''}<td>${p.visits}</td><td>${p.last_seen_at ? fmtFull(p.last_seen_at) : '—'}</td>
      <td class="row" style="flex-wrap:nowrap"><button class="btn sm" data-action="edit-person" data-id="${p.id}">Edit</button>
      <button class="btn sm" data-action="toggle-person" data-id="${p.id}">${p.active ? 'Remove' : 'Restore'}</button></td></tr>`).join('')}
  </tbody></table></div>` : `<div class="empty"><div class="i">${isStaff ? '🧑‍🔧' : '🚚'}</div>No ${isStaff ? 'staff' : 'vendors'} saved yet</div>`}`;
}

function accountHTML() {
  if (Native) {
    return `<h2>My account</h2>
    <div class="card" style="margin-bottom:14px">
      <dl class="kv"><dt>Name</dt><dd>${esc(S.user.name)}</dd><dt>Username</dt><dd>${esc(S.user.username)}</dd>
      <dt>Role</dt><dd>${isAdmin() ? 'Admin' : 'Gate guard'}</dd><dt>Unit</dt><dd>${esc(S.user.unit_name || 'All units')}</dd></dl>
    </div>
    ${alertModeHTML()}
    ${nativeAlertsHTML()}
    ${pwFormHTML()}`;
  }
  return `<h2>My account</h2>
  <div class="card" style="margin-bottom:14px">
    <dl class="kv"><dt>Name</dt><dd>${esc(S.user.name)}</dd><dt>Username</dt><dd>${esc(S.user.username)}</dd>
    <dt>Role</dt><dd>${isAdmin() ? 'Admin' : 'Gate guard'}</dd><dt>Unit</dt><dd>${esc(S.user.unit_name || 'All units')}</dd>
    <dt>Notifications</dt><dd>${S.pushOn ? '✅ On for this phone' : '❌ Off on this phone'}${S.pushDevices != null ? ` · ${S.pushDevices} device(s) registered` : ''}</dd></dl>
    <div class="row">
      <button class="btn primary" data-action="enable-push">${S.pushOn ? '🔄 Re-enable' : '🔔 Enable notifications'}</button>
      <button class="btn" data-action="test-push">📨 Send test notification</button>
    </div>
    <p class="muted small" style="margin-bottom:0">Not popping up on screen? See the phone settings steps from your admin (Android: Notifications → "Pop on screen"; battery → Unrestricted).</p>
  </div>
  <div class="card" style="margin-bottom:14px">
    <b>📱 Android phone?</b> Install the Well Worth Gatekeeper app for <b>full-screen alerts</b> that pop up in front of everything, even on the lock screen.
    <div style="margin-top:10px"><a class="btn primary" href="/app" style="text-decoration:none;display:inline-block">⬇ Download Android app</a></div>
  </div>
  ${alertModeHTML()}
  ${pwFormHTML()}`;
}
function pwFormHTML() {
  return `<form id="pw-form" class="card">
    <b>Change password</b>
    <label>Current password</label><div class="pw-wrap"><input type="password" name="current" required autocomplete="current-password"><button type="button" class="pw-eye" data-action="toggle-pw" aria-label="Show password" title="Show password">👁</button></div>
    <label>New password (min 6)</label><div class="pw-wrap"><input type="password" name="next" required minlength="6" autocomplete="new-password"><button type="button" class="pw-eye" data-action="toggle-pw" aria-label="Show password" title="Show password">👁</button></div>
    <button class="btn primary" style="margin-top:12px">Change password</button>
  </form>`;
}

// ------------------------------------------------------------ events
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const id = el.dataset.id ? Number(el.dataset.id) : null;
  if (a === 'overlay') { if (ev.target === el && currentModal?.type !== 'decision') closeModal(); return; }
  if (['quick-decide', 'exit'].includes(a) || (a === 'open' && ev.target.closest('button'))) ev.stopPropagation();
  switch (a) {
    case 'tab': S.tab = el.dataset.tab; if (S.tab === 'units') loadUsers(); if (['people', 'new'].includes(S.tab)) loadPeople().then(() => S.tab === 'people' && render()); render(); window.scrollTo(0, 0); break;
    case 'logout': if (confirm('Log out?')) logout(); break;
    case 'open': if (!ev.target.closest('button')) openEntry(id); break;
    case 'close': closeModal(); if (isAdmin()) showNextDecision(); break;
    case 'later': snoozed.add(currentModal?.id); S.decisionQueue = S.decisionQueue.filter((x) => x !== currentModal?.id); closeModal(); showNextDecision(); break;
    case 'decide': decide(id, el.dataset.decision, el); break;
    case 'quick-decide': {
      const e = S.entries[id];
      if (el.dataset.decision === 'REJECTED') { closeModal(); openDecision(e); setTimeout(() => $('#remark')?.focus(), 50); }
      else decide(id, 'APPROVED', el);
      break;
    }
    case 'exit': markExit(id, el); break;
    case 'etype': {
      const keep = captureForm();
      const changed = S.draft.category !== el.dataset.type;
      S.draft.category = el.dataset.type;
      if (changed) { S.draft.person_id = null; S.draft.search = ''; S.draft.matOpen = false; $('#entry-form')?.remove(); } // fresh form for the other category
      render();
      if (keep && !changed) restoreForm(keep);
      if (changed && (S.draft.category === 'STAFF' || S.draft.category === 'VENDOR')) loadPeople().then(() => { const k = captureForm(); render(); if (k) restoreForm(k); });
      break;
    }
    case 'pick-person': {
      const p = S.people.find((x) => x.id === id);
      if (!p) break;
      const keep = captureForm() || {};
      S.draft.person_id = p.id;
      render();
      restoreForm({ ...keep, visitor_name: p.name, phone: p.phone || '', company: p.company || '', vehicle_no: p.vehicle_no || '', id_proof: p.id_proof || '' });
      $('#entry-form [name=purpose]')?.focus();
      break;
    }
    case 'clear-person': { const keep = captureForm(); S.draft.person_id = null; render(); if (keep) restoreForm({ ...keep, visitor_name: '', phone: '', company: '', vehicle_no: '', id_proof: '' }); break; }
    case 'clear-photo': S.draft.photo = null; render(); break;
    case 'enable-push': enablePush(); break;
    case 'test-push': testPush(el); break;
    case 'voice': startVoice(el.dataset.field); break;
    case 'auto-start': {
      const minutes = Number(document.querySelector('[name=auto-minutes]:checked')?.value || 60);
      const unitSel = $('#auto-unit');
      const unitId = unitSel ? unitSel.value : String(S.user.unit_id);
      S.autoForm = { minutes, unit_id: unitId };
      const scope = unitId ? (S.units.find((u) => String(u.id) === String(unitId))?.name || 'this unit') : 'ALL units';
      const label = AUTO_TIMES.find(([m]) => m === minutes)?.[1] || `${minutes} min`;
      const waitingNow = liveList('PENDING').filter((x) => !unitId || String(x.unit_id) === String(unitId)).length;
      if (!confirm(`Auto approve every entry for ${scope} for ${label}?${waitingNow ? `\n\n${waitingNow} waiting request(s) will be approved now.` : ''}`)) break;
      try {
        const r = await api('/api/auto-approve', { body: { minutes, unit_id: unitId || null } });
        await loadAuto();
        toast(`⚡ Auto approve ON for ${scope} until ${fmtTime(r.until)}${r.approvedNow ? ` · ${r.approvedNow} waiting approved` : ''}`, 'ok');
        render();
      } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'auto-quick': {
      if (!isSuper()) break;
      const minutes = Number(el.dataset.min);
      const unitId = $('#aq-scope')?.value || '';
      const scope = unitId ? (S.units.find((u) => String(u.id) === String(unitId))?.name || 'this unit') : 'ALL units';
      const label = AUTO_TIMES.find(([m]) => m === minutes)?.[1] || `${minutes} min`;
      if (!confirm(`Approve this request and auto-approve every entry for ${scope} for ${label}?`)) break;
      el.disabled = true;
      try {
        const r = await api('/api/auto-approve', { body: { minutes, unit_id: unitId || null } });
        S.decisionQueue = S.decisionQueue.filter((x) => x !== id);
        closeModal();
        await loadAuto();
        toast(`✔ Approved · ⚡ Auto approve ON for ${scope} until ${fmtTime(r.until)}`, 'ok');
        render();
        showNextDecision();
      } catch (e) { toast(e.message, 'err'); el.disabled = false; }
      break;
    }
    case 'auto-stop': {
      if (!confirm('Stop auto approve? New entries will need approval again.')) break;
      try { await api(`/api/auto-approve/${id}/stop`, { body: {} }); await loadAuto(); toast('Auto approve stopped – approval needed again', 'ok'); render(); }
      catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'update-later':
      try { localStorage.setItem('gk_update_later', S.latestApp.version); localStorage.setItem('gk_update_later_until', String(Date.now() + 24 * 3600 * 1000)); } catch { /* ignore */ }
      render(); break;
    case 'test-sound': playUnitSound(el.dataset.sound, false, true); break;
    case 'people-cat': S.peopleFilter.category = el.dataset.cat; render(); break;
    case 'edit-person': {
      const p = S.people.find((x) => x.id === id);
      const name = prompt('Name', p.name); if (name == null) break;
      const phone = prompt('Mobile', p.phone || ''); if (phone == null) break;
      let company = prompt(p.category === 'STAFF' ? `Department (${STAFF_DEPTS.join(' / ')})` : 'Vendor firm / company', p.company || ''); if (company == null) break;
      if (p.category === 'STAFF') {
        const m = STAFF_DEPTS.find((d) => d.toLowerCase() === company.trim().toLowerCase());
        if (!m) { toast(`Department must be one of: ${STAFF_DEPTS.join(', ')}`, 'err'); break; }
        company = m;
      }
      const vehicle = prompt('Vehicle no.', p.vehicle_no || ''); if (vehicle == null) break;
      try { await api(`/api/people/${id}`, { method: 'PUT', body: { name, phone, company, vehicle_no: vehicle.toUpperCase() } }); await loadPeople(); render(); toast('Saved ✔', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'toggle-person': {
      const p = S.people.find((x) => x.id === id);
      if (p.active && !confirm(`Remove ${p.name} from the list? (Past entries are kept)`)) break;
      try { await api(`/api/people/${id}`, { method: 'PUT', body: { active: !p.active } }); await loadPeople(); render(); } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'native-fix': Native?.openSetting(el.dataset.name); break;
    case 'native-retry': Native?.retryRegister(); setTimeout(render, 2500); break;
    case 'render': render(); break;
    case 'toggle-pw': {
      const inp = el.parentElement.querySelector('input');
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      el.textContent = show ? '🙈' : '👁';
      el.title = el.ariaLabel = show ? 'Hide password' : 'Show password';
      inp.focus();
      break;
    }
    case 'dismiss-push': localStorage.setItem('gk_push_dismiss', '1'); render(); break;
    case 'csv': downloadCSV(); break;
    case 'edit-unit': {
      const u = S.units.find((x) => x.id === id);
      const name = prompt('Unit name', u.name); if (!name) return;
      const code = prompt('Short code', u.code || '') ?? u.code;
      const address = prompt('Address', u.address || '') ?? u.address;
      try { await api(`/api/units/${id}`, { method: 'PUT', body: { name, code, address } }); S.units = await api('/api/units'); render(); } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'toggle-unit': {
      const u = S.units.find((x) => x.id === id);
      try { await api(`/api/units/${id}`, { method: 'PUT', body: { ...u, active: !u.active } }); S.units = await api('/api/units'); render(); } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'reset-pw': {
      const u = S.users.find((x) => x.id === id);
      const pw = prompt(`New password for ${u.name} (min 6 characters)`); if (!pw) return;
      try { await api(`/api/users/${id}`, { method: 'PUT', body: { password: pw } }); toast('Password changed. They must log in again.', 'ok'); } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'toggle-approve': {
      const u = S.users.find((x) => x.id === id);
      try {
        await api(`/api/users/${id}`, { method: 'PUT', body: { can_approve: !u.can_approve } });
        toast(`${u.name}: approval ${u.can_approve ? 'OFF' : 'ON'}`, 'ok'); await loadUsers();
      } catch (e) { toast(e.message, 'err'); }
      break;
    }
    case 'toggle-user': {
      const u = S.users.find((x) => x.id === id);
      try { await api(`/api/users/${id}`, { method: 'PUT', body: { active: !u.active } }); await loadUsers(); } catch (e) { toast(e.message, 'err'); }
      break;
    }
    default: break;
  }
});
document.addEventListener('input', (ev) => {
  if (ev.target.id === 'people-search') {
    S.peopleFilter.q = ev.target.value;
    const pos = ev.target.selectionStart;
    render();
    const inp = $('#people-search'); inp.focus(); try { inp.setSelectionRange(pos, pos); } catch { /* ignore */ }
  }
  if (ev.target.id === 'person-search') {
    S.draft.search = ev.target.value;
    const box = $('#person-list');
    if (box) box.innerHTML = personListHTML();
  }
  if (ev.target.name === 'visitor_name' && ev.target.form?.id === 'entry-form' && S.draft.person_id) {
    const p = S.people.find((x) => x.id === S.draft.person_id);
    if (p && p.name.toLowerCase() !== ev.target.value.trim().toLowerCase()) S.draft.person_id = null;
  }
});
document.addEventListener('change', async (ev) => {
  if (ev.target.name === 'alert-mode') {
    setAlertMode(ev.target.value);
    const t = ALERT_MODES.find(([k]) => k === ev.target.value);
    toast(`${t[1]} ✔`, 'ok');
    render();
    if (nativeHasModes() && typeof Native.previewAlert === 'function') Native.previewAlert(); // short demo
    else if (!Native) { if (webSoundAllowed()) playUnitSound(1, true, true); }
    return;
  }
  if (ev.target.classList?.contains('person-photo-input') && ev.target.files[0]) {
    const id = Number(ev.target.dataset.id);
    const p = S.people.find((x) => x.id === id);
    try {
      const photo = await resizeImage(ev.target.files[0]);
      await api(`/api/people/${id}/photo`, { body: { photo } });
      await loadPeople();
      render();
      toast(`✔ Saved photo of ${p ? p.name : 'this person'} corrected`, 'ok');
    } catch (e) { toast(e.message || 'Could not save photo', 'err'); }
    return;
  }
  if (ev.target.dataset?.action === 'unit-sound') {
    const id = Number(ev.target.dataset.id), snd = Number(ev.target.value);
    try {
      await api(`/api/units/${id}`, { method: 'PUT', body: { sound: snd } });
      S.units = await api('/api/units'); render();
      playUnitSound(snd, false, true);
      toast(`Sound changed to ${UNIT_SOUNDS[snd - 1]} ✔`, 'ok');
    } catch (e) { toast(e.message, 'err'); }
    return;
  }
  if (ev.target.dataset?.action === 'voice-lang') {
    try { localStorage.setItem('gk_voice_lang', ev.target.value); } catch { /* ignore */ }
    document.querySelectorAll('.voice-lang').forEach((s) => { s.value = ev.target.value; });
    return;
  }
  if (ev.target.name === 'company' && ev.target.form?.id === 'entry-form') syncStaffRules();
  if (ev.target.id === 'photo-input' && ev.target.files[0]) {
    try { const keep = captureForm(); S.draft.photo = await resizeImage(ev.target.files[0]); render(); if (keep) restoreForm(keep); } catch { toast('Could not read photo', 'err'); }
  }
  if (ev.target.dataset.action === 'user-unit') {
    const id = Number(ev.target.dataset.id);
    try { await api(`/api/users/${id}`, { method: 'PUT', body: { unit_id: ev.target.value || null } }); toast('Unit updated', 'ok'); await loadUsers(); }
    catch (e) { toast(e.message, 'err'); await loadUsers(); }
  }
});
document.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  try {
    if (f.id === 'login-form') {
      const btn = f.querySelector('button'); btn.disabled = true;
      try { await login(f.username.value, f.password.value); } finally { btn.disabled = false; }
    } else if (f.id === 'entry-form') {
      await submitEntry(f);
    } else if (f.id === 'report-form') {
      await runReport(f);
    } else if (f.id === 'unit-form') {
      await api('/api/units', { body: Object.fromEntries(new FormData(f)) });
      S.units = await api('/api/units'); toast('Unit added ✔', 'ok'); render();
    } else if (f.id === 'user-form') {
      const body = Object.fromEntries(new FormData(f));
      await api('/api/users', { body }); toast(`Login created for ${body.name} ✔`, 'ok'); await loadUsers();
    } else if (f.id === 'person-form') {
      const body = Object.fromEntries(new FormData(f));
      if (body.vehicle_no) body.vehicle_no = body.vehicle_no.toUpperCase();
      await api('/api/people', { body }); toast(`${body.name} saved ✔`, 'ok'); await loadPeople(); render();
    } else if (f.id === 'pw-form') {
      await api('/api/me/password', { body: Object.fromEntries(new FormData(f)) }); f.reset(); toast('Password changed ✔', 'ok');
    }
  } catch (e) { toast(e.message, 'err'); }
});

// live "time inside" counters + auto approve countdown
setInterval(() => {
  let expired = false;
  document.querySelectorAll('.auto-left[data-until]').forEach((el) => {
    const r = { until: el.dataset.until };
    if (minsLeft(r) <= 0) expired = true; else el.textContent = leftText(r);
  });
  if (expired && S.user) loadAuto().then(render);
  document.querySelectorAll('.timer[data-since]').forEach((el) => {
    if (el.dataset.until) return;
    el.textContent = fmtDur(Date.now() - new Date(el.dataset.since));
  });
}, 30000);

// ------------------------------------------------------------ boot
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (ev.data?.type === 'open') {
      const id = Number(new URL(ev.data.url, location.origin).searchParams.get('entry'));
      if (id && S.user) refreshLive().then(() => { render(); openEntry(id); });
    }
  });
}
(async () => {
  if (S.token) {
    try {
      const r = await api('/api/me');
      S.user = r.user; S.vapidKey = r.vapidPublicKey;
      await start();
      return;
    } catch { /* fall through to login */ }
  }
  render();
})();

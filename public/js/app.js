// CareConnect — application shell: auth, router, realtime stream, alarms
import { html, $, api, post, S, can, changed, subscribe, initials, deptById, deptByCode, toast, toastErr, modal, formData,
  sounds, loopSound, stopLoop, speak, unlockAudio, notifyDesktop, icon, since } from './core.js';
import * as phone from './phone.js';
import { VIEWS, NAV, ACTIONS, FORMS, onMessage, onMessageAck, unreadCount, refreshChannels } from './views.js';
import { VIEWS2, NAV2 } from './views2.js';
import { ADMIN_VIEWS, ADMIN_NAV, adminExtras } from './admin.js';

// merge Phase 2–5 screens into the navigation
Object.assign(VIEWS, VIEWS2, ADMIN_VIEWS);
window.ccAdminExtras = adminExtras;
{
  const order = ['dashboard', 'operator', 'codes', 'nursecall', 'queues', 'callbacks', 'inbox', 'oncall', 'messages', 'voicemail', 'meetings', 'paging', 'directory', 'contacts', 'fax', 'reports', 'recordings', 'settings', 'admin', 'pbx', 'system'];
  const all = [...NAV, ...NAV2, ...ADMIN_NAV];
  NAV.length = 0;
  for (const k of order) { const n = all.find((x) => x[0] === k); if (n) NAV.push(n); }
}

// views that need a data reload when certain realtime topics fire
VIEWS.codes.refreshOn = ['codes'];
VIEWS.paging.refreshOn = ['pages'];
VIEWS.queues.refreshOn = ['queues'];
VIEWS.oncall.refreshOn = ['oncall'];
VIEWS.admin.refreshOn = ['directory'];
VIEWS.reports.refreshOn = ['cdr'];

const app = document.getElementById('app');
let es = null;
let current = null;

window.ccSpeak = (t) => { sounds.chime(); setTimeout(() => speak(t), 600); };

// ======================= LOGIN =======================
function renderLogin(msg = '') {
  stopStream();
  const sso = new URLSearchParams(location.hash.split('?')[1] || '').get('sso_error');
  app.innerHTML = html`<div class="login"><div class="login-card">
    <div class="brand"><div class="brand-mark">${icon('cross')}</div><div><b style="font-size:18px">CareConnect</b><div class="muted small">Hospital Unified Communications</div></div></div>
    <h1>Sign in</h1><p class="muted" style="margin:6px 0 0">Ramos General Hospital staff console</p>
    <form id="login-form">
      <label class="f">Username<input type="text" name="username" autocomplete="username" required autofocus></label>
      <label class="f">Password<input type="password" name="password" autocomplete="current-password" required></label>
      <div class="err" id="login-err">${msg || sso || ''}</div>
      <button class="btn primary lg" type="submit">Sign in</button>
    </form>
    <form id="otp-form" class="hidden" style="margin-top:18px;display:grid;gap:12px">
      <label class="f">6-digit code from your authenticator app<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}"></label>
      <div class="err" id="otp-err"></div>
      <button class="btn primary lg" type="submit">Verify</button>
    </form>
    <div id="sso-box"></div>
    <p class="muted small" style="margin-top:16px">Authorized personnel only. All activity is logged in accordance with RA 10173 (Data Privacy Act of 2012).</p>
  </div></div>`.__raw;
  api('/api/auth/policy').then((p) => { if (p.oidc) $('#sso-box').innerHTML = html`<div style="margin-top:12px"><a class="btn lg" style="width:100%" href="/api/auth/oidc/start">🔐 ${p.oidc_label}</a></div>`.__raw; }).catch(() => {});
  let ticket = null;
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    unlockAudio();
    const f = formData(e.target);
    const btn = e.target.querySelector('button'); btn.disabled = true;
    try {
      const r = await post('/api/login', f);
      if (r.need_2fa) { ticket = r.ticket; $('#login-form').classList.add('hidden'); $('#otp-form').classList.remove('hidden'); $('#otp-form input').focus(); return; }
      await start(r);
    } catch (err) { $('#login-err').textContent = err.message; btn.disabled = false; }
  });
  $('#otp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await post('/api/login/2fa', { ticket, code: formData(e.target).code }); await start(r); }
    catch (err) { $('#otp-err').textContent = err.message; if (/expired/i.test(err.message)) renderLogin(err.message); }
  });
}

/** Mandatory steps after sign-in: expired / temporary password, required 2FA enrolment. */
function forcePasswordChange() {
  modal({
    title: 'Set a new password',
    body: html`<form class="stack"><p class="muted">Your password is temporary or has expired. Choose a new one to continue.</p>
      <label class="f">Current password<input type="password" name="current" autocomplete="current-password"></label>
      <label class="f">New password<input type="password" name="next" autocomplete="new-password"></label></form>`,
    actions: [{ label: 'Sign out', onClick: async () => { await post('/api/logout'); renderLogin(); } },
      { label: 'Save password', cls: 'primary', onClick: async (w) => { await post('/api/me/password', formData(w)); toast('Password updated'); } }],
  });
}
export function enroll2fa(mandatory = false) {
  post('/api/me/2fa/setup').then((r) => modal({
    title: 'Two-factor authentication',
    body: html`<div class="stack">${mandatory ? html`<p class="badge warn">Required for your role</p>` : ''}
      <p>1. Open Google Authenticator, Microsoft Authenticator or similar and add an account by <b>setup key</b>:</p>
      <p class="mono" style="font-size:16px;word-break:break-all;background:var(--panel-2);padding:8px;border-radius:8px">${r.secret.replace(/(.{4})/g, '$1 ')}</p>
      <p class="muted small">Account: CareConnect · Type: time-based. (Or open <a href="${r.otpauth}">this otpauth link</a> on the phone.)</p>
      <form><label class="f">2. Enter the 6-digit code it shows<input type="text" name="code" inputmode="numeric" maxlength="6"></label></form></div>`,
    actions: [{ label: mandatory ? 'Later' : 'Cancel' }, { label: 'Enable 2FA', cls: 'primary', onClick: async (w) => { await post('/api/me/2fa/enable', formData(w)); toast('Two-factor authentication enabled'); } }],
  })).catch(toastErr);
}

// ======================= BOOT =======================
async function start(loginResult = null) {
  const b = await api('/api/bootstrap');
  Object.assign(S, { me: b.me, perms: b.perms, hospital: b.hospital, settings: b.settings, constants: b.constants, departments: b.departments,
    users: b.users, presence: b.presence, activeCalls: b.activeCalls, rooms: b.rooms, queues: b.queues, codes: b.codes, nurseCalls: b.nurseCalls, oncallNow: b.oncallNow,
    iceServers: b.iceServers || [], mediaMode: b.mediaMode, verto: b.verto, moh: b.moh || { files: [] }, voicemailUnheard: b.voicemailUnheard || 0 });
  try { await refreshChannels(); } catch {}
  try { S.myCfg = await api('/api/me/settings'); } catch {}
  try { S.phonebook = await api('/api/phonebook'); } catch { S.phonebook = []; }
  renderShell();
  startStream();
  phone.initTransport().catch(() => {});
  registerServiceWorker();
  if (loginResult?.must_change_password) forcePasswordChange();
  else if (loginResult?.must_enroll_2fa) enroll2fa(true);
  if ('Notification' in window && Notification.permission === 'default') setTimeout(() => Notification.requestPermission().catch(() => {}), 1500);
  route();
  // an emergency already in progress when this console signs in still demands attention
  S.codes.filter(isResponder).forEach((c) => !c.acks.some((a) => a.user_id === S.me.id) && showAlarm(c));
}

function renderShell() {
  const me = S.me;
  const dept = deptById(me.dept_id);
  app.innerHTML = html`<div class="shell" id="shell">
    <aside class="side">
      <div class="brand"><div class="brand-mark">${icon('cross')}</div><div><b>CareConnect</b><small>${S.hospital}</small></div></div>
      <nav class="nav" id="nav"></nav>
      <div class="side-foot">CareConnect v1.0 · ${new Date().getFullYear()}</div>
    </aside>
    <header class="top">
      <button class="btn ghost icon-btn menu-btn" id="menu-btn" aria-label="Menu">${icon('menu')}</button>
      <div class="code-strip" id="code-strip"></div>
      <span class="clock" id="clock"></span>
      <div class="me">
        <select id="my-status" style="width:150px" aria-label="My status">${S.constants.STATUSES.map((s) => html`<option value="${s}" ${me.status === s ? 'selected' : ''}>${{ available: '🟢 Available', busy: '🔴 Busy', dnd: '⛔ Do not disturb', away: '🟠 Away', break: '🟣 On break' }[s]}</option>`)}</select>
        <div class="me-name"><b>${me.name}</b><small>${dept?.name || ''} · ext ${me.ext}</small></div>
        <button class="avatar" id="me-btn" title="Account" style="border:0;cursor:pointer">${initials(me.name)}</button>
      </div>
    </header>
    <main class="main" id="main"></main>
  </div><div id="phone"></div>`.__raw;
  phone.mount($('#phone'));
  renderNav(); renderCodeStrip();
  setInterval(() => { const c = $('#clock'); if (c) c.textContent = new Date().toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }, 1000);
  $('#menu-btn').onclick = () => $('#shell').classList.toggle('nav-open');
  $('#my-status').onchange = async (e) => { try { await post('/api/me/status', { status: e.target.value }); S.me.status = e.target.value; } catch (err) { toastErr(err); } };
  $('#me-btn').onclick = accountMenu;
}

function renderNav() {
  const nav = $('#nav'); if (!nav) return;
  const r = (location.hash.slice(2) || 'dashboard').split('?')[0];
  const badge = { codes: S.codes.length, nursecall: S.nurseCalls.filter((n) => n.status === 'open').length, queues: S.queues.reduce((a, q) => a + q.waiting.length, 0), messages: unreadCount(), voicemail: S.voicemailUnheard };
  nav.innerHTML = NAV.filter(([, , , perm]) => !perm || can(perm)).map(([k, label, ic]) => html`<a href="#/${k}" class="${r === k ? 'active' : ''}">${icon(ic)}<span>${label}</span>
    ${badge[k] ? html`<span class="badge ${k === 'codes' || k === 'nursecall' ? 'solid' : 'info'}">${badge[k]}</span>` : ''}</a>`).map((x) => x.__raw).join('');
}

function renderCodeStrip() {
  const el = $('#code-strip'); if (!el) return;
  el.innerHTML = S.codes.map((c) => { const d = S.constants.CODE_TYPES[c.type]; return html`<button class="code-pill" style="background:${d.color}" data-act="goto" data-href="#/codes">🚨 ${d.label} · ${c.location} · <span data-since="${c.triggered_at}">${since(c.triggered_at)}</span></button>`.__raw; }).join('');
}
ACTIONS.goto = (el) => { location.hash = el.dataset.href; };

function accountMenu() {
  const me = S.me;
  modal({
    title: me.name,
    body: html`<div class="stack"><div class="muted">${me.title} · ${deptById(me.dept_id)?.name} · ext ${me.ext} · ${S.constants.ROLES[me.role]}</div>
      <form class="stack" id="pw-form"><h3>Change password</h3>
        <label class="f">Current password<input type="password" name="current" autocomplete="current-password"></label>
        <label class="f">New password (min 10 chars, letters + numbers)<input type="password" name="next" autocomplete="new-password"></label></form>
      <div class="row"><button class="btn" data-theme-toggle>Toggle dark / light</button></div></div>`,
    actions: [{ label: 'Sign out', cls: 'danger', onClick: async () => { await post('/api/logout'); renderLogin(); } },
      { label: 'Update password', cls: 'primary', onClick: async (w) => { await post('/api/me/password', formData(w.querySelector('#pw-form'))); toast('Password changed'); } }],
    onMount: (w) => w.querySelector('[data-theme-toggle]').addEventListener('click', () => {
      const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next; try { localStorage.setItem('cc.theme', next); } catch {}
    }),
  });
}
try { const t = localStorage.getItem('cc.theme'); if (t) document.documentElement.dataset.theme = t; } catch {}

// ======================= ROUTER =======================
async function route() {
  if (!S.me) return;
  const key = (location.hash.slice(2) || 'dashboard').split('?')[0];
  const view = VIEWS[key] || VIEWS.dashboard;
  const navItem = NAV.find((n) => n[0] === key);
  if (navItem?.[3] && !can(navItem[3])) { location.hash = '#/dashboard'; return; }
  current = view;
  $('#shell')?.classList.toggle('wall-mode', key === 'wallboard');
  document.getElementById('phone')?.classList.toggle('hidden', key === 'wallboard');
  $('#shell')?.classList.remove('nav-open');
  document.title = `${view.title} · CareConnect`;
  // fresh <main> per route so view listeners never accumulate
  const prev = $('#main'); const main = prev.cloneNode(false); prev.replaceWith(main);
  main.innerHTML = '<div class="muted">Loading…</div>';
  try { await view.load?.(); } catch (e) { toastErr(e); }
  if (current !== view) return;
  main.innerHTML = view.render().__raw;
  main.scrollTop = 0;
  view.mount?.(main);
  renderNav();
}
window.addEventListener('hashchange', route);

/** Re-render current view, preserving focus and form field values. */
let rerenderQueued = false;
function rerender() {
  if (rerenderQueued) return; rerenderQueued = true;
  requestAnimationFrame(() => {
    rerenderQueued = false;
    const main = $('#main'); if (!main || !current) return;
    if (main.querySelector('.modal-bg')) return;
    const active = document.activeElement;
    const keep = {};
    main.querySelectorAll('input[id], textarea[id], select[id]').forEach((el) => { keep[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
    const focusId = active && main.contains(active) ? active.id : null;
    const sel = focusId && active.selectionStart != null ? [active.selectionStart, active.selectionEnd] : null;
    const scrolls = [...main.querySelectorAll('.msgs, .table-wrap')].map((e) => e.scrollTop);
    const scrollTop = main.scrollTop;
    const view = current;
    main.innerHTML = view.render().__raw;
    Object.entries(keep).forEach(([id, v]) => { const el = document.getElementById(id); if (el && !id.startsWith('op-') && !id.startsWith('dir-')) { if (el.type === 'checkbox') el.checked = v; else el.value = v; } });
    if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); if (sel && el.setSelectionRange) try { el.setSelectionRange(...sel); } catch {} } }
    [...main.querySelectorAll('.msgs, .table-wrap')].forEach((e, i) => { if (scrolls[i] != null) e.scrollTop = scrolls[i]; });
    main.scrollTop = scrollTop;
  });
}

subscribe(async (topic) => {
  renderNav();
  if (topic === 'codes') renderCodeStrip();
  if (!current) return;
  if (topic === 'ui' || current.topics?.includes(topic) || current.refreshOn?.includes(topic)) {
    if (current.refreshOn?.includes(topic)) { try { await current.load?.(); } catch {} }
    rerender();
  }
});

// ======================= GLOBAL EVENT DELEGATION =======================
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]');
  if (!a || a.closest('.phone')) return;
  const fn = ACTIONS[a.dataset.act];
  if (fn) { if (a.tagName !== 'INPUT') e.preventDefault(); unlockAudio(); fn(a, e); }
});
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  const fn = FORMS[f.dataset.form];
  if (!fn) return;
  const btn = f.querySelector('[type=submit], button:not([type])'); if (btn) btn.disabled = true;
  try { await fn(Object.fromEntries(new FormData(f)), f); } catch (err) { toastErr(err); } finally { if (btn) btn.disabled = false; }
});
window.addEventListener('cc:unauthorized', () => { if (S.me) { S.me = null; renderLogin('Your session expired. Please sign in again.'); } });
window.addEventListener('cc:suggest-dm', () => {});

// ======================= REALTIME STREAM =======================
function stopStream() { if (es) { es.close(); es = null; } }
function startStream() {
  stopStream();
  es = new EventSource('/api/stream');
  const on = (name, fn) => es.addEventListener(name, (ev) => { try { fn(JSON.parse(ev.data)); } catch (err) { console.error(name, err); } });
  let wasDown = false;
  es.onerror = () => { wasDown = true; };
  on('hello', async (h) => {
    S.cid = h.cid;
    if (!wasDown) return;
    wasDown = false;
    try { const b = await api('/api/bootstrap'); Object.assign(S, { presence: b.presence, queues: b.queues, codes: b.codes, nurseCalls: b.nurseCalls, activeCalls: b.activeCalls, oncallNow: b.oncallNow }); ['presence', 'queues', 'codes', 'nursecalls'].forEach(changed); } catch {}
  });
  on('presence', (p) => { S.presence = p; changed('presence'); phone.render(); });
  on('calls_active', (c) => { S.activeCalls = c.calls || c; S.parks = c.parks || []; S.confs = c.confs || []; changed('calls'); });
  on('rtc', (m) => phone.onSignal(m));
  on('missed_call', (m) => phone.onMissed(m));
  on('queues', (q) => { S.queues = q; changed('queues'); });
  on('rooms', (r) => { S.rooms = r; changed('rooms'); });
  on('oncall', (o) => { S.oncallNow = o; changed('oncall'); });
  on('directory', async () => { try { const b = await api('/api/bootstrap'); S.users = b.users; S.departments = b.departments; changed('directory'); } catch {} });
  on('settings', (s) => { S.hospital = s.hospital; S.settings.demo_mode = s.demo_mode; changed('ui'); });
  on('cdr', () => changed('cdr'));
  on('code', onCode);
  on('nursecall', ({ action, call }) => {
    const i = S.nurseCalls.findIndex((n) => n.id === call.id);
    if (['resolved'].includes(action) || ['resolved', 'cancelled'].includes(call.status)) { if (i >= 0) S.nurseCalls.splice(i, 1); }
    else if (i >= 0) S.nurseCalls[i] = call; else S.nurseCalls.push(call);
    S.nurseCalls.sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || b.priority - a.priority || a.created - b.created);
    changed('nursecalls');
  });
  on('alert', (a) => {
    toast(a.title, a.body, a.priority);
    if (a.priority >= 3) sounds.alert(); else sounds.chime();
    notifyDesktop(a.title, a.body);
    if (a.kind === 'transfer') api('/api/qcalls/mine').then((m) => { S.myQcalls = m; changed('myqcalls'); }).catch(() => {});
  });
  on('message', (m) => {
    const shown = onMessage(m);
    if (!shown && m.sender_id !== S.me.id && m.priority === 'normal' && (m.channel.startsWith('dm:') || m.channel === `dept:${deptById(S.me.dept_id)?.code}`)) {
      toast(`💬 ${m.sender_name || 'System'}`, m.body.slice(0, 120)); sounds.chime();
    }
    renderNav();
  });
  on('message_ack', onMessageAck);
  on('voicemail', (v) => { if (v.action === 'new') { S.voicemailUnheard++; toast('📨 New voicemail', `From ${v.vm.caller_label || 'unknown caller'}`, 1); sounds.chime(); } else if (v.action === 'heard') S.voicemailUnheard = Math.max(0, S.voicemailUnheard - 1); changed('voicemail'); renderNav(); });
  on('campon_ready', (m) => phone.onCampon(m));
  on('dial', (m) => { toast('Click-to-call', `${m.by ? `${m.by} asked you to call` : 'Dialing'} ${m.to}`); phone.dial(m.to); });
  on('callbacks', () => changed('callbacks'));
  on('omni', () => changed('omni'));
  on('fax', () => changed('fax'));
  on('patients', () => changed('patients'));
  on('trunks', () => changed('admin'));
  on('pbx_status', () => changed('admin'));
  on('sysevent', (e) => { if (e.level !== 'info') toast(`⚙️ ${e.category}`, e.message, e.level === 'error' ? 3 : 2); changed('admin'); });
  on('reload', () => { toast('System restored', 'Reloading…', 2); setTimeout(() => location.reload(), 1500); });
  on('page', (p) => {
    const mine = p.zone === 'all' || p.zone === deptById(S.me.dept_id)?.code || localStorage.getItem('cc.listenAll') === '1';
    changed('pages');
    if (!mine || p.priority === 'emergency') return; // emergency pages are voiced by the code alarm itself
    toast(`📢 Overhead page${p.zone !== 'all' ? ` · ${deptByCode(p.zone)?.name || p.zone}` : ''}`, p.message, p.priority === 'high' ? 2 : 1);
    sounds.chime(); setTimeout(() => speak(p.message, p.priority === 'high' ? 2 : 1), 700);
  });
}

// ======================= EMERGENCY ALARM =======================
const isResponder = (c) => { const d = S.constants.CODE_TYPES[c.type]; return d.all || d.responders.includes(deptById(S.me.dept_id)?.code) || S.me.role === 'admin' || S.me.role === 'operator'; };

function onCode({ action, code, by }) {
  const i = S.codes.findIndex((c) => c.id === code.id);
  if (action === 'resolved') {
    if (i >= 0) S.codes.splice(i, 1);
    closeAlarm(code.id);
    toast(`✅ ${S.constants.CODE_TYPES[code.type].label} — all clear`, `${code.location}${code.outcome ? ' · ' + code.outcome : ''}`, 1);
  } else {
    if (i >= 0) S.codes[i] = code; else S.codes.unshift(code);
    if (action === 'new' || action === 'reminder') {
      if (isResponder(code) && !code.acks.some((a) => a.user_id === S.me.id)) showAlarm(code, action === 'reminder');
      else { toast(`🚨 ${S.constants.CODE_TYPES[code.type].label}`, `${code.location}`, 3); sounds.alert(); }
      notifyDesktop(`🚨 ${S.constants.CODE_TYPES[code.type].label}`, code.location);
    }
    if (action === 'ack') { updateAlarm(code); if (by && by.id !== S.me.id) toast(`${by.name} is responding`, S.constants.CODE_TYPES[code.type].label); }
  }
  changed('codes');
}

const alarms = new Map();
function showAlarm(code, reminder = false) {
  if (alarms.has(code.id)) { updateAlarm(code); return; }
  const d = S.constants.CODE_TYPES[code.type];
  const el = document.createElement('div');
  el.className = 'overlay';
  el.innerHTML = html`<div class="alarm" style="background:${d.color}" role="alertdialog" aria-label="${d.label}">
    <div class="small" style="opacity:.85;letter-spacing:.2em">${reminder ? 'REMINDER · NO RESPONSE YET' : 'EMERGENCY'}</div>
    <h1>${d.label.toUpperCase()}</h1><div>${d.desc}</div>
    <div class="loc">${code.location}</div><div>${code.dept_name || ''}${code.notes ? ` — ${code.notes}` : ''}</div>
    <div class="small" style="margin-top:8px;opacity:.85">Called by ${code.triggered_by_name || 'system'} · <span data-since="${code.triggered_at}">${since(code.triggered_at)}</span> ago · <span data-responders>${code.acks.length} responding</span></div>
    <div class="row"><button class="btn lg" data-respond>I'm responding</button><button class="btn lg outline" data-dismiss>Dismiss</button></div></div>`.__raw;
  el.querySelector('[data-respond]').onclick = async () => { try { await post(`/api/codes/${code.id}/ack`); closeAlarm(code.id); } catch (e) { toastErr(e); } };
  el.querySelector('[data-dismiss]').onclick = () => closeAlarm(code.id);
  document.getElementById('overlay-root').appendChild(el);
  alarms.set(code.id, el);
  loopSound('siren', 2400);
  setTimeout(() => speak(`${d.label}. ${code.location}. ${d.label}. ${code.location}.`), 400);
}
function updateAlarm(code) { const el = alarms.get(code.id); if (el) el.querySelector('[data-responders]').textContent = `${code.acks.length} responding: ${code.acks.map((a) => a.name).join(', ')}`; }
function closeAlarm(id) { const el = alarms.get(id); if (el) { el.remove(); alarms.delete(id); } if (!alarms.size) stopLoop(); }

// ======================= PWA / push =======================
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try { await navigator.serviceWorker.register('/sw.js', { scope: '/' }); } catch (e) { console.warn('sw', e); }
}
export async function enablePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('This browser does not support push notifications.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were blocked for this site.');
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api('/api/push/key');
  const pad = '='.repeat((4 - (key.length % 4)) % 4);
  const raw = atob((key + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
  await post('/api/push/subscribe', sub.toJSON());
  return true;
}
window.ccEnablePush = enablePush;
window.ccEnroll2fa = enroll2fa;

// ======================= GO =======================
(async () => {
  try { await api('/api/me'); await start(); } catch { renderLogin(); }
})();

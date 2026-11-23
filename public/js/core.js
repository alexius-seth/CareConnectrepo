// CareConnect — client core: templating, API, state, toasts, modals, audio
export const raw = (s) => ({ __raw: String(s) });
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
function fmt(v) {
  if (v === null || v === undefined || v === false) return '';
  if (Array.isArray(v)) return v.map(fmt).join('');
  if (typeof v === 'object' && '__raw' in v) return v.__raw;
  return esc(String(v));
}
/** Tagged template that auto-escapes every interpolation (use raw() / nested html`` to opt out). */
export function html(strings, ...vals) {
  let out = '';
  strings.forEach((s, i) => { out += s; if (i < vals.length) out += fmt(vals[i]); });
  return raw(out);
}
export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

// ---------------- API ----------------
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status; err.data = data;
    if (res.status === 401 && path !== '/api/login' && path !== '/api/me') window.dispatchEvent(new Event('cc:unauthorized'));
    throw err;
  }
  return data;
}
export const post = (p, body = {}) => api(p, { method: 'POST', body });
export const put = (p, body = {}) => api(p, { method: 'PUT', body });
export const del = (p) => api(p, { method: 'DELETE' });

// ---------------- state ----------------
export const S = {
  me: null, perms: [], hospital: '', settings: {}, constants: {},
  departments: [], users: [], presence: {}, activeCalls: [], rooms: [], queues: [], codes: [], nurseCalls: [], oncallNow: [],
  unread: {}, myQcalls: [], cid: null, iceServers: [], mediaMode: 'p2p', verto: null, moh: { files: [] }, myCfg: null, parks: [], confs: [],
  voicemailUnheard: 0,
};
const subs = new Set();
export const subscribe = (fn) => (subs.add(fn), () => subs.delete(fn));
export function changed(topic) { subs.forEach((f) => { try { f(topic); } catch (e) { console.error(e); } }); }

export const can = (perm) => S.perms.includes('*') || S.perms.includes(perm);
export const userById = (id) => S.users.find((u) => u.id === id);
export const deptById = (id) => S.departments.find((d) => d.id === id);
export const deptByCode = (c) => S.departments.find((d) => d.code === c);
export function presenceOf(uid) {
  const p = S.presence[uid];
  if (!p || !p.online) return { cls: 'offline', label: 'Offline' };
  if (p.inCall) return { cls: 'oncall', label: 'On a call' };
  const L = { available: 'Available', busy: 'Busy', dnd: 'Do not disturb', away: 'Away', break: 'On break' };
  return { cls: p.status, label: L[p.status] || p.status };
}
export const initials = (name) => String(name || '?').replace(/^(Dr\.|Dra\.)\s*/i, '').split(/[\s,]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

// ---------------- formatting ----------------
export const pad = (n) => String(n).padStart(2, '0');
export function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
export const since = (t) => dur((Date.now() - t) / 1000);
export function timeStr(t) { return t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'; }
export function dateTime(t) { return t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'; }
export function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return dateTime(t);
}
/** live timers: <span data-since="ms"> updated every second without re-render */
setInterval(() => {
  for (const el of document.querySelectorAll('[data-since]')) {
    const t = Number(el.dataset.since);
    el.textContent = since(t);
    if (el.dataset.late && (Date.now() - t) / 1000 > Number(el.dataset.late)) el.classList.add('late');
  }
}, 1000);

// ---------------- toasts ----------------
export function toast(title, body = '', priority = 1, ms = 6000) {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast p${priority}`;
  el.innerHTML = html`<b>${title}</b>${body ? html`<div class="small">${body}</div>` : ''}`.__raw;
  el.addEventListener('click', () => el.remove());
  box.prepend(el);
  while (box.children.length > 5) box.lastChild.remove();
  setTimeout(() => el.remove(), priority >= 3 ? ms * 2 : ms);
}
export const toastErr = (e) => toast('Something went wrong', e.message || String(e), 3);

// ---------------- modal ----------------
export function modal({ title, body, actions = [], onMount, wide = false }) {
  const root = document.getElementById('overlay-root');
  const wrap = document.createElement('div');
  wrap.className = 'modal-bg';
  wrap.innerHTML = html`<div class="modal" role="dialog" aria-modal="true" style="${wide ? 'max-width:760px' : ''}">
    <div class="card-h"><h2>${title}</h2><button class="btn ghost icon-btn" data-close aria-label="Close">✕</button></div>
    <div class="card-b">${body}</div>
    ${actions.length ? html`<div class="modal-f">${actions.map((a, i) => html`<button class="btn ${a.cls || ''}" data-i="${i}">${a.label}</button>`)}</div>` : ''}
  </div>`.__raw;
  const close = () => wrap.remove();
  wrap.addEventListener('click', async (e) => {
    if (e.target === wrap || e.target.closest('[data-close]')) return close();
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const a = actions[Number(b.dataset.i)];
    if (!a.onClick) return close();
    b.disabled = true;
    try { const r = await a.onClick(wrap); if (r !== false) close(); } catch (err) { toastErr(err); } finally { b.disabled = false; }
  });
  wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  root.appendChild(wrap);
  onMount?.(wrap);
  setTimeout(() => wrap.querySelector('input,select,textarea')?.focus(), 30);
  return { el: wrap, close };
}
export const confirmBox = (title, text, label = 'Confirm', cls = 'primary') => new Promise((resolve) => {
  const m = modal({ title, body: html`<p>${text}</p>`, actions: [{ label: 'Cancel', onClick: () => resolve(false) }, { label, cls, onClick: () => resolve(true) }] });
  m.el.addEventListener('click', (e) => { if (e.target === m.el) resolve(false); });
});
export const formData = (el) => Object.fromEntries(new FormData(el.querySelector('form') || el));

// ---------------- audio (WebAudio tones, speech) ----------------
let ctx;
const ac = () => (ctx ||= new (window.AudioContext || window.webkitAudioContext)());
export function unlockAudio() { try { ac().resume(); } catch {} }
export const audioCtx = () => ac();
function tone(freq, start, len, type = 'sine', gain = 0.12) {
  const c = ac(); const o = c.createOscillator(); const g = c.createGain();
  o.type = type; o.frequency.value = freq; g.gain.value = 0;
  o.connect(g); g.connect(c.destination);
  const t = c.currentTime + start;
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(gain, t + 0.02);
  g.gain.setValueAtTime(gain, t + len - 0.03); g.gain.linearRampToValueAtTime(0, t + len);
  o.start(t); o.stop(t + len + 0.02);
}
export const sounds = {
  chime() { try { tone(880, 0, 0.18); tone(1320, 0.18, 0.3); } catch {} },
  alert() { try { tone(988, 0, 0.15, 'square', 0.08); tone(988, 0.22, 0.15, 'square', 0.08); tone(1318, 0.44, 0.25, 'square', 0.08); } catch {} },
  ringOnce() { try { tone(440, 0, 0.4, 'sine', 0.1); tone(480, 0, 0.4, 'sine', 0.1); tone(440, 0.5, 0.4, 'sine', 0.1); tone(480, 0.5, 0.4, 'sine', 0.1); } catch {} },
  ringback() { try { tone(440, 0, 1.0, 'sine', 0.05); tone(480, 0, 1.0, 'sine', 0.05); } catch {} },
  ring(pattern = 'classic') {
    const P = {
      classic: [[440, 0, 0.4], [480, 0, 0.4], [440, 0.5, 0.4], [480, 0.5, 0.4]],
      soft: [[660, 0, 0.6, 'sine', 0.05], [880, 0.6, 0.6, 'sine', 0.05]],
      urgent: [[1000, 0, 0.15, 'square', 0.07], [1000, 0.2, 0.15, 'square', 0.07], [1000, 0.4, 0.15, 'square', 0.07], [1000, 0.6, 0.15, 'square', 0.07]],
      chirp: [[1200, 0, 0.08], [1500, 0.1, 0.08], [1200, 0.3, 0.08], [1500, 0.4, 0.08]],
      double: [[523, 0, 0.25], [659, 0.3, 0.25], [523, 0.8, 0.25], [659, 1.1, 0.25]],
      triple: [[784, 0, 0.18], [988, 0.22, 0.18], [1175, 0.44, 0.3]],
    }[pattern] || [];
    try { for (const [f, st, len, type = 'sine', g = 0.1] of P) tone(f, st, len, type, g); } catch {}
  },
  beep() { try { tone(1000, 0, 0.5, 'sine', 0.15); } catch {} },
  siren() { try { for (let i = 0; i < 4; i++) { tone(960, i * 0.5, 0.25, 'sawtooth', 0.07); tone(640, i * 0.5 + 0.25, 0.25, 'sawtooth', 0.07); } } catch {} },
};
let loopTimer = null;
export function loopSound(name, every) { stopLoop(); sounds[name](); loopTimer = setInterval(() => sounds[name](), every); }
export function stopLoop() { clearInterval(loopTimer); loopTimer = null; }
export function speak(text, times = 1) {
  try {
    if (!('speechSynthesis' in window)) return;
    for (let i = 0; i < times; i++) {
      const u = new SpeechSynthesisUtterance(text); u.rate = 0.95; u.lang = 'en-US';
      speechSynthesis.speak(u);
    }
  } catch {}
}
export function notifyDesktop(title, body) {
  try {
    if (document.hasFocus() || !('Notification' in window)) return;
    if (Notification.permission === 'granted') new Notification(title, { body, icon: '/favicon.svg' });
  } catch {}
}

// ---------------- icons ----------------
const P = {
  dash: 'M3 13h8V3H3zm0 8h8v-6H3zm10 0h8V11h-8zm0-18v6h8V3z',
  operator: 'M12 1a9 9 0 0 0-9 9v7a3 3 0 0 0 3 3h3v-8H5v-2a7 7 0 0 1 14 0v2h-4v8h4v1h-7v2h6a3 3 0 0 0 3-3V10a9 9 0 0 0-9-9z',
  phone: 'M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z',
  siren: 'M12 2a1 1 0 0 1 1 1v2h-2V3a1 1 0 0 1 1-1zm-7.1 2.5 1.4-1.4 1.5 1.5-1.4 1.4zm12.3.1 1.5-1.5 1.4 1.4-1.5 1.5zM7 18v-6a5 5 0 0 1 10 0v6h2v3H5v-3z',
  bell: 'M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-5-5.9V4a1 1 0 0 0-2 0v1.1A6 6 0 0 0 6 11v5l-2 2v1h16v-1z',
  queue: 'M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm14 0 4 3-4 3z',
  calendar: 'M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2zm-2 8h14v10H5z',
  chat: 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z',
  megaphone: 'M3 10v4a1 1 0 0 0 1 1h2l4 4V5L6 9H4a1 1 0 0 0-1 1zm13.5 2A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z',
  book: 'M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm2 4v2h8V6z',
  chart: 'M3 3h2v16h16v2H3zm4 10h3v4H7zm5-6h3v10h-3zm5 3h3v7h-3z',
  gear: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm9 4-2.1-.6-.6-1.5 1-1.9-2.1-2.1-1.9 1-1.5-.6L13 2h-2l-.6 2.1-1.5.6-1.9-1-2.1 2.1 1 1.9-.6 1.5L3 11v2l2.1.6.6 1.5-1 1.9 2.1 2.1 1.9-1 1.5.6L11 22h2l.6-2.1 1.5-.6 1.9 1 2.1-2.1-1-1.9.6-1.5L21 13z',
  cross: 'M9 2h6v7h7v6h-7v7H9v-7H2V9h7z',
  menu: 'M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z',
  mic: 'M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 6-6.9z',
  pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
  transfer: 'M16 3l5 5-5 5V9H4V7h12zM8 11v4h12v2H8v4l-5-5z',
  hang: 'M12 9c-1.6 0-3.1.25-4.5.7v3.1a1 1 0 0 1-.56.9 11.5 11.5 0 0 0-2.66 1.85 1 1 0 0 1-1.41 0L.29 13.08a1 1 0 0 1 0-1.41A16.9 16.9 0 0 1 12 7a16.9 16.9 0 0 1 11.71 4.67 1 1 0 0 1 0 1.41l-2.58 2.47a1 1 0 0 1-1.41 0 11.3 11.3 0 0 0-2.66-1.85 1 1 0 0 1-.56-.9V9.7A15 15 0 0 0 12 9z',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM11 1h2v3h-2zm0 19h2v3h-2zM1 11h3v2H1zm19 0h3v2h-3z',
  logout: 'M10 17v-3H3v-4h7V7l5 5zm2-15h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2h-8v-2h8V4h-8z',
};
export const icon = (name, cls = '') => raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${P[name] || P.cross}"/></svg>`);

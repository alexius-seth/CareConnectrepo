// CareConnect — bedside / pillow-speaker terminal
import { html } from './core.js';

const qs = new URLSearchParams(location.search);
const key = qs.get('key') || '';
const room = qs.get('room') || '';
let bed = qs.get('bed') || '';
const el = document.getElementById('bs');

async function call(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, key, room, bed }) } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function render(info) {
  bed = info.bed;
  const c = info.current;
  const status = !c ? html`<div class="status">Press a button and your nurse will be notified right away.</div>`
    : c.status === 'acknowledged' ? html`<div class="status ok">✅ ${c.ack_name || 'Your nurse'} is on the way.</div>`
      : html`<div class="status wait">🔔 ${info.kinds[c.kind]?.label || 'Request'} sent — your nurse has been notified.${c.level > 0 ? ' The team has been alerted too.' : ''}
        <div style="margin-top:12px"><button class="btn" data-cancel>Cancel request</button></div></div>`;
  el.innerHTML = html`<header><div><div class="bs-room">Room ${info.room}${info.beds.length > 1 ? html` · <select id="bed">${info.beds.map((b) => html`<option ${b === bed ? 'selected' : ''}>${b}</option>`)}</select>` : ` · Bed ${bed}`}</div>
      <div style="opacity:.75">${info.ward} · ${info.hospital}</div></div><div style="opacity:.75;text-align:right">Your nurse<br><b>${info.nurse || '—'}</b></div></header>
    ${status}
    <div class="bs-grid">${Object.entries(info.kinds).map(([k, d]) => html`<button class="bs-btn p${d.priority}" data-kind="${k}"><span>${d.icon}</span>${d.label}</button>`)}</div>
    <div style="opacity:.6;font-size:12px;text-align:center">For life-threatening emergencies staff will call a Code. This terminal is monitored 24/7.</div>`.__raw;
}

async function refresh() {
  try { render(await call(`/api/bedside?room=${encodeURIComponent(room)}&bed=${encodeURIComponent(bed)}&key=${encodeURIComponent(key)}`)); }
  catch (e) { el.innerHTML = html`<div class="status">⚠️ ${e.message}<br><small>Ask IT / Engineering to re-provision this terminal.</small></div>`.__raw; }
}

el.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-kind]');
  try {
    if (b) { b.disabled = true; await call('/api/bedside', { kind: b.dataset.kind }); }
    if (e.target.closest('[data-cancel]')) await call('/api/bedside/cancel', {});
  } catch (err) { alert(err.message); }
  refresh();
});
el.addEventListener('change', (e) => { if (e.target.id === 'bed') { bed = e.target.value; refresh(); } });
refresh();
setInterval(refresh, 3000);

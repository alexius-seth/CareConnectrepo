// CareConnect — telemedicine guest page (patients join a video room with a one-time invite link, no account)
import { unlockAudio } from './core.js';
import { joinConference, onConfSignal } from './conference.js';

const qs = new URLSearchParams(location.search);
const room = qs.get('room'); const t = qs.get('t');
const err = document.getElementById('err');
if (!room || !t) err.textContent = 'This link is incomplete. Ask your clinician to send it again.';

document.getElementById('join-form').addEventListener('submit', async (e) => {
  e.preventDefault(); unlockAudio();
  const name = new FormData(e.target).get('name');
  const btn = e.target.querySelector('button'); btn.disabled = true; err.textContent = '';
  try {
    const r = await fetch('/api/meet/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room, t, name }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Could not join');
    document.getElementById('room-title').textContent = j.room.name;
    const send = async (body) => {
      const x = await fetch('/api/meet/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, k: j.key, room: j.room.ext, dev: cid }) });
      const d = await x.json(); if (!x.ok) throw new Error(d.error || 'Signal failed'); return d;
    };
    let cid = null;
    const es = new EventSource(`/api/meet/stream?k=${encodeURIComponent(j.key)}`);
    es.addEventListener('hello', async (ev) => {
      if (cid) return;
      cid = JSON.parse(ev.data).cid;
      const info = await send({ type: 'join' });
      document.getElementById('meet').style.display = 'none';
      joinConference(info, { send, iceServers: j.iceServers, myCid: cid, canHost: false, myName: name, onLeave: () => { es.close(); document.body.innerHTML = '<div class="login"><div class="login-card"><h1>Visit ended</h1><p class="muted">Thank you. You may close this window.</p></div></div>'; } });
    });
    es.addEventListener('rtc', (ev) => onConfSignal(JSON.parse(ev.data)));
    es.onerror = () => {};
  } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
});

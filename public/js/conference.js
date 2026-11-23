// CareConnect — conference rooms & telemedicine (mesh WebRTC, audio/video, screen share, moderator controls, recording)
// Transport-agnostic: staff consoles signal through /api/rtc, external guests through /api/meet/signal.
import { html, toast, toastErr, audioCtx, api, post, initials } from './core.js';

let conf = null;
export const inConference = () => !!conf;

function waitIce(pc, ms = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => { const t = setTimeout(resolve, ms); pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } }); });
}

/** info = server join result {room:{ext,name,video}, members:[{cid,name}], moderator, cid}; transport = {send(body)→Promise, iceServers, myCid, canHost} */
export async function joinConference(info, transport) {
  if (conf) await leaveConference();
  conf = { info, room: info.room, transport, moderator: !!info.moderator, me: info.cid || transport.myCid, peers: new Map(), video: !!info.room.video, muted: false, camOff: false, recording: null, started: Date.now() };
  try {
    conf.local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: conf.video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
  } catch {
    toast('Camera / microphone unavailable', 'Joining in listen-only mode.', 2);
    const ac = audioCtx(); const d = ac.createMediaStreamDestination(); const o = ac.createOscillator(); const g = ac.createGain(); g.gain.value = 0; o.connect(g); g.connect(d); o.start();
    conf.local = d.stream; conf.video = false;
  }
  renderOverlay();
  for (const m of info.members || []) callPeer(m).catch((e) => console.warn('conf offer', e));
}

function newPeer(cid, name) {
  const pc = new RTCPeerConnection({ iceServers: conf.transport.iceServers || [] });
  conf.local.getTracks().forEach((t) => pc.addTrack(t, conf.local));
  const p = { cid, name, pc, stream: null, muted: false };
  pc.ontrack = (e) => { p.stream = e.streams[0]; if (conf.recording) hookRec(p); renderTiles(); };
  pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) renderTiles(); };
  conf.peers.set(cid, p);
  return p;
}
async function callPeer(m) {
  const p = newPeer(m.cid, m.name); p.muted = !!m.muted;
  await p.pc.setLocalDescription(await p.pc.createOffer());
  await waitIce(p.pc);
  await conf.transport.send({ type: 'conf_offer', to: m.cid, sdp: p.pc.localDescription.sdp });
  renderTiles();
}

export async function onConfSignal(m) {
  if (!conf || String(m.room) !== String(conf.room.ext)) return;
  try {
    switch (m.type) {
      case 'conf_join': toast(`${m.member.name} joined`, conf.room.name); renderTiles(); break;
      case 'conf_offer': {
        const old = conf.peers.get(m.from); if (old) try { old.pc.close(); } catch {}
        const p = newPeer(m.from, m.name);
        await p.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        await waitIce(p.pc);
        await conf.transport.send({ type: 'conf_answer', to: m.from, sdp: p.pc.localDescription.sdp });
        renderTiles(); break;
      }
      case 'conf_answer': { const p = conf.peers.get(m.from); if (p) await p.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); break; }
      case 'conf_leave': { const p = conf.peers.get(m.cid); if (p) { try { p.pc.close(); } catch {} conf.peers.delete(m.cid); toast(`${p.name} left`, conf.room.name); renderTiles(); } break; }
      case 'conf_muted':
        if (m.cid === conf.me) { conf.muted = m.muted; conf.local.getAudioTracks().forEach((t) => { t.enabled = !m.muted; }); if (m.muted) toast('You were muted', `by ${m.by}`, 2); renderControls(); }
        else { const p = conf.peers.get(m.cid); if (p) { p.muted = m.muted; renderTiles(); } }
        break;
      case 'conf_kicked': toast('Removed from conference', 'The moderator removed you.', 2); leaveConference(false); break;
      default:
    }
  } catch (e) { console.warn('conf signal', e); }
}

export async function leaveConference(signal = true) {
  if (!conf) return;
  const c = conf; conf = null;
  if (c.recording) stopRecording(c);
  if (signal) c.transport.send({ type: 'conf_leave' }).catch(() => {});
  for (const p of c.peers.values()) try { p.pc.close(); } catch {}
  c.local?.getTracks().forEach((t) => t.stop());
  c.screen?.getTracks().forEach((t) => t.stop());
  document.getElementById('conf-overlay')?.remove();
  c.transport.onLeave?.();
}

// ---------- controls ----------
function toggleMute() { conf.muted = !conf.muted; conf.local.getAudioTracks().forEach((t) => { t.enabled = !conf.muted; }); conf.transport.send({ type: 'conf_mute', target: conf.me, muted: conf.muted }).catch(() => {}); renderControls(); }
function toggleCam() { conf.camOff = !conf.camOff; conf.local.getVideoTracks().forEach((t) => { t.enabled = !conf.camOff; }); renderControls(); renderTiles(); }
async function toggleShare() {
  if (conf.screen) {
    const cam = conf.local.getVideoTracks()[0];
    for (const p of conf.peers.values()) p.pc.getSenders().find((s) => s.track?.kind === 'video')?.replaceTrack(cam);
    conf.screen.getTracks().forEach((t) => t.stop()); conf.screen = null; renderControls(); renderTiles(); return;
  }
  try {
    conf.screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const track = conf.screen.getVideoTracks()[0];
    for (const p of conf.peers.values()) p.pc.getSenders().find((s) => s.track?.kind === 'video')?.replaceTrack(track);
    track.onended = () => { if (conf?.screen) toggleShare(); };
    renderControls(); renderTiles();
  } catch (e) { toastErr(e); }
}
function startRecording() {
  const ac = audioCtx(); const dst = ac.createMediaStreamDestination();
  ac.createMediaStreamSource(conf.local).connect(dst);
  conf.recording = { dst, chunks: [], t: Date.now() };
  for (const p of conf.peers.values()) hookRec(p);
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((x) => MediaRecorder.isTypeSupported?.(x)) || '';
  const mr = new MediaRecorder(dst.stream, mime ? { mimeType: mime } : undefined);
  const chunks = conf.recording.chunks;
  mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  mr.start(1000); conf.recording.mr = mr;
  toast('Recording started', 'Participants have been informed.', 2);
  renderControls();
}
function hookRec(p) { if (p.stream && !p.recHooked && conf?.recording) { try { audioCtx().createMediaStreamSource(p.stream).connect(conf.recording.dst); p.recHooked = true; } catch {} } }
function stopRecording(c = conf) {
  const r = c.recording; c.recording = null;
  r.mr.onstop = () => {
    const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' });
    fetch(`/api/recordings?kind=conference&call=conf-${c.room.ext}&duration=${Math.round((Date.now() - r.t) / 1000)}&mime=${encodeURIComponent(blob.type)}`, { method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' } })
      .then((x) => toast(x.ok ? 'Conference recording saved' : 'Recording upload failed', ''));
  };
  try { r.mr.stop(); } catch {}
  if (conf) renderControls();
}
async function inviteGuest() {
  try {
    const rooms = await api('/api/conferences');
    const room = rooms.find((x) => x.ext === conf.room.ext);
    const r = await post(`/api/conferences/${room.id}/guest-link`);
    const url = `${location.origin}${r.url}`;
    try { await navigator.clipboard.writeText(url); toast('Guest link copied', 'Send it to the patient by SMS, Viber or e-mail. It replaces any previous link for this room.'); }
    catch { prompt('Copy this guest link:', url); }
  } catch (e) { toastErr(e); }
}

// ---------- rendering ----------
function renderOverlay() {
  let el = document.getElementById('conf-overlay');
  if (!el) {
    el = document.createElement('div'); el.id = 'conf-overlay'; el.className = 'conf-overlay';
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cf]'); if (!b || !conf) return;
      const act = b.dataset.cf; const cid = Number(b.dataset.cid);
      if (act === 'mute') toggleMute();
      else if (act === 'cam') toggleCam();
      else if (act === 'share') toggleShare();
      else if (act === 'rec') { if (conf.recording) stopRecording(); else startRecording(); }
      else if (act === 'invite') inviteGuest();
      else if (act === 'leave') leaveConference();
      else if (act === 'min') { el.classList.toggle('min'); }
      else if (act === 'pmute') conf.transport.send({ type: 'conf_mute', target: cid, muted: !conf.peers.get(cid)?.muted }).catch(toastErr);
      else if (act === 'kick') conf.transport.send({ type: 'conf_kick', target: cid }).catch(toastErr);
    });
  }
  el.innerHTML = html`<div class="conf-head"><div><b>${conf.room.name}</b> <span class="muted small">· ${conf.room.ext} · <span data-since="${conf.started}">0:00</span></span></div>
      <button class="btn sm ghost" data-cf="min" title="Minimise">▭</button></div>
    <div class="conf-grid" id="conf-grid"></div>
    <div class="conf-ctl" id="conf-ctl"></div>`.__raw;
  renderTiles(); renderControls();
}
function tile(id, name, stream, { me = false, muted = false, cid = null } = {}) {
  const hasVideo = stream && stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled) && !(me && conf.camOff && !conf.screen);
  return html`<div class="conf-tile" data-tile="${id}">
    ${hasVideo ? html`<video autoplay playsinline ${me ? 'muted' : ''} data-vid="${id}"></video>` : html`<div class="conf-avatar">${initials(name)}</div>${me ? '' : html`<audio autoplay data-aud="${id}"></audio>`}`}
    <div class="conf-name">${name}${me ? ' (you)' : ''} ${muted ? '🔇' : ''}
      ${!me && conf.moderator && cid ? html`<button class="btn sm ghost" data-cf="pmute" data-cid="${cid}">${muted ? 'Unmute' : 'Mute'}</button><button class="btn sm ghost" data-cf="kick" data-cid="${cid}">Remove</button>` : ''}</div></div>`;
}
function renderTiles() {
  const g = document.getElementById('conf-grid'); if (!g || !conf) return;
  const peers = [...conf.peers.values()];
  g.style.setProperty('--n', String(Math.min(4, Math.ceil(Math.sqrt(peers.length + 1)))));
  g.innerHTML = [tile('me', conf.transport.myName || 'You', conf.screen || conf.local, { me: true, muted: conf.muted }), ...peers.map((p) => tile(`p${p.cid}`, p.name, p.stream, { muted: p.muted, cid: p.cid }))].map((x) => x.__raw).join('')
    || '';
  const meV = g.querySelector('[data-vid="me"]'); if (meV) meV.srcObject = conf.screen || conf.local;
  for (const p of peers) {
    const v = g.querySelector(`[data-vid="p${p.cid}"]`); if (v && p.stream) v.srcObject = p.stream;
    const a = g.querySelector(`[data-aud="p${p.cid}"]`); if (a && p.stream) a.srcObject = p.stream;
  }
  if (!peers.length) g.insertAdjacentHTML('beforeend', '<div class="conf-wait muted">Waiting for others to join…</div>');
}
function renderControls() {
  const c = document.getElementById('conf-ctl'); if (!c || !conf) return;
  c.innerHTML = html`<button class="btn ${conf.muted ? 'on' : ''}" data-cf="mute">${conf.muted ? '🔇 Unmute' : '🎙️ Mute'}</button>
    ${conf.local.getVideoTracks().length ? html`<button class="btn ${conf.camOff ? 'on' : ''}" data-cf="cam">${conf.camOff ? '📷 Camera on' : '📷 Camera off'}</button><button class="btn ${conf.screen ? 'on' : ''}" data-cf="share">🖥️ ${conf.screen ? 'Stop sharing' : 'Share screen'}</button>` : ''}
    ${conf.transport.canHost ? html`<button class="btn ${conf.recording ? 'on' : ''}" data-cf="rec">⏺ ${conf.recording ? 'Stop recording' : 'Record'}</button><button class="btn" data-cf="invite">🔗 Invite guest</button>` : ''}
    <button class="btn danger" data-cf="leave">Leave</button>`.__raw;
}

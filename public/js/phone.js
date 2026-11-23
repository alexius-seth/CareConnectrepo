// CareConnect — softphone (multi-line WebRTC; Verto transport when the FreeSWITCH gateway is enabled)
// Lines, call waiting, hold with music, mute, blind & attended transfer, park, flip, DTMF, recording with consent,
// voicemail capture, supervisor listen/whisper/barge, intercom auto-answer, camp-on, distinctive ringtones.
import { html, S, api, post, toast, toastErr, sounds, presenceOf, icon, notifyDesktop, dur, audioCtx, modal, formData } from './core.js';
import { VertoClient } from './verto.js';
import { joinConference, onConfSignal, inConference } from './conference.js';

const lines = [];
let cur = -1;
const ui = { dial: '', collapsed: true, missed: 0, hint: '', keypad: false, consultFor: null, newCall: false };
let root, ringTimer = null, mic = null, verto = null, vertoState = 'off';
const sig = (body) => post('/api/rtc', { ...body, dev: S.cid });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const focused = () => lines[cur] || null;
const rtcConfig = () => ({ iceServers: S.iceServers || [] });

// ======================= audio plumbing =======================
async function ensureMic() {
  if (mic && mic.getAudioTracks().some((t) => t.readyState === 'live')) return mic;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch {
    toast('Microphone unavailable', 'Connecting in listen-only mode. Allow microphone access for two-way audio.', 2);
    const ac = audioCtx(); const d = ac.createMediaStreamDestination(); const o = ac.createOscillator(); const g = ac.createGain(); g.gain.value = 0; o.connect(g); g.connect(d); o.start();
    mic = d.stream;
  }
  return mic;
}
function releaseMicIfIdle() {
  if (lines.length || inConference()) return;
  mic?.getTracks().forEach((t) => t.stop()); mic = null;
}

// Music on hold: uploaded playlist (Admin → Music on hold) or a gentle synthesized melody.
let mohBus = null, mohEl = null, mohSynth = null, mohIdx = 0;
function mohSource() {
  const ac = audioCtx();
  if (mohBus) return mohBus;
  mohBus = ac.createGain(); mohBus.gain.value = 0.6;
  const files = S.moh?.files || [];
  if (files.length || S.moh?.stream) {
    mohEl = new Audio(); mohEl.crossOrigin = 'anonymous';
    const next = () => { mohEl.src = S.moh.stream || files[(S.moh.mode === 'random' ? Math.floor(Math.random() * files.length) : mohIdx++) % files.length]; return mohEl.play().catch(() => {}); };
    mohEl.onended = next; mohEl._next = next;
    ac.createMediaElementSource(mohEl).connect(mohBus);
  }
  return mohBus;
}
function mohPlay(on) {
  const ac = audioCtx(); mohSource();
  const anyHeld = on || lines.some((l) => l.held || l.state === 'parked');
  if (mohEl) { if (anyHeld) { if (mohEl.paused) (mohEl.src ? mohEl.play().catch(() => {}) : mohEl._next()); } else mohEl.pause(); return; }
  if (anyHeld && !mohSynth) {
    const notes = [523.25, 659.25, 783.99, 659.25, 587.33, 698.46, 880, 698.46];
    let i = 0;
    mohSynth = setInterval(() => {
      const o = ac.createOscillator(); const g = ac.createGain(); o.type = 'triangle'; o.frequency.value = notes[i++ % notes.length];
      g.gain.setValueAtTime(0, ac.currentTime); g.gain.linearRampToValueAtTime(0.08, ac.currentTime + 0.05); g.gain.linearRampToValueAtTime(0, ac.currentTime + 0.45);
      o.connect(g); g.connect(mohBus); o.start(); o.stop(ac.currentTime + 0.5);
    }, 500);
  } else if (!anyHeld && mohSynth) { clearInterval(mohSynth); mohSynth = null; }
}

/** Per-line outgoing mix: mic + music-on-hold + supervisor barge */
function buildGraph(l) {
  const ac = audioCtx();
  l.out = ac.createMediaStreamDestination();
  l.micGain = ac.createGain(); l.mohGain = ac.createGain(); l.mohGain.gain.value = 0; l.bargeGain = ac.createGain();
  l.micSrc = ac.createMediaStreamSource(mic); l.micSrc.connect(l.micGain); l.micGain.connect(l.out);
  mohSource().connect(l.mohGain); l.mohGain.connect(l.out); l.bargeGain.connect(l.out);
  return l.out.stream;
}
function applyGains(l) {
  if (!l.micGain) return;
  l.micGain.gain.value = l.muted || l.held ? 0 : 1;
  l.mohGain.gain.value = l.held ? 1 : 0;
  if (l.audioEl) l.audioEl.muted = !!l.held;
  mohPlay(false);
}

function waitIce(pc, ms = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', chk); resolve(); };
    const chk = () => pc.iceGatheringState === 'complete' && done();
    const t = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', chk);
  });
}
function newPc(l) {
  const pc = new RTCPeerConnection(rtcConfig());
  pc.ontrack = (e) => {
    if (e.track.kind === 'video') {
      l.remoteVideo = new MediaStream([e.track]);
      e.track.onmute = () => renderVideo(); e.track.onunmute = () => renderVideo(); e.track.onended = () => { l.remoteVideo = null; renderVideo(); };
      renderVideo(); return;
    }
    l.remote = e.streams[0];
    if (!l.audioEl) { l.audioEl = new Audio(); l.audioEl.autoplay = true; }
    l.audioEl.srcObject = l.remote; l.audioEl.play().catch(() => {});
    if (l.rec && !l.rec.remoteHooked) hookRecRemote(l);
  };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') { toast('Call media failed', 'The network path between devices could not be established (check TURN settings).', 3); hangupLine(l); } };
  return pc;
}

// ======================= lines =======================
function newLine(o) {
  const l = { id: null, dir: 'out', state: 'dialing', peer: null, label: '', kind: '', pc: null, startedAt: 0, muted: false, held: false, remoteHeld: false, remoteRec: false, rec: null, ...o };
  lines.push(l); cur = lines.length - 1; ui.newCall = false;
  return l;
}
function dropLine(l, { upload = true } = {}) {
  const i = lines.indexOf(l);
  if (i < 0) return;
  if (l.rec) stopRec(l, upload);
  if (l.vmRec) stopVoicemail(l, false);
  try { l.pc?.close(); } catch {}
  try { l.micSrc?.disconnect(); l.mohGain?.disconnect(); l.parkGain?.disconnect(); } catch {}
  if (l.audioEl) l.audioEl.srcObject = null;
  l.localVideo?.getTracks().forEach((t) => t.stop());
  if (l.monitor) endMonitorSession(l.monitor);
  lines.splice(i, 1);
  setTimeout(renderVideo, 0);
  if (ui.consultFor === l.id) ui.consultFor = null;
  cur = Math.min(Math.max(cur, 0), lines.length - 1);
  if (!lines.some((x) => x.state === 'incoming' || x.state === 'ringing')) stopRing();
  mohPlay(false);
  releaseMicIfIdle();
  render();
}
const lineById = (id) => lines.find((l) => l.id === id);

function startRing(l) {
  stopRing();
  if (lines.some((x) => x !== l && ['active', 'ringing', 'dialing'].includes(x.state))) { sounds.beep(); ringTimer = setInterval(() => sounds.beep(), 4000); return; } // call waiting
  const kind = l.ringKind || (l.verto ? 'external' : l.kind) || 'internal';
  const pattern = S.myCfg?.ringtones?.[kind] || { vip: 'triple', oncall: 'urgent', ringgroup: 'double', external: 'chirp', intercom: 'soft' }[kind] || 'classic';
  sounds.ring(pattern); ringTimer = setInterval(() => sounds.ring(pattern), 2200);
}
function startRingback() { stopRing(); sounds.ringback(); ringTimer = setInterval(() => sounds.ringback(), 3000); }
function stopRing() { clearInterval(ringTimer); ringTimer = null; }
function holdOthers(except) { for (const o of lines) if (o !== except && o.state === 'active' && !o.held) setHold(o, true); }

// ======================= dialing =======================
export async function dial(number, opts = {}) {
  number = String(number || '').trim();
  if (!number) return;
  if (verto && vertoState === 'ready' && !opts.token) return vertoDial(number);
  holdOthers(null);
  const l = newLine({ dir: 'out', state: 'dialing', label: `Dialing ${number}…`, number });
  ui.collapsed = false; ui.hint = ''; render();
  try {
    await ensureMic();
    l.pc = newPc(l);
    const stream = buildGraph(l);
    stream.getTracks().forEach((t) => l.pc.addTrack(t, stream));
    await l.pc.setLocalDescription(await l.pc.createOffer());
    await waitIce(l.pc);
    const r = await sig({ type: 'offer', to: number, sdp: l.pc.localDescription.sdp, token: opts.token, pin: opts.pin, second: lines.length > 1 });
    if (r.action) return handleAction(l, r, number);
    l.id = r.call_id; l.label = r.label; l.kind = r.kind; l.state = 'ringing';
    ui.hint = r.forwarded ? `Forwarded (${r.forwarded})` : r.ringing > 1 ? `Ringing ${r.ringing} phones` : 'Ringing…';
    if (!opts.token) startRingback();
    render();
  } catch (e) {
    dropLine(l, { upload: false });
    handleDialError(e, number, opts);
  }
}

function handleDialError(e, number, opts) {
  const code = e.data?.code;
  if (code === 'pin_required') {
    modal({ title: e.data?.room ? 'Conference PIN' : 'Authorization PIN', body: html`<form><p class="muted">${e.message}</p><label class="f">PIN<input type="password" name="pin" inputmode="numeric" autocomplete="off"></label></form>`,
      actions: [{ label: 'Cancel' }, { label: 'Continue', cls: 'primary', onClick: (w) => { dial(number, { ...opts, pin: formData(w).pin }); } }] });
    return;
  }
  if (code === 'busy') {
    const who = e.data?.toUser;
    modal({ title: `${who?.name || 'Extension'} is busy`, body: html`<p>${e.message}</p><p class="muted small">Camp-on rings you back automatically as soon as they hang up.</p>`,
      actions: [{ label: 'Cancel' },
        ...(e.data?.mailbox ? [{ label: 'Leave voicemail', onClick: () => { const l = newLine({ dir: 'out', state: 'voicemail', label: `Voicemail · ${who?.name}` }); startVoicemail(l, { mailbox: e.data.mailbox, name: who?.name, greeting: `${who?.name} is on another call. Please leave a message after the tone.` }); } }] : []),
        ...(e.data?.campon ? [{ label: 'Camp on', cls: 'primary', onClick: async () => { await post('/api/campon', { ext: who.ext }); toast('Camp-on set', `We'll ring you when ${who.name} is free.`); } }] : [])] });
    return;
  }
  toastErr(e);
}

async function handleAction(l, r, number) {
  switch (r.action) {
    case 'voicemail': try { l.pc?.close(); } catch {} l.pc = null; return startVoicemail(l, r);
    case 'voicemail_box': dropLine(l, { upload: false }); location.hash = '#/voicemail'; return;
    case 'conference': dropLine(l, { upload: false }); return joinConference(r, { send: (b) => post('/api/rtc', { ...b, dev: S.cid, room: r.room.ext }), iceServers: S.iceServers, myCid: S.cid, canHost: true, myName: S.me.name });
    case 'monitor':
      try { l.pc?.close(); } catch {} l.pc = null;
      Object.assign(l, { id: `mon-${r.mid}`, state: 'monitoring', label: `${r.mode === 'listen' ? 'Listening to' : r.mode === 'whisper' ? 'Whispering to' : 'Barged into'} ${r.agent.name}`, monitor: { mid: r.mid, mode: r.mode, role: 'supervisor' } });
      render(); return;
    case 'pickup': dropLine(l, { upload: false }); toast('Picking up', r.label); return;
    case 'wait': dropLine(l, { upload: false }); toast('Retrieving call', r.label); return;
    default: dropLine(l, { upload: false }); toast('Done', number);
  }
}

// ======================= voicemail (caller side) =======================
function speakAsync(text) {
  return new Promise((resolve) => {
    try {
      if (!('speechSynthesis' in window)) return setTimeout(resolve, 600);
      const u = new SpeechSynthesisUtterance(text); u.rate = 0.97; u.lang = 'en-US';
      const t = setTimeout(resolve, Math.min(15000, 900 + text.length * 75));
      u.onend = () => { clearTimeout(t); resolve(); };
      speechSynthesis.speak(u);
    } catch { resolve(); }
  });
}
const recMime = () => ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
async function startVoicemail(l, vm) {
  stopRing();
  Object.assign(l, { state: 'voicemail', label: `Voicemail · ${vm.name || ''}`, vm });
  ui.collapsed = false; render();
  await speakAsync(vm.greeting || `Please leave a message for ${vm.name} after the tone.`);
  if (!lines.includes(l)) return;
  if (vm.announceOnly) { toast('Message played', `${vm.name} is not taking messages right now.`); dropLine(l); return; }
  sounds.beep(); await sleep(600);
  try {
    await ensureMic();
    const mr = new MediaRecorder(mic, recMime() ? { mimeType: recMime() } : undefined);
    const chunks = []; mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    l.vmRec = { mr, chunks, t: Date.now() };
    mr.start(500);
    l.state = 'vm_recording'; l.startedAt = Date.now(); render();
    l.vmTimer = setTimeout(() => stopVoicemail(l, true), 120000);
  } catch (e) { toastErr(e); dropLine(l); }
}
function stopVoicemail(l, send) {
  const r = l.vmRec; if (!r) return;
  clearTimeout(l.vmTimer); l.vmRec = null;
  r.mr.onstop = async () => {
    if (!send || !r.chunks.length) return;
    const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' });
    try {
      const x = await fetch(`/api/voicemail?mailbox=${encodeURIComponent(l.vm.mailbox)}&duration=${Math.round((Date.now() - r.t) / 1000)}&mime=${encodeURIComponent(blob.type)}`, { method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' } });
      if (!x.ok) throw new Error('Voicemail upload failed');
      toast('Voicemail sent', `Your message for ${l.vm.name} was delivered.`);
    } catch (e) { toastErr(e); }
  };
  try { r.mr.stop(); } catch {}
  if (send) dropLine(l);
}

// ======================= recording (with consent indicator) =======================
function startRec(l) {
  if (l.rec || !window.MediaRecorder) return;
  const ac = audioCtx(); const dst = ac.createMediaStreamDestination();
  ac.createMediaStreamSource(mic).connect(dst);
  l.rec = { dst, chunks: [], t: Date.now(), remoteHooked: false };
  if (l.remote) hookRecRemote(l);
  const mr = new MediaRecorder(dst.stream, recMime() ? { mimeType: recMime() } : undefined);
  mr.ondataavailable = (e) => e.data.size && l.rec?.chunks.push(e.data);
  const chunks = l.rec.chunks;
  mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  mr.start(1000); l.rec.mr = mr;
  if (l.id && !l.verto) sig({ type: 'rec_state', call_id: l.id, on: true }).catch(() => {});
  render();
}
function hookRecRemote(l) { try { audioCtx().createMediaStreamSource(l.remote).connect(l.rec.dst); l.rec.remoteHooked = true; } catch {} }
function stopRec(l, upload = true) {
  const r = l.rec; if (!r) return;
  l.rec = null;
  r.mr.onstop = () => {
    if (!upload || !r.chunks.length) return;
    const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' });
    fetch(`/api/recordings?call=${encodeURIComponent(l.id || '')}&duration=${Math.round((Date.now() - r.t) / 1000)}&mime=${encodeURIComponent(blob.type)}`, { method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' } })
      .then((x) => { if (x.ok) toast('Recording saved', 'Find it under Recordings.'); });
  };
  try { r.mr.stop(); } catch {}
  if (l.id && !l.verto && lines.includes(l)) sig({ type: 'rec_state', call_id: l.id, on: false }).catch(() => {});
}

// ======================= answering & call control =======================
async function answerLine(l) {
  if (l.state !== 'incoming') return;
  stopRing(); holdOthers(l);
  l.state = 'connecting'; render();
  try {
    await ensureMic();
    l.pc = newPc(l);
    await l.pc.setRemoteDescription({ type: 'offer', sdp: l.offerSdp });
    const stream = buildGraph(l);
    stream.getTracks().forEach((t) => l.pc.addTrack(t, stream));
    await l.pc.setLocalDescription(await l.pc.createAnswer());
    await waitIce(l.pc);
    if (l.verto) await verto.answer(l.id, l.pc.localDescription.sdp);
    else await sig({ type: 'answer', call_id: l.id, sdp: l.pc.localDescription.sdp });
    l.state = 'active'; l.startedAt = Date.now(); ui.collapsed = false;
    if (l.replaces) { const old = lineById(l.replaces); if (old) dropLine(old); }
    render();
  } catch (e) { toastErr(e); dropLine(l, { upload: false }); }
}
async function rejectLine(l) { stopRing(); const id = l.id; const v = l.verto; dropLine(l, { upload: false }); if (v) verto.bye(id); else if (id) sig({ type: 'reject', call_id: id }).catch(() => {}); }
export async function hangupLine(l) {
  if (!l) return;
  if (l.state === 'vm_recording') return stopVoicemail(l, true);
  if (l.state === 'voicemail') { dropLine(l); return; }
  if (l.state === 'monitoring') { if (l.monitor) sig({ type: 'mon_end', mid: l.monitor.mid }).catch(() => {}); dropLine(l); return; }
  if (l.state === 'parked') { sig({ type: 'unpark' }).catch(() => {}); dropLine(l); return; }
  const id = l.id; const v = l.verto; const was = l.state;
  dropLine(l);
  if (!id) return;
  if (v) verto.bye(id);
  else sig({ type: was === 'incoming' ? 'reject' : 'hangup', call_id: id }).catch(() => {});
}
export const hangup = () => hangupLine(focused());
function setHold(l, on) {
  l.held = on; applyGains(l);
  if (l.verto) verto.hold(l.id, on).catch(() => {});
  else if (l.id) sig({ type: on ? 'hold' : 'unhold', call_id: l.id }).catch(() => {});
  render();
}
async function blindTransfer(l) {
  const to = prompt('Blind transfer — extension, ring group, on-call (8+dept) or outside number:');
  if (!to) return;
  try {
    if (l.verto) await verto.transfer(l.id, to);
    else await sig({ type: 'transfer', call_id: l.id, to });
    dropLine(l);
    toast('Call transferred', `Sent to ${to}`);
  } catch (e) { toastErr(e); }
}
function consult(l) {
  setHold(l, true);
  ui.consultFor = l.id; ui.newCall = true; ui.dial = ''; ui.hint = `Consulting — ${l.peer?.name || l.label} is on hold`;
  render();
}
async function completeTransfer(consultLine) {
  const held = lineById(ui.consultFor);
  if (!held) return;
  try {
    if (held.verto) { await verto.transfer(held.id, consultLine.number || consultLine.peer?.ext); await verto.bye(consultLine.id); }
    else await sig({ type: 'att_transfer', call_id: held.id, consult_id: consultLine.id });
    ui.consultFor = null;
    dropLine(held, { upload: true }); dropLine(consultLine, { upload: true });
    toast('Transfer complete', 'The two parties are now connected.');
  } catch (e) { toastErr(e); }
}
async function park(l) {
  try {
    if (l.verto) { await verto.transfer(l.id, '700'); dropLine(l); toast('Call parked', 'Listen for the announced slot (7001–7009).'); return; }
    const r = await sig({ type: 'park', call_id: l.id });
    dropLine(l);
    toast(`Parked in ${r.slot}`, `Dial ${r.slot} from any phone to pick it up.`);
  } catch (e) { toastErr(e); }
}
function sendDtmf(l, d) {
  if (!l) return;
  if (l.verto) return verto.dtmf(l.id, d);
  const sender = l.pc?.getSenders().find((s) => s.track?.kind === 'audio');
  try { sender?.dtmf?.insertDTMF(d, 120, 60); } catch {}
}

// ======================= video & screen share in 1:1 calls =======================
async function renegotiate(l) {
  await l.pc.setLocalDescription(await l.pc.createOffer());
  await waitIce(l.pc);
  await sig({ type: 'renego', call_id: l.id, sdp: l.pc.localDescription.sdp, video: !!l.localVideo });
}
async function toggleVideo(l, screen = false) {
  if (l.verto) return toast('Video', 'Video over the PBX gateway is available in conference rooms.', 2);
  try {
    if (l.localVideo && (!screen || l.screen)) { // turn off
      l.localVideo.getTracks().forEach((t) => t.stop());
      const snd = l.pc.getSenders().find((x) => x.track?.kind === 'video');
      if (snd) l.pc.removeTrack(snd);
      l.localVideo = null; l.screen = false;
    } else {
      const stream = screen ? await navigator.mediaDevices.getDisplayMedia({ video: true }) : await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
      const track = stream.getVideoTracks()[0];
      const existing = l.pc.getSenders().find((x) => x.track?.kind === 'video');
      if (existing) { await existing.replaceTrack(track); l.localVideo?.getTracks().forEach((t) => t.stop()); l.localVideo = stream; l.screen = screen; renderVideo(); render(); return; }
      l.localVideo = stream; l.screen = screen;
      l.pc.addTrack(track, stream);
      track.onended = () => { if (l.localVideo === stream) toggleVideo(l, screen); };
    }
    await renegotiate(l);
  } catch (e) { toastErr(e.name === 'NotAllowedError' ? new Error('Camera / screen access was blocked.') : e); }
  renderVideo(); render();
}
function renderVideo() {
  let box = document.getElementById('call-video');
  const l = lines.find((x) => x.state === 'active' && (x.remoteVideo || x.localVideo));
  if (!l) { box?.remove(); return; }
  if (!box) {
    box = document.createElement('div'); box.id = 'call-video'; box.className = 'call-video';
    box.innerHTML = '<video class="rv" autoplay playsinline></video><video class="lv" autoplay playsinline muted></video><div class="cv-bar"><span class="cv-name"></span><button class="btn sm" data-cv="off">Stop my video</button><button class="btn sm" data-cv="min">▭</button></div>';
    box.addEventListener('click', (e) => { const b = e.target.closest('[data-cv]'); if (!b) return; if (b.dataset.cv === 'min') box.classList.toggle('min'); else { const ln = lines.find((x) => x.localVideo); if (ln) toggleVideo(ln, ln.screen); } });
    document.body.appendChild(box);
  }
  const rv = box.querySelector('.rv'); const lv = box.querySelector('.lv');
  if (rv.srcObject !== l.remoteVideo) rv.srcObject = l.remoteVideo || null;
  if (lv.srcObject !== l.localVideo) lv.srcObject = l.localVideo || null;
  rv.style.display = l.remoteVideo ? '' : 'none'; lv.style.display = l.localVideo ? '' : 'none';
  box.querySelector('[data-cv="off"]').style.display = l.localVideo ? '' : 'none';
  box.querySelector('.cv-name').textContent = `${l.peer?.name || l.label}${l.screen ? ' · sharing your screen' : ''}`;
}

// ======================= supervisor monitoring =======================
async function agentMonitorStart(m) {
  const l = lines.find((x) => x.state === 'active');
  if (!l) return sig({ type: 'mon_end', mid: m.mid }).catch(() => {});
  const ac = audioCtx();
  const mix = ac.createMediaStreamDestination();
  ac.createMediaStreamSource(mic).connect(mix);
  if (l.remote) ac.createMediaStreamSource(l.remote).connect(mix);
  const pc = new RTCPeerConnection(rtcConfig());
  mix.stream.getTracks().forEach((t) => pc.addTrack(t, mix.stream));
  const session = { mid: m.mid, mode: m.mode, role: 'agent', pc, line: l, sup: m.supervisor };
  pc.ontrack = (e) => { session.supStream = e.streams[0]; routeSupervisor(session); };
  l.monitor = session;
  await pc.setLocalDescription(await pc.createOffer()); await waitIce(pc);
  await sig({ type: 'mon_offer', mid: m.mid, sdp: pc.localDescription.sdp });
}
function routeSupervisor(s) {
  if (!s.supStream) return;
  if (!s.el) { s.el = new Audio(); s.el.autoplay = true; }
  s.el.srcObject = s.supStream; s.el.muted = s.mode === 'listen';
  try { s.bargeSrc?.disconnect(); } catch {}
  if (s.mode === 'barge') { s.bargeSrc = audioCtx().createMediaStreamSource(s.supStream); s.bargeSrc.connect(s.line.bargeGain); }
}
async function supervisorAnswer(m) {
  const l = lines.find((x) => x.monitor?.mid === m.mid);
  if (!l) return;
  await ensureMic();
  const ac = audioCtx();
  const pc = new RTCPeerConnection(rtcConfig());
  l.monitor.pc = pc;
  const g = ac.createGain(); g.gain.value = l.monitor.mode === 'listen' ? 0 : 1;
  const dst = ac.createMediaStreamDestination(); ac.createMediaStreamSource(mic).connect(g); g.connect(dst);
  l.monitor.gain = g;
  dst.stream.getTracks().forEach((t) => pc.addTrack(t, dst.stream));
  pc.ontrack = (e) => { if (!l.audioEl) { l.audioEl = new Audio(); l.audioEl.autoplay = true; } l.audioEl.srcObject = e.streams[0]; l.audioEl.play().catch(() => {}); };
  await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
  await pc.setLocalDescription(await pc.createAnswer()); await waitIce(pc);
  await sig({ type: 'mon_answer', mid: m.mid, sdp: pc.localDescription.sdp });
  l.startedAt = Date.now(); render();
}
async function setMonitorMode(l, mode) {
  try {
    await sig({ type: 'mon_mode', mid: l.monitor.mid, mode });
    l.monitor.mode = mode; if (l.monitor.gain) l.monitor.gain.gain.value = mode === 'listen' ? 0 : 1;
    l.label = l.label.replace(/^(Listening to|Whispering to|Barged into)/, { listen: 'Listening to', whisper: 'Whispering to', barge: 'Barged into' }[mode]);
    render();
  } catch (e) { toastErr(e); }
}
function endMonitorSession(s) { try { s.pc?.close(); } catch {} try { s.bargeSrc?.disconnect(); } catch {} if (s.el) s.el.srcObject = null; }

// ======================= signalling from the server =======================
export async function onSignal(m) {
  if (m.type?.startsWith('conf_')) return onConfSignal(m);
  switch (m.type) {
    case 'offer': {
      if (lineById(m.call_id)) return;
      const l = newLine({ dir: 'in', state: 'incoming', id: m.call_id, peer: m.from, label: m.label, kind: m.kind, offerSdp: m.sdp, ringKind: m.ringKind, autoAnswer: !!m.autoAnswer, replaces: m.replaces || null, waiting: lines.length > 0 });
      ui.collapsed = false;
      if (m.autoAnswer) { if (m.kind === 'intercom') sounds.beep(); render(); return answerLine(l); }
      startRing(l); render();
      notifyDesktop(`Incoming call — ${m.from?.name}`, m.kind === 'ringgroup' ? `via ${m.label}` : m.kind === 'oncall' ? 'ON-CALL line' : `Ext ${m.from?.ext}`);
      return;
    }
    case 'answer': {
      const l = lineById(m.call_id); if (!l || !l.pc) return;
      stopRing();
      await l.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
      l.state = 'active'; l.startedAt = Date.now(); l.peer = m.by;
      if (m.record || S.myCfg?.record_policy === 'always') { startRec(l); toast('Call recording on', 'This call is recorded per hospital policy.'); }
      render(); return;
    }
    case 'cancel': {
      const l = lineById(m.call_id); if (!l) return;
      if (l.dir === 'out' && l.state === 'ringing') toast('No answer', m.reason === 'declined' ? 'The call was declined.' : 'Nobody picked up.', 2);
      else if (m.reason === 'answered_elsewhere' && l.dir === 'in') toast('Answered elsewhere', l.label);
      dropLine(l, { upload: false }); return;
    }
    case 'hangup': {
      if (!m.call_id) { const p = lines.find((x) => x.state === 'parked'); if (p) dropLine(p); return; }
      const l = lineById(m.call_id); if (!l) return;
      sounds.chime(); dropLine(l); return;
    }
    case 'hold': case 'unhold': { const l = lineById(m.call_id); if (l) { l.remoteHeld = m.type === 'hold'; render(); } return; }
    case 'renego': {
      const l = lineById(m.call_id); if (!l?.pc) return;
      await l.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await l.pc.setLocalDescription(await l.pc.createAnswer()); await waitIce(l.pc);
      await sig({ type: 'renego_answer', call_id: l.id, sdp: l.pc.localDescription.sdp });
      if (m.video && !l.localVideo) toast(`${l.peer?.name || 'Caller'} turned on video`, 'Tap 🎥 Video to share your camera too.');
      if (!m.video) { l.remoteVideo = null; }
      renderVideo(); render(); return;
    }
    case 'renego_answer': { const l = lineById(m.call_id); if (l?.pc) await l.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); return; }
    case 'rec_state': { const l = lineById(m.call_id); if (l) { l.remoteRec = !!m.on; if (m.on) toast('Recording', `${l.peer?.name || 'The other party'} is recording this call.`, 2); render(); } return; }
    case 'transfer': { const l = lineById(m.call_id); if (l) dropLine(l); toast('Transferring you', `${m.by?.name} is transferring you to ${m.label}`); setTimeout(() => dial(m.to), 300); return; }
    case 'redirect': {
      const l = m.call_id ? lineById(m.call_id) : lines.find((x) => x.state === 'parked');
      if (l) dropLine(l, { upload: true });
      if (m.label) toast('Connecting', m.label);
      setTimeout(() => dial(m.to, { token: m.token }), 150); return;
    }
    case 'redirect_dial': { const l = lineById(m.call_id); if (l) dropLine(l, { upload: false }); toast('Forwarding', m.label); setTimeout(() => dial(m.to), 300); return; }
    case 'voicemail': { const l = lineById(m.call_id); if (!l) return; stopRing(); try { l.pc?.close(); } catch {} l.pc = null; return startVoicemail(l, m); }
    case 'parked': {
      const l = lineById(m.call_id); if (!l) return;
      try { l.pc?.close(); } catch {} l.pc = null;
      Object.assign(l, { state: 'parked', slot: m.slot, label: `Parked by ${m.by?.name} in ${m.slot}` });
      const ac = audioCtx(); l.parkGain = ac.createGain(); mohSource().connect(l.parkGain); l.parkGain.connect(ac.destination); mohPlay(true);
      render(); return;
    }
    case 'mon_start': return agentMonitorStart(m);
    case 'mon_offer': return supervisorAnswer(m);
    case 'mon_answer': { const l = lines.find((x) => x.monitor?.mid === m.mid); if (l?.monitor?.pc) await l.monitor.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); return; }
    case 'mon_mode': { const l = lines.find((x) => x.monitor?.mid === m.mid); if (l) { l.monitor.mode = m.mode; routeSupervisor(l.monitor); } return; }
    case 'mon_end': {
      const l = lines.find((x) => x.monitor?.mid === m.mid);
      if (!l) return;
      if (l.monitor.role === 'supervisor') { toast('Monitoring ended', m.reason === 'call_ended' ? 'The call has ended.' : ''); dropLine(l); }
      else { endMonitorSession(l.monitor); l.monitor = null; }
      return;
    }
    default:
  }
}
export function onMissed(m) { ui.missed++; toast('Missed call', `${m.from?.name || 'Someone'} (${m.from?.ext || ''}) tried to reach you`, 2); render(); }
export function onCampon(m) {
  sounds.ring('triple');
  modal({ title: `${m.name} is free now`, body: html`<p>Your camp-on request: ${m.name} (${m.ext}) just finished their call.</p>`,
    actions: [{ label: 'Not now' }, { label: `Call ${m.name}`, cls: 'ok', onClick: () => { dial(m.ext); } }] });
}
export const inCall = () => lines.length > 0;

// ======================= Verto (FreeSWITCH) transport =======================
export async function initTransport() {
  if (verto) { verto.close(); verto = null; vertoState = 'off'; }
  if (S.mediaMode !== 'freeswitch' || !S.verto?.url) { render(); return; }
  const cfg = S.myCfg || await api('/api/me/settings');
  verto = new VertoClient({
    url: S.verto.url, login: `${S.me.ext}@${S.verto.domain}`, passwd: cfg.sip_password,
    onState: (st, msg) => { vertoState = st; if (st === 'error') toast('PBX connection', msg || 'Could not reach FreeSWITCH', 2); render(); },
    onInvite: (p) => {
      const l = newLine({ dir: 'in', state: 'incoming', id: p.callID, verto: true, peer: { name: p.caller_id_name, ext: p.caller_id_number }, label: p.caller_id_name || p.caller_id_number, offerSdp: p.sdp, ringKind: 'external' });
      ui.collapsed = false; startRing(l); render(); notifyDesktop(`Incoming call — ${l.label}`, p.caller_id_number);
    },
    onMedia: async (p) => { const l = lineById(p.callID); if (l?.pc && !l.remoteSet) { l.remoteSet = true; await l.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp }); stopRing(); } },
    onAnswer: async (p) => {
      const l = lineById(p.callID); if (!l) return;
      if (p.sdp && !l.remoteSet) { l.remoteSet = true; await l.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp }); }
      stopRing(); l.state = 'active'; l.startedAt = Date.now(); if (S.myCfg?.record_policy === 'always') startRec(l); render();
    },
    onBye: (p) => { const l = lineById(p.callID); if (l) { sounds.chime(); dropLine(l); } },
  });
  verto.connect();
}
async function vertoDial(number) {
  holdOthers(null);
  const l = newLine({ dir: 'out', state: 'dialing', label: `Calling ${number}…`, number, verto: true, id: crypto.randomUUID(), peer: { name: number, ext: number } });
  ui.collapsed = false; render();
  try {
    await ensureMic();
    l.pc = newPc(l);
    const stream = buildGraph(l); stream.getTracks().forEach((t) => l.pc.addTrack(t, stream));
    await l.pc.setLocalDescription(await l.pc.createOffer()); await waitIce(l.pc);
    await verto.invite(l.id, number, l.pc.localDescription.sdp, S.me.name, S.me.ext);
    l.state = 'ringing'; startRingback(); render();
  } catch (e) { dropLine(l, { upload: false }); toastErr(e); }
}

// ======================= UI =======================
function suggestions(q) {
  if (!q || /^[0-9*#+]+$/.test(q)) return [];
  const s = q.toLowerCase();
  const people = S.users.filter((u) => u.id !== S.me.id && (u.name.toLowerCase().includes(s) || (u.title || '').toLowerCase().includes(s))).slice(0, 4)
    .map((u) => ({ n: u.ext, l: u.name, sub: u.title, p: presenceOf(u.id) }));
  const depts = S.departments.filter((d) => d.name.toLowerCase().includes(s)).slice(0, 2)
    .flatMap((d) => [{ n: d.ext, l: d.name, sub: 'Ring group' }, { n: `8${d.ext}`, l: `On-call · ${d.name}`, sub: 'On-call line' }]);
  const pb = (S.phonebook || []).filter((p) => p.name.toLowerCase().includes(s)).slice(0, 3).map((p) => ({ n: p.number, l: p.name, sub: p.company || 'Phonebook' }));
  return [...people, ...depts, ...pb].slice(0, 6);
}
const stateText = (l) => ({ dialing: 'Dialing…', ringing: 'Ringing…', incoming: l.waiting ? 'Call waiting' : 'Incoming', connecting: 'Connecting…', active: l.held ? 'On hold' : 'Connected',
  voicemail: 'Playing greeting…', vm_recording: 'Recording message', parked: `Parked · ${l.slot}`, monitoring: 'Monitoring' }[l.state] || l.state);

function lineView(l) {
  const who = l.peer ? html`<div class="nm">${l.peer.name}</div><div class="muted small">${l.peer.ext ? `Ext ${l.peer.ext}` : ''}${l.kind === 'ringgroup' ? html` · via ${l.label}` : ''}${l.kind === 'oncall' ? ' · On-call line' : ''}${l.kind === 'intercom' ? ' · Intercom' : ''}</div>`
    : html`<div class="nm">${l.label}</div>`;
  const badge = html`<span class="badge ${(l.state === 'active' && !l.held) || l.state === 'incoming' ? 'ok' : l.held ? 'warn' : 'info'}">${stateText(l)}${l.startedAt && ['active', 'vm_recording', 'monitoring'].includes(l.state) ? html` · <span class="mono" data-since="${l.startedAt}">${dur((Date.now() - l.startedAt) / 1000)}</span>` : ''}</span>`;
  const extra = html`${l.rec ? html` <span class="badge bad">● REC</span>` : ''}${l.remoteRec ? html` <span class="badge warn">Being recorded</span>` : ''}${l.remoteHeld ? html` <span class="badge warn">On hold by them</span>` : ''}${l.monitor && l.monitor.role === 'agent' && l.monitor.mode !== 'listen' ? html` <span class="badge info">Supervisor ${l.monitor.mode}</span>` : ''}`;
  if (l.state === 'incoming') {
    return html`<div class="call-who">${badge}<div style="height:8px"></div>${who}</div>
      <div class="row"><button class="btn danger lg grow" data-ph="reject">Decline</button><button class="btn ok lg grow" data-ph="answer">${l.waiting ? 'Hold & answer' : 'Answer'}</button></div>`;
  }
  if (l.state === 'vm_recording') {
    return html`<div class="call-who">${badge}<div style="height:8px"></div><div class="nm">${l.label}</div><div class="muted small">Speak after the tone — up to 2 minutes</div></div>
      <div class="row"><button class="btn lg grow" data-ph="vmcancel">Discard</button><button class="btn ok lg grow" data-ph="hangup">Send message</button></div>`;
  }
  if (l.state === 'monitoring') {
    const md = l.monitor?.mode;
    return html`<div class="call-who">${badge}<div style="height:8px"></div><div class="nm">${l.label}</div></div>
      <div class="call-actions">${['listen', 'whisper', 'barge'].map((x) => html`<button class="btn ${md === x ? 'on' : ''}" data-ph="mon" data-mode="${x}">${x[0].toUpperCase() + x.slice(1)}</button>`)}</div>
      <button class="btn danger lg" style="width:100%;margin-top:8px" data-ph="hangup">${icon('hang')} Stop monitoring</button>`;
  }
  if (l.state === 'active' || l.state === 'connecting') {
    const canComplete = ui.consultFor && lineById(ui.consultFor) && l.id !== ui.consultFor && l.state === 'active';
    return html`<div class="call-who">${badge}${extra}<div style="height:8px"></div>${who}</div>
      ${ui.keypad ? html`<div class="keypad">${'123456789*0#'.split('').map((k) => html`<button class="key" data-dtmf="${k}">${k}</button>`)}</div>` : ''}
      <div class="call-actions">
        <button class="btn ${l.muted ? 'on' : ''}" data-ph="mute">${icon('mic')}${l.muted ? 'Unmute' : 'Mute'}</button>
        <button class="btn ${l.held ? 'on' : ''}" data-ph="hold">${icon('pause')}${l.held ? 'Resume' : 'Hold'}</button>
        <button class="btn ${ui.keypad ? 'on' : ''}" data-ph="keypad">⌗<span>Keypad</span></button>
        <button class="btn" data-ph="transfer">${icon('transfer')}Transfer</button>
        <button class="btn" data-ph="consult">👥<span>Consult</span></button>
        <button class="btn" data-ph="park">🅿️<span>Park</span></button>
        <button class="btn ${l.rec ? 'on' : ''}" data-ph="record">⏺<span>${l.rec ? 'Stop rec' : 'Record'}</span></button>
        <button class="btn" data-ph="newcall">➕<span>Add call</span></button>
        ${l.verto ? '' : html`<button class="btn ${l.localVideo && !l.screen ? 'on' : ''}" data-ph="video">🎥<span>${l.localVideo && !l.screen ? 'Stop video' : 'Video'}</span></button>
        <button class="btn ${l.screen ? 'on' : ''}" data-ph="share">🖥️<span>${l.screen ? 'Stop share' : 'Share'}</span></button>`}
        ${canComplete ? html`<button class="btn ok" data-ph="complete">✅<span>Complete</span></button>` : html`<span></span>`}
      </div>
      <button class="btn danger lg" style="width:100%;margin-top:8px" data-ph="hangup">${icon('hang')} Hang up</button>`;
  }
  if (l.state === 'parked') return html`<div class="call-who">${badge}<div style="height:8px"></div><div class="nm">${l.label}</div><div class="muted small">You're on hold — someone will pick up shortly</div></div>
    <button class="btn danger lg" style="width:100%" data-ph="hangup">${icon('hang')} Hang up</button>`;
  return html`<div class="call-who">${badge}<div style="height:8px"></div>${who}<div class="muted small">${ui.hint}</div></div>
    <button class="btn danger lg" style="width:100%" data-ph="hangup">${icon('hang')} Cancel</button>`;
}

function dialer() {
  const keys = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', 'OPER'], ['#', '']];
  const sugg = suggestions(ui.dial);
  const me = S.presence[S.me.id];
  const elsewhere = me?.inCall && !lines.length && S.activeCalls.find((c) => c.state === 'active' && (c.caller?.id === S.me.id || c.callee?.id === S.me.id));
  return html`${elsewhere ? html`<button class="btn" style="width:100%;margin-bottom:8px" data-ph="flip" data-id="${elsewhere.uuid}">📲 Move my call to this device</button>` : ''}
    <input class="dial-display" id="ph-dial" type="text" inputmode="tel" autocomplete="off" placeholder="Ext, name, dept or number" value="${ui.dial}" aria-label="Number to dial">
    ${sugg.length ? html`<div class="stack" style="gap:4px;margin-top:8px">${sugg.map((x) => html`<button class="ext" data-ph-call="${x.n}">
        ${x.p ? html`<span class="dot ${x.p.cls}"></span>` : ''}<span class="grow"><div class="n">${x.l}</div><div class="s">${x.sub || ''}</div></span><span class="mono small">${x.n}</span></button>`)}</div>`
    : html`<div class="keypad">${keys.map(([k, s]) => html`<button class="key" data-key="${k}">${k}<small>${s}</small></button>`)}</div>`}
    <div class="row"><button class="btn ghost" data-ph="back" aria-label="Delete">⌫</button>${lines.length ? html`<button class="btn ghost" data-ph="closedialer">Back</button>` : ''}<button class="btn ok lg grow" data-ph="call">${icon('phone')} Call</button></div>
    <div class="dial-hint">${ui.hint || (vertoState === 'ready' ? 'Connected to PBX — outside lines available' : 'Tip: 8+dept = on-call · *8 pickup · 7500 conference')}</div>`;
}

export function render() {
  if (!root || !S.me) return;
  const p = presenceOf(S.me.id);
  const l = focused();
  const head = l ? stateText(l) : p.label;
  const expanded = !(ui.collapsed && !lines.length);
  root.className = `phone ${expanded ? '' : 'collapsed'} ${lines.some((x) => x.state === 'incoming') ? 'ringing' : ''}`;
  const hadFocus = document.activeElement?.id === 'ph-dial';
  const showDialer = !lines.length || ui.newCall;
  root.innerHTML = html`<div class="phone-h" data-ph="toggle">
      ${icon('phone')}<div class="grow"><b>Ext ${S.me.ext}</b> <span class="st">· ${head}${vertoState === 'ready' ? ' · PBX' : ''}</span></div>
      ${ui.missed ? html`<span class="badge solid" title="Missed calls">${ui.missed} missed</span>` : ''}
      <span aria-hidden="true">${expanded ? '▾' : '▴'}</span></div>
    <div class="phone-b">
      ${lines.length > 1 ? html`<div class="row wrap" style="margin-bottom:8px">${lines.map((x, i) => html`<button class="btn sm ${i === cur && !ui.newCall ? 'primary' : ''}" data-line="${i}">L${i + 1} · ${(x.peer?.name || x.label || '').slice(0, 14)} ${x.held ? '⏸' : x.state === 'incoming' ? '🔔' : ''}</button>`)}</div>` : ''}
      ${showDialer ? dialer() : lineView(l)}
    </div>`.__raw;
  if (hadFocus) { const i = document.getElementById('ph-dial'); i?.focus(); i?.setSelectionRange(i.value.length, i.value.length); }
}

export function mount(el) {
  root = el;
  el.addEventListener('click', (e) => {
    const k = e.target.closest('[data-key]'); if (k) { ui.dial += k.dataset.key; ui.hint = ''; render(); return; }
    const d = e.target.closest('[data-dtmf]'); if (d) { sendDtmf(focused(), d.dataset.dtmf); return; }
    const c = e.target.closest('[data-ph-call]'); if (c) { dial(c.dataset.phCall); ui.dial = ''; return; }
    const ln = e.target.closest('[data-line]'); if (ln) { cur = Number(ln.dataset.line); ui.newCall = false; render(); return; }
    const a = e.target.closest('[data-ph]'); if (!a) return;
    const l = focused();
    switch (a.dataset.ph) {
      case 'toggle': if (!lines.length) { ui.collapsed = !ui.collapsed; ui.missed = 0; render(); if (!ui.collapsed) setTimeout(() => document.getElementById('ph-dial')?.focus(), 0); } return;
      case 'call': { const s = suggestions(ui.dial); dial(s.length ? s[0].n : ui.dial); ui.dial = ''; return; }
      case 'back': ui.dial = ui.dial.slice(0, -1); render(); return;
      case 'closedialer': ui.newCall = false; if (ui.consultFor) { const h = lineById(ui.consultFor); ui.consultFor = null; if (h) setHold(h, false); } ui.hint = ''; render(); return;
      case 'newcall': ui.newCall = true; ui.dial = ''; if (l?.state === 'active' && !l.held) setHold(l, true); render(); return;
      case 'answer': return answerLine(l);
      case 'reject': return rejectLine(l);
      case 'hangup': return hangupLine(l);
      case 'vmcancel': stopVoicemail(l, false); dropLine(l); return;
      case 'mute': l.muted = !l.muted; applyGains(l); render(); return;
      case 'hold': if (l.held) holdOthers(l); return setHold(l, !l.held);
      case 'keypad': ui.keypad = !ui.keypad; render(); return;
      case 'transfer': return blindTransfer(l);
      case 'consult': return consult(l);
      case 'complete': return completeTransfer(l);
      case 'park': return park(l);
      case 'video': return toggleVideo(l, false);
      case 'share': return toggleVideo(l, true);
      case 'record': if (l.rec) { stopRec(l, true); render(); } else startRec(l); return;
      case 'mon': return setMonitorMode(l, a.dataset.mode);
      case 'flip': return sig({ type: 'flip', call_id: a.dataset.id }).then(() => toast('Moving call', 'Your call will continue on this device.')).catch(toastErr);
      default:
    }
  });
  el.addEventListener('input', (e) => { if (e.target.id === 'ph-dial') { ui.dial = e.target.value; ui.hint = ''; render(); } });
  el.addEventListener('keydown', (e) => { if (e.target.id === 'ph-dial' && e.key === 'Enter') { const s = suggestions(ui.dial); dial(s.length ? s[0].n : ui.dial); ui.dial = ''; } });
  render();
}
export const phoneState = () => ({ lines, ui });

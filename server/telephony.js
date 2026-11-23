// CareConnect — telephony brain (browser WebRTC engine).
// Dial plan, forwarding, call waiting, ring groups (ring-all / hunt), on-call, Boss-Secretary, intercom, pickup, park,
// blind/attended transfer, call flip, supervisor listen/whisper/barge, mesh conferences, camp-on, voicemail fallback, CDR.
import crypto from 'node:crypto';
import { all, one, run, insert, getNum, getSetting, audit } from './db.js';
import { bus } from './bus.js';
import { can } from './constants.js';
import * as F from './features.js';
import { sipOnline, extInCall } from './pbx/state.js';

const calls = new Map();     // uuid -> live call
const tokens = new Map();    // redirect token -> { targetUid, targetDev, autoAnswer, replaces, label, expires, notifyOnExpire }
const parks = new Map();     // slot -> { uid, dev, peer, by, byName, t }
const monitors = new Map();  // mid -> { supUid, supDev, agentUid, agentDev, callUuid, mode }
const confs = new Map();     // ext -> { room, members: Map(cid -> member), started, dbId }
const PARK_SLOTS = ['7001', '7002', '7003', '7004', '7005', '7006', '7007', '7008', '7009'];

export const userLabel = (u) => (u ? `${u.name} (${u.ext})` : '');
const pub = (u) => u && ({ id: u.id, name: u.name, ext: u.ext, title: u.title });
const getUser = (id) => (id > 0 ? one('SELECT * FROM users WHERE id=?', id) : null);
const parseJson = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };

// ======================= state queries =======================
export function userInCall(uid) {
  for (const c of calls.values()) {
    if (c.state === 'active' && (c.caller === uid || c.callee === uid)) return true;
    if (c.state === 'ringing' && c.caller === uid) return true;
  }
  for (const r of confs.values()) for (const m of r.members.values()) if (m.uid === uid) return true;
  for (const p of parks.values()) if (p.uid === uid) return true;
  return false;
}
export function presence() {
  const online = bus.onlineUsers();
  const out = {};
  for (const u of all('SELECT id, status, ext FROM users WHERE active=1')) {
    const sip = sipOnline(u.ext);
    out[u.id] = { online: online.has(u.id) || sip, status: u.status, inCall: userInCall(u.id) || extInCall(u.ext), devices: (online.has(u.id) ? bus.devicesOf(u.id).length : 0), sip };
  }
  return out;
}
let presenceTimer = null;
export const broadcastPresence = () => {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => { bus.publish('presence', presence()); checkCampons(); }, 30);
};
export function activeCalls() {
  const users = Object.fromEntries(all('SELECT id,name,ext FROM users').map((u) => [u.id, u]));
  return [...calls.values()].map((c) => ({
    uuid: c.uuid, state: c.state, kind: c.kind, label: c.label, started: c.started, answered: c.answered, recording: !!c.recording,
    caller: users[c.caller] || c.callerGuest || null, callee: c.callee ? users[c.callee] : null, ringing: c.targets.size,
  }));
}
export const parksState = () => [...parks].map(([slot, p]) => ({ slot, t: p.t, name: getUser(p.uid)?.name, by: p.byName }));
export const confsState = () => [...confs].map(([ext, r]) => ({ ext, name: r.room.name, video: !!r.room.video, started: r.started,
  members: [...r.members.values()].map((m) => ({ cid: m.cid, uid: m.uid, name: m.name, muted: m.muted, guest: !!m.guest, moderator: !!m.moderator })) }));
const pushActive = () => { bus.publish('calls_active', { calls: activeCalls(), parks: parksState(), confs: confsState() }); broadcastPresence(); };

export function oncallNow(deptId, at = Date.now()) {
  return one(`SELECT o.*, u.name, u.ext FROM oncall o JOIN users u ON u.id=o.user_id
              WHERE o.dept_id=? AND o.starts<=? AND o.ends>? ORDER BY o.starts DESC LIMIT 1`, deptId, at, at);
}
const available = (u, online) => online.has(u.id) && u.status !== 'dnd' && !userInCall(u.id);

// ======================= dial plan =======================
/** Resolve what a dialed string means. Pure decision — does not change state. */
export function resolveDial(dialRaw, caller, opts = {}, depth = 0) {
  const dial = String(dialRaw || '').replace(/[^0-9*#+]/g, '');
  if (!dial) return { error: 'empty', message: 'Enter a number to dial.' };
  if (depth > 3) return { error: 'loop', message: 'Forwarding loop detected.' };
  // In FreeSWITCH mode reachability is decided by FreeSWITCH (registrations / bridge result), so everyone counts as reachable here.
  const online = opts.fs ? new Set(all('SELECT id FROM users WHERE active=1').map((u) => u.id)) : bus.onlineUsers();

  // ---- feature codes ----
  if (dial === '0' || dial === '*0') {
    const ops = all("SELECT * FROM users WHERE role='operator' AND active=1").filter((u) => u.id !== caller.id && available(u, online));
    if (!ops.length) return { error: 'no_agents', message: 'No switchboard operator is available right now.' };
    return { targets: ops.map((u) => u.id), label: 'Switchboard Operator', kind: 'ringgroup' };
  }
  if (dial === '*97') return { action: 'voicemail_box', mailbox: `user:${caller.id}` };
  if (dial.startsWith('*98')) { const mb = F.mailboxFor(dial.slice(3)); return mb ? { action: 'voicemail_box', mailbox: mb } : { error: 'not_found', message: 'Unknown mailbox.' }; }
  if (dial.startsWith('*99') && dial.length > 3) {
    const sd = F.speedDial(dial.slice(3), caller.id);
    if (!sd) return { error: 'not_found', message: `Speed dial ${dial.slice(3)} is not set.` };
    return resolveDial(sd.number, caller, opts, depth + 1);
  }
  if (/^\*9[012]\d+$/.test(dial)) {
    if (!can(caller, 'call.monitor')) return { error: 'forbidden', message: 'You do not have permission to monitor calls.' };
    const mode = { '*90': 'listen', '*91': 'whisper', '*92': 'barge' }[dial.slice(0, 3)];
    const agent = one('SELECT * FROM users WHERE ext=? AND active=1', dial.slice(3));
    if (!agent) return { error: 'not_found', message: 'Unknown extension.' };
    if (opts.fs) return { action: 'monitor', mode, agent };
    const c = [...calls.values()].find((x) => x.state === 'active' && (x.caller === agent.id || x.callee === agent.id));
    if (!c) return { error: 'idle', message: `${agent.name} is not on a call.` };
    return { action: 'monitor', mode, agent, call: c };
  }
  if (dial === '*8' || /^\*\*\d+$/.test(dial)) {
    const directed = dial.startsWith('**') ? one('SELECT * FROM users WHERE ext=?', dial.slice(2)) : null;
    const c = [...calls.values()].find((x) => x.state === 'ringing' && x.caller !== caller.id && !x.targetDevs && (directed
      ? x.targets.has(directed.id)
      : [...x.targets].some((t) => getUser(t)?.dept_id === caller.dept_id)));
    if (!c) return { error: 'nothing', message: 'No ringing call to pick up.' };
    return { action: 'pickup', call: c };
  }
  if (/^\*5\d+$/.test(dial)) {
    const t = one('SELECT * FROM users WHERE ext=? AND active=1', dial.slice(2));
    if (!t) return { error: 'not_found', message: 'Unknown extension.' };
    if (!t.intercom) return { error: 'intercom_off', message: `${t.name} does not accept intercom calls.` };
    if (!online.has(t.id)) return { error: 'offline', message: `${t.name} is offline.` };
    if (userInCall(t.id)) return { error: 'busy', message: `${t.name} is on another call.` };
    return { targets: [t.id], label: `Intercom · ${t.name}`, kind: 'intercom', toUser: t, autoAnswer: true };
  }
  if (PARK_SLOTS.includes(dial)) {
    if (!parks.has(dial)) return { error: 'empty_slot', message: `Parking slot ${dial} is empty.` };
    return { action: 'park_retrieve', slot: dial };
  }
  const conf = one('SELECT * FROM conferences WHERE ext=?', dial);
  if (conf) return { action: 'conference', room: conf };

  // ---- people, groups ----
  const user = one('SELECT * FROM users WHERE ext=? AND active=1', dial);
  if (user) return single(user, caller, online, 'internal', userLabel(user), opts, depth);

  const dept = one('SELECT * FROM departments WHERE ext=?', dial);
  if (dept) {
    let members = all('SELECT * FROM users WHERE dept_id=? AND active=1 ORDER BY ext', dept.id).filter((u) => u.id !== caller.id && available(u, online));
    if (!members.length) {
      return { action: 'voicemail', mailbox: `dept:${dept.code}`, name: dept.name, reason: 'no_agents',
        message: `No one in ${dept.name} is available. Leave a message for the department, or try the on-call line 8${dept.ext}.` };
    }
    if (dept.strategy === 'random') members = members.sort(() => Math.random() - 0.5);
    return { targets: members.map((u) => u.id), label: `${dept.name} (ring group ${dept.ext})`, kind: 'ringgroup', hunt: dept.strategy === 'sequential' || dept.strategy === 'random', dept };
  }
  if (dial.length > 1 && dial[0] === '8') {
    const d = one('SELECT * FROM departments WHERE ext=?', dial.slice(1));
    if (d) {
      const oc = oncallNow(d.id);
      if (!oc) return { error: 'no_oncall', message: `No one is scheduled on call for ${d.name} right now.` };
      return single(getUser(oc.user_id), caller, online, 'oncall', `On-call ${d.name}: ${oc.name} (${oc.ext})`, opts, depth);
    }
  }
  if (one('SELECT id FROM queues WHERE ext=?', dial)) {
    return { error: 'queue_ext', message: 'That is an inbound call queue. Internal callers should dial the department directly.' };
  }
  // ---- outside line ----
  if (F.isEmergency(dial) || dial.length >= 7 || dial.startsWith('+')) return { action: 'outbound', number: dial };
  return { error: 'not_found', message: `Extension ${dial} does not exist.` };
}

function single(user, caller, online, kind, label, opts, depth) {
  if (user.id === caller.id) return { error: 'self', message: 'You cannot call yourself.' };
  // Boss–Secretary screening
  if (user.secretary_id && user.boss_filter && caller.id !== user.secretary_id && !parseJson(user.boss_vip, []).includes(caller.id) && depth === 0) {
    const sec = getUser(user.secretary_id);
    if (sec && online.has(sec.id) && !userInCall(sec.id)) return { targets: [sec.id], label: `${user.name} — via ${sec.name}`, kind: 'secretary', toUser: sec, forUser: user };
  }
  const fwd = parseJson(user.fwd, {});
  const forward = (rule, why) => {
    if (rule.to === 'vm') return voicemailFor(user, why);
    const r = resolveDial(rule.to, caller, { ...opts, noWaiting: true }, depth + 1);
    if (r.targets) return { ...r, label: `${user.name} → ${r.label}`, forwarded: why };
    return r.action === 'outbound' ? { ...r, forwarded: why, forUser: user } : r.error ? voicemailFor(user, why) : r;
  };
  if (fwd.always?.on && fwd.always.to) return forward(fwd.always, 'always');
  if (!opts.fs && !online.has(user.id)) return fwd.offline?.on && fwd.offline.to ? forward(fwd.offline, 'offline') : voicemailFor(user, 'offline');
  if (user.status === 'dnd') return fwd.busy?.on && fwd.busy.to ? forward(fwd.busy, 'dnd') : voicemailFor(user, 'dnd');
  if (!opts.fs && userInCall(user.id)) {
    if (user.call_waiting && !opts.noWaiting) return { targets: [user.id], label, kind, toUser: user, waiting: true };
    if (fwd.busy?.on && fwd.busy.to) return forward(fwd.busy, 'busy');
    return { error: 'busy', message: `${user.name} is on another call.`, toUser: user, label, kind, campon: true, mailbox: user.vm_enabled ? `user:${user.id}` : null };
  }
  return { targets: [user.id], label, kind, toUser: user, vip: parseJson(user.boss_vip, []).includes(caller.id) };
}

function voicemailFor(user, reason) {
  const msg = { offline: `${user.name} is offline.`, dnd: `${user.name} is on Do Not Disturb.`, busy: `${user.name} is busy.`, noanswer: `${user.name} did not answer.`, always: `${user.name} is forwarding to voicemail.` }[reason] || '';
  if (!user.vm_enabled) return { error: reason, message: msg, toUser: user };
  return { action: 'voicemail', mailbox: `user:${user.id}`, name: user.name, greeting: user.vm_greeting || `You have reached ${user.name}. Please leave a message after the tone.`,
    announceOnly: user.vm_mode === 'announce', reason, message: msg, toUser: user };
}

// ======================= CDR =======================
function cdrStart(c, caller, dialed) {
  c.dbId = insert(`INSERT INTO calls(uuid,kind,from_user,from_label,to_user,to_label,dialed,started,status,device) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    c.uuid, c.kind, caller.id > 0 ? caller.id : null, caller.id > 0 ? userLabel(caller) : `${caller.name} (guest)`, c.toUser || null, c.label, String(dialed || ''), c.started, 'ringing', String(c.callerDev));
  F.emit('call.started', { uuid: c.uuid, kind: c.kind, from: pub(caller), to: c.label });
}
function recordUnreachable(caller, dial, r, status) {
  const now = Date.now();
  insert(`INSERT INTO calls(uuid,kind,from_user,from_label,to_user,to_label,dialed,started,ended,status) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    crypto.randomUUID(), r.kind || 'internal', caller.id, userLabel(caller), r.toUser?.id, r.label || r.name || dial, String(dial), now, now, status);
  if (r.toUser && status !== 'voicemail') bus.publish('missed_call', { from: pub(caller), at: now, reason: r.error }, [r.toUser.id]);
  bus.publish('cdr', {});
}

function endCall(c, status, reason, { by = null, silent = [] } = {}) {
  if (!calls.has(c.uuid)) return;
  calls.delete(c.uuid);
  const now = Date.now();
  const st = status || (c.answered ? 'answered' : 'missed');
  const duration = c.answered ? Math.round((now - c.answered) / 1000) : 0;
  const wait = Math.round(((c.answered || now) - c.started) / 1000);
  run('UPDATE calls SET ended=?, status=?, duration=?, wait=?, to_user=COALESCE(?,to_user), to_label=? WHERE id=?',
    now, st, duration, wait, c.callee, c.calleeLabel || c.label, c.dbId);
  // notify every device involved except the initiator and silenced parties
  const msg = { type: c.answered ? 'hangup' : 'cancel', call_id: c.uuid, reason };
  const devs = new Set();
  if (c.callerDev) devs.add(c.callerDev);
  if (c.answered) { if (c.calleeDev) devs.add(c.calleeDev); }
  else for (const t of c.targets) for (const d of bus.devicesOf(t)) devs.add(d.cid);
  for (const d of devs) {
    const owner = bus.ownerOf(d);
    if (d === by || (owner !== null && silent.includes(owner)) || silent.includes(`dev:${d}`)) continue;
    bus.toDevice(d, 'rtc', msg);
  }
  if (!c.answered && st === 'missed' && c.targets.size === 1 && c.kind !== 'ringgroup') {
    const [t] = c.targets;
    if (t > 0) bus.publish('missed_call', { from: pub(getUser(c.caller)), at: now, reason }, [t]);
  }
  for (const [mid, m] of monitors) if (m.callUuid === c.uuid) endMonitor(mid, 'call_ended');
  F.emit('call.ended', { uuid: c.uuid, status: st, duration, kind: c.kind });
  bus.publish('cdr', {});
  pushActive();
}

// ======================= signalling =======================
function offerPayload(c, extra) {
  const caller = getUser(c.caller) || c.callerGuest;
  return { type: 'offer', call_id: c.uuid, sdp: c.sdp, kind: c.kind, label: c.label, video: c.video, from: pub(caller) || { name: c.callerGuest?.name, ext: 'guest' }, ...extra };
}
function deliverOffer(c, uids, extra = {}) {
  const payload = offerPayload(c, extra);
  if (c.targetDevs) for (const d of c.targetDevs) bus.toDevice(d, 'rtc', payload);
  else if (uids && uids.length) bus.publish('rtc', payload, uids);
}

function assertDevice(user, dev) {
  const d = Number(dev);
  if (!d || bus.ownerOf(d) !== user.id) throw { status: 400, message: 'Unknown device — reload CareConnect.' };
  return d;
}

/** Handle one signalling message from `user`'s device. */
export function signal(user, body) {
  const type = body.type;
  if (type === 'offer') return placeCall(user, body);
  if (type?.startsWith('mon_')) return monitorSignal(user, body);
  if (type?.startsWith('conf_')) return confSignal(user, body);
  if (type === 'unpark') {
    for (const [slot, p] of parks) if (p.uid === user.id) { parks.delete(slot); pushActive(); }
    return { ok: true };
  }

  const c = calls.get(body.call_id);
  if (!c) throw { status: 404, message: 'Call no longer exists.' };
  const dev = assertDevice(user, body.dev);
  const isCaller = c.caller === user.id && c.callerDev === dev;
  const isCallee = c.callee === user.id;
  const isTarget = !c.answered && c.targets.has(user.id);
  if (!isCaller && !isCallee && !isTarget && type !== 'flip') throw { status: 403, message: 'Not a participant of this call.' };
  const otherUid = isCaller ? c.callee : c.caller;
  const otherDev = isCaller ? c.calleeDev : c.callerDev;

  switch (type) {
    case 'answer': {
      if (isCaller) throw { status: 400, message: 'Caller cannot answer.' };
      if (c.state !== 'ringing') throw { status: 409, message: 'Call was already answered elsewhere.' };
      if (c.targetDevs && !c.targetDevs.has(dev)) throw { status: 403, message: 'This call is for another device.' };
      c.state = 'active'; c.callee = user.id; c.calleeDev = dev; c.answered = Date.now(); c.calleeLabel = userLabel(user);
      const callerU = getUser(c.caller);
      c.recording = !!(getSetting('record_internal') === '1' || callerU?.record_policy === 'always' || user.record_policy === 'always');
      run('UPDATE calls SET answered=?, to_user=?, to_label=?, status=? WHERE id=?', c.answered, user.id,
        c.kind === 'internal' ? c.label : `${c.label} → ${userLabel(user)}`, 'active', c.dbId);
      bus.toDevice(c.callerDev, 'rtc', { type: 'answer', call_id: c.uuid, sdp: body.sdp, by: pub(user), record: c.recording });
      // stop ringing everywhere else — other users AND the answering user's other devices
      bus.publish('rtc', { type: 'cancel', call_id: c.uuid, reason: 'answered_elsewhere' }, [...c.targets], dev);
      if (c.replaces) { const old = calls.get(c.replaces); if (old) endCall(old, 'transferred', 'replaced', { silent: [`dev:${dev}`] }); }
      F.emit('call.answered', { uuid: c.uuid, by: pub(user) });
      pushActive();
      return { ok: true, record: c.recording };
    }
    case 'reject': {
      if (isCaller) { endCall(c, 'cancelled', 'cancelled', { by: dev }); return { ok: true }; }
      // declining on one device declines for that user (all their devices)
      c.targets.delete(user.id);
      bus.publish('rtc', { type: 'cancel', call_id: c.uuid, reason: 'declined_other_device' }, [user.id], dev);
      if (c.hunt && c.hunt.length) { huntNext(c); return { ok: true }; }
      if (c.targets.size === 0 && c.state === 'ringing') noAnswer(c, 'declined');
      return { ok: true };
    }
    case 'hangup':
      endCall(c, c.answered ? 'answered' : isCaller ? 'cancelled' : 'declined', 'hangup', { by: dev });
      return { ok: true };
    case 'ice':
      if (otherDev) bus.toDevice(otherDev, 'rtc', { type: 'ice', call_id: c.uuid, candidate: body.candidate });
      return { ok: true };
    case 'renego': case 'renego_answer':
      if (c.state !== 'active' || !otherDev) throw { status: 409, message: 'Call is not connected.' };
      bus.toDevice(otherDev, 'rtc', { type, call_id: c.uuid, sdp: body.sdp, video: !!body.video });
      return { ok: true };
    case 'hold': case 'unhold': case 'rec_state':
      if (otherDev) bus.toDevice(otherDev, 'rtc', { type, call_id: c.uuid, on: !!body.on });
      if (type === 'rec_state') { c.recording = !!body.on; pushActive(); audit(user.id, body.on ? 'call.record_start' : 'call.record_stop', c.uuid); }
      return { ok: true };
    case 'transfer': { // blind
      if (c.state !== 'active') throw { status: 409, message: 'Only connected calls can be transferred.' };
      const probe = resolveDial(String(body.to || ''), getUser(otherUid) || user);
      if (probe.error) throw { status: 404, message: probe.message };
      bus.toDevice(otherDev, 'rtc', { type: 'transfer', call_id: c.uuid, to: String(body.to), by: pub(user), label: probe.label || probe.name || body.to });
      run('UPDATE calls SET disposition=? WHERE id=?', `Blind transfer to ${probe.label || body.to}`, c.dbId);
      endCall(c, 'transferred', 'transferred', { by: dev, silent: [otherUid] });
      return { ok: true };
    }
    case 'att_transfer': { // attended: c = held call (B), consult = active call (C)
      const consult = calls.get(body.consult_id);
      if (!consult || consult.state !== 'active' || c.state !== 'active') throw { status: 409, message: 'Both calls must be connected.' };
      const consultOther = consult.caller === user.id ? { uid: consult.callee, dev: consult.calleeDev } : { uid: consult.caller, dev: consult.callerDev };
      const cUser = getUser(consultOther.uid);
      const bUser = getUser(otherUid);
      const token = makeToken({ targetUid: cUser.id, targetDev: consultOther.dev, autoAnswer: true, replaces: consult.uuid, label: `${bUser?.name} (transferred by ${user.name})`, kind: 'transfer' });
      bus.toDevice(otherDev, 'rtc', { type: 'redirect', call_id: c.uuid, to: cUser.ext, token, reason: 'attended', label: `Transferred to ${cUser.name}`, by: pub(user) });
      run('UPDATE calls SET disposition=? WHERE id=?', `Attended transfer to ${userLabel(cUser)}`, c.dbId);
      endCall(c, 'transferred', 'transferred', { by: dev, silent: [otherUid] });
      // consult leg ends for the transferring party only; C's line is replaced when B's call lands
      const cdev = consultOther.dev;
      endCall(consult, 'transferred', 'transferred', { by: dev, silent: [`dev:${cdev}`] });
      tokens.get(token).notifyOnExpire = { dev: cdev, call_id: consult.uuid };
      audit(user.id, 'call.attended_transfer', `${bUser?.ext} → ${cUser.ext}`);
      return { ok: true };
    }
    case 'park': {
      if (c.state !== 'active') throw { status: 409, message: 'Only connected calls can be parked.' };
      const slot = PARK_SLOTS.find((s) => !parks.has(s));
      if (!slot) throw { status: 409, message: 'All parking slots are in use.' };
      if (otherUid < 0) throw { status: 400, message: 'Guests cannot be parked.' };
      parks.set(slot, { uid: otherUid, dev: otherDev, by: user.id, byName: user.name, t: Date.now() });
      bus.toDevice(otherDev, 'rtc', { type: 'parked', call_id: c.uuid, slot, by: pub(user) });
      run('UPDATE calls SET disposition=? WHERE id=?', `Parked in ${slot}`, c.dbId);
      endCall(c, 'answered', 'parked', { by: dev, silent: [otherUid] });
      bus.publish('alert', { kind: 'park', priority: 1, title: `🅿️ Call parked in ${slot}`, body: `${getUser(otherUid)?.name} parked by ${user.name} — dial ${slot} to pick up` }, [user.id]);
      pushActive();
      return { ok: true, slot };
    }
    case 'flip': { // move my active call to the device I'm using now
      if (c.state !== 'active' || (c.caller !== user.id && c.callee !== user.id)) throw { status: 409, message: 'No active call to flip.' };
      const mine = c.caller === user.id ? { dev: c.callerDev, peerUid: c.callee, peerDev: c.calleeDev } : { dev: c.calleeDev, peerUid: c.caller, peerDev: c.callerDev };
      if (mine.dev === dev) throw { status: 400, message: 'The call is already on this device.' };
      const token = makeToken({ targetUid: user.id, targetDev: dev, autoAnswer: true, label: `${getUser(mine.peerUid)?.name || 'Caller'} (flipped)`, kind: 'flip' });
      bus.toDevice(mine.peerDev, 'rtc', { type: 'redirect', call_id: c.uuid, to: user.ext, token, reason: 'flip', label: `Moving to ${user.name}'s other device` });
      endCall(c, 'answered', 'flipped', { silent: [mine.peerUid] });
      return { ok: true };
    }
    default:
      throw { status: 400, message: 'Unknown signal type.' };
  }
}

function makeToken(t) {
  const token = crypto.randomBytes(12).toString('base64url');
  tokens.set(token, { ...t, expires: Date.now() + 20000 });
  return token;
}

function placeCall(user, body) {
  const dev = assertDevice(user, body.dev);
  // ---- redirected call (park retrieve / attended transfer / flip / no-answer forward) ----
  if (body.token) {
    const t = tokens.get(body.token);
    if (!t || t.expires < Date.now()) throw { status: 410, message: 'Redirect expired.' };
    tokens.delete(body.token);
    const target = getUser(t.targetUid);
    const c = newCall(user, dev, { targets: [t.targetUid], kind: t.kind || 'internal', label: t.label || userLabel(target), toUser: target }, body);
    if (t.targetDev) c.targetDevs = new Set([t.targetDev]);
    c.replaces = t.replaces || null;
    deliverOffer(c, [t.targetUid], { autoAnswer: !!t.autoAnswer, replaces: t.replaces || null, label: t.label });
    pushActive();
    return { call_id: c.uuid, label: userLabel(target), kind: c.kind, ringing: 1 };
  }
  if (userInCall(user.id) && !body.second) throw { status: 409, message: 'You are already on a call.' };
  const r = resolveDial(body.to, user, { pin: body.pin });

  if (r.action === 'voicemail') { recordUnreachable(user, body.to, { ...r, kind: 'internal', label: r.name }, 'voicemail'); return { action: 'voicemail', ...vmPublic(r) }; }
  if (r.action === 'voicemail_box') return { action: 'voicemail_box', mailbox: r.mailbox };
  if (r.action === 'conference') return joinConference(user, dev, r.room, body);
  if (r.action === 'monitor') return startMonitor(user, dev, r);
  if (r.action === 'outbound') {
    // In P2P mode there is no PSTN media path. Still apply routing policy so restrictions are enforced and explained.
    try { F.resolveOutbound(user, r.number, body.pin); } catch (e) { throw { status: e.status || 400, message: e.message, code: e.code }; }
    throw { status: 503, code: 'no_gateway', message: 'Outside calls need the FreeSWITCH gateway (Admin → PBX gateway). The route and policy checks passed.' };
  }
  if (r.action === 'pickup') {
    const c = r.call;
    c.targets.add(user.id);
    if (c.hunt) c.hunt = [];
    bus.toDevice(dev, 'rtc', offerPayload(c, { autoAnswer: true, pickup: true }));
    audit(user.id, 'call.pickup', c.uuid);
    return { action: 'pickup', call_id: c.uuid, label: c.label };
  }
  if (r.action === 'park_retrieve') {
    const p = parks.get(r.slot);
    parks.delete(r.slot);
    const token = makeToken({ targetUid: user.id, targetDev: dev, autoAnswer: true, label: `Parked call (${r.slot})`, kind: 'internal' });
    bus.toDevice(p.dev, 'rtc', { type: 'redirect', to: user.ext, token, reason: 'retrieved', label: `Picked up by ${user.name}` });
    pushActive();
    return { action: 'wait', label: `Retrieving parked call from ${r.slot}…` };
  }
  if (r.error) {
    if (['offline', 'dnd', 'busy'].includes(r.error)) recordUnreachable(user, body.to, r, r.error === 'busy' ? 'busy' : 'missed');
    throw { status: 404, message: r.message, code: r.error, toUser: r.toUser ? pub(r.toUser) : null, extra: { campon: !!r.campon, mailbox: r.mailbox || null } };
  }
  const c = newCall(user, dev, r, body);
  if (r.hunt && r.targets.length > 1) {
    c.hunt = r.targets.slice(1); c.huntAt = Date.now();
    c.targets = new Set([r.targets[0]]);
  }
  deliverOffer(c, [...c.targets], { autoAnswer: !!r.autoAnswer, waiting: !!r.waiting, vip: !!r.vip, ringKind: r.vip ? 'vip' : r.kind === 'secretary' ? 'vip' : r.kind });
  pushActive();
  return { call_id: c.uuid, label: r.label, kind: r.kind, ringing: c.targets.size, forwarded: r.forwarded || null };
}
const vmPublic = (r) => ({ mailbox: r.mailbox, name: r.name, greeting: r.greeting || `Please leave a message for ${r.name} after the tone.`, announceOnly: !!r.announceOnly, message: r.message, reason: r.reason });

function newCall(user, dev, r, body) {
  const uuid = crypto.randomUUID();
  const c = { uuid, caller: user.id, callerDev: dev, targets: new Set(r.targets), callee: null, state: 'ringing', started: Date.now(), answered: null,
    kind: r.kind, label: r.label, sdp: body.sdp, video: !!body.video, toUser: r.toUser?.id || null, forUser: r.forUser?.id || null, deptCode: r.dept?.code || null };
  if (user.guest) c.callerGuest = { name: user.name };
  calls.set(uuid, c);
  cdrStart(c, user, body.to);
  return c;
}

function huntNext(c) {
  for (const t of c.targets) bus.publish('rtc', { type: 'cancel', call_id: c.uuid, reason: 'hunt_next' }, [t]);
  const next = c.hunt.shift();
  if (next === undefined) return noAnswer(c, 'no_answer');
  c.targets = new Set([next]); c.huntAt = Date.now();
  deliverOffer(c, [next], { ringKind: 'ringgroup' });
  pushActive();
}

/** Unanswered → no-answer forward, voicemail or missed. */
function noAnswer(c, reason) {
  const target = c.toUser ? getUser(c.forUser || c.toUser) : null;
  const fwd = target ? parseJson(target.fwd, {}) : {};
  if (target && fwd.noanswer?.on && fwd.noanswer.to && fwd.noanswer.to !== 'vm') {
    bus.toDevice(c.callerDev, 'rtc', { type: 'redirect_dial', call_id: c.uuid, to: fwd.noanswer.to, label: `${target.name} did not answer — forwarding` });
    endCall(c, 'missed', 'forwarded', { silent: [c.caller] });
    return;
  }
  let vm = null;
  if (target && target.vm_enabled) vm = voicemailFor(target, 'noanswer');
  else if (c.kind === 'ringgroup' && c.deptCode) {
    const d = one('SELECT * FROM departments WHERE code=?', c.deptCode);
    if (d) vm = { action: 'voicemail', mailbox: `dept:${d.code}`, name: d.name, reason: 'noanswer' };
  }
  if (vm && vm.action === 'voicemail') {
    bus.toDevice(c.callerDev, 'rtc', { type: 'voicemail', call_id: c.uuid, ...vmPublic(vm) });
    endCall(c, 'voicemail', 'no_answer', { silent: [c.caller] });
    return;
  }
  endCall(c, 'missed', reason);
}

// ======================= supervisor monitoring =======================
function startMonitor(sup, supDev, r) {
  const c = r.call;
  const agentDev = c.caller === r.agent.id ? c.callerDev : c.calleeDev;
  const mid = crypto.randomUUID();
  monitors.set(mid, { supUid: sup.id, supDev, agentUid: r.agent.id, agentDev, callUuid: c.uuid, mode: r.mode });
  bus.toDevice(agentDev, 'rtc', { type: 'mon_start', mid, mode: r.mode, supervisor: pub(sup) });
  audit(sup.id, `call.monitor_${r.mode}`, `${userLabel(r.agent)} call ${c.uuid}`);
  return { action: 'monitor', mid, mode: r.mode, agent: pub(r.agent) };
}
function endMonitor(mid, reason) {
  const m = monitors.get(mid);
  if (!m) return;
  monitors.delete(mid);
  bus.toDevice(m.supDev, 'rtc', { type: 'mon_end', mid, reason });
  bus.toDevice(m.agentDev, 'rtc', { type: 'mon_end', mid, reason });
}
function monitorSignal(user, body) {
  const m = monitors.get(body.mid);
  if (!m) throw { status: 404, message: 'Monitoring session ended.' };
  const dev = assertDevice(user, body.dev);
  const fromAgent = dev === m.agentDev, fromSup = dev === m.supDev;
  if (!fromAgent && !fromSup) throw { status: 403, message: 'Not part of this monitoring session.' };
  if (body.type === 'mon_end') { endMonitor(body.mid, 'ended'); return { ok: true }; }
  if (body.type === 'mon_mode' && fromSup && ['listen', 'whisper', 'barge'].includes(body.mode)) {
    m.mode = body.mode; bus.toDevice(m.agentDev, 'rtc', { type: 'mon_mode', mid: body.mid, mode: body.mode });
    audit(user.id, `call.monitor_${body.mode}`, m.callUuid); return { ok: true };
  }
  bus.toDevice(fromAgent ? m.supDev : m.agentDev, 'rtc', { type: body.type, mid: body.mid, sdp: body.sdp, mode: m.mode });
  return { ok: true };
}

// ======================= conferences (mesh WebRTC) =======================
export function joinConference(user, dev, room, body = {}) {
  const pin = String(body.pin || '');
  const isMod = !!room.moderator_pin && pin === room.moderator_pin;
  if (!user.guest && room.pin && pin !== room.pin && !isMod) throw { status: 401, code: 'pin_required', message: pin ? 'Wrong conference PIN.' : `${room.name} requires a PIN.`, extra: { room: room.ext } };
  let r = confs.get(room.ext);
  if (!r) {
    r = { room, members: new Map(), started: Date.now() };
    r.dbId = insert('INSERT INTO calls(uuid,kind,from_user,from_label,to_label,dialed,started,answered,status) VALUES(?,?,?,?,?,?,?,?,?)',
      crypto.randomUUID(), 'conference', user.id > 0 ? user.id : null, user.name, room.name, room.ext, Date.now(), Date.now(), 'active');
    confs.set(room.ext, r);
  }
  if (r.members.size >= (room.max_members || 8)) throw { status: 409, message: 'Conference is full.' };
  const existing = [...r.members.values()].map((m) => ({ cid: m.cid, uid: m.uid, name: m.name, muted: m.muted, guest: !!m.guest }));
  const me = { cid: dev, uid: user.id, name: user.name, muted: false, guest: !!user.guest, moderator: isMod || (!room.moderator_pin && can(user, 'conference.host')), joined: Date.now() };
  r.members.set(dev, me);
  for (const m of existing) bus.toDevice(m.cid, 'rtc', { type: 'conf_join', room: room.ext, member: { cid: dev, uid: user.id, name: user.name, guest: !!user.guest } });
  pushActive();
  return { action: 'conference', room: { ext: room.ext, name: room.name, video: !!room.video }, members: existing, moderator: me.moderator, cid: dev };
}
export function leaveConference(ext, cid, reason = 'left') {
  const r = confs.get(ext);
  if (!r || !r.members.has(cid)) return;
  r.members.delete(cid);
  for (const m of r.members.values()) bus.toDevice(m.cid, 'rtc', { type: 'conf_leave', room: ext, cid, reason });
  if (!r.members.size) {
    confs.delete(ext);
    const d = Math.round((Date.now() - r.started) / 1000);
    run("UPDATE calls SET ended=?, status='answered', duration=? WHERE id=?", Date.now(), d, r.dbId);
    bus.publish('cdr', {});
  }
  pushActive();
}
export function confSignal(user, body) {
  const r = confs.get(String(body.room));
  const dev = Number(body.dev);
  if (!r || !r.members.has(dev) || r.members.get(dev).uid !== user.id) throw { status: 404, message: 'Not in this conference.' };
  const me = r.members.get(dev);
  switch (body.type) {
    case 'conf_offer': case 'conf_answer': {
      const to = Number(body.to);
      if (!r.members.has(to)) throw { status: 404, message: 'Participant left.' };
      bus.toDevice(to, 'rtc', { type: body.type, room: r.room.ext, from: dev, name: me.name, sdp: body.sdp });
      return { ok: true };
    }
    case 'conf_leave': leaveConference(r.room.ext, dev); return { ok: true };
    case 'conf_mute': case 'conf_kick': {
      const target = Number(body.target ?? dev);
      if (target !== dev && !me.moderator) throw { status: 403, message: 'Only the moderator can do that.' };
      const t = r.members.get(target);
      if (!t) throw { status: 404, message: 'Participant left.' };
      if (body.type === 'conf_kick') { bus.toDevice(target, 'rtc', { type: 'conf_kicked', room: r.room.ext }); leaveConference(r.room.ext, target, 'removed'); }
      else { t.muted = !!body.muted; for (const m of r.members.values()) bus.toDevice(m.cid, 'rtc', { type: 'conf_muted', room: r.room.ext, cid: target, muted: t.muted, by: me.name }); pushActive(); }
      return { ok: true };
    }
    default: throw { status: 400, message: 'Unknown conference signal.' };
  }
}

// ======================= camp-on =======================
export function campOn(user, ext) {
  const t = one('SELECT * FROM users WHERE ext=? AND active=1', String(ext));
  if (!t) throw { status: 404, message: 'Unknown extension.' };
  if (t.id === user.id) throw { status: 400, message: 'You cannot camp on yourself.' };
  run("DELETE FROM campons WHERE caller_id=? AND target_id=? AND status='waiting'", user.id, t.id);
  insert('INSERT INTO campons(caller_id,target_id,created,status) VALUES(?,?,?,?)', user.id, t.id, Date.now(), 'waiting');
  checkCampons();
  return { ok: true, target: pub(t) };
}
function checkCampons() {
  const online = bus.onlineUsers();
  for (const cp of all("SELECT * FROM campons WHERE status='waiting'")) {
    if (Date.now() - cp.created > 30 * 6e4) { run("UPDATE campons SET status='expired' WHERE id=?", cp.id); continue; }
    const t = getUser(cp.target_id);
    if (t && online.has(t.id) && t.status !== 'dnd' && !userInCall(t.id) && online.has(cp.caller_id) && !userInCall(cp.caller_id)) {
      run("UPDATE campons SET status='notified' WHERE id=?", cp.id);
      bus.publish('campon_ready', { ext: t.ext, name: t.name }, [cp.caller_id]);
    }
  }
}

// ======================= timers & lifecycle =======================
export function tick() {
  const now = Date.now();
  const ringTimeout = getNum('ring_timeout') * 1000;
  const vmAfter = getNum('voicemail_after') * 1000;
  for (const c of [...calls.values()]) {
    if (c.state !== 'ringing') continue;
    if (c.hunt && c.hunt.length && now - c.huntAt > 15000) { huntNext(c); continue; }
    const limit = c.kind === 'ringgroup' || c.kind === 'secretary' ? ringTimeout : Math.min(ringTimeout, vmAfter || ringTimeout);
    if (now - c.started > limit) noAnswer(c, 'no_answer');
  }
  for (const [tok, t] of tokens) if (t.expires < now) {
    tokens.delete(tok);
    if (t.notifyOnExpire) bus.toDevice(t.notifyOnExpire.dev, 'rtc', { type: 'hangup', call_id: t.notifyOnExpire.call_id, reason: 'transfer_failed' });
  }
  const parkTimeout = getNum('park_timeout') * 1000;
  for (const [slot, p] of parks) if (now - p.t > parkTimeout) {
    parks.delete(slot);
    const parker = getUser(p.by);
    if (parker && bus.isOnline(parker.id)) {
      const token = makeToken({ targetUid: parker.id, autoAnswer: false, label: `Parked call ${slot} timed out`, kind: 'internal' });
      bus.toDevice(p.dev, 'rtc', { type: 'redirect', to: parker.ext, token, reason: 'park_timeout', label: `Returning to ${parker.name}` });
    } else bus.toDevice(p.dev, 'rtc', { type: 'hangup', call_id: null, reason: 'park_timeout' });
    pushActive();
  }
}

export function onDeviceOffline(uid, cid, fully) {
  for (const c of [...calls.values()]) {
    if (c.callerDev === cid || c.calleeDev === cid) endCall(c, c.answered ? 'answered' : 'missed', 'disconnected', { by: cid });
    else if (fully && c.targets.has(uid) && c.state === 'ringing') { c.targets.delete(uid); if (!c.targets.size) noAnswer(c, 'no_answer'); }
  }
  for (const [ext, r] of confs) if (r.members.has(cid)) leaveConference(ext, cid, 'disconnected');
  for (const [mid, m] of monitors) if (m.supDev === cid || m.agentDev === cid) endMonitor(mid, 'disconnected');
  for (const [slot, p] of parks) if (p.dev === cid) parks.delete(slot);
  pushActive();
}

export function monitorsState() { return [...monitors.values()].map((m) => ({ ...m })); }
export function getCall(uuid) { return calls.get(uuid); }

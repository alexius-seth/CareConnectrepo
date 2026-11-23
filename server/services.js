// CareConnect — domain services shared by the API, the escalation engine and the demo generator
import { all, one, run, insert, audit } from './db.js';
import { bus } from './bus.js';
import { CODE_TYPES, NURSE_CALL_KINDS } from './constants.js';
import * as F from './features.js';

// ---------------- users ----------------
export const publicUser = (u, withUsername = false) => u && ({
  id: u.id, name: u.name, role: u.role, title: u.title, dept_id: u.dept_id, ext: u.ext,
  mobile: u.mobile, status: u.status, active: u.active, ...(withUsername ? { username: u.username } : {}),
});
export const usersByDept = (deptId, roles = null) =>
  all('SELECT * FROM users WHERE dept_id=? AND active=1', deptId).filter((u) => !roles || roles.includes(u.role));

// ---------------- messaging ----------------
export function channelAllowed(user, channel) {
  if (channel === 'all') return true;
  if (/^dept:[A-Z]+$/.test(channel)) return !!one('SELECT id FROM departments WHERE code=?', channel.slice(5));
  const m = /^dm:(\d+)-(\d+)$/.exec(channel);
  if (m) return Number(m[1]) === user.id || Number(m[2]) === user.id;
  return false;
}
export const dmChannel = (a, b) => `dm:${Math.min(a, b)}-${Math.max(a, b)}`;
export function channelAudience(channel) {
  const m = /^dm:(\d+)-(\d+)$/.exec(channel);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
export function postMessage(senderId, channel, body, priority = 'normal') {
  const id = insert('INSERT INTO messages(channel,sender_id,body,priority,created) VALUES(?,?,?,?,?)', channel, senderId, body, priority, Date.now());
  const msg = messageById(id);
  bus.publish('message', msg, channelAudience(channel));
  return msg;
}
export function messageById(id) {
  const m = one(`SELECT m.*, u.name AS sender_name, u.ext AS sender_ext FROM messages m LEFT JOIN users u ON u.id=m.sender_id WHERE m.id=?`, id);
  if (m) m.acks = all('SELECT a.user_id, a.ts, u.name FROM message_acks a JOIN users u ON u.id=a.user_id WHERE message_id=?', id);
  return m;
}

// ---------------- overhead paging ----------------
export function sendPage(senderId, zone, message, priority = 'normal') {
  const id = insert('INSERT INTO pages(sender_id,zone,message,priority,created) VALUES(?,?,?,?,?)', senderId, zone, message, priority, Date.now());
  const page = one('SELECT p.*, u.name AS sender_name FROM pages p LEFT JOIN users u ON u.id=p.sender_id WHERE p.id=?', id);
  bus.publish('page', page);
  return page;
}

// ---------------- emergency codes ----------------
export function codeById(id) {
  const c = one(`SELECT c.*, u.name AS triggered_by_name, d.name AS dept_name, d.code AS dept_code, r.name AS resolved_by_name
                 FROM codes c LEFT JOIN users u ON u.id=c.triggered_by LEFT JOIN departments d ON d.id=c.dept_id
                 LEFT JOIN users r ON r.id=c.resolved_by WHERE c.id=?`, id);
  if (c) c.acks = all('SELECT a.user_id, a.ts, u.name, u.title FROM code_acks a JOIN users u ON u.id=a.user_id WHERE code_id=? ORDER BY ts', id);
  return c;
}
export const activeCodes = () => all("SELECT id FROM codes WHERE status='active' ORDER BY triggered_at DESC").map((r) => codeById(r.id));

export function triggerCode(user, type, deptId, location, notes, ip) {
  const def = CODE_TYPES[type];
  if (!def) throw { status: 400, message: 'Unknown code type.' };
  const dept = deptId ? one('SELECT * FROM departments WHERE id=?', deptId) : null;
  const id = insert('INSERT INTO codes(type,location,dept_id,notes,triggered_by,triggered_at,status) VALUES(?,?,?,?,?,?,?)',
    type, location, dept?.id, notes || '', user?.id, Date.now(), 'active');
  const code = codeById(id);
  const where = [location, dept?.name].filter(Boolean).join(', ');
  bus.publish('code', { action: 'new', code });
  sendPage(user?.id, 'all', `${def.label}. ${where}. ${def.label}. ${where}.`, 'emergency');
  postMessage(user?.id, 'all', `🚨 ${def.label} — ${where}${notes ? ` — ${notes}` : ''}`, 'stat');
  audit(user?.id, 'code.trigger', `${def.label} @ ${where}`, ip);
  F.emit('code.triggered', { id, type, label: def.label, location: where, notes, by: user?.name });
  return code;
}

// ---------------- nurse call ----------------
export function nurseCallById(id) {
  return one(`SELECT n.*, r.room, r.dept_id, r.nurse_id, d.name AS ward, d.code AS ward_code,
                     nu.name AS nurse_name, nu.ext AS nurse_ext, a.name AS ack_name,
                     (SELECT p.name FROM patients p WHERE p.room_id=r.id AND p.bed=n.bed AND p.status='admitted' LIMIT 1) AS patient
              FROM nurse_calls n JOIN rooms r ON r.id=n.room_id JOIN departments d ON d.id=r.dept_id
              LEFT JOIN users nu ON nu.id=r.nurse_id LEFT JOIN users a ON a.id=n.ack_by WHERE n.id=?`, id);
}
export const openNurseCalls = () =>
  all("SELECT id FROM nurse_calls WHERE status IN ('open','acknowledged') ORDER BY priority DESC, created").map((r) => nurseCallById(r.id));

export function nurseCallTargets(nc, level) {
  const ward = usersByDept(nc.dept_id, ['nurse', 'charge_nurse']).map((u) => u.id);
  const charge = usersByDept(nc.dept_id, ['charge_nurse']).map((u) => u.id);
  const online = bus.onlineUsers();
  if (level === 0) {
    if (nc.nurse_id && online.has(nc.nurse_id)) return [nc.nurse_id];
    return ward; // assigned nurse offline → whole ward
  }
  if (level === 1) return [...new Set([...charge, ...ward])];
  const ops = all("SELECT id FROM users WHERE role='operator' AND active=1").map((u) => u.id);
  return [...new Set([...ward, ...ops])];
}

export function createNurseCall(roomId, bed, kind, source = 'bedside') {
  const def = NURSE_CALL_KINDS[kind];
  if (!def) throw { status: 400, message: 'Unknown request type.' };
  const room = one('SELECT * FROM rooms WHERE id=?', roomId);
  if (!room) throw { status: 404, message: 'Room not found.' };
  const beds = room.beds.split(',');
  const b = beds.includes(bed) ? bed : beds[0];
  // de-duplicate: an open request from the same bed is re-raised instead of duplicated
  const dup = one("SELECT id FROM nurse_calls WHERE room_id=? AND bed=? AND status='open'", roomId, b);
  if (dup) {
    run('UPDATE nurse_calls SET priority=MAX(priority,?), kind=CASE WHEN ?>priority THEN ? ELSE kind END WHERE id=?', def.priority, def.priority, kind, dup.id);
    const nc = nurseCallById(dup.id);
    bus.publish('nursecall', { action: 'update', call: nc });
    return nc;
  }
  const level = def.priority >= 3 ? 1 : 0;
  const id = insert('INSERT INTO nurse_calls(room_id,bed,kind,priority,source,created,level,status) VALUES(?,?,?,?,?,?,?,?)',
    roomId, b, kind, def.priority, source, Date.now(), level, 'open');
  const nc = nurseCallById(id);
  bus.publish('nursecall', { action: 'new', call: nc });
  alertNurseCall(nc, level);
  F.emit('nursecall.created', { id, room: nc.room, bed: nc.bed, kind, ward: nc.ward, priority: def.priority });
  return nc;
}

export function alertNurseCall(nc, level) {
  const def = NURSE_CALL_KINDS[nc.kind];
  const targets = nurseCallTargets(nc, level);
  bus.publish('alert', {
    kind: 'nursecall', level, priority: nc.priority, id: nc.id,
    title: `${def.icon} ${def.label}`, body: `Room ${nc.room}-${nc.bed} · ${nc.ward}${level ? ` · ESCALATION L${level}` : ''}`,
  }, targets);
  if (level >= 1) postMessage(null, `dept:${nc.ward_code}`, `⏱ Escalation L${level}: ${def.label} at Room ${nc.room}-${nc.bed} is still unanswered.`, level >= 2 ? 'urgent' : 'normal');
  if (level >= 1) F.emit('nursecall.escalated', { id: nc.id, room: nc.room, bed: nc.bed, level, ward: nc.ward });
  if (level >= 2) sendPage(null, nc.ward_code, `Nurse call, room ${nc.room} bed ${nc.bed}. ${def.label}. Please respond.`, 'high');
}

// ---------------- contact centre: IVR + queues ----------------
export function queuesState() {
  const qs = all('SELECT q.*, d.name AS dept_name FROM queues q LEFT JOIN departments d ON d.id=q.dept_id ORDER BY q.priority DESC, q.ext');
  const online = bus.onlineUsers();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  for (const q of qs) {
    q.members = all('SELECT m.user_id, m.logged_in, u.name, u.ext, u.status FROM queue_members m JOIN users u ON u.id=m.user_id WHERE m.queue_id=?', q.id)
      .map((m) => ({ ...m, online: online.has(m.user_id) }));
    q.waiting = all("SELECT * FROM qcalls WHERE queue_id=? AND status='waiting' ORDER BY entered", q.id);
    q.active = all(`SELECT c.*, u.name AS agent_name, u.ext AS agent_ext FROM qcalls c LEFT JOIN users u ON u.id=c.agent_id
                    WHERE c.queue_id=? AND c.status='active'`, q.id);
    const t = one(`SELECT COUNT(*) AS offered, SUM(status='completed' OR status='active') AS answered, SUM(status='abandoned') AS abandoned,
                   SUM(sla_breached=0 AND answered IS NOT NULL) AS in_sla,
                   AVG(CASE WHEN answered IS NOT NULL THEN (answered-entered)/1000.0 END) AS avg_wait
                   FROM qcalls WHERE queue_id=? AND entered>=?`, q.id, dayStart.getTime());
    q.today = { offered: t.offered || 0, answered: t.answered || 0, abandoned: t.abandoned || 0, avg_wait: Math.round(t.avg_wait || 0),
      sla_pct: t.answered ? Math.round((100 * (t.in_sla || 0)) / t.answered) : 100 };
  }
  return qs;
}
export const pushQueues = () => bus.publish('queues', queuesState());

/** Put a caller into a queue (simulator, demo traffic or a real SIP caller parked in FreeSWITCH). */
export function enqueueCall({ queueId, number, caller, ivrPath = '', source = 'simulator', fsUuid = null, dnis = null, routeId = null }) {
  const q = one('SELECT * FROM queues WHERE id=?', queueId);
  if (!q) throw { status: 400, message: 'Destination queue no longer exists.' };
  const lookup = F.lookupCaller(number);
  const name = caller && caller !== number ? caller : lookup?.name || caller || 'Unknown caller';
  const id = insert('INSERT INTO qcalls(queue_id,number,caller,ivr_path,entered,status,source,fs_uuid,dnis,route_id,patient,priority_boost) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    q.id, number, name, ivrPath, Date.now(), 'waiting', source, fsUuid, dnis, routeId, lookup?.source === 'patient' ? `${lookup.name} · MRN ${lookup.mrn}` : null, lookup?.vip ? 1 : 0);
  if (fsUuid) import('./pbx/freeswitch.js').then((fs) => fs.fsApi(`uuid_setvar ${fsUuid} cc_qcall_caller ${id}`)).catch(() => {});
  const online = bus.onlineUsers();
  const agents = all('SELECT m.user_id, u.status FROM queue_members m JOIN users u ON u.id=m.user_id WHERE m.queue_id=? AND m.logged_in=1', q.id)
    .filter((m) => online.has(m.user_id) && m.status !== 'dnd').map((m) => m.user_id);
  bus.publish('alert', { kind: 'queue', id, priority: q.priority >= 2 || lookup?.vip ? 3 : 1, ring: 'external', title: `📞 ${q.name}${lookup?.vip ? ' · VIP' : ''}`, body: `${name} · ${number}${dnis ? ` · ${dnis}` : ''}` }, agents);
  F.emit('qcall.waiting', { id, queue: q.name, number, caller: name, dnis });
  pushQueues();
  return id;
}

/** Simulated outside call: DID → inbound route (time condition, block list, AutoCLIP) → IVR → destination. */
export function createInboundCall({ number, caller, digits, did = '', source = 'simulator' }) {
  const keys = Array.isArray(digits) ? [...digits] : String(digits ?? '').trim().split(/[\s,>]+/).filter((k) => k !== '');
  const r = F.resolveInbound({ did, cid: number });
  if (r.action === 'reject') return { routed: 'rejected', message: `Caller ${number} is on the block list (${r.rule.note || r.rule.pattern}).` };
  let dest = r.dest; let pathTaken = [];
  if (dest?.type === 'ivr') {
    const w = F.ivrWalk(dest.target, keys);
    dest = w.dest; pathTaken = w.path;
  }
  const meta = { state: r.state, holiday: r.holiday, dnis: r.dnis, autoclip: !!r.autoclip, path: pathTaken.join(' > ') };
  switch (dest?.type) {
    case 'queue': {
      const id = enqueueCall({ queueId: dest.target, number, caller, ivrPath: meta.path, source, dnis: r.dnis, routeId: r.route?.id });
      return { routed: 'queue', queue: one('SELECT * FROM queues WHERE id=?', dest.target), id, ...meta };
    }
    case 'ext': case 'ringgroup': {
      const u = one('SELECT * FROM users WHERE ext=? AND active=1', String(dest.target));
      const d = u ? null : one('SELECT * FROM departments WHERE ext=?', String(dest.target));
      const target = u || (d && all('SELECT * FROM users WHERE dept_id=? AND active=1', d.id).find((m) => bus.isOnline(m.id)));
      if (!target) return { routed: 'voicemail', message: `No one available at ${dest.target}; caller would reach voicemail.`, ...meta };
      const q0 = one('SELECT * FROM queues ORDER BY id LIMIT 1');
      const id = insert('INSERT INTO qcalls(queue_id,number,caller,ivr_path,entered,status,source,agent_id,dnis,notes) VALUES(?,?,?,?,?,?,?,?,?,?)',
        q0.id, number, caller || F.lookupCaller(number)?.name || 'Outside caller', meta.path, Date.now(), 'ringing', source, target.id, r.dnis, r.autoclip ? 'AutoCLIP: returning your earlier call' : 'Direct dial from IVR');
      bus.publish('alert', { kind: 'transfer', id, priority: 2, ring: 'external', title: `📞 Outside call for you${r.autoclip ? ' (AutoCLIP)' : ''}`, body: `${caller || number} · ${number}` }, [target.id]);
      pushQueues();
      return { routed: 'ext', to: { name: target.name, ext: target.ext }, id, ...meta };
    }
    case 'voicemail': return { routed: 'voicemail', mailbox: F.mailboxFor(dest.target), ...meta };
    case 'message': return { routed: 'message', message: dest.message, ...meta };
    case 'conference': return { routed: 'conference', room: dest.target, ...meta };
    case 'fax': return { routed: 'fax', ...meta };
    default: return { routed: 'hangup', message: dest?.message || 'Call ended by IVR.', ...meta };
  }
}

/** FreeSWITCH reports that a queued PSTN caller hung up. */
export function fsCallerHangup(qid) {
  const c = one('SELECT * FROM qcalls WHERE id=?', qid);
  if (!c) return;
  if (c.status === 'waiting') {
    run("UPDATE qcalls SET status='abandoned', ended=? WHERE id=?", Date.now(), qid);
    createCallback(c, 'abandoned');
  } else if (c.status === 'active') run('UPDATE qcalls SET ended=? WHERE id=?', Date.now(), qid);
  pushQueues();
}

/** Missed / abandoned callers become callback tasks (Queue Missed Call Disposition). */
export function createCallback(qcall, reason) {
  if (!qcall.number || qcall.number.length < 4) return null;
  const dup = one("SELECT id FROM callbacks WHERE number=? AND status='open'", qcall.number);
  if (dup) return dup.id;
  const id = insert('INSERT INTO callbacks(number,name,queue_id,reason,created,status,qcall_id) VALUES(?,?,?,?,?,?,?)',
    qcall.number, qcall.caller, qcall.queue_id, reason, Date.now(), 'open', qcall.id);
  bus.publish('callbacks', {});
  return id;
}

// CareConnect — core REST API (directory, codes, nurse call, contact centre, on-call, messaging, paging, reports)
import crypto from 'node:crypto';
import { all, one, run, insert, tx, audit, hashPassword, allSettings, setSetting, getSetting, DEFAULT_SETTINGS } from './db.js';
import { bus } from './bus.js';
import * as tel from './telephony.js';
import * as svc from './services.js';
import { stats } from './reports.js';
import * as F from './features.js';
import { CODE_TYPES, NURSE_CALL_KINDS, ROLES, PERMS, STATUSES, DISPOSITIONS, DIAL_PLAN, can } from './constants.js';
import { route, fail, str, int, ipOf } from './http.js';
import { checkPasswordPolicy } from './security.js';

/** Other modules contribute fields to /api/bootstrap through this list. */
export const bootstrapExtras = [];

route('GET', '/api/me', ({ user }) => ({ user: svc.publicUser(user, true), perms: PERMS[user.role] }));

route('POST', '/api/me/status', ({ user, body }) => {
  if (!STATUSES.includes(body.status)) fail(400, 'Invalid status.');
  run('UPDATE users SET status=? WHERE id=?', body.status, user.id);
  tel.broadcastPresence();
  return { ok: true };
});

// ======================= BOOTSTRAP =======================
route('GET', '/api/bootstrap', ({ user }) => {
  const s = allSettings();
  return {
    me: svc.publicUser(user, true),
    perms: PERMS[user.role],
    hospital: s.hospital_name,
    settings: { nc_escalate_l1: +s.nc_escalate_l1, nc_escalate_l2: +s.nc_escalate_l2, ring_timeout: +s.ring_timeout, stun_server: s.stun_server, demo_mode: s.demo_mode === '1' },
    departments: all('SELECT * FROM departments ORDER BY name'),
    users: all('SELECT * FROM users WHERE active=1 ORDER BY name').map((u) => svc.publicUser(u)),
    presence: tel.presence(),
    activeCalls: tel.activeCalls(),
    rooms: all('SELECT * FROM rooms ORDER BY dept_id, room'),
    queues: svc.queuesState(),
    codes: svc.activeCodes(),
    nurseCalls: svc.openNurseCalls(),
    oncallNow: oncallNowAll(),
    constants: { CODE_TYPES, NURSE_CALL_KINDS, ROLES, STATUSES, DISPOSITIONS, DIAL_PLAN },
    ...Object.assign({}, ...bootstrapExtras.map((f) => f(user))),
  };
});

function oncallNowAll() {
  const now = Date.now();
  return all(`SELECT o.*, u.name, u.ext, u.title, d.name AS dept_name, d.code AS dept_code, d.ext AS dept_ext
              FROM oncall o JOIN users u ON u.id=o.user_id JOIN departments d ON d.id=o.dept_id
              WHERE o.starts<=? AND o.ends>? ORDER BY d.name`, now, now);
}

// ======================= SSE =======================
route('GET', '/api/stream', ({ user, req, res, url }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const id = bus.add(user.id, res, str(url.searchParams.get('device'), 40) || 'Web');
  res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ uid: user.id, cid: id, t: Date.now() })}\n\n`);
  req.on('close', () => bus.remove(id));
  return undefined; // keep open
});

// ======================= TELEPHONY =======================
route('POST', '/api/rtc', ({ user, body }) => tel.signal(user, body));
route('GET', '/api/calls/active', () => tel.activeCalls());
route('GET', '/api/dial/resolve', ({ user, url }) => {
  const r = tel.resolveDial(url.searchParams.get('to'), user);
  return { ok: !r.error, label: r.label, message: r.message, error: r.error };
});

function cdrQuery(user, url) {
  const where = []; const args = [];
  const mine = url.searchParams.get('mine') === '1' || !can(user, 'reports.view');
  if (mine) { where.push('(c.from_user=? OR c.to_user=?)'); args.push(user.id, user.id); }
  const kind = url.searchParams.get('kind'); if (kind) { where.push('c.kind=?'); args.push(kind); }
  const status = url.searchParams.get('status'); if (status) { where.push('c.status=?'); args.push(status); }
  const qs = str(url.searchParams.get('q'), 60); if (qs) { where.push('(c.from_label LIKE ? OR c.to_label LIKE ? OR c.dialed LIKE ?)'); args.push(`%${qs}%`, `%${qs}%`, `%${qs}%`); }
  const days = int(url.searchParams.get('days')) || 7; where.push('c.started>=?'); args.push(Date.now() - days * 864e5);
  const limit = Math.min(int(url.searchParams.get('limit')) || 200, 5000);
  return all(`SELECT c.*, q.name AS queue_name FROM calls c LEFT JOIN queues q ON q.id=c.queue_id
              ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.started DESC LIMIT ${limit}`, ...args);
}
route('GET', '/api/calls', ({ user, url }) => cdrQuery(user, url));
route('GET', '/api/calls.csv', ({ user, url, res, req }) => {
  url.searchParams.set('limit', '5000');
  const rows = cdrQuery(user, url);
  const cols = ['id', 'kind', 'from_label', 'to_label', 'dialed', 'queue_name', 'started', 'answered', 'ended', 'status', 'wait', 'duration', 'disposition'];
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const iso = (v) => (v ? new Date(v).toISOString() : '');
  const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => esc(['started', 'answered', 'ended'].includes(c) ? iso(r[c]) : r[c])).join(',')));
  audit(user.id, 'cdr.export', `${rows.length} rows`, ipOf(req));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="careconnect-cdr-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.end(lines.join('\n'));
  return undefined;
});
route('POST', '/api/calls/:id/note', ({ user, params, body }) => {
  const c = one('SELECT * FROM calls WHERE id=?', int(params.id));
  if (!c || (c.from_user !== user.id && c.to_user !== user.id && !can(user, 'reports.view'))) fail(404, 'Call not found.');
  run('UPDATE calls SET notes=? WHERE id=?', str(body.notes, 2000), c.id);
  return { ok: true };
});

// ======================= DIRECTORY & ADMIN =======================
route('GET', '/api/users', ({ user }) =>
  all('SELECT * FROM users ORDER BY active DESC, name').map((u) => svc.publicUser(u, can(user, 'users.admin'))));

function validateUserFields(b, existingId = null) {
  const out = {};
  if (b.name !== undefined) { out.name = str(b.name, 80); if (!out.name) fail(400, 'Name is required.'); }
  if (b.username !== undefined) {
    out.username = str(b.username, 40).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(out.username)) fail(400, 'Username must be 3–40 chars: letters, digits, dot, dash, underscore.');
    if (one('SELECT id FROM users WHERE lower(username)=? AND id<>?', out.username, existingId || 0)) fail(409, 'Username already exists.');
  }
  if (b.ext !== undefined) {
    out.ext = str(b.ext, 6);
    if (!/^1\d{3}$/.test(out.ext)) fail(400, 'Staff extensions must be 4 digits in the 1xxx range.');
    if (one('SELECT id FROM users WHERE ext=? AND id<>?', out.ext, existingId || 0)) fail(409, `Extension ${out.ext} is already assigned.`);
  }
  if (b.role !== undefined) { if (!ROLES[b.role]) fail(400, 'Invalid role.'); out.role = b.role; }
  if (b.dept_id !== undefined) { out.dept_id = int(b.dept_id); if (!one('SELECT id FROM departments WHERE id=?', out.dept_id)) fail(400, 'Invalid department.'); }
  if (b.title !== undefined) out.title = str(b.title, 80);
  if (b.mobile !== undefined) out.mobile = str(b.mobile, 30);
  if (b.email !== undefined) { out.email = str(b.email, 120); if (out.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.email)) fail(400, 'Invalid email.'); }
  if (b.active !== undefined) out.active = b.active ? 1 : 0;
  return out;
}
route('POST', '/api/users', { perm: 'users.admin' }, ({ user, body, req }) => {
  const f = validateUserFields(body);
  for (const k of ['name', 'username', 'ext', 'role', 'dept_id']) if (f[k] === undefined) fail(400, `${k} is required.`);
  const temp = body.password ? String(body.password) : crypto.randomBytes(6).toString('base64url') + '9a';
  if (body.password) checkPasswordPolicy(temp);
  const id = insert('INSERT INTO users(username,pw,name,role,title,dept_id,ext,mobile,email,status,created,pw_must_change,sip_password) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)',
    f.username, hashPassword(temp), f.name, f.role, f.title || '', f.dept_id, f.ext, f.mobile || '', f.email || '', 'available', Date.now(), crypto.randomBytes(12).toString('base64url'));
  audit(user.id, 'user.create', `${f.username} (${f.ext})`, ipOf(req));
  bus.publish('directory', {});
  return { user: svc.publicUser(one('SELECT * FROM users WHERE id=?', id), true), temp_password: body.password ? undefined : temp };
});
route('PUT', '/api/users/:id', { perm: 'users.admin' }, ({ user, params, body, req }) => {
  const id = int(params.id);
  if (!one('SELECT id FROM users WHERE id=?', id)) fail(404, 'User not found.');
  const f = validateUserFields(body, id);
  if (id === user.id && (f.active === 0 || (f.role && f.role !== 'admin'))) fail(400, 'You cannot deactivate or demote your own account.');
  const keys = Object.keys(f);
  if (keys.length) run(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`, ...keys.map((k) => f[k]), id);
  if (f.active === 0) { run('DELETE FROM sessions WHERE user_id=?', id); bus.kick(id); }
  audit(user.id, 'user.update', `#${id} ${JSON.stringify(f)}`, ipOf(req));
  bus.publish('directory', {});
  return { user: svc.publicUser(one('SELECT * FROM users WHERE id=?', id), true) };
});
route('POST', '/api/users/:id/reset', { perm: 'users.admin' }, ({ user, params, req }) => {
  const id = int(params.id);
  const u = one('SELECT * FROM users WHERE id=?', id);
  if (!u) fail(404, 'User not found.');
  const temp = crypto.randomBytes(6).toString('base64url') + '7k';
  run('UPDATE users SET pw=?, pw_must_change=1, pw_changed=? WHERE id=?', hashPassword(temp), Date.now(), id);
  run('DELETE FROM sessions WHERE user_id=?', id);
  audit(user.id, 'user.password_reset', u.username, ipOf(req));
  return { temp_password: temp };
});

route('GET', '/api/departments', () => all('SELECT * FROM departments ORDER BY name'));
route('POST', '/api/departments', { perm: 'users.admin' }, ({ user, body, req }) => {
  const code = str(body.code, 6).toUpperCase(); const name = str(body.name, 80); const ext = str(body.ext, 6);
  if (!/^[A-Z]{2,6}$/.test(code)) fail(400, 'Code must be 2–6 letters.');
  if (!name) fail(400, 'Name is required.');
  if (!/^[23]\d{3}$/.test(ext)) fail(400, 'Ring-group extension must be 2xxx or 3xxx.');
  if (one('SELECT id FROM departments WHERE code=? OR ext=?', code, ext)) fail(409, 'Code or extension already in use.');
  const id = insert('INSERT INTO departments(code,name,floor,ext,kind) VALUES(?,?,?,?,?)', code, name, str(body.floor, 40), ext, str(body.kind, 20) || 'clinical');
  audit(user.id, 'dept.create', `${code} ${name}`, ipOf(req));
  bus.publish('directory', {});
  return one('SELECT * FROM departments WHERE id=?', id);
});

route('GET', '/api/rooms', () => all('SELECT * FROM rooms ORDER BY dept_id, room'));
route('PUT', '/api/rooms/:id', ({ user, params, body, req }) => {
  const room = one('SELECT * FROM rooms WHERE id=?', int(params.id));
  if (!room) fail(404, 'Room not found.');
  if (!can(user, 'rooms.assign') && !(user.role === 'charge_nurse' && user.dept_id === room.dept_id)) fail(403, 'Only charge nurses or admins can assign rooms.');
  const nid = int(body.nurse_id);
  if (nid && !one("SELECT id FROM users WHERE id=? AND role IN ('nurse','charge_nurse') AND active=1", nid)) fail(400, 'Not a nurse.');
  run('UPDATE rooms SET nurse_id=? WHERE id=?', nid, room.id);
  audit(user.id, 'room.assign', `${room.room} → ${nid || 'unassigned'}`, ipOf(req));
  bus.publish('rooms', all('SELECT * FROM rooms ORDER BY dept_id, room'));
  return { ok: true };
});

// ======================= EMERGENCY CODES =======================
route('GET', '/api/codes', ({ url }) => {
  const status = url.searchParams.get('status');
  const rows = status ? all('SELECT id FROM codes WHERE status=? ORDER BY triggered_at DESC LIMIT 100', status)
    : all('SELECT id FROM codes ORDER BY triggered_at DESC LIMIT 100');
  return rows.map((r) => svc.codeById(r.id));
});
route('POST', '/api/codes', ({ user, body, req }) => {
  const type = str(body.type, 12).toUpperCase();
  const location = str(body.location, 120);
  if (!location) fail(400, 'Location is required so responders know where to go.');
  return svc.triggerCode(user, type, int(body.dept_id), location, str(body.notes, 300), ipOf(req));
});
route('POST', '/api/codes/:id/ack', ({ user, params, req }) => {
  const c = one("SELECT * FROM codes WHERE id=? AND status='active'", int(params.id));
  if (!c) fail(404, 'Code is not active.');
  const now = Date.now();
  run('INSERT OR IGNORE INTO code_acks(code_id,user_id,ts) VALUES(?,?,?)', c.id, user.id, now);
  if (!c.first_ack) run('UPDATE codes SET first_ack=? WHERE id=?', now, c.id);
  audit(user.id, 'code.respond', `#${c.id} ${c.type}`, ipOf(req));
  const code = svc.codeById(c.id);
  bus.publish('code', { action: 'ack', code, by: { id: user.id, name: user.name } });
  return code;
});
route('POST', '/api/codes/:id/resolve', { perm: 'code.resolve' }, ({ user, params, body, req }) => {
  const c = one("SELECT * FROM codes WHERE id=? AND status='active'", int(params.id));
  if (!c) fail(404, 'Code is not active.');
  const outcome = str(body.outcome, 200) || 'All clear';
  run("UPDATE codes SET status='resolved', resolved_at=?, resolved_by=?, outcome=? WHERE id=?", Date.now(), user.id, outcome, c.id);
  const code = svc.codeById(c.id);
  const def = CODE_TYPES[c.type];
  svc.sendPage(user.id, 'all', `${def.label}, ${c.location}, all clear.`, 'normal');
  svc.postMessage(user.id, 'all', `✅ ${def.label} — ${c.location} — ALL CLEAR (${outcome})`, 'normal');
  audit(user.id, 'code.resolve', `#${c.id} ${outcome}`, ipOf(req));
  bus.publish('code', { action: 'resolved', code });
  return code;
});

// ======================= NURSE CALL =======================
route('GET', '/api/nursecalls', ({ url }) => {
  if (url.searchParams.get('history') === '1') {
    return all('SELECT id FROM nurse_calls ORDER BY created DESC LIMIT 150').map((r) => svc.nurseCallById(r.id));
  }
  return svc.openNurseCalls();
});
route('POST', '/api/nursecalls', ({ body }) => {
  const nc = svc.createNurseCall(int(body.room_id), str(body.bed, 4), str(body.kind, 20), 'staff');
  return nc;
});
route('POST', '/api/nursecalls/:id/ack', { perm: 'nurse.handle' }, ({ user, params, req }) => {
  const n = one("SELECT * FROM nurse_calls WHERE id=? AND status='open'", int(params.id));
  if (!n) fail(409, 'Already acknowledged or resolved.');
  run("UPDATE nurse_calls SET status='acknowledged', ack_at=?, ack_by=? WHERE id=?", Date.now(), user.id, n.id);
  audit(user.id, 'nursecall.ack', `#${n.id}`, ipOf(req));
  const nc = svc.nurseCallById(n.id);
  bus.publish('nursecall', { action: 'ack', call: nc });
  return nc;
});
route('POST', '/api/nursecalls/:id/resolve', { perm: 'nurse.handle' }, ({ user, params, req }) => {
  const n = one("SELECT * FROM nurse_calls WHERE id=? AND status IN ('open','acknowledged')", int(params.id));
  if (!n) fail(409, 'Already resolved.');
  const now = Date.now();
  run("UPDATE nurse_calls SET status='resolved', resolved_at=?, resolved_by=?, ack_at=COALESCE(ack_at,?), ack_by=COALESCE(ack_by,?) WHERE id=?", now, user.id, now, user.id, n.id);
  audit(user.id, 'nursecall.resolve', `#${n.id}`, ipOf(req));
  const nc = svc.nurseCallById(n.id);
  bus.publish('nursecall', { action: 'resolved', call: nc });
  return nc;
});

// Bedside terminal (device-key authenticated, no staff login)
function bedsideRoom(url, body) {
  const key = (body && body.key) || url.searchParams.get('key');
  const expected = getSetting('bedside_key');
  if (!key || !expected || key.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected))) fail(401, 'Invalid device key.');
  const roomName = str((body && body.room) || url.searchParams.get('room'), 20);
  const room = one('SELECT r.*, d.name AS ward FROM rooms r JOIN departments d ON d.id=r.dept_id WHERE r.room=?', roomName);
  if (!room) fail(404, 'Unknown room.');
  return room;
}
route('GET', '/api/bedside', { auth: false }, ({ url }) => {
  const room = bedsideRoom(url, null);
  const bed = str(url.searchParams.get('bed'), 4) || room.beds.split(',')[0];
  const open = one("SELECT id FROM nurse_calls WHERE room_id=? AND bed=? AND status IN ('open','acknowledged') ORDER BY id DESC LIMIT 1", room.id, bed);
  const nurse = room.nurse_id ? one('SELECT name FROM users WHERE id=?', room.nurse_id) : null;
  return { room: room.room, ward: room.ward, beds: room.beds.split(','), bed, nurse: nurse?.name || null, hospital: getSetting('hospital_name'),
    kinds: NURSE_CALL_KINDS, current: open ? svc.nurseCallById(open.id) : null };
});
route('POST', '/api/bedside', { auth: false }, ({ url, body, req }) => {
  const room = bedsideRoom(url, body);
  const nc = svc.createNurseCall(room.id, str(body.bed, 4), str(body.kind, 20), 'bedside');
  audit(null, 'bedside.call', `${room.room}-${nc.bed} ${nc.kind}`, ipOf(req));
  return nc;
});
route('POST', '/api/bedside/cancel', { auth: false }, ({ url, body }) => {
  const room = bedsideRoom(url, body);
  const n = one("SELECT id FROM nurse_calls WHERE room_id=? AND bed=? AND status='open' ORDER BY id DESC LIMIT 1", room.id, str(body.bed, 4));
  if (n) {
    run("UPDATE nurse_calls SET status='cancelled', resolved_at=? WHERE id=?", Date.now(), n.id);
    bus.publish('nursecall', { action: 'resolved', call: svc.nurseCallById(n.id) });
  }
  return { ok: true };
});

// ======================= CONTACT CENTRE =======================
route('GET', '/api/queues', () => svc.queuesState());
route('POST', '/api/queues/:id/login', ({ user, params, body }) => {
  const qid = int(params.id);
  const m = one('SELECT * FROM queue_members WHERE queue_id=? AND user_id=?', qid, user.id);
  if (!m && !can(user, 'queue.answer')) fail(403, 'You are not a member of this queue.');
  if (m) run('UPDATE queue_members SET logged_in=? WHERE queue_id=? AND user_id=?', body.logged_in ? 1 : 0, qid, user.id);
  else insert('INSERT INTO queue_members(queue_id,user_id,logged_in) VALUES(?,?,?)', qid, user.id, body.logged_in ? 1 : 0);
  svc.pushQueues();
  return { ok: true };
});
route('POST', '/api/inbound', { perm: 'queue.sim' }, ({ user, body, req }) => {
  const r = svc.createInboundCall({ number: str(body.number, 30) || '0917 000 0000', caller: str(body.caller, 60), digits: str(body.digits, 40), did: str(body.did, 30), source: 'simulator' });
  audit(user.id, 'ivr.simulate', `${body.number} → ${r.routed}`, ipOf(req));
  return r;
});
const canAnswerQueue = (user, qid) => can(user, 'queue.answer') || !!one('SELECT 1 AS x FROM queue_members WHERE queue_id=? AND user_id=?', qid, user.id);
const fsMod = () => import('./pbx/freeswitch.js');
route('POST', '/api/qcalls/:id/answer', async ({ user, params }) => {
  const id = int(params.id);
  const r = tx(() => {
    const c = one('SELECT * FROM qcalls WHERE id=?', id);
    if (!c) fail(404, 'Call not found.');
    if (!canAnswerQueue(user, c.queue_id) && c.agent_id !== user.id) fail(403, 'You are not an agent of this queue.');
    if (c.status !== 'waiting' && !(c.status === 'ringing' && c.agent_id === user.id)) fail(409, 'Another agent already took this call.');
    if (one("SELECT id FROM qcalls WHERE agent_id=? AND status='active'", user.id)) fail(409, 'Finish your current caller first.');
    run("UPDATE qcalls SET status='active', agent_id=?, answered=? WHERE id=?", user.id, Date.now(), id);
    return one('SELECT * FROM qcalls WHERE id=?', id);
  });
  if (r.fs_uuid) {
    try { (await fsMod()).answerQueueCall(r, user); }
    catch (e) { run("UPDATE qcalls SET status='waiting', agent_id=NULL, answered=NULL WHERE id=?", id); svc.pushQueues(); fail(503, `Could not connect the caller: ${e.message}`); }
  }
  F.emit('qcall.answered', { id, agent: { name: user.name, ext: user.ext }, number: r.number, caller: r.caller });
  svc.pushQueues();
  tel.broadcastPresence();
  const screenpop = getSetting('crm_screenpop_url');
  return { ...r, screenpop: screenpop ? screenpop.replace('{number}', encodeURIComponent(r.number)).replace('{name}', encodeURIComponent(r.caller || '')).replace('{dnis}', encodeURIComponent(r.dnis || '')) : null, lookup: F.lookupCaller(r.number) };
});
route('POST', '/api/qcalls/:id/end', async ({ user, params, body }) => {
  const c = one("SELECT q.*, qu.name AS qname, qu.ext AS qext FROM qcalls q JOIN queues qu ON qu.id=q.queue_id WHERE q.id=? AND q.status='active'", int(params.id));
  if (!c || c.agent_id !== user.id) fail(404, 'No such active call for you.');
  const now = Date.now();
  const disp = DISPOSITIONS.includes(body.disposition) ? body.disposition : 'Other';
  if (c.fs_uuid && !c.ended) { try { await (await fsMod()).hangupUuid(c.fs_uuid); } catch {} }
  run("UPDATE qcalls SET status='completed', ended=COALESCE(ended,?), disposition=?, notes=? WHERE id=?", now, disp, str(body.notes, 2000), c.id);
  insert(`INSERT INTO calls(uuid,kind,from_label,to_user,to_label,dialed,queue_id,started,answered,ended,status,duration,wait,disposition,notes,external,fs_uuid)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), 'inbound', `${c.caller} · ${c.number}`, user.id, `${user.name} (${user.ext})`, c.qext, c.queue_id,
  c.entered, c.answered, now, 'answered', Math.round(((c.ended || now) - c.answered) / 1000), Math.round((c.answered - c.entered) / 1000), disp, str(body.notes, 2000), c.number, c.fs_uuid);
  if (disp === 'Callback scheduled') svc.createCallback(c, 'requested');
  F.emit('qcall.ended', { id: c.id, disposition: disp, agent: user.name, number: c.number });
  svc.pushQueues(); tel.broadcastPresence(); bus.publish('cdr', {});
  return { ok: true };
});
route('POST', '/api/qcalls/:id/transfer', async ({ user, params, body, req }) => {
  const c = one("SELECT * FROM qcalls WHERE id=? AND status='active'", int(params.id));
  if (!c || c.agent_id !== user.id) fail(404, 'No such active call for you.');
  if (body.queue_id) {
    const q = one('SELECT * FROM queues WHERE id=?', int(body.queue_id));
    if (!q) fail(404, 'Queue not found.');
    if (c.fs_uuid) await (await fsMod()).transferUuid(c.fs_uuid, `ccq_${q.id}`, 'public');
    run("UPDATE qcalls SET queue_id=?, status='waiting', agent_id=NULL, answered=NULL, entered=?, ivr_path=ivr_path||'>T', notes=? WHERE id=?",
      q.id, Date.now(), str(body.notes, 2000), c.id);
    audit(user.id, 'qcall.transfer', `#${c.id} → queue ${q.name}`, ipOf(req));
  } else if (body.ext) {
    const t = one('SELECT * FROM users WHERE ext=? AND active=1', str(body.ext, 6));
    if (!t) fail(404, 'Extension not found.');
    if (c.fs_uuid) {
      await (await fsMod()).transferUuid(c.fs_uuid, t.ext, 'careconnect');
      run("UPDATE qcalls SET status='completed', ended=?, disposition='Transferred', notes=? WHERE id=?", Date.now(), str(body.notes, 2000), c.id);
    } else {
      if (!bus.isOnline(t.id)) fail(409, `${t.name} is offline.`);
      run("UPDATE qcalls SET status='ringing', agent_id=?, notes=? WHERE id=?", t.id, str(body.notes, 2000), c.id);
      bus.publish('alert', { kind: 'transfer', id: c.id, priority: 2, title: `📞 Transferred call from ${user.name}`, body: `${c.caller} · ${c.number}${body.notes ? ' — ' + str(body.notes, 120) : ''}` }, [t.id]);
    }
    audit(user.id, 'qcall.transfer', `#${c.id} → ${t.ext}`, ipOf(req));
  } else fail(400, 'Choose a queue or an extension.');
  svc.pushQueues(); tel.broadcastPresence();
  return { ok: true };
});
route('GET', '/api/qcalls/mine', ({ user }) => all("SELECT q.*, qu.name AS queue_name FROM qcalls q JOIN queues qu ON qu.id=q.queue_id WHERE agent_id=? AND status IN ('active','ringing')", user.id));

// ---- callbacks (missed / abandoned callers) ----
route('GET', '/api/callbacks', ({ url }) => all(`SELECT c.*, q.name AS queue_name, u.name AS assigned_name FROM callbacks c LEFT JOIN queues q ON q.id=c.queue_id
  LEFT JOIN users u ON u.id=c.assigned_to WHERE c.status=? ORDER BY c.created DESC LIMIT 200`, url.searchParams.get('status') || 'open'));
route('POST', '/api/callbacks/:id', ({ user, params, body }) => {
  const cb = one('SELECT * FROM callbacks WHERE id=?', int(params.id));
  if (!cb) fail(404, 'Not found.');
  if (!can(user, 'callback.handle') && !one('SELECT 1 AS x FROM queue_members WHERE queue_id=? AND user_id=?', cb.queue_id, user.id)) fail(403, 'Not your queue.');
  if (body.action === 'claim') run('UPDATE callbacks SET assigned_to=? WHERE id=?', user.id, cb.id);
  else if (body.action === 'done') run("UPDATE callbacks SET status='done', done_at=?, disposition=?, notes=?, assigned_to=COALESCE(assigned_to,?) WHERE id=?", Date.now(), str(body.disposition, 60) || 'Called back', str(body.notes, 1000), user.id, cb.id);
  else if (body.action === 'dismiss') run("UPDATE callbacks SET status='dismissed', done_at=?, assigned_to=? WHERE id=?", Date.now(), user.id, cb.id);
  bus.publish('callbacks', {});
  return { ok: true };
});

// ---- IVR menus ----
route('GET', '/api/ivr', () => all('SELECT * FROM ivr_menus ORDER BY id').map((m) => ({ ...m, options: JSON.parse(m.options || '{}') })));
const IVR_ACTIONS = ['queue', 'ext', 'ringgroup', 'ivr', 'voicemail', 'dialbyname', 'message', 'conference', 'hangup'];
function cleanIvr(body) {
  const clean = {};
  for (const [k, v0] of Object.entries(body.options || {})) {
    if (!/^[0-9*#]$/.test(k) || !IVR_ACTIONS.includes(v0.action)) continue;
    const o = { label: str(v0.label, 80), action: v0.action };
    if (v0.action === 'queue') { o.target = int(v0.target); if (!one('SELECT id FROM queues WHERE id=?', o.target)) fail(400, `Key ${k}: queue missing.`); }
    else if (v0.action === 'ivr') { o.target = int(v0.target); if (!one('SELECT id FROM ivr_menus WHERE id=?', o.target)) fail(400, `Key ${k}: sub-menu missing.`); }
    else if (['ext', 'ringgroup', 'voicemail', 'conference'].includes(v0.action)) { o.target = str(v0.target, 10); if (!o.target) fail(400, `Key ${k}: enter a number.`); }
    else if (v0.action === 'message') o.message = str(v0.message, 400);
    clean[k] = o;
  }
  if (!Object.keys(clean).length) fail(400, 'IVR needs at least one option.');
  return clean;
}
route('POST', '/api/ivr', { perm: 'ivr.edit' }, ({ user, body, req }) => {
  const opts = cleanIvr(body);
  const id = insert('INSERT INTO ivr_menus(name,greeting,prompt_id,options,default_option,allow_ext,timeout,repeats) VALUES(?,?,?,?,?,?,?,?)',
    str(body.name, 80) || 'New menu', str(body.greeting, 1000), int(body.prompt_id), JSON.stringify(opts), opts[body.default_option] ? body.default_option : Object.keys(opts)[0],
    body.allow_ext === false ? 0 : 1, int(body.timeout) || 5, int(body.repeats) ?? 2);
  audit(user.id, 'ivr.create', str(body.name, 80), ipOf(req));
  return { id };
});
route('PUT', '/api/ivr/:id', { perm: 'ivr.edit' }, ({ user, body, req, params }) => {
  const id = int(params.id);
  if (!one('SELECT id FROM ivr_menus WHERE id=?', id)) fail(404, 'Menu not found.');
  const opts = cleanIvr(body);
  run('UPDATE ivr_menus SET name=?, greeting=?, prompt_id=?, options=?, default_option=?, allow_ext=?, timeout=?, repeats=? WHERE id=?',
    str(body.name, 80) || 'Menu', str(body.greeting, 1000), int(body.prompt_id), JSON.stringify(opts), opts[body.default_option] ? body.default_option : Object.keys(opts)[0],
    body.allow_ext === false ? 0 : 1, int(body.timeout) || 5, int(body.repeats) ?? 2, id);
  audit(user.id, 'ivr.update', `#${id}`, ipOf(req));
  return { ok: true };
});
route('DELETE', '/api/ivr/:id', { perm: 'ivr.edit' }, ({ params }) => {
  const id = int(params.id);
  if (id === 1) fail(400, 'The main menu cannot be deleted.');
  run('DELETE FROM ivr_menus WHERE id=?', id); return { ok: true };
});

// ======================= ON-CALL =======================
route('GET', '/api/oncall', ({ url }) => {
  const from = int(url.searchParams.get('from')) || Date.now() - 864e5;
  const to = int(url.searchParams.get('to')) || from + 8 * 864e5;
  return all(`SELECT o.*, u.name, u.ext, d.name AS dept_name, d.code AS dept_code, d.ext AS dept_ext FROM oncall o
              JOIN users u ON u.id=o.user_id JOIN departments d ON d.id=o.dept_id WHERE o.ends>? AND o.starts<? ORDER BY o.starts`, from, to);
});
route('GET', '/api/oncall/now', () => oncallNowAll());
route('POST', '/api/oncall', { perm: 'oncall.edit' }, ({ user, body, req }) => {
  const dept = int(body.dept_id), uid = int(body.user_id), starts = int(body.starts), ends = int(body.ends);
  if (!one('SELECT id FROM departments WHERE id=?', dept)) fail(400, 'Choose a department.');
  if (!one('SELECT id FROM users WHERE id=? AND active=1', uid)) fail(400, 'Choose a staff member.');
  if (!starts || !ends || ends <= starts) fail(400, 'Shift end must be after its start.');
  if (ends - starts > 72 * 36e5) fail(400, 'Shifts longer than 72 hours are not allowed.');
  const id = insert('INSERT INTO oncall(dept_id,user_id,starts,ends,label) VALUES(?,?,?,?,?)', dept, uid, starts, ends, str(body.label, 40) || 'On call');
  audit(user.id, 'oncall.add', `#${id} dept ${dept} user ${uid}`, ipOf(req));
  bus.publish('oncall', oncallNowAll());
  return { id };
});
route('DELETE', '/api/oncall/:id', { perm: 'oncall.edit' }, ({ user, params, req }) => {
  run('DELETE FROM oncall WHERE id=?', int(params.id));
  audit(user.id, 'oncall.delete', `#${params.id}`, ipOf(req));
  bus.publish('oncall', oncallNowAll());
  return { ok: true };
});

// ======================= MESSAGING =======================
route('GET', '/api/channels', ({ user }) => {
  const rows = all(`SELECT channel, MAX(id) AS last_id, MAX(created) AS last_at FROM messages
                    WHERE channel='all' OR channel LIKE 'dept:%' OR channel LIKE ? OR channel LIKE ? GROUP BY channel`, `dm:${user.id}-%`, `dm:%-${user.id}`);
  return rows.filter((r) => svc.channelAllowed(user, r.channel));
});
route('GET', '/api/messages', ({ user, url }) => {
  const channel = str(url.searchParams.get('channel'), 40);
  if (!svc.channelAllowed(user, channel)) fail(403, 'No access to this channel.');
  const before = int(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const ids = all('SELECT id FROM messages WHERE channel=? AND id<? ORDER BY id DESC LIMIT 80', channel, before).map((r) => r.id).reverse();
  return ids.map(svc.messageById);
});
route('POST', '/api/messages', ({ user, body }) => {
  let channel = str(body.channel, 40);
  if (body.to_user) channel = svc.dmChannel(user.id, int(body.to_user));
  if (!svc.channelAllowed(user, channel)) fail(403, 'No access to this channel.');
  const text = str(body.body, 4000);
  if (!text) fail(400, 'Message is empty.');
  const priority = ['normal', 'urgent', 'stat'].includes(body.priority) ? body.priority : 'normal';
  const msg = svc.postMessage(user.id, channel, text, priority);
  if (priority !== 'normal') {
    const aud = svc.channelAudience(channel) || (channel.startsWith('dept:') ? svc.usersByDept(one('SELECT id FROM departments WHERE code=?', channel.slice(5)).id).map((u) => u.id) : null);
    bus.publish('alert', { kind: 'message', priority: priority === 'stat' ? 3 : 2, title: `${priority.toUpperCase()} from ${user.name}`, body: text.slice(0, 140), channel }, (aud || [...bus.onlineUsers()]).filter((x) => x !== user.id));
    const recipients = (aud || all('SELECT id FROM users WHERE active=1').map((u) => u.id)).filter((x) => x !== user.id);
    F.emit('message.urgent', { recipients, priority, from: user.name, text: text.slice(0, 280), channel });
  }
  return msg;
});
route('POST', '/api/messages/:id/ack', ({ user, params }) => {
  const m = one('SELECT * FROM messages WHERE id=?', int(params.id));
  if (!m || !svc.channelAllowed(user, m.channel)) fail(404, 'Message not found.');
  run('INSERT OR IGNORE INTO message_acks(message_id,user_id,ts) VALUES(?,?,?)', m.id, user.id, Date.now());
  const msg = svc.messageById(m.id);
  bus.publish('message_ack', msg, svc.channelAudience(m.channel));
  return msg;
});

// ======================= PAGING =======================
route('GET', '/api/pages', () => all('SELECT p.*, u.name AS sender_name FROM pages p LEFT JOIN users u ON u.id=p.sender_id ORDER BY p.id DESC LIMIT 60'));
route('POST', '/api/pages', { perm: 'page.send' }, ({ user, body, req }) => {
  const zone = str(body.zone, 10) || 'all';
  if (zone !== 'all' && !one('SELECT id FROM departments WHERE code=?', zone)) fail(400, 'Unknown zone.');
  const message = str(body.message, 400);
  if (!message) fail(400, 'Message is required.');
  const p = svc.sendPage(user.id, zone, message, ['normal', 'high'].includes(body.priority) ? body.priority : 'normal');
  audit(user.id, 'page.send', `${zone}: ${message}`, ipOf(req));
  return p;
});

// ======================= REPORTS / ADMIN =======================
route('GET', '/api/stats', () => stats());
route('GET', '/api/audit', { perm: 'audit.view' }, ({ url }) => {
  const qs = str(url.searchParams.get('q'), 60);
  return all(`SELECT a.*, u.name AS user_name FROM audit a LEFT JOIN users u ON u.id=a.user_id
              ${qs ? 'WHERE a.action LIKE ? OR a.detail LIKE ? OR u.name LIKE ?' : ''} ORDER BY a.id DESC LIMIT 300`, ...(qs ? [`%${qs}%`, `%${qs}%`, `%${qs}%`] : []));
});
const SECRET_KEYS = ['smtp_pass', 'fs_esl_password', 'ldap_bind_pw', 'ldap_server_password', 'oidc_client_secret', 'sms_api_key', 'viber_token',
  'messenger_page_token', 'messenger_app_secret', 'fhir_token', 'turn_secret', 'vapid_private', 'snmp_community'];
const MASK = '••••••••';
const settingsListeners = [];
export const onSettingsChanged = (fn) => settingsListeners.push(fn);
const maskedSettings = () => { const s = allSettings(); for (const k of SECRET_KEYS) if (s[k]) s[k] = MASK; return s; };
route('GET', '/api/settings', { perm: 'settings.admin' }, () => maskedSettings());
route('PUT', '/api/settings', { perm: 'settings.admin' }, ({ user, body, req }) => {
  const numeric = { nc_escalate_l1: [10, 3600], nc_escalate_l2: [20, 7200], code_reminder: [10, 600], queue_abandon: [30, 3600], ring_timeout: [10, 120],
    voicemail_after: [5, 120], park_timeout: [30, 1800], recording_retention_days: [0, 3650], autoclip_hours: [1, 168], max_calls_per_min: [1, 120], max_calls_per_day: [1, 100000],
    pw_min_length: [8, 64], pw_expiry_days: [0, 365], lockout_attempts: [3, 50], lockout_minutes: [1, 1440], autoblock_attempts: [5, 500], autoblock_minutes: [5, 10080],
    backup_keep: [1, 365], archive_after_days: [1, 3650], fs_esl_port: [1, 65535], fs_sip_port: [1, 65535], smtp_port: [1, 65535],
    ldap_server_port: [0, 65535], snmp_port: [0, 65535], ami_port: [0, 65535], hl7_port: [0, 65535] };
  const changed = [];
  for (const [k, v] of Object.entries(body)) {
    if (!(k in DEFAULT_SETTINGS) && k !== 'prov_password') continue;
    if (SECRET_KEYS.includes(k) && v === MASK) continue;
    if (numeric[k]) { const n = int(v); if (!(n >= numeric[k][0] && n <= numeric[k][1])) fail(400, `${k} must be between ${numeric[k][0]} and ${numeric[k][1]}.`); setSetting(k, n); }
    else if (k === 'demo_mode') setSetting(k, v === true || v === '1' || v === 1 ? '1' : '0');
    else if (k === 'bedside_key') setSetting(k, v === 'rotate' ? crypto.randomBytes(9).toString('base64url') : getSetting('bedside_key'));
    else if (k === 'media_mode') { if (!['p2p', 'freeswitch'].includes(v)) fail(400, 'media_mode must be p2p or freeswitch.'); setSetting(k, v); }
    else setSetting(k, str(v, 2000));
    changed.push(k);
  }
  if (+getSetting('nc_escalate_l2') <= +getSetting('nc_escalate_l1')) fail(400, 'Level-2 escalation must come after level-1.');
  audit(user.id, 'settings.update', changed.join(', '), ipOf(req));
  bus.publish('settings', { hospital: getSetting('hospital_name'), demo_mode: getSetting('demo_mode') === '1', media_mode: getSetting('media_mode') });
  for (const f of settingsListeners) { try { f(changed); } catch (e) { console.error('[settings listener]', e); } }
  return maskedSettings();
});


// CareConnect — REST API for Phase 2–4 features
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, one, run, insert, audit, getSetting, getNum, hashPassword } from './db.js';
import { route, fail, str, int, bool, ipOf } from './http.js';
import { bus } from './bus.js';
import { can, ROLES, RINGTONES } from './constants.js';
import * as F from './features.js';
import * as tel from './telephony.js';
import { clickToCall, ctiControl } from './cti.js';
import { bootstrapExtras } from './api.js';
import { checkPasswordPolicy } from './security.js';

// ======================= generic CRUD =======================
export const V = {
  str: (max = 200, required = false) => (v, k) => { const s = str(v, max); if (required && !s) fail(400, `${k} is required.`); return s; },
  int: (min = -1e12, max = 1e12, def = null) => (v, k) => { if (v === '' || v == null) return def; const n = int(v); if (Number.isNaN(n) || n < min || n > max) fail(400, `${k} must be between ${min} and ${max}.`); return n; },
  num: (min = 0, max = 1e9) => (v, k) => { const n = Number(v); if (Number.isNaN(n) || n < min || n > max) fail(400, `${k} must be a number.`); return n; },
  bool: () => (v) => (bool(v) ? 1 : 0),
  oneOf: (list, def) => (v, k) => { if (v == null || v === '') return def; if (!list.includes(v)) fail(400, `${k} must be one of ${list.join(', ')}.`); return v; },
  json: (def = []) => (v, k) => { if (v == null || v === '') return JSON.stringify(def); try { return JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v); } catch { fail(400, `${k} must be valid JSON.`); } },
  pattern: (re, msg, max = 100) => (v, k) => { const s = str(v, max); if (s && !re.test(s)) fail(400, msg || `${k} is invalid.`); return s; },
  ref: (table) => (v, k) => { if (v === '' || v == null) return null; const n = int(v); if (!one(`SELECT id FROM ${table} WHERE id=?`, n)) fail(400, `${k}: not found.`); return n; },
};
export function crud(base, table, { perm, fields, order = 'id', list = null, onChange = null, readPerm = null, scope = null }) {
  const cols = Object.keys(fields);
  route('GET', base, readPerm === false ? {} : { perm: readPerm || perm }, ({ user }) => (list ? list(user) : all(`SELECT * FROM ${table} ${scope ? `WHERE ${scope(user).sql}` : ''} ORDER BY ${order}`, ...(scope ? scope(user).args : []))));
  const clean = (body, partial) => {
    const out = {};
    for (const k of cols) if (!partial || k in body) out[k] = fields[k](body[k], k);
    return out;
  };
  route('POST', base, { perm }, ({ user, body, req }) => {
    const f = clean(body, false);
    if (scope) Object.assign(f, scope(user).fill || {});
    const keys = Object.keys(f);
    const id = insert(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...keys.map((k) => f[k]));
    audit(user.id, `${table}.create`, `#${id}`, ipOf(req)); onChange?.('create', id);
    return one(`SELECT * FROM ${table} WHERE id=?`, id);
  });
  route('PUT', `${base}/:id`, { perm }, ({ user, body, params, req }) => {
    const id = int(params.id);
    const row = one(`SELECT * FROM ${table} WHERE id=?`, id);
    if (!row) fail(404, 'Not found.');
    if (scope && !scope(user).owns(row)) fail(403, 'Not yours.');
    const f = clean(body, true); const keys = Object.keys(f);
    if (keys.length) run(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`, ...keys.map((k) => f[k]), id);
    audit(user.id, `${table}.update`, `#${id}`, ipOf(req)); onChange?.('update', id);
    return one(`SELECT * FROM ${table} WHERE id=?`, id);
  });
  route('DELETE', `${base}/:id`, { perm }, ({ user, params, req }) => {
    const id = int(params.id);
    const row = one(`SELECT * FROM ${table} WHERE id=?`, id);
    if (!row) fail(404, 'Not found.');
    if (scope && !scope(user).owns(row)) fail(403, 'Not yours.');
    run(`DELETE FROM ${table} WHERE id=?`, id);
    audit(user.id, `${table}.delete`, `#${id}`, ipOf(req)); onChange?.('delete', id);
    return { ok: true };
  });
}
const pbxChanged = () => { bus.publish('pbx_config', {}); };
const DEST_TYPES = ['ivr', 'queue', 'ext', 'ringgroup', 'voicemail', 'conference', 'message', 'fax', 'hangup'];
const destV = (required) => (v, k) => {
  if ((v == null || v === '') && !required) return null;
  let d; try { d = typeof v === 'string' ? JSON.parse(v) : v; } catch { fail(400, `${k}: invalid destination.`); }
  if (!d || !DEST_TYPES.includes(d.type)) fail(400, `${k}: choose a destination.`);
  return JSON.stringify({ type: d.type, target: d.target ?? null, message: d.message ? str(d.message, 400) : undefined, label: d.label ? str(d.label, 80) : undefined });
};

// ======================= admin resources =======================
crud('/api/conferences', 'conferences', { perm: 'conference.host', readPerm: false, order: 'ext', fields: {
  ext: V.pattern(/^75\d\d$/, 'Conference numbers are 7500–7599.', 4), name: V.str(80, true), pin: V.pattern(/^\d{0,10}$/, 'PIN must be digits.', 10),
  moderator_pin: V.pattern(/^\d{0,10}$/, 'PIN must be digits.', 10), video: V.bool(), max_members: V.int(2, 50, 8), record: V.bool() } });
crud('/api/speed-dials', 'speed_dials', { perm: null, readPerm: false, order: 'code', fields: { code: V.pattern(/^\d{1,3}$/, 'Code is 1–3 digits.', 3), number: V.str(40, true), label: V.str(80) },
  scope: (u) => (can(u, 'settings.admin') ? { sql: '(owner_id IS NULL OR owner_id=?)', args: [u.id], owns: () => true, fill: {} } : { sql: 'owner_id=? OR owner_id IS NULL', args: [u.id], owns: (r) => r.owner_id === u.id, fill: { owner_id: u.id } }) });
crud('/api/phonebook', 'phonebook', { perm: null, readPerm: false, order: 'name', fields: { name: V.str(120, true), company: V.str(120), number: V.str(40, true), mobile: V.str(40), email: V.str(120), tags: V.str(120), vip: V.bool() },
  scope: (u) => (can(u, 'phonebook.edit') ? { sql: '(owner_id IS NULL OR owner_id=?)', args: [u.id], owns: (r) => r.owner_id === null || r.owner_id === u.id, fill: {} } : { sql: '(owner_id IS NULL OR owner_id=?)', args: [u.id], owns: (r) => r.owner_id === u.id, fill: { owner_id: u.id } }) });
crud('/api/blocklist', 'blocklist', { perm: 'pbx.admin', fields: { kind: V.oneOf(['block', 'allow'], 'block'), direction: V.oneOf(['in', 'out', 'both'], 'in'), pattern: V.str(60, true), note: V.str(200) } });
crud('/api/pins', 'pins', { perm: 'pbx.admin', fields: { pin: V.pattern(/^\d{3,10}$/, 'PIN is 3–10 digits.', 10), user_id: V.ref('users'), label: V.str(80), enabled: V.bool() } });
crud('/api/business-hours', 'business_hours', { perm: 'pbx.admin', fields: { name: V.str(80, true), schedule: V.json({ mon: [['08:00', '17:00']], tue: [['08:00', '17:00']], wed: [['08:00', '17:00']], thu: [['08:00', '17:00']], fri: [['08:00', '17:00']] }) }, readPerm: 'ivr.edit' });
crud('/api/holidays', 'holidays', { perm: 'pbx.admin', readPerm: 'ivr.edit', order: 'date', fields: { name: V.str(80, true), date: V.pattern(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.', 10), end_date: V.pattern(/^(\d{4}-\d{2}-\d{2})?$/, 'Use YYYY-MM-DD.', 10), recurring: V.bool() } });
route('GET', '/api/holidays/movable', () => { const y = new Date().getFullYear(); return [...F.movableHolidays(y), ...F.movableHolidays(y + 1)]; });
crud('/api/trunks', 'trunks', { perm: 'pbx.admin', onChange: pbxChanged, fields: {
  name: V.pattern(/^[A-Za-z0-9 _.-]{2,40}$/, 'Trunk name: 2–40 letters/digits.', 40), type: V.oneOf(['register', 'peer'], 'register'), host: V.str(120, true), port: V.int(1, 65535, 5060),
  transport: V.oneOf(['udp', 'tcp', 'tls'], 'udp'), username: V.str(80), password: V.str(120), auth_user: V.str(80), from_domain: V.str(120), caller_id: V.str(40),
  codecs: V.str(80), max_channels: V.int(1, 1000, 30), enabled: V.bool(), t38: V.bool(), srtp: V.bool() },
  list: () => all('SELECT * FROM trunks ORDER BY id').map((t) => ({ ...t, password: t.password ? '••••••••' : '' })) });
crud('/api/inbound-routes', 'inbound_routes', { perm: 'pbx.admin', readPerm: 'ivr.edit', order: 'priority DESC, id', onChange: pbxChanged, fields: {
  name: V.str(80, true), did: V.str(60), cid: V.str(60), hours_id: V.ref('business_hours'), dest_open: destV(true), dest_closed: destV(false), dest_holiday: destV(false),
  priority: V.int(-100, 100, 0), dnis_label: V.str(60), fax_detect: V.bool(), enabled: V.bool() } });
crud('/api/outbound-routes', 'outbound_routes', { perm: 'pbx.admin', order: 'emergency DESC, priority DESC, id', onChange: pbxChanged, fields: {
  name: V.str(80, true), pattern: V.str(60, true), trunk_ids: V.json([]), strip: V.int(0, 10, 0), prepend: V.pattern(/^[0-9+]*$/, 'Prepend digits only.', 10),
  roles: V.json([]), pin_required: V.bool(), emergency: V.bool(), priority: V.int(-100, 100, 0), enabled: V.bool() } });
crud('/api/rates', 'rates', { perm: 'pbx.admin', readPerm: 'reports.view', order: 'prefix', fields: { prefix: V.pattern(/^\+?\d{1,15}$/, 'Prefix must be digits.', 16), label: V.str(80), per_min: V.num(0, 10000), connect_fee: V.num(0, 10000), increment: V.int(1, 60, 60) } });
crud('/api/devices', 'devices', { perm: 'pbx.admin', order: 'id', fields: {
  mac: (v) => { const m = String(v || '').toLowerCase().replace(/[^0-9a-f]/g, ''); if (m.length !== 12) fail(400, 'MAC address must have 12 hex digits.'); return m; },
  vendor: V.oneOf(['yealink', 'grandstream', 'fanvil'], 'yealink'), model: V.str(40), user_id: V.ref('users'), label: V.str(80), blf: V.json([]) } });
crud('/api/webhooks', 'webhooks', { perm: 'settings.admin', fields: { name: V.str(80), url: V.pattern(/^https?:\/\/\S+$/, 'URL must start with http(s)://', 500), events: V.str(1000), secret: V.str(120), enabled: V.bool() } });

// ======================= my call settings =======================
const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };
route('GET', '/api/me/settings', ({ user }) => {
  const u = one('SELECT * FROM users WHERE id=?', user.id);
  return { fwd: parse(u.fwd, {}), call_waiting: !!u.call_waiting, intercom: !!u.intercom, vm_enabled: !!u.vm_enabled, vm_pin: u.vm_pin, vm_greeting: u.vm_greeting || '',
    vm_mode: u.vm_mode, vm_email: !!u.vm_email, email: u.email || '', secretary_id: u.secretary_id, boss_filter: !!u.boss_filter, boss_vip: parse(u.boss_vip, []),
    ringtones: parse(u.ringtones, {}), record_policy: u.record_policy, totp_enabled: !!u.totp_enabled, sip_user: u.ext, sip_password: u.sip_password,
    sip_domain: getSetting('fs_domain'), sip_server: getSetting('public_host') || getSetting('fs_host'), mobile: u.mobile || '', outbound_cid: u.outbound_cid || '' };
});
route('PUT', '/api/me/settings', ({ user, body, req }) => {
  const set = {};
  if (body.fwd !== undefined) {
    const f = {};
    for (const k of ['always', 'busy', 'noanswer', 'offline']) {
      const r = body.fwd[k] || {};
      const to = str(r.to, 30);
      if (r.on && !to) fail(400, `Forward on ${k}: enter a number or "vm".`);
      if (to && to !== 'vm' && !/^[0-9+*#]{3,20}$/.test(to)) fail(400, `Forward on ${k}: invalid number.`);
      if (to === user.ext) fail(400, 'You cannot forward to yourself.');
      f[k] = { on: !!r.on, to };
    }
    set.fwd = JSON.stringify(f);
  }
  for (const k of ['call_waiting', 'intercom', 'vm_enabled', 'vm_email', 'boss_filter']) if (body[k] !== undefined) set[k] = body[k] ? 1 : 0;
  if (body.vm_pin !== undefined) { const p = str(body.vm_pin, 10); if (!/^\d{4,10}$/.test(p)) fail(400, 'Voicemail PIN must be 4–10 digits.'); set.vm_pin = p; }
  if (body.vm_greeting !== undefined) set.vm_greeting = str(body.vm_greeting, 500);
  if (body.vm_mode !== undefined) set.vm_mode = body.vm_mode === 'announce' ? 'announce' : 'record';
  if (body.email !== undefined) { const e = str(body.email, 120); if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) fail(400, 'Invalid email.'); set.email = e; }
  if (body.mobile !== undefined) set.mobile = str(body.mobile, 30);
  if (body.secretary_id !== undefined) { const sid = int(body.secretary_id); if (sid && (sid === user.id || !one('SELECT id FROM users WHERE id=?', sid))) fail(400, 'Choose another staff member.'); set.secretary_id = sid; }
  if (body.boss_vip !== undefined) set.boss_vip = JSON.stringify((body.boss_vip || []).map(Number).filter(Boolean).slice(0, 50));
  if (body.ringtones !== undefined) { const r = {}; for (const [k, v] of Object.entries(body.ringtones || {})) if (RINGTONES.includes(v)) r[k] = v; set.ringtones = JSON.stringify(r); }
  if (body.record_policy !== undefined) { if (!['never', 'on_demand', 'always'].includes(body.record_policy)) fail(400, 'Invalid recording policy.'); set.record_policy = body.record_policy; }
  const keys = Object.keys(set);
  if (keys.length) run(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`, ...keys.map((k) => set[k]), user.id);
  audit(user.id, 'me.settings', keys.join(', '), ipOf(req));
  return { ok: true };
});
route('POST', '/api/me/sip-password', ({ user, req }) => {
  const p = crypto.randomBytes(12).toString('hex');
  run('UPDATE users SET sip_password=? WHERE id=?', p, user.id);
  audit(user.id, 'me.sip_password_rotated', '', ipOf(req));
  return { sip_password: p };
});
route('POST', '/api/campon', ({ user, body }) => tel.campOn(user, body.ext));

// ======================= voicemail =======================
const myBoxes = (user) => {
  const d = one('SELECT code FROM departments WHERE id=?', user.dept_id);
  return [`user:${user.id}`, ...(d ? [`dept:${d.code}`] : [])];
};
const canBox = (user, mb) => myBoxes(user).includes(mb) || can(user, 'settings.admin');
route('POST', '/api/voicemail', { raw: true, maxBody: 15e6 }, ({ user, body, url }) => {
  const mailbox = str(url.searchParams.get('mailbox'), 30);
  if (!body.length) fail(400, 'Empty recording.');
  const mime = String(url.searchParams.get('mime') || 'audio/webm').replace(/[^a-z0-9/;=.-]/gi, '').slice(0, 60);
  return F.storeVoicemail({ mailbox, buffer: body, mime, callerUser: user.id, callerLabel: `${user.name} (${user.ext})`, duration: Number(url.searchParams.get('duration')) || 0 });
});
route('GET', '/api/voicemail', ({ user, url }) => {
  const boxes = url.searchParams.get('mailbox') ? [str(url.searchParams.get('mailbox'), 30)].filter((b) => canBox(user, b)) : myBoxes(user);
  if (!boxes.length) return [];
  return all(`SELECT * FROM voicemails WHERE mailbox IN (${boxes.map(() => '?').join(',')}) AND folder<>'deleted' ORDER BY created DESC LIMIT 200`, ...boxes);
});
route('GET', '/api/voicemail/:id/audio', ({ user, params, res }) => {
  const vm = one('SELECT * FROM voicemails WHERE id=?', int(params.id));
  if (!vm || !canBox(user, vm.mailbox)) fail(404, 'Not found.');
  const file = path.join(F.mediaDir('voicemail'), path.basename(vm.file));
  if (!fs.existsSync(file)) fail(404, 'Audio file missing.');
  res.writeHead(200, { 'Content-Type': vm.mime || 'audio/webm', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, no-store' });
  fs.createReadStream(file).pipe(res);
  if (!vm.heard && vm.mailbox === `user:${user.id}`) { run('UPDATE voicemails SET heard=1 WHERE id=?', vm.id); bus.publish('voicemail', { action: 'heard', id: vm.id }, [user.id]); }
  return undefined;
});
route('POST', '/api/voicemail/:id', ({ user, params, body }) => {
  const vm = one('SELECT * FROM voicemails WHERE id=?', int(params.id));
  if (!vm || !canBox(user, vm.mailbox)) fail(404, 'Not found.');
  if (body.action === 'heard') run('UPDATE voicemails SET heard=? WHERE id=?', body.value === false ? 0 : 1, vm.id);
  else if (body.action === 'delete') run("UPDATE voicemails SET folder='deleted' WHERE id=?", vm.id);
  else if (body.action === 'save') run("UPDATE voicemails SET folder='saved', heard=1 WHERE id=?", vm.id);
  else if (body.action === 'email') {
    const u = one('SELECT * FROM users WHERE id=?', user.id);
    if (!u.email) fail(400, 'Add your e-mail address in My settings first.');
    return import('./mailer.js').then((m) => m.sendMail({ to: u.email, subject: `Voicemail from ${vm.caller_label || 'unknown caller'}`, text: `Voicemail received ${new Date(vm.created).toLocaleString()} (${vm.duration}s).`,
      attachments: [{ filename: `voicemail-${vm.id}.${vm.file.split('.').pop()}`, contentType: vm.mime, content: fs.readFileSync(path.join(F.mediaDir('voicemail'), vm.file)) }] })).then(() => ({ ok: true }));
  }
  bus.publish('voicemail', { action: 'update', id: vm.id }, F.mailboxMembers(vm.mailbox));
  return { ok: true };
});
bootstrapExtras.push((user) => {
  const d = one('SELECT code FROM departments WHERE id=?', user.dept_id);
  return { voicemailUnheard: F.unheardCount(user.id, d?.code || '') };
});

// ======================= recordings =======================
route('POST', '/api/recordings', { raw: true, maxBody: 200e6 }, ({ user, body, url }) => {
  if (!body.length) fail(400, 'Empty recording.');
  const uuid = str(url.searchParams.get('call'), 64);
  const call = one('SELECT * FROM calls WHERE uuid=?', uuid);
  const isConf = url.searchParams.get('kind') === 'conference';
  if (!isConf && (!call || (call.from_user !== user.id && call.to_user !== user.id))) fail(403, 'You can only upload recordings of your own calls.');
  const mime = String(url.searchParams.get('mime') || 'audio/webm').replace(/[^a-z0-9/;=.-]/gi, '').slice(0, 60);
  const rec = F.storeRecording({ buffer: body, mime, callUuid: uuid || null, byUser: user.id, kind: isConf ? 'conference' : 'call', duration: Number(url.searchParams.get('duration')) || 0 });
  audit(user.id, 'recording.saved', `#${rec.id} ${uuid}`);
  return rec;
});
route('GET', '/api/recordings', ({ user, url }) => {
  const mine = !can(user, 'recordings.view');
  const days = int(url.searchParams.get('days')) || 30;
  return all(`SELECT r.*, c.from_label, c.to_label, c.kind AS call_kind, c.started, u.name AS by_name FROM recordings r LEFT JOIN calls c ON c.id=r.call_id
    LEFT JOIN users u ON u.id=r.by_user WHERE r.created>? ${mine ? 'AND (r.by_user=? OR c.from_user=? OR c.to_user=?)' : ''} ORDER BY r.created DESC LIMIT 300`,
  Date.now() - days * 864e5, ...(mine ? [user.id, user.id, user.id] : []));
});
route('GET', '/api/recordings/:id/audio', ({ user, params, res }) => {
  const r = one('SELECT r.*, c.from_user, c.to_user FROM recordings r LEFT JOIN calls c ON c.id=r.call_id WHERE r.id=?', int(params.id));
  if (!r || (!can(user, 'recordings.view') && r.by_user !== user.id && r.from_user !== user.id && r.to_user !== user.id)) fail(404, 'Not found.');
  const root = F.mediaDir('recordings');
  const file = path.resolve(root, r.file);
  if (!file.startsWith(root) || !fs.existsSync(file)) fail(404, 'Audio file missing (it may have been archived).');
  audit(user.id, 'recording.played', `#${r.id}`);
  res.writeHead(200, { 'Content-Type': r.mime || 'audio/webm', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, no-store' });
  fs.createReadStream(file).pipe(res);
  return undefined;
});
route('DELETE', '/api/recordings/:id', { perm: 'settings.admin' }, ({ user, params, req }) => {
  const r = one('SELECT * FROM recordings WHERE id=?', int(params.id));
  if (!r) fail(404, 'Not found.');
  try { fs.unlinkSync(path.resolve(F.mediaDir('recordings'), r.file)); } catch {}
  run('DELETE FROM recordings WHERE id=?', r.id); run('UPDATE calls SET recording_id=NULL WHERE recording_id=?', r.id);
  audit(user.id, 'recording.deleted', `#${r.id}`, ipOf(req));
  return { ok: true };
});

// ======================= prompts & music on hold =======================
function saveUpload(kind, body, url) {
  const name = str(url.searchParams.get('name'), 80) || 'Upload';
  const mime = String(url.searchParams.get('mime') || '').toLowerCase();
  if (!/^audio\/(mpeg|mp3|wav|x-wav|wave|ogg|webm|mp4|aac)/.test(mime)) fail(400, 'Upload an audio file (MP3, WAV, OGG, WebM).');
  if (!body.length) fail(400, 'Empty file.');
  const ext = mime.includes('mpeg') || mime.includes('mp3') ? 'mp3' : mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : mime.includes('mp4') || mime.includes('aac') ? 'm4a' : 'webm';
  const file = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(F.mediaDir(kind), file), body);
  return { name, file, mime };
}
route('GET', '/api/prompts', () => all('SELECT * FROM prompts ORDER BY name'));
route('POST', '/api/prompts', { perm: 'ivr.edit' }, ({ body }) => {
  const id = insert('INSERT INTO prompts(name,text,created) VALUES(?,?,?)', str(body.name, 80) || 'Prompt', str(body.text, 1000), Date.now());
  return one('SELECT * FROM prompts WHERE id=?', id);
});
route('POST', '/api/prompts/upload', { perm: 'ivr.edit', raw: true, maxBody: 20e6 }, ({ body, url }) => {
  const u = saveUpload('prompts', body, url);
  const id = insert('INSERT INTO prompts(name,file,mime,created) VALUES(?,?,?,?)', u.name, u.file, u.mime, Date.now());
  return one('SELECT * FROM prompts WHERE id=?', id);
});
route('DELETE', '/api/prompts/:id', { perm: 'ivr.edit' }, ({ params }) => {
  const p = one('SELECT * FROM prompts WHERE id=?', int(params.id));
  if (p?.file) try { fs.unlinkSync(path.join(F.mediaDir('prompts'), p.file)); } catch {}
  run('DELETE FROM prompts WHERE id=?', int(params.id)); return { ok: true };
});
route('GET', '/api/moh', () => ({ playlists: all('SELECT * FROM moh ORDER BY id').map((m) => ({ ...m, files: parse(m.files, []) })), files: all('SELECT * FROM moh_files ORDER BY id') }));
route('POST', '/api/moh/files', { perm: 'pbx.admin', raw: true, maxBody: 60e6 }, ({ body, url }) => {
  const u = saveUpload('moh', body, url);
  const id = insert('INSERT INTO moh_files(name,file,mime,size,created) VALUES(?,?,?,?,?)', u.name, u.file, u.mime, body.length, Date.now());
  const def = one('SELECT * FROM moh WHERE is_default=1');
  if (def) { const f = parse(def.files, []); f.push(id); run('UPDATE moh SET files=? WHERE id=?', JSON.stringify(f), def.id); }
  return one('SELECT * FROM moh_files WHERE id=?', id);
});
route('DELETE', '/api/moh/files/:id', { perm: 'pbx.admin' }, ({ params }) => {
  const f = one('SELECT * FROM moh_files WHERE id=?', int(params.id));
  if (f) try { fs.unlinkSync(path.join(F.mediaDir('moh'), f.file)); } catch {}
  run('DELETE FROM moh_files WHERE id=?', int(params.id));
  for (const m of all('SELECT * FROM moh')) run('UPDATE moh SET files=? WHERE id=?', JSON.stringify(parse(m.files, []).filter((x) => x !== int(params.id))), m.id);
  return { ok: true };
});
route('PUT', '/api/moh/:id', { perm: 'pbx.admin' }, ({ params, body }) => {
  const id = int(params.id);
  if (!one('SELECT id FROM moh WHERE id=?', id)) fail(404, 'Not found.');
  const files = (body.files || []).map(Number).filter((f) => one('SELECT id FROM moh_files WHERE id=?', f));
  const streamUrl = str(body.stream_url, 300);
  if (streamUrl && !/^https?:\/\//.test(streamUrl)) fail(400, 'Stream URL must be http(s).');
  run('UPDATE moh SET name=?, files=?, mode=?, stream_url=? WHERE id=?', str(body.name, 80) || 'Music on hold', JSON.stringify(files), body.mode === 'random' ? 'random' : 'order', streamUrl, id);
  return { ok: true };
});
route('GET', '/api/media/:kind/:file', ({ params, res }) => {
  if (!['moh', 'prompts'].includes(params.kind)) fail(404, 'Not found.');
  const file = path.join(F.mediaDir(params.kind), path.basename(params.file));
  if (!fs.existsSync(file)) fail(404, 'Not found.');
  const ext = path.extname(file).slice(1);
  res.writeHead(200, { 'Content-Type': { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', webm: 'audio/webm' }[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=3600' });
  fs.createReadStream(file).pipe(res);
  return undefined;
});
bootstrapExtras.push(() => {
  const m = one('SELECT * FROM moh WHERE is_default=1');
  const files = m ? parse(m.files, []).map((id) => one('SELECT file FROM moh_files WHERE id=?', id)).filter(Boolean).map((f) => `/api/media/moh/${f.file}`) : [];
  return { moh: { files, mode: m?.mode || 'order', stream: m?.stream_url || null } };
});

// ======================= ICE / TURN (remote & multi-site WebRTC) =======================
bootstrapExtras.push((user) => {
  const ice = [];
  if (getSetting('stun_server')) ice.push({ urls: getSetting('stun_server') });
  if (getSetting('turn_url') && getSetting('turn_secret')) {
    const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${user.id}`;
    ice.push({ urls: getSetting('turn_url').split(',').map((s) => s.trim()), username, credential: crypto.createHmac('sha1', getSetting('turn_secret')).update(username).digest('base64') });
  }
  return { iceServers: ice, mediaMode: getSetting('media_mode'), verto: getSetting('media_mode') === 'freeswitch' ? { url: getSetting('fs_wss_url'), domain: getSetting('fs_domain') } : null };
});

// ======================= CTI / click-to-call =======================
route('POST', '/api/cti/dial', async ({ user, body }) => {
  let who = user;
  if (body.ext && body.ext !== user.ext) {
    if (!can(user, 'settings.admin') && !user.scopes?.includes('calls')) fail(403, 'You can only place calls from your own extension.');
    who = one('SELECT * FROM users WHERE ext=? AND active=1', str(body.ext, 6)) || fail(404, 'Unknown extension.');
  }
  return clickToCall(who, str(body.to, 40), { by: user });
});
route('POST', '/api/cti/:action', async ({ user, params, body }) => { await ctiControl(user, params.action, str(body.to, 20)); return { ok: true }; });

// ======================= fax =======================
route('GET', '/api/fax', ({ user }) => all(`SELECT f.*, u.name AS user_name FROM fax f LEFT JOIN users u ON u.id=f.user_id ${can(user, 'settings.admin') ? '' : 'WHERE f.user_id=? OR f.user_id IS NULL'} ORDER BY f.id DESC LIMIT 200`, ...(can(user, 'settings.admin') ? [] : [user.id])));
route('POST', '/api/fax', { perm: 'fax.send', raw: true, maxBody: 30e6 }, async ({ user, body, url, req }) => {
  const number = str(url.searchParams.get('to'), 30);
  if (!/^[0-9+]{5,20}$/.test(number)) fail(400, 'Enter a fax number.');
  const mime = String(url.searchParams.get('mime') || '');
  if (!/tiff|tif/.test(mime) || body.length < 100) fail(400, 'Upload a TIFF (Class F) document. Convert PDFs with your scanner or print-to-fax driver.');
  const file = path.join(F.mediaDir('fax'), `out-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tif`);
  fs.writeFileSync(file, body);
  const id = insert('INSERT INTO fax(direction,remote,user_id,file,status,created) VALUES(?,?,?,?,?,?)', 'out', number, user.id, path.basename(file), 'queued', Date.now());
  audit(user.id, 'fax.send', number, ipOf(req));
  try { const fsx = await import('./pbx/freeswitch.js'); await fsx.sendFax({ number, file: path.join(getSetting('fs_media_path') || F.DATA_DIR, 'fax', path.basename(file)), faxId: id, user }); run("UPDATE fax SET status='sending' WHERE id=?", id); }
  catch (e) { run("UPDATE fax SET status='failed', error=? WHERE id=?", e.message, id); }
  bus.publish('fax', {});
  return one('SELECT * FROM fax WHERE id=?', id);
});
route('GET', '/api/fax/:id/file', ({ user, params, res }) => {
  const f = one('SELECT * FROM fax WHERE id=?', int(params.id));
  if (!f || (!can(user, 'settings.admin') && f.user_id && f.user_id !== user.id)) fail(404, 'Not found.');
  const file = path.join(F.mediaDir('fax'), path.basename(f.file || ''));
  if (!f.file || !fs.existsSync(file)) fail(404, 'File missing.');
  res.writeHead(200, { 'Content-Type': 'image/tiff', 'Content-Disposition': `attachment; filename="fax-${f.id}.tif"` });
  fs.createReadStream(file).pipe(res);
  return undefined;
});

// ======================= bulk import / export =======================
const csvEsc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { row.push(cur); cur = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; } else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...rest] = rows.filter((r) => r.some((c) => c.trim()));
  return rest.map((r) => Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), (r[i] || '').trim()])));
}
route('GET', '/api/export/:what', { perm: 'users.admin' }, ({ params, res, user, req }) => {
  const sets = {
    users: { cols: ['username', 'name', 'ext', 'role', 'department', 'title', 'email', 'mobile', 'active'], rows: () => all('SELECT u.*, d.code AS department FROM users u LEFT JOIN departments d ON d.id=u.dept_id ORDER BY ext') },
    phonebook: { cols: ['name', 'company', 'number', 'mobile', 'email', 'tags', 'vip'], rows: () => all('SELECT * FROM phonebook WHERE owner_id IS NULL ORDER BY name') },
    departments: { cols: ['code', 'name', 'floor', 'ext', 'kind', 'strategy'], rows: () => all('SELECT * FROM departments ORDER BY ext') },
  };
  const s = sets[params.what] || fail(404, 'Unknown export.');
  audit(user.id, 'export', params.what, ipOf(req));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="careconnect-${params.what}.csv"` });
  res.end([s.cols.join(','), ...s.rows().map((r) => s.cols.map((c) => csvEsc(r[c])).join(','))].join('\n'));
  return undefined;
});
route('POST', '/api/import/:what', { perm: 'users.admin', raw: true, maxBody: 5e6 }, ({ params, body, user, req, url }) => {
  const rows = parseCsv(body.toString('utf8'));
  const dry = url.searchParams.get('dry') === '1';
  const report = { created: 0, updated: 0, errors: [] };
  if (params.what === 'users') {
    rows.forEach((r, i) => {
      try {
        if (!/^[a-z0-9._-]{3,40}$/.test((r.username || '').toLowerCase())) throw new Error('bad username');
        if (!/^1\d{3}$/.test(r.ext || '')) throw new Error('ext must be 1xxx');
        if (!ROLES[r.role || 'staff']) throw new Error('bad role');
        const dept = one('SELECT id FROM departments WHERE code=? OR name=?', (r.department || '').toUpperCase(), r.department || '');
        if (!dept) throw new Error('unknown department');
        const ex = one('SELECT * FROM users WHERE lower(username)=?', r.username.toLowerCase());
        const clash = one('SELECT id FROM users WHERE ext=? AND lower(username)<>?', r.ext, r.username.toLowerCase());
        if (clash) throw new Error(`ext ${r.ext} already used`);
        if (dry) { ex ? report.updated++ : report.created++; return; }
        if (ex) { run('UPDATE users SET name=?, ext=?, role=?, dept_id=?, title=?, email=?, mobile=? WHERE id=?', r.name || ex.name, r.ext, r.role || ex.role, dept.id, r.title || ex.title, r.email || ex.email, r.mobile || ex.mobile, ex.id); report.updated++; }
        else {
          const temp = r.password || crypto.randomBytes(6).toString('base64url') + '9a';
          if (r.password) checkPasswordPolicy(temp);
          insert('INSERT INTO users(username,pw,name,role,title,dept_id,ext,mobile,email,status,created,pw_must_change,sip_password) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)',
            r.username.toLowerCase(), hashPassword(temp), r.name || r.username, r.role || 'staff', r.title || '', dept.id, r.ext, r.mobile || '', r.email || '', 'available', Date.now(), crypto.randomBytes(12).toString('hex'));
          report.created++;
        }
      } catch (e) { report.errors.push({ row: i + 2, error: e.message || String(e) }); }
    });
  } else if (params.what === 'phonebook') {
    rows.forEach((r, i) => {
      if (!r.name || !r.number) { report.errors.push({ row: i + 2, error: 'name and number required' }); return; }
      if (dry) { report.created++; return; }
      insert('INSERT INTO phonebook(owner_id,name,company,number,mobile,email,tags,vip,created) VALUES(NULL,?,?,?,?,?,?,?,?)', r.name, r.company || '', r.number, r.mobile || '', r.email || '', r.tags || '', bool(r.vip) ? 1 : 0, Date.now());
      report.created++;
    });
  } else fail(404, 'Unknown import.');
  if (!dry) { audit(user.id, 'import', `${params.what}: +${report.created} ~${report.updated}`, ipOf(req)); bus.publish('directory', {}); }
  return { ...report, dry, rows: rows.length };
});

// ======================= conference guest links (telemedicine) =======================
const guests = new Map(); // key -> { id, name, room, cid, exp }
let guestSeq = 0;
route('POST', '/api/conferences/:id/guest-link', { perm: 'conference.host' }, ({ user, params, req }) => {
  const c = one('SELECT * FROM conferences WHERE id=?', int(params.id));
  if (!c) fail(404, 'Room not found.');
  const token = crypto.randomBytes(18).toString('base64url');
  run('UPDATE conferences SET guest_token=? WHERE id=?', token, c.id);
  audit(user.id, 'conference.guest_link', c.ext, ipOf(req));
  return { url: `/meet.html?room=${c.ext}&t=${token}`, token };
});
route('POST', '/api/meet/join', { auth: false }, ({ body, req }) => {
  const c = one('SELECT * FROM conferences WHERE ext=?', str(body.room, 6));
  const t = str(body.t, 64);
  if (!c || !c.guest_token || t.length !== c.guest_token.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(c.guest_token))) fail(403, 'This invitation link is not valid. Ask your clinician for a new one.');
  const name = str(body.name, 60);
  if (!name) fail(400, 'Please enter your name.');
  const key = crypto.randomBytes(24).toString('base64url');
  guests.set(key, { id: -(++guestSeq), name: `${name} (guest)`, room: c.ext, exp: Date.now() + 4 * 36e5, guest: true, role: 'guest' });
  audit(null, 'conference.guest_join', `${c.ext}: ${name}`, ipOf(req));
  return { key, room: { ext: c.ext, name: c.name, video: !!c.video }, iceServers: getSetting('stun_server') ? [{ urls: getSetting('stun_server') }] : [] };
});
const guestOf = (key) => { const g = guests.get(String(key || '')); if (!g || g.exp < Date.now()) fail(401, 'Guest session expired.'); return g; };
route('GET', '/api/meet/stream', { auth: false }, ({ url, req, res }) => {
  const g = guestOf(url.searchParams.get('k'));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const cid = bus.add(g.id, res, 'Guest');
  g.cid = cid;
  res.write(`event: hello\ndata: ${JSON.stringify({ cid, uid: g.id })}\n\n`);
  req.on('close', () => { bus.remove(cid); tel.leaveConference(g.room, cid, 'left'); });
  return undefined;
});
route('POST', '/api/meet/signal', { auth: false, csrf: false }, ({ body }) => {
  const g = guestOf(body.k);
  if (String(body.room) !== g.room) fail(403, 'Wrong room.');
  if (!g.cid || Number(body.dev) !== g.cid) fail(403, 'Wrong device.');
  if (body.type === 'join') {
    const room = one('SELECT * FROM conferences WHERE ext=?', g.room);
    return tel.joinConference(g, Number(body.dev), room, {});
  }
  return tel.confSignal(g, { ...body, room: g.room });
});
setInterval(() => { const now = Date.now(); for (const [k, g] of guests) if (g.exp < now) guests.delete(k); }, 6e5).unref();

void getNum;

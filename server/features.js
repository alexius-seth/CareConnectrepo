// CareConnect — routing brain shared by the P2P engine and the FreeSWITCH gateway.
// Business hours, block/allow lists, speed dial, PINs, outbound & inbound routes, call accounting, IVR v2, AutoCLIP, voicemail storage.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { all, one, run, insert, getSetting, getNum } from './db.js';
import { bus } from './bus.js';

export const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
export const mediaDir = (kind) => { const d = path.join(DATA_DIR, kind); fs.mkdirSync(d, { recursive: true }); return d; };

const listeners = [];
export const onFeatureEvent = (fn) => listeners.push(fn);
export const emit = (type, data) => listeners.forEach((f) => { try { f(type, data); } catch (e) { console.error('[event]', e); } });

// ---------------- numbers ----------------
export const digitsOnly = (n) => String(n || '').replace(/[^0-9+*#]/g, '');
export function normalizePH(n) {
  let d = String(n || '').replace(/[^0-9+]/g, '');
  if (d.startsWith('+')) return d;
  if (d.startsWith('00')) return '+' + d.slice(2);
  if (d.startsWith('0') && d.length >= 9) return '+63' + d.slice(1);
  return d;
}
/** Pattern syntax (Yeastar/FreePBX style): X=0-9, Z=1-9, N=2-9, [..]=set, . = one or more, ! = zero or more. Plain regex if wrapped in /.../ */
export function patternToRegex(p) {
  p = String(p || '').trim();
  if (!p) return /^$/;
  if (p.startsWith('/') && p.endsWith('/') && p.length > 2) return new RegExp(p.slice(1, -1));
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === 'X' || ch === 'x') re += '[0-9]';
    else if (ch === 'Z' || ch === 'z') re += '[1-9]';
    else if (ch === 'N' || ch === 'n') re += '[2-9]';
    else if (ch === '.') re += '.+';
    else if (ch === '!') re += '.*';
    else if (ch === '[') { const j = p.indexOf(']', i); re += p.slice(i, j + 1); i = j; }
    else re += ch.replace(/[\\^$+?(){}|]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
export const matches = (pattern, number) => { try { return patternToRegex(pattern).test(digitsOnly(number)) || patternToRegex(pattern).test(normalizePH(number)); } catch { return false; } };

// ---------------- business hours & holidays ----------------
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const ymdOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Easter Sunday (Anonymous Gregorian algorithm) */
export function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return new Date(y, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
}
/** Philippine holidays whose date moves every year (Holy Week, National Heroes Day). Eid dates are proclaimed yearly — add them in Admin. */
export function movableHolidays(y) {
  const e = easter(y);
  const shift = (n) => { const d = new Date(e); d.setDate(d.getDate() + n); return ymdOf(d); };
  const aug = new Date(y, 7, 31); while (aug.getDay() !== 1) aug.setDate(aug.getDate() - 1);
  return [{ name: 'Maundy Thursday', date: shift(-3) }, { name: 'Good Friday', date: shift(-2) }, { name: 'Black Saturday', date: shift(-1) },
    { name: 'National Heroes Day', date: ymdOf(aug) }];
}
export function timeCondition(hoursId, at = new Date()) {
  const ymd = ymdOf(at);
  const md = ymd.slice(5);
  if (getSetting('ph_movable_holidays') !== '0') { const mh = movableHolidays(at.getFullYear()).find((h) => h.date === ymd); if (mh) return { state: 'holiday', holiday: mh.name }; }
  for (const h of all('SELECT * FROM holidays')) {
    const end = h.end_date || h.date;
    if (h.recurring ? md >= h.date.slice(5) && md <= end.slice(5) : ymd >= h.date && ymd <= end) return { state: 'holiday', holiday: h.name };
  }
  if (!hoursId) return { state: 'open' };
  const bh = one('SELECT * FROM business_hours WHERE id=?', hoursId);
  if (!bh) return { state: 'open' };
  let sched; try { sched = JSON.parse(bh.schedule); } catch { return { state: 'open' }; }
  const ranges = sched[DAYS[at.getDay()]] || [];
  const hm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  return { state: ranges.some(([a, b]) => hm >= a && hm < b) ? 'open' : 'closed', hours: bh.name };
}

// ---------------- block / allow list ----------------
export function screenNumber(number, direction = 'in') {
  const rules = all('SELECT * FROM blocklist WHERE direction IN (?, ?)', direction, 'both');
  const allow = rules.filter((r) => r.kind === 'allow');
  if (allow.some((r) => matches(r.pattern, number))) return { allowed: true };
  const hit = rules.find((r) => r.kind === 'block' && matches(r.pattern, number));
  return hit ? { allowed: false, rule: hit } : { allowed: true };
}

// ---------------- speed dial ----------------
export function speedDial(code, ownerId) {
  return one('SELECT * FROM speed_dials WHERE code=? AND (owner_id=? OR owner_id IS NULL) ORDER BY owner_id IS NULL LIMIT 1', code, ownerId);
}

// ---------------- phonebook / caller lookup (screen-pop) ----------------
export function lookupCaller(number) {
  const n = normalizePH(number);
  const tail = n.replace(/\D/g, '').slice(-9);
  if (!tail) return null;
  const pb = all('SELECT * FROM phonebook').find((p) => [p.number, p.mobile].some((x) => x && String(x).replace(/\D/g, '').endsWith(tail)));
  if (pb) return { source: 'phonebook', name: pb.name, company: pb.company, vip: !!pb.vip, id: pb.id };
  const pt = all("SELECT * FROM patients WHERE phone IS NOT NULL AND status='admitted'").find((p) => String(p.phone).replace(/\D/g, '').endsWith(tail));
  if (pt) return { source: 'patient', name: pt.name, mrn: pt.mrn, id: pt.id };
  return null;
}

// ---------------- PINs ----------------
export function checkPin(pin) {
  if (!pin) return null;
  return one('SELECT * FROM pins WHERE pin=? AND enabled=1', String(pin)) || null;
}

// ---------------- call accounting ----------------
export function rateFor(number) {
  const n = normalizePH(number).replace(/^\+/, '');
  let best = null;
  for (const r of all('SELECT * FROM rates')) {
    const p = String(r.prefix).replace(/^\+/, '');
    if (n.startsWith(p) && (!best || p.length > String(best.prefix).replace(/^\+/, '').length)) best = r;
  }
  return best;
}
export function costOf(number, seconds) {
  const r = rateFor(number);
  if (!r || seconds <= 0) return 0;
  const inc = r.increment || 60;
  const billed = Math.ceil(seconds / inc) * inc;
  return Math.round(((billed / 60) * r.per_min + (r.connect_fee || 0)) * 100) / 100;
}

// ---------------- outbound routing (DOD) ----------------
export const isEmergency = (n) => getSetting('emergency_numbers').split(',').map((x) => x.trim()).filter(Boolean).includes(digitsOnly(n));
const recentOutbound = new Map(); // uid -> [timestamps]

/** Decide how an outside number is dialed. Returns {route, trunks, number, emergency} or throws {status,message,code}. */
export function resolveOutbound(user, dialed, pin) {
  let num = digitsOnly(dialed);
  const pre = getSetting('outbound_prefix');
  const emergency = isEmergency(num);
  if (!emergency && pre && num.startsWith(pre) && num.length > pre.length + 3) num = num.slice(pre.length);
  const routes = all('SELECT * FROM outbound_routes WHERE enabled=1 ORDER BY emergency DESC, priority DESC, id');
  const route = routes.find((r) => matches(r.pattern, num) || (emergency && r.emergency));
  if (!route) throw { status: 404, code: 'no_route', message: `No outbound route matches ${num}.` };
  if (!emergency) {
    const scr = screenNumber(num, 'out');
    if (!scr.allowed) throw { status: 403, code: 'blocked', message: `Calls to ${num} are blocked by policy (${scr.rule.note || scr.rule.pattern}).` };
    let roles = []; try { roles = JSON.parse(route.roles || '[]'); } catch {}
    if (roles.length && !roles.includes(user.role)) throw { status: 403, code: 'route_denied', message: `Your role cannot use the ${route.name} route.` };
    const intl = normalizePH(num).startsWith('+') && !normalizePH(num).startsWith('+63');
    if (intl) {
      const allowedCc = getSetting('allowed_country_codes').split(',').map((x) => x.trim()).filter(Boolean);
      const cc = allowedCc.find((c) => normalizePH(num).startsWith('+' + c));
      // international is allowed for whitelisted country codes, users flagged for it, or routes that are themselves role-restricted
      if (!cc && !user.can_international && !roles.length) throw { status: 403, code: 'country_denied', message: 'International destination not allowed for your extension.' };
    }
    if (route.pin_required) {
      const p = checkPin(pin);
      if (!p) throw { status: 401, code: 'pin_required', message: pin ? 'Invalid PIN.' : 'This route requires an authorization PIN.' };
    }
    const now = Date.now();
    const hist = (recentOutbound.get(user.id) || []).filter((t) => now - t < 864e5);
    if (hist.filter((t) => now - t < 6e4).length >= getNum('max_calls_per_min')) throw { status: 429, code: 'rate_limited', message: 'Outbound call frequency limit reached — try again in a minute.' };
    if (hist.length >= getNum('max_calls_per_day')) throw { status: 429, code: 'rate_limited', message: 'Daily outbound call limit reached.' };
    hist.push(now); recentOutbound.set(user.id, hist);
  }
  let out = num;
  if (route.strip) out = out.slice(route.strip);
  if (route.prepend) out = route.prepend + out;
  let tids = []; try { tids = JSON.parse(route.trunk_ids || '[]'); } catch {}
  const trunks = tids.map((id) => one('SELECT * FROM trunks WHERE id=? AND enabled=1', id)).filter(Boolean);
  if (emergency) emit('emergency_call', { user, number: num });
  return { route, trunks, number: out, dialed: num, emergency };
}

// ---------------- AutoCLIP ----------------
export function autoClip(number) {
  if (getSetting('autoclip_enabled') !== '1') return null;
  const since = Date.now() - getNum('autoclip_hours') * 36e5;
  const tail = digitsOnly(number).slice(-9);
  if (tail.length < 7) return null;
  const r = all("SELECT from_user, external, started FROM calls WHERE kind='outbound' AND started>? AND from_user IS NOT NULL ORDER BY started DESC LIMIT 500", since)
    .find((c) => digitsOnly(c.external).endsWith(tail));
  return r ? one('SELECT * FROM users WHERE id=? AND active=1', r.from_user) : null;
}

// ---------------- inbound routing (DID / CID / time / DNIS) ----------------
export const parseDest = (d) => { try { return typeof d === 'string' ? JSON.parse(d) : d; } catch { return null; } };
export function resolveInbound({ did, cid }) {
  const scr = screenNumber(cid, 'in');
  if (!scr.allowed) return { action: 'reject', reason: 'blocked', rule: scr.rule };
  const clip = autoClip(cid);
  if (clip) return { action: 'dest', dest: { type: 'ext', target: clip.ext }, route: null, state: 'open', autoclip: true, dnis: 'AutoCLIP callback' };
  const routes = all('SELECT * FROM inbound_routes WHERE enabled=1 ORDER BY priority DESC, id');
  const r = routes.find((x) => (!x.did || matches(x.did, did || '')) && (!x.cid || matches(x.cid, cid || '')));
  if (!r) return { action: 'dest', dest: { type: 'ivr', target: 1 }, route: null, state: 'open', dnis: did || 'Main line' };
  const tc = timeCondition(r.hours_id || getSetting('default_hours_id') || null);
  const dest = parseDest(tc.state === 'holiday' ? (r.dest_holiday || r.dest_closed || r.dest_open) : tc.state === 'closed' ? (r.dest_closed || r.dest_open) : r.dest_open);
  return { action: 'dest', dest, route: r, state: tc.state, holiday: tc.holiday, dnis: r.dnis_label || r.name, fax: !!r.fax_detect };
}

// ---------------- IVR v2 ----------------
export function ivrMenu(id) {
  const m = one('SELECT * FROM ivr_menus WHERE id=?', id) || one('SELECT * FROM ivr_menus ORDER BY id LIMIT 1');
  if (m) m.options = JSON.parse(m.options || '{}');
  return m;
}
/** T9 letters → digits for dial-by-name */
const T9 = { a: 2, b: 2, c: 2, d: 3, e: 3, f: 3, g: 4, h: 4, i: 4, j: 5, k: 5, l: 5, m: 6, n: 6, o: 6, p: 7, q: 7, r: 7, s: 7, t: 8, u: 8, v: 8, w: 9, x: 9, y: 9, z: 9 };
export const nameToDigits = (s) => String(s).toLowerCase().replace(/[^a-z]/g, '').split('').map((c) => T9[c]).join('');
export function dialByName(digits) {
  const d = String(digits).replace(/\D/g, '');
  if (d.length < 2) return [];
  return all('SELECT id,name,ext,title FROM users WHERE active=1').filter((u) => {
    const parts = u.name.replace(/^(Dr\.|Dra\.)\s*/i, '').replace(/,.*$/, '').split(/\s+/);
    return parts.some((p) => nameToDigits(p).startsWith(d));
  }).slice(0, 9);
}
/**
 * Walk the IVR with a key sequence (array of strings; '#1411' = direct ext, '*' repeat).
 * Returns the final destination {type, target, ...} plus the path walked.
 */
export function ivrWalk(startId, keys) {
  let menu = ivrMenu(startId);
  const pathTaken = [];
  for (let i = 0; i < 10 && menu; i++) {
    const k = keys.length ? String(keys.shift()) : '';
    if (k.startsWith('#') && menu.allow_ext) { pathTaken.push(k); return { dest: { type: 'ext', target: k.slice(1) }, path: pathTaken, menu }; }
    const choice = menu.options[k] ? k : menu.default_option;
    pathTaken.push(choice || '∅');
    const o = menu.options[choice];
    if (!o) return { dest: { type: 'hangup' }, path: pathTaken, menu };
    if (o.action === 'ivr') { menu = ivrMenu(o.target); continue; }
    if (o.action === 'dialbyname') {
      const matchesFound = dialByName(keys.shift() || '');
      const pick = matchesFound[Number(keys.shift() || 1) - 1] || matchesFound[0];
      return { dest: pick ? { type: 'ext', target: pick.ext } : { type: 'hangup', message: 'No matching name' }, path: pathTaken, menu, matches: matchesFound };
    }
    return { dest: { type: o.action, target: o.target, message: o.message, label: o.label }, path: pathTaken, menu };
  }
  return { dest: { type: 'hangup' }, path: pathTaken, menu };
}

// ---------------- voicemail ----------------
export function mailboxMembers(mailbox) {
  if (mailbox.startsWith('user:')) return [Number(mailbox.slice(5))];
  if (mailbox.startsWith('dept:')) return all('SELECT id FROM users WHERE active=1 AND dept_id=(SELECT id FROM departments WHERE code=?)', mailbox.slice(5)).map((u) => u.id);
  return [];
}
export function mailboxFor(dest) {
  if (!dest) return null;
  if (/^\d+$/.test(String(dest))) {
    const u = one('SELECT id FROM users WHERE ext=?', String(dest));
    if (u) return `user:${u.id}`;
    const d = one('SELECT code FROM departments WHERE ext=?', String(dest));
    if (d) return `dept:${d.code}`;
  }
  return String(dest);
}
export function storeVoicemail({ mailbox, buffer, mime = 'audio/webm', callerUser = null, callerLabel = '', duration = 0, source = 'web', existingFile = null }) {
  if (!/^(user:\d+|dept:[A-Z]+)$/.test(mailbox)) throw { status: 400, message: 'Invalid mailbox.' };
  let file = existingFile;
  if (!file) {
    const ext = mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : 'webm';
    file = path.join(mediaDir('voicemail'), `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
    fs.writeFileSync(file, buffer);
  }
  const id = insert('INSERT INTO voicemails(mailbox,caller_user,caller_label,created,duration,file,mime,source) VALUES(?,?,?,?,?,?,?,?)',
    mailbox, callerUser, callerLabel, Date.now(), Math.round(duration), path.basename(file), mime, source);
  const vm = one('SELECT * FROM voicemails WHERE id=?', id);
  const members = mailboxMembers(mailbox);
  bus.publish('voicemail', { action: 'new', vm }, members);
  emit('voicemail.new', { vm, members, file });
  return vm;
}
export const unheardCount = (uid, deptCode) =>
  one("SELECT COUNT(*) AS n FROM voicemails WHERE heard=0 AND folder='inbox' AND (mailbox=? OR mailbox=?)", `user:${uid}`, `dept:${deptCode}`).n;

// ---------------- recordings ----------------
export function storeRecording({ buffer, mime = 'audio/webm', callUuid, byUser, kind = 'call', duration = 0, existingFile = null }) {
  let file = existingFile;
  if (!file) {
    const ext = mime.includes('wav') ? 'wav' : 'webm';
    const d = new Date();
    const dir = mediaDir(path.join('recordings', `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`));
    file = path.join(dir, `${callUuid || 'rec'}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
    fs.writeFileSync(file, buffer);
  }
  const call = callUuid ? one('SELECT id FROM calls WHERE uuid=?', callUuid) : null;
  const rel = path.relative(mediaDir('recordings'), file);
  const id = insert('INSERT INTO recordings(call_uuid,call_id,file,mime,created,duration,by_user,kind,size) VALUES(?,?,?,?,?,?,?,?,?)',
    callUuid, call?.id, rel, mime, Date.now(), Math.round(duration), byUser, kind, fs.statSync(file).size);
  if (call) run('UPDATE calls SET recording_id=? WHERE id=?', id, call.id);
  return one('SELECT * FROM recordings WHERE id=?', id);
}

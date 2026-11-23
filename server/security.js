// CareConnect — authentication & security
// Password policy, account lockout, TOTP 2FA, IP allow/block + auto-defense, global anti-hacking blocklist,
// country IP filtering (GeoIP CSV), API keys, sessions.
import crypto from 'node:crypto';
import { all, one, run, insert, audit, getSetting, getNum, setSetting, verifyPassword, hashPassword } from './db.js';
import { route, fail, str, int, bool, ipOf, newSession, COOKIE, onBeforeRequest, setApiKeyResolver } from './http.js';
import { bus } from './bus.js';
import { PERMS } from './constants.js';
import { logEvent } from './events.js';

// ======================= password policy =======================
export function checkPasswordPolicy(pw) {
  const p = String(pw || '');
  const min = getNum('pw_min_length') || 10;
  const errs = [];
  if (p.length < min) errs.push(`at least ${min} characters`);
  if (getSetting('pw_require_upper') === '1' && !/[A-Z]/.test(p)) errs.push('an uppercase letter');
  if (getSetting('pw_require_lower') === '1' && !/[a-z]/.test(p)) errs.push('a lowercase letter');
  if (getSetting('pw_require_digit') === '1' && !/[0-9]/.test(p)) errs.push('a number');
  if (getSetting('pw_require_symbol') === '1' && !/[^A-Za-z0-9]/.test(p)) errs.push('a symbol');
  if (/^(password|careconnect|hospital|ramos)/i.test(p)) errs.push('no common words at the start');
  if (errs.length) fail(400, `Password needs ${errs.join(', ')}.`);
}
export const passwordPolicy = () => ({
  min: getNum('pw_min_length'), upper: getSetting('pw_require_upper') === '1', lower: getSetting('pw_require_lower') === '1',
  digit: getSetting('pw_require_digit') === '1', symbol: getSetting('pw_require_symbol') === '1', expiry_days: getNum('pw_expiry_days'),
});

// ======================= IP utilities =======================
export function parseIp(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '').split('%')[0];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return { v: 4, n: ip.split('.').reduce((a, o) => (a << 8n) + BigInt(Number(o) & 255), 0n) };
  if (ip.includes(':')) {
    const [head, tail = ''] = ip.split('::');
    const h = head ? head.split(':') : []; const t = tail ? tail.split(':') : [];
    const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    if (groups.length !== 8) return null;
    return { v: 6, n: groups.reduce((a, g) => (a << 16n) + BigInt(parseInt(g || '0', 16)), 0n) };
  }
  return null;
}
export function inCidr(ip, cidr) {
  const [base, bitsStr] = String(cidr).trim().split('/');
  const a = parseIp(ip), b = parseIp(base);
  if (!a || !b || a.v !== b.v) return false;
  const total = a.v === 4 ? 32 : 128;
  const bits = bitsStr === undefined ? total : Number(bitsStr);
  if (!(bits >= 0 && bits <= total)) return false;
  const shift = BigInt(total - bits);
  return (a.n >> shift) === (b.n >> shift);
}
export const validCidr = (c) => { const [b, bits] = String(c).split('/'); const p = parseIp(b); return !!p && (bits === undefined || (Number(bits) >= 0 && Number(bits) <= (p.v === 4 ? 32 : 128))); };
const isLocal = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';

// global blocklist + GeoIP ranges live in memory
let globalList = []; let globalAt = 0;
let geoRanges = []; // { cidr, cc }
export async function refreshGlobalBlocklist() {
  const url = getSetting('blocklist_url');
  if (!url) { globalList = []; return { count: 0 }; }
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Blocklist download failed (${r.status})`);
  const txt = await r.text();
  globalList = txt.split(/\r?\n/).map((l) => l.replace(/[#;].*$/, '').trim()).filter((l) => l && validCidr(l)).slice(0, 200000);
  globalAt = Date.now();
  logEvent('info', 'security', `Global anti-hacking blocklist refreshed: ${globalList.length} networks`);
  return { count: globalList.length };
}
export function loadGeoCsv(text) {
  // accepts "cidr,country_code" lines (e.g. exported from MaxMind GeoLite2 Country)
  geoRanges = String(text).split(/\r?\n/).map((l) => l.split(',')).filter((p) => p.length >= 2 && validCidr(p[0].trim()))
    .map(([c, cc]) => ({ cidr: c.trim(), cc: cc.trim().toUpperCase().replace(/"/g, '') }));
  return geoRanges.length;
}
export const countryOf = (ip) => geoRanges.find((g) => inCidr(ip, g.cidr))?.cc || null;

export function ipVerdict(ip) {
  if (isLocal(ip)) return { allowed: true };
  const now = Date.now();
  const rules = all('SELECT * FROM ip_rules WHERE expires IS NULL OR expires>?', now);
  if (rules.some((r) => r.kind === 'allow' && inCidr(ip, r.cidr))) return { allowed: true, rule: 'allowlist' };
  const blk = rules.find((r) => r.kind === 'block' && inCidr(ip, r.cidr));
  if (blk) return { allowed: false, reason: `Blocked (${blk.source})` };
  if (globalList.length && globalList.some((c) => inCidr(ip, c))) return { allowed: false, reason: 'Global anti-hacking blocklist' };
  const allowedCountries = getSetting('geo_allowed_countries').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (allowedCountries.length && geoRanges.length) {
    const cc = countryOf(ip);
    if (cc && !allowedCountries.includes(cc)) return { allowed: false, reason: `Country ${cc} not allowed` };
  }
  return { allowed: true };
}
const adminAllowed = (ip) => {
  const list = getSetting('admin_ip_allow').split(',').map((x) => x.trim()).filter(Boolean);
  return isLocal(ip) || !list.length || list.some((c) => inCidr(ip, c));
};

onBeforeRequest((req, url, r) => {
  const ip = ipOf(req);
  const v = ipVerdict(ip);
  if (!v.allowed && !url.pathname.startsWith('/api/bedside')) fail(403, 'Access from your network is blocked.');
  if ((r.perm === 'settings.admin' || r.perm === 'security.admin' || r.perm === 'users.admin' || r.perm === 'pbx.admin') && !adminAllowed(ip)) fail(403, 'Administration is not allowed from this network.');
});

// auto-defense: many failures from one IP → temporary block
const ipFailures = new Map();
function noteIpFailure(ip, what) {
  if (isLocal(ip)) return;
  const now = Date.now();
  const list = (ipFailures.get(ip) || []).filter((t) => now - t < 10 * 6e4);
  list.push(now); ipFailures.set(ip, list);
  if (list.length >= getNum('autoblock_attempts')) {
    ipFailures.delete(ip);
    insert('INSERT INTO ip_rules(kind,cidr,note,source,created,expires) VALUES(?,?,?,?,?,?)', 'block', ip, `Auto-defense: ${list.length} failed ${what} in 10 min`, 'auto', now, now + getNum('autoblock_minutes') * 6e4);
    logEvent('warn', 'security', `Auto-defense blocked ${ip} for ${getNum('autoblock_minutes')} min after repeated failed ${what}`, { ip });
  }
}
export { noteIpFailure };

// ======================= TOTP (RFC 6238) =======================
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totp(secret, t = Date.now(), step = 30) {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(t / 1000 / step)));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
export const verifyTotp = (secret, code) => [-1, 0, 1].some((w) => totp(secret, Date.now() + w * 30000) === String(code).replace(/\s/g, ''));

// ======================= login =======================
const tickets = new Map(); // 2FA pending logins
const throttle = new Map();

function loginUser(req, res, u, method) {
  run('UPDATE users SET failed_logins=0, locked_until=NULL WHERE id=?', u.id);
  newSession(res, req, u.id);
  audit(u.id, 'auth.login', method, ipOf(req));
  const expiry = getNum('pw_expiry_days');
  const expired = expiry > 0 && u.pw_changed && Date.now() - u.pw_changed > expiry * 864e5;
  const roles2fa = getSetting('require_2fa_roles').split(',').map((x) => x.trim()).filter(Boolean);
  return { user: { id: u.id, username: u.username, name: u.name, role: u.role, ext: u.ext, dept_id: u.dept_id, title: u.title }, must_change_password: !!u.pw_must_change || expired, must_enroll_2fa: roles2fa.includes(u.role) && !u.totp_enabled };
}

async function tryLdap(username, password) {
  if (getSetting('ldap_auth') !== '1' || !getSetting('ldap_url')) return false;
  try { const { ldapAuthenticate } = await import('./ldap.js'); return await ldapAuthenticate(username, password); } catch (e) { logEvent('warn', 'security', `LDAP auth error: ${e.message}`); return false; }
}

route('POST', '/api/login', { auth: false }, async ({ req, res, body }) => {
  const ip = ipOf(req);
  const username = str(body.username, 64).toLowerCase();
  const tkey = `${ip}|${username}`;
  const t = throttle.get(tkey);
  if (t && t.until > Date.now()) fail(429, 'Too many attempts. Wait a minute and try again.');
  if (!adminAllowed(ip) && one("SELECT 1 AS x FROM users WHERE lower(username)=? AND role='admin'", username)) fail(403, 'Administrator sign-in is not allowed from this network.');
  const u = one('SELECT * FROM users WHERE lower(username)=? AND active=1', username);
  if (u?.locked_until && u.locked_until > Date.now()) fail(423, `Account locked after repeated failures. Try again in ${Math.ceil((u.locked_until - Date.now()) / 6e4)} min or ask IT to unlock.`);
  let ok = !!u && verifyPassword(body.password || '', u.pw);
  let method = 'password';
  if (!ok && u && (await tryLdap(username, body.password || ''))) { ok = true; method = 'ldap'; }
  if (!ok) {
    const tt = throttle.get(tkey) || { n: 0, until: 0 }; tt.n++; if (tt.n >= 5) { tt.until = Date.now() + 60e3; tt.n = 0; } throttle.set(tkey, tt);
    noteIpFailure(ip, 'logins');
    if (u) {
      const n = (u.failed_logins || 0) + 1;
      const lock = n >= getNum('lockout_attempts') ? Date.now() + getNum('lockout_minutes') * 6e4 : null;
      run('UPDATE users SET failed_logins=?, locked_until=? WHERE id=?', lock ? 0 : n, lock, u.id);
      if (lock) logEvent('warn', 'security', `Account ${u.username} locked after ${n} failed sign-ins`, { ip, user: u.username });
    }
    audit(u?.id, 'auth.failed', username, ip);
    fail(401, 'Invalid username or password.');
  }
  throttle.delete(tkey);
  if (u.totp_enabled) {
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { uid: u.id, exp: Date.now() + 5 * 6e4, tries: 0, method });
    return { need_2fa: true, ticket };
  }
  return loginUser(req, res, u, method);
});

route('POST', '/api/login/2fa', { auth: false }, ({ req, res, body }) => {
  const t = tickets.get(str(body.ticket, 64));
  if (!t || t.exp < Date.now()) fail(401, 'Sign-in expired. Start again.');
  const u = one('SELECT * FROM users WHERE id=? AND active=1', t.uid);
  if (!u || !verifyTotp(u.totp_secret, body.code)) {
    if (++t.tries >= 5) tickets.delete(str(body.ticket, 64));
    noteIpFailure(ipOf(req), '2FA codes');
    audit(t.uid, 'auth.2fa_failed', '', ipOf(req));
    fail(401, 'Incorrect code.');
  }
  tickets.delete(str(body.ticket, 64));
  return loginUser(req, res, u, `${t.method}+2fa`);
});

route('POST', '/api/logout', ({ user, req, res }) => {
  run('DELETE FROM sessions WHERE token=?', user.token);
  audit(user.id, 'auth.logout', '', ipOf(req));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  setTimeout(() => { if (!one('SELECT 1 AS x FROM sessions WHERE user_id=? AND expires>?', user.id, Date.now())) bus.kick(user.id); }, 50);
  return { ok: true };
});

route('POST', '/api/me/password', ({ user, body, req }) => {
  if (!verifyPassword(body.current || '', user.pw)) fail(400, 'Current password is incorrect.');
  const np = String(body.next || '');
  checkPasswordPolicy(np);
  if (verifyPassword(np, user.pw)) fail(400, 'New password must be different from the current one.');
  run('UPDATE users SET pw=?, pw_changed=?, pw_must_change=0 WHERE id=?', hashPassword(np), Date.now(), user.id);
  run('DELETE FROM sessions WHERE user_id=? AND token<>?', user.id, user.token);
  audit(user.id, 'auth.password_changed', '', ipOf(req));
  return { ok: true };
});
route('GET', '/api/auth/policy', { auth: false }, () => ({ ...passwordPolicy(), oidc: !!getSetting('oidc_issuer'), oidc_label: getSetting('oidc_label') }));

route('POST', '/api/me/2fa/setup', ({ user }) => {
  const secret = base32Encode(crypto.randomBytes(20));
  run('UPDATE users SET totp_secret=? WHERE id=? AND totp_enabled=0', secret, user.id);
  const issuer = encodeURIComponent('CareConnect');
  return { secret, otpauth: `otpauth://totp/${issuer}:${encodeURIComponent(user.username)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30` };
});
route('POST', '/api/me/2fa/enable', ({ user, body, req }) => {
  const u = one('SELECT * FROM users WHERE id=?', user.id);
  if (!u.totp_secret || !verifyTotp(u.totp_secret, body.code)) fail(400, 'Code does not match — check the time on your phone and try again.');
  run('UPDATE users SET totp_enabled=1 WHERE id=?', user.id);
  audit(user.id, 'auth.2fa_enabled', '', ipOf(req));
  return { ok: true };
});
route('POST', '/api/me/2fa/disable', ({ user, body, req }) => {
  if (!verifyPassword(body.password || '', user.pw)) fail(400, 'Password is incorrect.');
  const roles2fa = getSetting('require_2fa_roles').split(',').map((x) => x.trim());
  if (roles2fa.includes(user.role)) fail(400, '2FA is mandatory for your role.');
  run('UPDATE users SET totp_enabled=0, totp_secret=NULL WHERE id=?', user.id);
  audit(user.id, 'auth.2fa_disabled', '', ipOf(req));
  return { ok: true };
});
route('POST', '/api/users/:id/unlock', { perm: 'users.admin' }, ({ user, params, body, req }) => {
  const id = int(params.id);
  run('UPDATE users SET failed_logins=0, locked_until=NULL' + (bool(body.reset_2fa) ? ', totp_enabled=0, totp_secret=NULL' : '') + ' WHERE id=?', id);
  audit(user.id, 'user.unlock', `#${id}${bool(body.reset_2fa) ? ' +2fa reset' : ''}`, ipOf(req));
  return { ok: true };
});

// ======================= IP rules =======================
route('GET', '/api/security/ip-rules', { perm: 'security.admin' }, () => all('SELECT * FROM ip_rules WHERE expires IS NULL OR expires>? ORDER BY id DESC', Date.now()));
route('POST', '/api/security/ip-rules', { perm: 'security.admin' }, ({ user, body, req }) => {
  const cidr = str(body.cidr, 64);
  if (!validCidr(cidr)) fail(400, 'Enter an IP address or CIDR range, e.g. 203.0.113.0/24.');
  const kind = body.kind === 'allow' ? 'allow' : 'block';
  if (kind === 'block' && inCidr(ipOf(req), cidr)) fail(400, 'That rule would block your own connection.');
  const hours = int(body.hours);
  const id = insert('INSERT INTO ip_rules(kind,cidr,note,source,created,expires) VALUES(?,?,?,?,?,?)', kind, cidr, str(body.note, 200), 'manual', Date.now(), hours ? Date.now() + hours * 36e5 : null);
  audit(user.id, `security.ip_${kind}`, cidr, ipOf(req));
  return one('SELECT * FROM ip_rules WHERE id=?', id);
});
route('DELETE', '/api/security/ip-rules/:id', { perm: 'security.admin' }, ({ user, params, req }) => {
  run('DELETE FROM ip_rules WHERE id=?', int(params.id)); audit(user.id, 'security.ip_rule_delete', params.id, ipOf(req)); return { ok: true };
});
route('POST', '/api/security/blocklist/refresh', { perm: 'security.admin' }, async () => {
  try { return await refreshGlobalBlocklist(); } catch (e) { fail(502, e.message); }
});
route('POST', '/api/security/geo', { perm: 'security.admin', raw: true, maxBody: 60e6 }, ({ body, user, req }) => {
  const n = loadGeoCsv(body.toString('utf8'));
  audit(user.id, 'security.geo_loaded', `${n} ranges`, ipOf(req));
  return { ranges: n };
});
route('GET', '/api/security/status', { perm: 'security.admin' }, ({ req }) => {
  const day = Date.now() - 864e5;
  return {
    your_ip: ipOf(req), your_country: countryOf(ipOf(req)),
    failed_logins_24h: one("SELECT COUNT(*) AS n FROM audit WHERE action='auth.failed' AND ts>?", day).n,
    locked_accounts: all('SELECT id, username, name, locked_until FROM users WHERE locked_until>?', Date.now()),
    auto_blocks: one("SELECT COUNT(*) AS n FROM ip_rules WHERE source='auto' AND (expires IS NULL OR expires>?)", Date.now()).n,
    global_blocklist: { networks: globalList.length, refreshed: globalAt || null },
    geo_ranges: geoRanges.length,
    users_2fa: one('SELECT COUNT(*) AS n FROM users WHERE totp_enabled=1 AND active=1').n,
    users_total: one('SELECT COUNT(*) AS n FROM users WHERE active=1').n,
    tls: !!req.socket.encrypted,
    policy: passwordPolicy(),
  };
});

// ======================= API keys =======================
const SCOPES = ['read', 'write', 'calls', 'admin'];
setApiKeyResolver((key, req) => {
  if (!key.startsWith('ccak_')) return null;
  const h = crypto.createHash('sha256').update(key).digest('hex');
  const k = one('SELECT * FROM api_keys WHERE key_hash=? AND revoked=0', h);
  if (!k) { noteIpFailure(ipOf(req), 'API keys'); return null; }
  if (k.ip_allow && !k.ip_allow.split(',').some((c) => inCidr(ipOf(req), c.trim()))) return null;
  const u = one('SELECT * FROM users WHERE id=? AND active=1', k.user_id);
  if (!u) return null;
  run('UPDATE api_keys SET last_used=? WHERE id=?', Date.now(), k.id);
  u.scopes = JSON.parse(k.scopes || '["read"]');
  u.apiKeyId = k.id;
  return u;
});
route('GET', '/api/apikeys', { perm: 'settings.admin' }, () => all(`SELECT k.id,k.name,k.prefix,k.scopes,k.created,k.last_used,k.revoked,k.ip_allow,u.name AS user_name
  FROM api_keys k LEFT JOIN users u ON u.id=k.user_id ORDER BY k.id DESC`));
route('POST', '/api/apikeys', { perm: 'settings.admin' }, ({ user, body, req }) => {
  const scopes = (Array.isArray(body.scopes) ? body.scopes : String(body.scopes || 'read').split(',')).map((s) => s.trim()).filter((s) => SCOPES.includes(s));
  if (!scopes.length) fail(400, 'Choose at least one scope.');
  const owner = int(body.user_id) || user.id;
  if (!one('SELECT id FROM users WHERE id=?', owner)) fail(400, 'Unknown user.');
  const ipAllow = str(body.ip_allow, 300);
  if (ipAllow && !ipAllow.split(',').every((c) => validCidr(c.trim()))) fail(400, 'IP allow list must be comma-separated CIDRs.');
  const key = `ccak_${crypto.randomBytes(24).toString('base64url')}`;
  insert('INSERT INTO api_keys(name,prefix,key_hash,user_id,scopes,created,ip_allow) VALUES(?,?,?,?,?,?,?)', str(body.name, 80) || 'API key',
    key.slice(0, 12), crypto.createHash('sha256').update(key).digest('hex'), owner, JSON.stringify(scopes), Date.now(), ipAllow);
  audit(user.id, 'apikey.create', str(body.name, 80), ipOf(req));
  return { key, note: 'Copy this key now — it is shown only once.' };
});
route('DELETE', '/api/apikeys/:id', { perm: 'settings.admin' }, ({ user, params, req }) => {
  run('UPDATE api_keys SET revoked=1 WHERE id=?', int(params.id)); audit(user.id, 'apikey.revoke', params.id, ipOf(req)); return { ok: true };
});

// periodic: refresh global blocklist daily
setInterval(() => { if (getSetting('blocklist_url') && Date.now() - globalAt > 864e5) refreshGlobalBlocklist().catch(() => {}); }, 36e5).unref();
setTimeout(() => { if (getSetting('blocklist_url')) refreshGlobalBlocklist().catch(() => {}); }, 5000).unref();
export { PERMS, setSetting };

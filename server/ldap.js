// CareConnect — LDAP v3 client (Active Directory sign-in & directory sync) and LDAP phonebook server for IP phones
import net from 'node:net';
import tls from 'node:tls';
import * as B from './ber.js';
import { all, one, run, insert, getSetting } from './db.js';

// ======================= filter (RFC 4515) =======================
export function parseFilter(s) {
  s = String(s).trim();
  let i = 0;
  const unesc = (v) => v.replace(/\\([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  function parse() {
    if (s[i] !== '(') throw new Error('LDAP filter: expected (');
    i++;
    let node;
    if ('&|!'.includes(s[i])) {
      const op = s[i++]; const kids = [];
      while (s[i] === '(') kids.push(parse());
      node = op === '!' ? { op: 'not', kid: kids[0] } : { op: op === '&' ? 'and' : 'or', kids };
    } else {
      const j = s.indexOf(')', i);
      const item = s.slice(i, j); i = j;
      const eq = item.indexOf('=');
      const attr = item.slice(0, eq).replace(/[~<>]$/, ''); const val = item.slice(eq + 1);
      if (val === '*') node = { op: 'present', attr };
      else if (val.includes('*')) { const parts = val.split('*'); node = { op: 'sub', attr, initial: unesc(parts[0]) || null, any: parts.slice(1, -1).filter(Boolean).map(unesc), final: unesc(parts[parts.length - 1]) || null }; }
      else node = { op: 'eq', attr, val: unesc(val) };
    }
    if (s[i] !== ')') throw new Error('LDAP filter: expected )');
    i++;
    return node;
  }
  return parse();
}
export function encodeFilter(f) {
  switch (f.op) {
    case 'and': return B.ctx(0, f.kids.map(encodeFilter));
    case 'or': return B.ctx(1, f.kids.map(encodeFilter));
    case 'not': return B.ctx(2, [encodeFilter(f.kid)]);
    case 'eq': return B.ctx(3, [B.str(f.attr), B.str(f.val)]);
    case 'present': return B.tlv(0x87, Buffer.from(f.attr));
    case 'sub': {
      const parts = [];
      if (f.initial) parts.push(B.tlv(0x80, Buffer.from(f.initial)));
      for (const a of f.any) parts.push(B.tlv(0x81, Buffer.from(a)));
      if (f.final) parts.push(B.tlv(0x82, Buffer.from(f.final)));
      return B.ctx(4, [B.str(f.attr), B.seq(...parts)]);
    }
    default: throw new Error('bad filter');
  }
}
function decodeFilter(n) {
  const k = n.tag & 0x1f;
  switch (k) {
    case 0: return { op: 'and', kids: n.children.map(decodeFilter) };
    case 1: return { op: 'or', kids: n.children.map(decodeFilter) };
    case 2: return { op: 'not', kid: decodeFilter(n.children[0]) };
    case 3: case 5: case 6: case 8: return { op: 'eq', attr: B.toStr(n.children[0]), val: B.toStr(n.children[1]) };
    case 4: {
      const f = { op: 'sub', attr: B.toStr(n.children[0]), initial: null, any: [], final: null };
      for (const p of n.children[1].children) { const t = p.tag & 0x1f; const v = p.value.toString('utf8'); if (t === 0) f.initial = v; else if (t === 1) f.any.push(v); else f.final = v; }
      return f;
    }
    case 7: return { op: 'present', attr: n.value.toString('utf8') };
    default: return { op: 'present', attr: 'objectClass' };
  }
}
export function evalFilter(f, entry) {
  const vals = (a) => { const k = Object.keys(entry).find((x) => x.toLowerCase() === a.toLowerCase()); return k ? [].concat(entry[k]).filter((v) => v != null && v !== '').map(String) : []; };
  switch (f.op) {
    case 'and': return f.kids.every((k) => evalFilter(k, entry));
    case 'or': return f.kids.some((k) => evalFilter(k, entry));
    case 'not': return !evalFilter(f.kid, entry);
    case 'present': return f.attr.toLowerCase() === 'objectclass' || vals(f.attr).length > 0;
    case 'eq': return vals(f.attr).some((v) => v.toLowerCase() === f.val.toLowerCase());
    case 'sub': return vals(f.attr).some((v) => {
      let s = v.toLowerCase();
      if (f.initial) { if (!s.startsWith(f.initial.toLowerCase())) return false; s = s.slice(f.initial.length); }
      for (const a of f.any) { const i = s.indexOf(a.toLowerCase()); if (i < 0) return false; s = s.slice(i + a.length); }
      return !f.final || s.endsWith(f.final.toLowerCase());
    });
    default: return false;
  }
}

// ======================= client =======================
export class LdapClient {
  constructor(url, { timeout = 10000, rejectUnauthorized = true } = {}) {
    const u = new URL(url);
    this.secure = u.protocol === 'ldaps:';
    this.host = u.hostname; this.port = Number(u.port) || (this.secure ? 636 : 389);
    this.timeout = timeout; this.rejectUnauthorized = rejectUnauthorized;
    this.msgId = 0; this.pending = new Map(); this.buf = Buffer.alloc(0);
  }
  connect() {
    return new Promise((resolve, reject) => {
      const opts = { host: this.host, port: this.port, servername: this.host, rejectUnauthorized: this.rejectUnauthorized };
      this.sock = this.secure ? tls.connect(opts, resolve) : net.connect(opts, resolve);
      this.sock.setTimeout(this.timeout, () => this.sock.destroy(new Error('LDAP timeout')));
      this.sock.on('error', (e) => { reject(e); for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
      this.sock.on('data', (d) => this.onData(d));
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const n = B.pduLength(this.buf); if (n < 0) break;
      const msg = B.decode(this.buf.subarray(0, n)); this.buf = this.buf.subarray(n);
      const id = B.toInt(msg.children[0]); const op = msg.children[1];
      const p = this.pending.get(id); if (!p) continue;
      const tag = op.tag & 0x1f;
      if (tag === 4) { // SearchResultEntry
        const dn = B.toStr(op.children[0]); const attrs = {};
        for (const a of op.children[1].children) attrs[B.toStr(a.children[0])] = a.children[1].children.map(B.toStr);
        p.entries.push({ dn, attrs });
      } else if (tag === 19) { /* referral — ignore */ } else {
        this.pending.delete(id);
        const code = B.toInt(op.children[0]); const diag = op.children[2] ? B.toStr(op.children[2]) : '';
        p.resolve({ code, diag, entries: p.entries });
      }
    }
  }
  send(op) {
    const id = ++this.msgId;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, entries: [] }); this.sock.write(B.seq(B.int(id), op)); });
  }
  async bind(dn, password) {
    const r = await this.send(B.app(0, [B.int(3), B.str(dn), B.tlv(0x80, Buffer.from(String(password)))]));
    return r.code === 0;
  }
  async search(base, filter, attributes = [], { scope = 2, sizeLimit = 1000 } = {}) {
    const op = B.app(3, [B.str(base), B.int(scope, B.T.ENUM), B.int(0, B.T.ENUM), B.int(sizeLimit), B.int(30), B.bool(false),
      encodeFilter(parseFilter(filter)), B.seq(...attributes.map((a) => B.str(a)))]);
    const r = await this.send(op);
    if (r.code !== 0 && r.code !== 4) throw new Error(`LDAP search failed (${r.code}) ${r.diag}`);
    return r.entries;
  }
  close() { try { this.sock.write(B.seq(B.int(++this.msgId), Buffer.from([0x42, 0x00]))); this.sock.end(); } catch {} }
}

const escFilter = (v) => String(v).replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));

/** Verify AD/LDAP credentials. Returns true when the directory accepts them. */
export async function ldapAuthenticate(username, password) {
  if (!password) return false;
  const c = new LdapClient(getSetting('ldap_url'));
  await c.connect();
  try {
    const upn = getSetting('ldap_upn_suffix');
    if (upn) return await c.bind(`${username}${upn.startsWith('@') ? upn : '@' + upn}`, password);
    if (!(await c.bind(getSetting('ldap_bind_dn'), getSetting('ldap_bind_pw')))) throw new Error('Service account bind failed');
    const filter = getSetting('ldap_user_filter').replace(/\{username\}/g, escFilter(username));
    const [entry] = await c.search(getSetting('ldap_base_dn'), filter, ['dn']);
    if (!entry) return false;
    return await new Promise((resolve) => { const c2 = new LdapClient(getSetting('ldap_url')); c2.connect().then(() => c2.bind(entry.dn, password)).then((ok) => { c2.close(); resolve(ok); }).catch(() => resolve(false)); });
  } finally { c.close(); }
}

/** Pull users from AD: update e-mail / phone / title of matching CareConnect users; optionally import as phonebook contacts. */
export async function ldapSync({ importContacts = false } = {}) {
  const c = new LdapClient(getSetting('ldap_url'));
  await c.connect();
  try {
    if (!(await c.bind(getSetting('ldap_bind_dn'), getSetting('ldap_bind_pw')))) throw new Error('Service account bind failed');
    const entries = await c.search(getSetting('ldap_base_dn'), '(&(objectClass=user)(objectCategory=person))',
      ['sAMAccountName', 'cn', 'mail', 'telephoneNumber', 'mobile', 'title', 'department', 'company']);
    let updated = 0, imported = 0;
    for (const e of entries) {
      const a = (k) => e.attrs[k]?.[0] || '';
      const u = one('SELECT * FROM users WHERE lower(username)=lower(?)', a('sAMAccountName'));
      if (u) { run('UPDATE users SET email=COALESCE(NULLIF(?,\'\'),email), mobile=COALESCE(NULLIF(?,\'\'),mobile), title=COALESCE(NULLIF(?,\'\'),title), ldap_dn=? WHERE id=?', a('mail'), a('mobile'), a('title'), e.dn, u.id); updated++; }
      else if (importContacts && (a('telephoneNumber') || a('mobile'))) {
        if (!one('SELECT id FROM phonebook WHERE name=? AND owner_id IS NULL', a('cn'))) {
          insert('INSERT INTO phonebook(owner_id,name,company,number,mobile,email,tags,created) VALUES(NULL,?,?,?,?,?,?,?)', a('cn'), a('company') || a('department'), a('telephoneNumber') || a('mobile'), a('mobile'), a('mail'), 'AD', Date.now());
          imported++;
        }
      }
    }
    return { found: entries.length, updated, imported };
  } finally { c.close(); }
}

// ======================= LDAP phonebook server (for IP phones) =======================
export function directoryEntries() {
  const out = [];
  for (const u of all('SELECT u.*, d.name AS dept FROM users u LEFT JOIN departments d ON d.id=u.dept_id WHERE u.active=1')) {
    const [given, ...rest] = u.name.replace(/^(Dr\.|Dra\.)\s*/, '').replace(/,.*$/, '').split(' ');
    out.push({ dn: `uid=${u.username},ou=staff,dc=careconnect`, objectClass: ['inetOrgPerson'], cn: u.name, givenName: given, sn: rest.join(' ') || given, telephoneNumber: u.ext, mobile: u.mobile, mail: u.email, title: u.title, ou: u.dept, o: getSetting('hospital_name') });
  }
  for (const d of all('SELECT * FROM departments')) out.push({ dn: `cn=${d.code},ou=departments,dc=careconnect`, objectClass: ['organizationalUnit'], cn: d.name, telephoneNumber: d.ext, ou: d.name, o: getSetting('hospital_name') });
  for (const p of all('SELECT * FROM phonebook WHERE owner_id IS NULL')) out.push({ dn: `cn=${p.id},ou=contacts,dc=careconnect`, objectClass: ['inetOrgPerson'], cn: p.name, sn: p.name, telephoneNumber: p.number, mobile: p.mobile, mail: p.email, o: p.company });
  return out;
}

let server = null;
export function startLdapServer() {
  const port = Number(getSetting('ldap_server_port')) || 0;
  if (server) { server.close(); server = null; }
  if (!port) return null;
  server = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let authed = !getSetting('ldap_server_password');
    sock.setTimeout(60000, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 1e6) return sock.destroy();
      for (;;) {
        const n = B.pduLength(buf); if (n < 0) break;
        let msg; try { msg = B.decode(buf.subarray(0, n)); } catch { return sock.destroy(); }
        buf = buf.subarray(n);
        const id = B.toInt(msg.children[0]); const op = msg.children[1]; const tag = op.tag & 0x1f;
        const reply = (appTag, code, diag = '') => sock.write(B.seq(B.int(id), B.app(appTag, [B.int(code, B.T.ENUM), B.str(''), B.str(diag)])));
        if (tag === 0) { // bind
          const pw = op.children[2]?.value.toString('utf8') || '';
          const need = getSetting('ldap_server_password');
          authed = !need || pw === need;
          reply(1, authed ? 0 : 49, authed ? '' : 'Invalid credentials');
        } else if (tag === 2) { sock.end(); return; } // unbind
        else if (tag === 3) { // search
          if (!authed) { reply(5, 50, 'Bind required'); continue; }
          const sizeLimit = B.toInt(op.children[3]) || 200;
          const filter = decodeFilter(op.children[6]);
          const want = op.children[7].children.map(B.toStr).map((a) => a.toLowerCase());
          let sent = 0;
          for (const e of directoryEntries()) {
            if (!evalFilter(filter, e)) continue;
            const attrs = Object.entries(e).filter(([k, v]) => k !== 'dn' && v != null && v !== '' && (!want.length || want.includes('*') || want.includes(k.toLowerCase())));
            sock.write(B.seq(B.int(id), B.app(4, [B.str(e.dn), B.seq(...attrs.map(([k, v]) => B.seq(B.str(k), B.set(...[].concat(v).map((x) => B.str(x))))))])));
            if (++sent >= Math.min(sizeLimit, 500)) break;
          }
          reply(5, 0);
        } else if (tag === 16) { /* abandon */ } else reply(tag + 1, 53, 'Unsupported');
      }
    });
  });
  server.on('error', (e) => console.warn('[ldap-server]', e.message));
  server.listen(port, () => console.log(`  LDAP phonebook server listening on :${port}`));
  return server;
}

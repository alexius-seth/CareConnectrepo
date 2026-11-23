// CareConnect — IP phone auto-provisioning (Yealink, Grandstream, Fanvil) + remote phonebooks.
// Point phones at  http(s)://<careconnect>/prov/  via DHCP option 66 (or the phone's auto-provision URL).
import crypto from 'node:crypto';
import { all, one, run, getSetting, setSetting } from '../db.js';
import { route, ipOf } from '../http.js';

const x = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const cleanMac = (m) => String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '');
export const provPassword = () => { let p = getSetting('prov_password'); if (!p) { p = crypto.randomBytes(12).toString('base64url'); setSetting('prov_password', p); } return p; };
const sipHost = () => getSetting('public_host') || getSetting('fs_host');
const tzOffset = '+8'; // Asia/Manila

function blfFor(dev, u) {
  let ids = []; try { ids = JSON.parse(dev.blf || '[]'); } catch {}
  if (!ids.length && u) ids = all('SELECT id FROM users WHERE dept_id=? AND id<>? AND active=1 ORDER BY ext LIMIT 10', u.dept_id, u.id).map((r) => r.id);
  return ids.map((id) => one('SELECT name, ext FROM users WHERE id=?', id)).filter(Boolean);
}

export function yealinkConfig(dev, u, base) {
  const lines = ['#!version:1.0.0.1', '## CareConnect auto-provisioning — do not edit on the phone', ''];
  const set = (k, v) => lines.push(`${k} = ${v}`);
  set('account.1.enable', 1); set('account.1.label', u.ext); set('account.1.display_name', u.name);
  set('account.1.auth_name', u.ext); set('account.1.user_name', u.ext); set('account.1.password', u.sip_password);
  set('account.1.sip_server.1.address', sipHost()); set('account.1.sip_server.1.port', getSetting('fs_sip_port') || 5060);
  set('account.1.sip_server.1.transport_type', 0); set('account.1.subscribe_mwi_to_vm', 1); set('voice_mail.number.1', '*97');
  set('account.1.dtmf.type', 1); set('account.1.codec.pcmu.enable', 1); set('account.1.codec.pcma.enable', 1); set('account.1.codec.g722.enable', 1);
  set('local_time.time_zone', tzOffset); set('local_time.time_zone_name', 'China(Beijing)'); set('local_time.ntp_server1', 'ph.pool.ntp.org');
  set('features.intercom.allow', 1); set('features.intercom.mute', 0); set('features.intercom.tone', 1);
  set('remote_phonebook.data.1.url', `${base}/prov/phonebook-yealink.xml`); set('remote_phonebook.data.1.name', 'CareConnect');
  set('features.remote_phonebook.enable', 1); set('features.remote_phonebook.flash_time', 3600);
  if (Number(getSetting('ldap_server_port'))) {
    set('ldap.enable', 1); set('ldap.host', base.replace(/^https?:\/\//, '').split(':')[0]); set('ldap.port', getSetting('ldap_server_port'));
    set('ldap.base', 'dc=careconnect'); set('ldap.name_filter', '(|(cn=%)(sn=%))'); set('ldap.number_filter', '(|(telephoneNumber=%)(mobile=%))');
    set('ldap.display_name', '%cn'); set('ldap.numb_attr', 'telephoneNumber mobile'); set('ldap.version', 3);
    if (getSetting('ldap_server_password')) set('ldap.password', getSetting('ldap_server_password'));
  }
  blfFor(dev, u).forEach((b, i) => { set(`linekey.${i + 2}.type`, 16); set(`linekey.${i + 2}.value`, b.ext); set(`linekey.${i + 2}.label`, b.name); set(`linekey.${i + 2}.line`, 1); set(`linekey.${i + 2}.extension`, `**${b.ext}`); });
  set('auto_provision.repeat.enable', 1); set('auto_provision.repeat.minutes', 1440);
  return lines.join('\n') + '\n';
}

export function grandstreamConfig(dev, u) {
  const P = {
    P271: 1, P270: u.ext, P47: sipHost(), P48: '', P35: u.ext, P36: u.ext, P34: u.sip_password, P3: u.name, P33: '*97',
    P64: 'CST-8', P30: 'ph.pool.ntp.org', P57: 0, P58: 8, P59: 9, P1365: 1, P2: '',
  };
  // Grandstream multi-purpose (BLF) key P-codes differ per model family; they are added from the model template in Admin → Phones.
  const body = Object.entries(P).map(([k, v]) => `    <${k}>${x(v)}</${k}>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8" ?>\n<gs_provision version="1">\n  <mac>${cleanMac(dev.mac)}</mac>\n  <config version="1">\n${body}\n  </config>\n</gs_provision>\n`;
}

export function fanvilConfig(dev, u, base) {
  return `<<VOIP CONFIG FILE>>Version:2.0002

<SIP CONFIG MODULE>
--SIP Line List--  :
SIP1 Phone Number       :${u.ext}
SIP1 Display Name       :${u.name}
SIP1 Register Addr      :${sipHost()}
SIP1 Register Port      :${getSetting('fs_sip_port') || 5060}
SIP1 Register User      :${u.ext}
SIP1 Register Pswd      :${u.sip_password}
SIP1 Register TTL       :3600
SIP1 Enable Reg         :1
SIP1 MWI Num            :*97

<PHONE FEATURE MODULE>
Enable Intercom         :1

<TELE CONFIG MODULE>

<AUTOUPDATE CONFIG MODULE>
Download Mode           :1
Download Interval       :1
Download CommonConf     :1
Common Cfg File Name    :
Phonebook XML Path      :${base}/prov/phonebook-yealink.xml
<<END OF FILE>>
`;
}

function phonebookEntries() {
  return [
    ...all('SELECT name, ext AS number FROM users WHERE active=1 ORDER BY name'),
    ...all('SELECT name, ext AS number FROM departments ORDER BY name'),
    ...all('SELECT name, number FROM phonebook WHERE owner_id IS NULL ORDER BY name'),
  ];
}
export const yealinkPhonebook = () => `<?xml version="1.0" encoding="UTF-8"?>\n<YealinkIPPhoneDirectory>\n${phonebookEntries().map((e) => `  <DirectoryEntry><Name>${x(e.name)}</Name><Telephone>${x(e.number)}</Telephone></DirectoryEntry>`).join('\n')}\n</YealinkIPPhoneDirectory>\n`;
export const grandstreamPhonebook = () => `<?xml version="1.0" encoding="UTF-8"?>\n<AddressBook>\n${phonebookEntries().map((e) => `  <Contact><FirstName>${x(e.name)}</FirstName><Phone><phonenumber>${x(e.number)}</phonenumber><accountindex>1</accountindex></Phone></Contact>`).join('\n')}\n</AddressBook>\n`;

function authorized(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Basic ')) return false;
  const [u, p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  const want = provPassword();
  return u === 'provision' && p && p.length === want.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(want));
}

route('GET', '/prov/:file', { auth: false }, ({ req, res, params }) => {
  if (!authorized(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="CareConnect provisioning"', 'Content-Type': 'text/plain' }); res.end('Authentication required'); return undefined; }
  const file = params.file;
  const base = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
  const send = (body, type = 'text/plain') => { res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' }); res.end(body); };
  if (file === 'phonebook-yealink.xml') return send(yealinkPhonebook(), 'text/xml'), undefined;
  if (file === 'phonebook-grandstream.xml' || file === 'phonebook.xml') return send(grandstreamPhonebook(), 'text/xml'), undefined;
  if (/^y0{12}\.cfg$/.test(file)) return send('#!version:1.0.0.1\n## CareConnect common config\nlocal_time.time_zone = +8\nlocal_time.ntp_server1 = ph.pool.ntp.org\n'), undefined;
  const mac = cleanMac((/^(?:cfg)?([0-9a-fA-F]{12})(?:\.cfg|\.xml)$/.exec(file) || [])[1]);
  const dev = mac ? one('SELECT * FROM devices WHERE mac=?', mac) : null;
  const u = dev?.user_id ? one('SELECT * FROM users WHERE id=? AND active=1', dev.user_id) : null;
  if (!dev || !u) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Unknown device'); return undefined; }
  run('UPDATE devices SET last_provisioned=?, last_ip=? WHERE id=?', Date.now(), ipOf(req), dev.id);
  const vendor = dev.vendor || (file.startsWith('cfg') ? 'grandstream' : 'yealink');
  if (vendor === 'grandstream') return send(grandstreamConfig(dev, u), 'text/xml'), undefined;
  if (vendor === 'fanvil') return send(fanvilConfig(dev, u, base)), undefined;
  return send(yealinkConfig(dev, u, base)), undefined;
});

route('GET', '/api/provisioning/info', { perm: 'pbx.admin' }, ({ req }) => {
  const base = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
  return { url: `${base}/prov/`, username: 'provision', password: provPassword(), dhcp_option_66: `${base}/prov/`, sip_server: sipHost() };
});
route('POST', '/api/provisioning/rotate', { perm: 'pbx.admin' }, () => { setSetting('prov_password', crypto.randomBytes(12).toString('base64url')); return { ok: true }; });

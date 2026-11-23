// CareConnect — Phase 2–5 end-to-end tests (run against a live server: node test/v2.mjs [baseUrl])
import net from 'node:net';
import dgram from 'node:dgram';
import http from 'node:http';
import crypto from 'node:crypto';
import { EslClient } from '../server/pbx/esl.js';
import { sendMail } from '../server/mailer.js';
import { LdapClient } from '../server/ldap.js';
import * as B from '../server/ber.js';

const BASE = process.argv[2] || 'http://127.0.0.1:8080';
const PW = process.env.CARECONNECT_DEMO_PASSWORD || 'CareConnect#2026';
let pass = 0, failN = 0;
const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✓', m); } else { failN++; console.log('  ✗', m, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : ''); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name) { this.name = name; this.cookie = ''; this.events = []; }
  async req(path, method = 'GET', body, headers = {}) {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(BASE + path, { method, headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', cookie: this.cookie, ...headers }, body: method === 'GET' ? undefined : raw ? body : JSON.stringify(body || {}) });
    const sc = r.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const txt = await r.text(); let data; try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  }
  async login() { const r = await this.req('/api/login', 'POST', { username: this.name, password: PW }); this.me = r.data.user; return r; }
  async stream() {
    const r = await fetch(BASE + '/api/stream', { headers: { cookie: this.cookie }, signal: (this.ctl = new AbortController()).signal });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value);
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const ev = /event: (.*)/.exec(f)?.[1]; const d = /data: (.*)/.exec(f)?.[1]; if (ev && d) this.events.push({ ev, data: JSON.parse(d) }); } } } catch {} })();
    await sleep(200);
    this.cid = this.events.find((e) => e.ev === 'hello')?.data.cid;
  }
  rtc(body) { return this.req('/api/rtc', 'POST', { ...body, dev: this.cid }); }
  got(ev, pred = () => true) { return [...this.events].reverse().find((e) => e.ev === ev && pred(e.data))?.data; }
  close() { this.ctl?.abort(); }
}
const settings = (admin, body) => admin.req('/api/settings', 'PUT', body);

const admin = new Client('admin'), op = new Client('operator1'), nurse = new Client('n.ramirez'), charge = new Client('n.aquino'), torres = new Client('n.torres'),
  tan = new Client('dr.tan'), gonz = new Client('dr.gonzales'), santos = new Client('dr.santos'), clerk = new Client('a.lopez');
for (const c of [admin, op, nurse, charge, torres, tan, gonz, santos, clerk]) await c.login();
for (const c of [admin, op, nurse, charge, torres, tan, gonz, clerk]) await c.stream(); // santos stays offline

console.log('Call features');
await gonz.req('/api/me/settings', 'PUT', { fwd: { always: { on: true, to: '1701' } } });
let r = await nurse.rtc({ type: 'offer', to: '1702', sdp: 'x' });
ok(r.data.call_id && /→/.test(r.data.label) && r.data.forwarded === 'always', 'forward-always 1702 → 1701', r.data);
await sleep(150); ok(tan.got('rtc', (m) => m.type === 'offer' && m.call_id === r.data.call_id), 'forward target rings');
await nurse.rtc({ type: 'hangup', call_id: r.data.call_id });
await gonz.req('/api/me/settings', 'PUT', { fwd: { always: { on: false, to: '' } } });

r = await nurse.rtc({ type: 'offer', to: santos.me.ext, sdp: 'x' });
ok(r.data.action === 'voicemail' && r.data.mailbox === `user:${santos.me.id}`, 'offline user → voicemail', r.data);
const vmUp = await nurse.req(`/api/voicemail?mailbox=user:${santos.me.id}&duration=4&mime=audio/webm`, 'POST', Buffer.from('fake-webm-audio-bytes'));
ok(vmUp.status === 200 && vmUp.data.id, 'caller uploads voicemail');
const vms = await santos.req('/api/voicemail');
ok(vms.data.some((v) => v.id === vmUp.data.id && !v.heard), 'voicemail in recipient mailbox');
const audio = await fetch(`${BASE}/api/voicemail/${vmUp.data.id}/audio`, { headers: { cookie: santos.cookie } });
ok(audio.status === 200, 'recipient can play voicemail');
ok((await fetch(`${BASE}/api/voicemail/${vmUp.data.id}/audio`, { headers: { cookie: clerk.cookie } })).status === 404, 'other staff cannot play it');

// call waiting + pickup + park + attended transfer
const c1 = await nurse.rtc({ type: 'offer', to: tan.me.ext, sdp: 'x' });
await tan.rtc({ type: 'answer', call_id: c1.data.call_id, sdp: 'y' });
const cw = await clerk.rtc({ type: 'offer', to: tan.me.ext, sdp: 'x' });
await sleep(150); ok(tan.got('rtc', (m) => m.type === 'offer' && m.call_id === cw.data.call_id && m.waiting), 'call waiting offer delivered');
await clerk.rtc({ type: 'hangup', call_id: cw.data.call_id });
const park = await nurse.rtc({ type: 'park', call_id: c1.data.call_id });
ok(/^700\d$/.test(park.data.slot), `park → slot ${park.data.slot}`);
await sleep(150); ok(tan.got('rtc', (m) => m.type === 'parked'), 'parked party told to hold');
const ret = await charge.rtc({ type: 'offer', to: park.data.slot, sdp: 'x' });
ok(ret.data.action === 'wait', 'retriever dials slot');
await sleep(150);
const redir = tan.got('rtc', (m) => m.type === 'redirect' && m.reason === 'retrieved');
ok(redir?.token, 'parked party redirected with token');
const back = await tan.rtc({ type: 'offer', to: redir.to, sdp: 'x', token: redir.token });
await sleep(150); ok(charge.got('rtc', (m) => m.type === 'offer' && m.call_id === back.data.call_id && m.autoAnswer), 'retriever auto-answers parked call');
await tan.rtc({ type: 'hangup', call_id: back.data.call_id });

const ring = await nurse.rtc({ type: 'offer', to: torres.me.ext, sdp: 'x' });
const pk = await charge.rtc({ type: 'offer', to: '*8', sdp: 'x' });
ok(pk.data.action === 'pickup', 'group pickup *8 finds ward colleague call', pk.data);
await sleep(150); ok(charge.got('rtc', (m) => m.type === 'offer' && m.call_id === ring.data.call_id && m.pickup), 'pickup offer delivered to picker only');
ok(!clerk.got('rtc', (m) => m.call_id === ring.data.call_id), 'pickup not broadcast');
await charge.rtc({ type: 'answer', call_id: ring.data.call_id, sdp: 'y' });
await sleep(100); ok(torres.got('rtc', (m) => m.type === 'cancel' && m.call_id === ring.data.call_id), 'original target stops ringing');

// attended transfer: nurse↔charge (ring call above), charge consults tan, then completes
const consult = await charge.rtc({ type: 'offer', to: tan.me.ext, sdp: 'x' , second: true });
await tan.rtc({ type: 'answer', call_id: consult.data.call_id, sdp: 'y' });
const at = await charge.rtc({ type: 'att_transfer', call_id: ring.data.call_id, consult_id: consult.data.call_id });
ok(at.data.ok, 'attended transfer accepted', at.data);
await sleep(150);
const atRedir = nurse.got('rtc', (m) => m.type === 'redirect' && m.reason === 'attended');
ok(atRedir?.token, 'transferred party redirected to consult target');
const joined = await nurse.rtc({ type: 'offer', to: atRedir.to, sdp: 'x', token: atRedir.token });
await sleep(150); ok(tan.got('rtc', (m) => m.type === 'offer' && m.call_id === joined.data.call_id && m.replaces === consult.data.call_id), 'consult target receives replacing call');
await nurse.rtc({ type: 'hangup', call_id: joined.data.call_id });

// supervisor monitoring
const mc = await clerk.rtc({ type: 'offer', to: nurse.me.ext, sdp: 'x' });
await nurse.rtc({ type: 'answer', call_id: mc.data.call_id, sdp: 'y' });
const mon = await op.rtc({ type: 'offer', to: `*91${nurse.me.ext}`, sdp: 'x' });
ok(mon.data.action === 'monitor' && mon.data.mode === 'whisper', 'operator whisper *91', mon.data);
await sleep(150); ok(nurse.got('rtc', (m) => m.type === 'mon_start' && m.mode === 'whisper'), 'agent device asked to stream to supervisor');
ok((await torres.rtc({ type: 'offer', to: `*90${clerk.me.ext}`, sdp: 'x' })).data.code === 'forbidden', 'nurse cannot monitor');
await clerk.rtc({ type: 'hangup', call_id: mc.data.call_id });
await sleep(100); ok(op.got('rtc', (m) => m.type === 'mon_end' && m.reason === 'call_ended'), 'monitor ends with the call');

// intercom, conference, camp-on, outbound policy
const ic = await nurse.rtc({ type: 'offer', to: `*5${torres.me.ext}`, sdp: 'x' });
await sleep(100); ok(torres.got('rtc', (m) => m.call_id === ic.data.call_id && m.autoAnswer && m.kind === 'intercom'), 'intercom auto-answers');
await nurse.rtc({ type: 'hangup', call_id: ic.data.call_id });
const j1 = await tan.rtc({ type: 'offer', to: '7500', sdp: 'x' });
const j2 = await gonz.rtc({ type: 'offer', to: '7500', sdp: 'x' });
ok(j1.data.action === 'conference' && j2.data.members.length === 1, 'conference 7500 mesh join', j2.data);
await gonz.rtc({ type: 'conf_offer', room: '7500', to: j1.data.cid, sdp: 'offer' });
await sleep(100); ok(tan.got('rtc', (m) => m.type === 'conf_offer' && m.from === gonz.cid), 'conference offer relayed peer-to-peer');
ok((await nurse.rtc({ type: 'offer', to: '7502', sdp: 'x' })).data.code === 'pin_required', 'PIN-protected room asks for PIN');
await tan.rtc({ type: 'conf_leave', room: '7500' }); await gonz.rtc({ type: 'conf_leave', room: '7500' });
r = await nurse.rtc({ type: 'offer', to: '09171234567', sdp: 'x' });
ok(r.data.code === 'no_gateway', 'outside call explains gateway requirement', r.data);
r = await nurse.rtc({ type: 'offer', to: '0016505551234', sdp: 'x' });
ok(r.data.code === 'route_denied', 'international route denied for nurse role', r.data);
r = await admin.rtc({ type: 'offer', to: '0016505551234', sdp: 'x' });
ok(r.data.code === 'pin_required', 'international route needs PIN', r.data);
r = await admin.rtc({ type: 'offer', to: '0016505551234', sdp: 'x', pin: '24680' });
ok(r.data.code === 'no_gateway', 'valid PIN passes policy');

console.log('Inbound routing');
r = await op.req('/api/inbound', 'POST', { number: '0917 222 3333', caller: 'ER caller', did: '0459610911' });
ok(r.data.routed === 'queue' && r.data.queue.ext === '6100', 'DID 0459610911 → ER hotline', r.data);
await admin.req('/api/blocklist', 'POST', { kind: 'block', direction: 'in', pattern: '09998887777', note: 'prank caller' });
r = await op.req('/api/inbound', 'POST', { number: '09998887777', caller: 'Prank', digits: '0' });
ok(r.data.routed === 'rejected', 'blocked caller rejected');
r = await op.req('/api/inbound', 'POST', { number: '0917 444 5555', caller: 'Dial by name', digits: '9 826 1' });
ok(r.data.routed === 'ext' && r.data.to?.name === 'Dr. Richard Tan', 'IVR dial-by-name "TAN" → Dr. Tan', r.data);

console.log('Security');
r = await admin.req('/api/apikeys', 'POST', { name: 'test', scopes: ['read'] });
const key = r.data.key;
ok(/^ccak_/.test(key), 'API key created');
ok((await fetch(`${BASE}/api/users`, { headers: { Authorization: `Bearer ${key}` } })).status === 200, 'Bearer key reads API');
ok((await fetch(`${BASE}/api/codes`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: '{}' })).status === 403, 'read-only key cannot write');
r = await clerk.req('/api/me/password', 'POST', { current: PW, next: 'short' });
ok(r.status === 400, 'password policy enforced');
const b32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const totp = (secret) => {
  let bits = 0, val = 0; const out = [];
  for (const ch of secret) { val = (val << 5) | b32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', Buffer.from(out)).update(c).digest(); const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
};
const setup = await clerk.req('/api/me/2fa/setup', 'POST');
ok((await clerk.req('/api/me/2fa/enable', 'POST', { code: totp(setup.data.secret) })).data.ok, '2FA enrolled');
const fresh = new Client('a.lopez');
r = await fresh.req('/api/login', 'POST', { username: 'a.lopez', password: PW });
ok(r.data.need_2fa && r.data.ticket, 'login requires 2FA code');
ok((await fresh.req('/api/login/2fa', 'POST', { ticket: r.data.ticket, code: '000000' })).status === 401, 'wrong code rejected');
r = await fresh.req('/api/login/2fa', 'POST', { ticket: r.data.ticket, code: totp(setup.data.secret) });
ok(r.status === 200 && r.data.user.ext, 'correct code signs in');
await clerk.req('/api/me/2fa/disable', 'POST', { password: PW });
r = await admin.req('/api/security/ip-rules', 'POST', { kind: 'block', cidr: '127.0.0.1' });
ok(r.status === 400, 'cannot block own connection');

console.log('Webhooks & events');
const hookHits = [];
const hookSrv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { hookHits.push({ sig: req.headers['x-careconnect-signature'], body: b }); res.end('ok'); }); }).listen(18099);
await admin.req('/api/webhooks', 'POST', { name: 'test', url: 'http://127.0.0.1:18099/hook', events: 'code.triggered', secret: 's3cret', enabled: true });
const code = await nurse.req('/api/codes', 'POST', { type: 'GRAY', location: 'ER lobby', notes: 'webhook test' });
await sleep(800);
const hit = hookHits.find((h) => JSON.parse(h.body).event === 'code.triggered');
ok(hit && hit.sig === `sha256=${crypto.createHmac('sha256', 's3cret').update(hit.body).digest('hex')}`, 'signed webhook delivered');
await admin.req(`/api/codes/${code.data.id}/resolve`, 'POST', { outcome: 'test' });
hookSrv.close();

console.log('FreeSWITCH gateway (mod_xml_curl)');
const st = await admin.req('/api/pbx/status');
const xmlUrl = st.data.xml_curl_url;
const fsx = (params) => fetch(BASE + xmlUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) }).then((x) => x.text());
let xml = await fsx({ section: 'directory', user: '1701', domain: 'careconnect.local', action: 'sip_auth' });
ok(/<user id="1701">/.test(xml) && /name="password" value="[^"]{8,}"/.test(xml), 'directory returns SIP user with password');
ok((await fetch(`${BASE}/fs/xml?secret=wrong`, { method: 'POST', body: 'section=directory&user=1701', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status === 403, 'xml_curl rejects bad secret');
xml = await fsx({ section: 'dialplan', 'Hunt-Context': 'careconnect', 'Hunt-Destination-Number': '1701', 'Caller-Caller-ID-Number': '1412', variable_user_name: '1412' });
ok(/application="bridge" data="user\/1701@careconnect\.local"/.test(xml) && /ccfwd_1701_/.test(xml), 'internal dialplan bridges + forward fallback');
xml = await fsx({ section: 'dialplan', 'Hunt-Context': 'careconnect', 'Hunt-Destination-Number': '2700', 'Caller-Caller-ID-Number': '1412', variable_user_name: '1412' });
ok(/user\/1701@careconnect\.local,user\/1702@careconnect\.local/.test(xml), 'ring group → simultaneous bridge');
xml = await fsx({ section: 'dialplan', 'Hunt-Context': 'public', 'Hunt-Destination-Number': '0459610911', 'Caller-Caller-ID-Number': '09170001111' });
ok(/careconnect::queue/.test(xml) && /endless_playback/.test(xml), 'DID → queue with MOH + queue event');
xml = await fsx({ section: 'dialplan', 'Hunt-Context': 'careconnect', 'Hunt-Destination-Number': '0016505551234', 'Caller-Caller-ID-Number': '1000', variable_user_name: '1000' });
ok(/play_and_get_digits/.test(xml) && /ccpin_/.test(xml), 'PIN route prompts for PIN');
xml = await fsx({ section: 'configuration', key_value: 'sofia.conf' });
ok(/<profile name="internal">/.test(xml) && /<profile name="external">/.test(xml), 'sofia.conf generated');

console.log('Event Socket client (mock FreeSWITCH)');
const eslSrv = net.createServer((s) => {
  s.write('Content-Type: auth/request\n\n');
  s.on('data', (d) => {
    const t = d.toString();
    if (t.startsWith('auth ')) s.write('Content-Type: command/reply\nReply-Text: +OK accepted\n\n');
    else if (t.startsWith('event json')) { s.write('Content-Type: command/reply\nReply-Text: +OK event listener enabled json\n\n');
      const ev = JSON.stringify({ 'Event-Name': 'CUSTOM', 'Event-Subclass': 'sofia::register', 'from-user': '1701', contact: 'sip:1701@10.0.0.5' });
      s.write(`Content-Length: ${Buffer.byteLength(ev)}\nContent-Type: text/event-json\n\n${ev}`); }
    else if (t.startsWith('api version')) { const b = 'FreeSWITCH Version 1.10.12 (mock)'; s.write(`Content-Type: api/response\nContent-Length: ${b.length}\n\n${b}`); }
  });
}).listen(18021);
const esl = new EslClient({ port: 18021, password: 'x', reconnect: false });
const gotEv = new Promise((res) => esl.on('event', res));
const ready = new Promise((res) => esl.on('ready', res));
esl.connect(); await ready;
ok((await esl.api('version')).includes('1.10.12'), 'ESL auth + api command');
ok((await gotEv)['from-user'] === '1701', 'ESL JSON event parsed');
esl.close(); eslSrv.close();

console.log('SMTP (mock server)');
let smtpData = '';
const smtpSrv = net.createServer((s) => {
  s.write('220 mock ESMTP\r\n'); let inData = false;
  s.on('data', (d) => {
    const t = d.toString();
    if (inData) { smtpData += t; if (smtpData.endsWith('\r\n.\r\n')) { inData = false; s.write('250 queued\r\n'); } return; }
    for (const line of t.split('\r\n').filter(Boolean)) {
      if (/^EHLO/.test(line)) s.write('250-mock\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH PLAIN/.test(line)) s.write('235 ok\r\n');
      else if (/^(MAIL|RCPT)/.test(line)) s.write('250 ok\r\n');
      else if (line === 'DATA') { inData = true; s.write('354 go\r\n'); }
      else if (line === 'QUIT') s.end('221 bye\r\n');
    }
  });
}).listen(18025);
await sendMail({ to: 'it@example.org', subject: 'Voicemail test', text: 'hello', attachments: [{ filename: 'vm.webm', content: Buffer.from('abc') }],
  config: { host: '127.0.0.1', port: 18025, secure: 'none', user: 'u', pass: 'p', from: 'CareConnect <cc@example.org>' } });
ok(/Subject: Voicemail test/.test(smtpData) && /filename="vm.webm"/.test(smtpData), 'SMTP client sends MIME with attachment');
smtpSrv.close();

console.log('LDAP · SNMP · AMI · HL7');
await settings(admin, { ldap_server_port: 10389, snmp_port: 11161, snmp_community: 'cc-test', ami_port: 15038, hl7_port: 12575 });
await sleep(400);
const ldap = new LdapClient('ldap://127.0.0.1:10389');
await ldap.connect(); await ldap.bind('', '');
const found = await ldap.search('dc=careconnect', '(&(objectClass=*)(cn=*Tan*))', ['cn', 'telephoneNumber']);
ok(found.some((e) => e.attrs.telephoneNumber?.[0] === '1701'), 'LDAP phonebook search returns Dr. Tan 1701');
ldap.close();

const snmpReply = await new Promise((resolve) => {
  const sock = dgram.createSocket('udp4');
  const pdu = B.tlv(0xa0, Buffer.concat([B.int(42), B.int(0), B.int(0), B.seq(B.seq(B.oid('1.3.6.1.2.1.1.5.0'), B.nul()))]));
  sock.on('message', (m) => { sock.close(); resolve(m); });
  sock.send(B.seq(B.int(1), B.str('cc-test'), pdu), 11161, '127.0.0.1');
  setTimeout(() => { try { sock.close(); } catch {} resolve(null); }, 2000);
});
ok(snmpReply && B.decode(snmpReply).children[2].children[3].children[0].children[1].value.length > 0, 'SNMP GET sysName answered');

const amiKey = (await admin.req('/api/apikeys', 'POST', { name: 'ami', scopes: ['calls'] })).data.key;
const ami = await new Promise((resolve) => {
  const s = net.connect(15038, '127.0.0.1'); let buf = '';
  s.on('data', (d) => { buf += d; if (/Response: Success[\s\S]*Ping: Pong/.test(buf)) { s.end(); resolve(buf); } });
  s.on('connect', () => s.write(`Action: Login\r\nUsername: test\r\nSecret: ${amiKey}\r\n\r\nAction: Ping\r\nActionID: 7\r\n\r\n`));
  setTimeout(() => resolve(buf), 2000);
});
ok(/Authentication accepted/.test(ami) && /Pong/.test(ami), 'AMI login + ping');

const adt = 'MSH|^~\\&|HIS|RGH|CARECONNECT|RGH|20261111083000||ADT^A01|MSG0001|P|2.5\rPID|1||RGH-999001^^^RGH||DELA PAZ^JOSE||19600101|M|||||09171112222\rPV1|1|I|MW^307^B||||D001^SANTOS^MIGUEL\r';
const ack = await new Promise((resolve) => {
  const s = net.connect(12575, '127.0.0.1'); let buf = '';
  s.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\x1c\x0d')) { s.end(); resolve(buf); } });
  s.on('connect', () => s.write(`\x0b${adt}\x1c\x0d`));
  setTimeout(() => resolve(buf), 2000);
});
ok(/MSA\|AA\|MSG0001/.test(ack), 'HL7 ADT^A01 acknowledged (AA)');
const pts = await nurse.req('/api/patients');
ok(pts.data.some((p) => p.mrn === 'RGH-999001' && p.room === '307' && p.bed === 'B'), 'HL7 admit places patient in room 307-B');
await settings(admin, { ldap_server_port: 0, snmp_port: 0, ami_port: 0, hl7_port: 0 });

console.log('Video & holidays');
const vc = await nurse.rtc({ type: 'offer', to: tan.me.ext, sdp: 'x' });
await tan.rtc({ type: 'answer', call_id: vc.data.call_id, sdp: 'y' });
await nurse.rtc({ type: 'renego', call_id: vc.data.call_id, sdp: 'video-offer', video: true });
await sleep(150); ok(tan.got('rtc', (m) => m.type === 'renego' && m.video && m.sdp === 'video-offer'), 'video renegotiation relayed to the other party');
await tan.rtc({ type: 'renego_answer', call_id: vc.data.call_id, sdp: 'video-answer' });
await sleep(150); ok(nurse.got('rtc', (m) => m.type === 'renego_answer' && m.sdp === 'video-answer'), 'video answer relayed back');
ok((await clerk.rtc({ type: 'renego', call_id: vc.data.call_id, sdp: 'x' })).status === 403, 'outsiders cannot inject video');
await nurse.rtc({ type: 'hangup', call_id: vc.data.call_id });
const mov = (await admin.req('/api/holidays/movable')).data;
ok(mov.some((h) => h.name === 'Good Friday' && h.date === '2026-04-03') && mov.some((h) => h.name === 'Maundy Thursday' && h.date === '2027-03-25'), 'Holy Week computed (Good Friday 2026-04-03, Maundy Thu 2027-03-25)');
ok(mov.some((h) => h.name === 'National Heroes Day' && h.date === '2026-08-31'), 'National Heroes Day = last Monday of August');

console.log('Operations & integration surfaces');
r = await admin.req('/api/backups', 'POST');
ok(r.data.file && (await admin.req('/api/backups')).data.some((b) => b.file === r.data.file), 'database backup created');
ok((await admin.req('/api/system/health')).data.now?.cpu !== undefined, 'system health metrics');
ok((await fetch(`${BASE}/api/v1/openapi.json`)).status === 200, 'OpenAPI document published');
const dev = await admin.req('/api/devices', 'POST', { mac: '80:5E:C0:AA:BB:CC', vendor: 'yealink', user_id: tan.me.id });
const prov = await admin.req('/api/provisioning/info');
const cfg = await fetch(`${BASE}/prov/805ec0aabbcc.cfg`, { headers: { Authorization: `Basic ${Buffer.from(`provision:${prov.data.password}`).toString('base64')}` } }).then((x) => x.text());
ok(/account\.1\.user_name = 1701/.test(cfg) && /linekey\.2\.type = 16/.test(cfg), 'Yealink auto-provisioning with BLF keys');
ok((await fetch(`${BASE}/prov/805ec0aabbcc.cfg`)).status === 401, 'provisioning requires credentials');
await admin.req(`/api/devices/${dev.data.id}`, 'DELETE');
const csv = await fetch(`${BASE}/api/export/users`, { headers: { cookie: admin.cookie } }).then((x) => x.text());
ok(csv.startsWith('username,name,ext'), 'bulk user export CSV');
r = await admin.req('/api/import/users?dry=1', 'POST', Buffer.from('username,name,ext,role,department\nnew.nurse,New Nurse,1499,nurse,MW\nbad,,99,x,ZZ\n'));
ok(r.data.created === 1 && r.data.errors.length === 1, 'bulk import dry-run validates rows', r.data);

for (const c of [admin, op, nurse, charge, torres, tan, gonz, clerk]) c.close();
console.log(`\n${pass} passed, ${failN} failed`);
process.exit(failN ? 1 : 0);

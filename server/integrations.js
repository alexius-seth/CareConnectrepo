// CareConnect — Phase 5 integrations
// HL7 v2 ADT (MLLP + HTTP), FHIR R4 patient lookup, OIDC / Microsoft Entra ID SSO, Microsoft Teams,
// SMS (Semaphore · Twilio · generic HTTP), Viber, Facebook Messenger, omnichannel inbox, signed CRM/helpdesk webhooks,
// voicemail-to-email, fax-to-email, urgent-message SMS fallback.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, one, run, insert, audit, getSetting } from './db.js';
import { route, fail, str, int, ipOf, newSession } from './http.js';
import { bus } from './bus.js';
import { can } from './constants.js';
import * as F from './features.js';
import { logEvent } from './events.js';

// ======================= outbound webhooks (CRM / helpdesk / BI) =======================
async function deliver(hook, payload, attempt = 1) {
  const body = JSON.stringify(payload);
  const sig = hook.secret ? crypto.createHmac('sha256', hook.secret).update(body).digest('hex') : '';
  try {
    const r = await fetch(hook.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'CareConnect-Webhooks/1.0', 'X-CareConnect-Event': payload.event, ...(sig ? { 'X-CareConnect-Signature': `sha256=${sig}` } : {}) }, body, signal: AbortSignal.timeout(6000) });
    run('UPDATE webhooks SET last_status=?, last_at=?, failures=? WHERE id=?', r.status, Date.now(), r.ok ? 0 : (hook.failures || 0) + 1, hook.id);
    if (!r.ok && attempt < 3) setTimeout(() => deliver(hook, payload, attempt + 1), attempt * 5000);
  } catch (e) {
    run('UPDATE webhooks SET last_status=0, last_at=?, failures=failures+1 WHERE id=?', Date.now(), hook.id);
    if (attempt < 3) setTimeout(() => deliver(hook, payload, attempt + 1), attempt * 5000);
    else logEvent('warn', 'integration', `Webhook "${hook.name || hook.url}" failed: ${e.message}`);
  }
}
F.onFeatureEvent((type, data) => {
  const hooks = all('SELECT * FROM webhooks WHERE enabled=1');
  for (const h of hooks) {
    const ev = String(h.events || '*').split(',').map((s) => s.trim());
    if (ev.includes('*') || ev.includes(type)) deliver(h, { event: type, ts: new Date().toISOString(), hospital: getSetting('hospital_name'), data: scrub(data) });
  }
});
const scrub = (d) => JSON.parse(JSON.stringify(d, (k, v) => (['pw', 'sip_password', 'totp_secret', 'file'].includes(k) ? undefined : v)));
route('POST', '/api/webhooks/:id/test', { perm: 'settings.admin' }, async ({ params }) => {
  const h = one('SELECT * FROM webhooks WHERE id=?', int(params.id)) || fail(404, 'Not found.');
  await deliver(h, { event: 'test', ts: new Date().toISOString(), data: { message: 'CareConnect webhook test' } }, 3);
  return one('SELECT last_status, last_at FROM webhooks WHERE id=?', h.id);
});

// ======================= Microsoft Teams =======================
export async function teamsPost(title, text, level = 'info') {
  const url = getSetting('teams_webhook_url');
  if (!url) return;
  const color = { error: 'DC2626', warn: 'D97706', info: '0E7490' }[level] || '0E7490';
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ '@type': 'MessageCard', '@context': 'https://schema.org/extensions', summary: title, themeColor: color, title, text }) });
  if (!r.ok) throw new Error(`Teams webhook ${r.status}`);
}

// ======================= SMS =======================
export async function sendSms(to, text) {
  const provider = getSetting('sms_provider');
  const num = F.normalizePH(to);
  if (!provider) throw new Error('No SMS provider configured (Admin → Integrations).');
  if (provider === 'semaphore') {
    const r = await fetch('https://api.semaphore.co/api/v4/messages', { method: 'POST', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ apikey: getSetting('sms_api_key'), number: num.replace(/^\+63/, '0'), message: text, ...(getSetting('sms_sender') ? { sendername: getSetting('sms_sender') } : {}) }) });
    if (!r.ok) throw new Error(`Semaphore ${r.status}: ${(await r.text()).slice(0, 200)}`);
  } else if (provider === 'twilio') {
    const sid = getSetting('sms_account');
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${getSetting('sms_api_key')}`).toString('base64')}` }, body: new URLSearchParams({ To: num, From: getSetting('sms_sender'), Body: text }) });
    if (!r.ok) throw new Error(`Twilio ${r.status}: ${(await r.text()).slice(0, 200)}`);
  } else if (provider === 'http') {
    const url = getSetting('sms_url_template').replace('{to}', encodeURIComponent(num)).replace('{text}', encodeURIComponent(text)).replace('{key}', encodeURIComponent(getSetting('sms_api_key')));
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`SMS gateway ${r.status}`);
  } else throw new Error(`Unknown SMS provider ${provider}`);
  return { ok: true };
}

// ======================= Viber & Messenger =======================
async function viberSend(receiver, text) {
  const r = await fetch('https://chatapi.viber.com/pa/send_message', { method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'X-Viber-Auth-Token': getSetting('viber_token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ receiver, type: 'text', text, sender: { name: getSetting('hospital_name').slice(0, 28) } }) });
  const j = await r.json().catch(() => ({}));
  if (j.status !== 0) throw new Error(`Viber: ${j.status_message || r.status}`);
}
async function messengerSend(psid, text) {
  const r = await fetch(`https://graph.facebook.com/v19.0/me/messages?access_token=${encodeURIComponent(getSetting('messenger_page_token'))}`, { method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text } }) });
  if (!r.ok) throw new Error(`Messenger ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// ======================= omnichannel inbox =======================
function omniIncoming(channel, externalId, contactName, text) {
  let c = one('SELECT * FROM omni_conversations WHERE channel=? AND external_id=?', channel, externalId);
  if (!c) {
    const id = insert('INSERT INTO omni_conversations(channel,external_id,contact,contact_name,status,updated,unread) VALUES(?,?,?,?,?,?,1)', channel, externalId, externalId, contactName || externalId, 'open', Date.now());
    c = one('SELECT * FROM omni_conversations WHERE id=?', id);
  } else run("UPDATE omni_conversations SET updated=?, unread=unread+1, status='open', contact_name=COALESCE(?,contact_name) WHERE id=?", Date.now(), contactName || null, c.id);
  insert('INSERT INTO omni_messages(conv_id,direction,body,created,status) VALUES(?,?,?,?,?)', c.id, 'in', String(text).slice(0, 4000), Date.now(), 'received');
  const agents = all('SELECT id, role FROM users WHERE active=1').filter((u) => can(u, 'omni.handle')).map((u) => u.id);
  bus.publish('omni', { conv_id: c.id }, agents);
  bus.publish('alert', { kind: 'omni', priority: 1, title: `💬 ${channel.toUpperCase()} · ${contactName || externalId}`, body: String(text).slice(0, 120) }, c.assigned_to ? [c.assigned_to] : agents);
  F.emit('omni.message', { channel, contact: contactName || externalId, text: String(text).slice(0, 500) });
}
route('GET', '/api/omni', { perm: 'omni.handle' }, ({ url }) => all(`SELECT c.*, u.name AS assigned_name,
  (SELECT body FROM omni_messages m WHERE m.conv_id=c.id ORDER BY id DESC LIMIT 1) AS last
  FROM omni_conversations c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.status=? ORDER BY c.updated DESC LIMIT 200`, url.searchParams.get('status') || 'open'));
route('GET', '/api/omni/:id', { perm: 'omni.handle' }, ({ params }) => {
  const c = one('SELECT * FROM omni_conversations WHERE id=?', int(params.id)) || fail(404, 'Not found.');
  run('UPDATE omni_conversations SET unread=0 WHERE id=?', c.id);
  return { conversation: c, messages: all('SELECT m.*, u.name AS sender_name FROM omni_messages m LEFT JOIN users u ON u.id=m.sender_id WHERE conv_id=? ORDER BY id', c.id) };
});
route('POST', '/api/omni/:id', { perm: 'omni.handle' }, async ({ user, params, body }) => {
  const c = one('SELECT * FROM omni_conversations WHERE id=?', int(params.id)) || fail(404, 'Not found.');
  if (body.action === 'assign') { run('UPDATE omni_conversations SET assigned_to=? WHERE id=?', int(body.user_id) || user.id, c.id); }
  else if (body.action === 'close') run("UPDATE omni_conversations SET status='closed' WHERE id=?", c.id);
  else {
    const text = str(body.text, 1600) || fail(400, 'Message is empty.');
    let status = 'sent';
    try {
      if (c.channel === 'sms') await sendSms(c.external_id, text);
      else if (c.channel === 'viber') await viberSend(c.external_id, text);
      else if (c.channel === 'messenger') await messengerSend(c.external_id, text);
    } catch (e) { status = 'failed'; logEvent('warn', 'integration', `${c.channel} reply failed: ${e.message}`); }
    insert('INSERT INTO omni_messages(conv_id,direction,body,created,sender_id,status) VALUES(?,?,?,?,?,?)', c.id, 'out', text, Date.now(), user.id, status);
    run('UPDATE omni_conversations SET updated=?, assigned_to=COALESCE(assigned_to,?) WHERE id=?', Date.now(), user.id, c.id);
    if (status === 'failed') fail(502, `Could not deliver via ${c.channel}. The message was saved.`);
  }
  bus.publish('omni', { conv_id: c.id }, all('SELECT id, role FROM users WHERE active=1').filter((u) => can(u, 'omni.handle')).map((u) => u.id));
  return { ok: true };
});
route('POST', '/api/omni', { perm: 'omni.handle' }, async ({ user, body }) => { // start an outbound SMS conversation
  const to = str(body.to, 30); const text = str(body.text, 1600);
  if (!/^[0-9+ ]{7,20}$/.test(to) || !text) fail(400, 'Enter a mobile number and a message.');
  await sendSms(to, text).catch((e) => fail(502, e.message));
  const ext = F.normalizePH(to);
  let c = one("SELECT * FROM omni_conversations WHERE channel='sms' AND external_id=?", ext);
  if (!c) { const id = insert("INSERT INTO omni_conversations(channel,external_id,contact,contact_name,status,updated,assigned_to) VALUES('sms',?,?,?,?,?,?)", ext, ext, str(body.name, 80) || ext, 'open', Date.now(), user.id); c = { id }; }
  insert('INSERT INTO omni_messages(conv_id,direction,body,created,sender_id,status) VALUES(?,?,?,?,?,?)', c.id, 'out', text, Date.now(), user.id, 'sent');
  return { id: c.id };
});

// inbound webhooks
route('POST', '/hooks/sms', { auth: false, csrf: false, form: true }, ({ body, req, url, res }) => {
  if (getSetting('sms_provider') === 'twilio') {
    const sig = String(req.headers['x-twilio-signature'] || '');
    const full = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}${url.pathname}${url.search}`;
    const data = full + Object.keys(body).sort().map((k) => k + body[k]).join('');
    const want = crypto.createHmac('sha1', getSetting('sms_api_key')).update(data).digest('base64');
    if (!sig || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) fail(403, 'Bad signature.');
  } else if (url.searchParams.get('key') !== getSetting('sms_api_key')) fail(403, 'Bad key.');
  const from = body.From || body.from || body.sender; const text = body.Body || body.text || body.message;
  if (from && text) omniIncoming('sms', F.normalizePH(from), F.lookupCaller(from)?.name || null, text);
  res.writeHead(200, { 'Content-Type': 'text/xml' }); res.end('<Response></Response>');
  return undefined;
});
route('POST', '/hooks/viber', { auth: false, csrf: false, raw: true }, ({ body, req }) => {
  const sig = String(req.headers['x-viber-content-signature'] || '');
  const want = crypto.createHmac('sha256', getSetting('viber_token') || 'x').update(body).digest('hex');
  if (!sig || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) fail(403, 'Bad signature.');
  const ev = JSON.parse(body.toString('utf8'));
  if (ev.event === 'message' && ev.message?.type === 'text') omniIncoming('viber', ev.sender.id, ev.sender.name, ev.message.text);
  return { status: 0 };
});
route('GET', '/hooks/messenger', { auth: false }, ({ url, res }) => {
  if (url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === getSetting('messenger_verify_token') && getSetting('messenger_verify_token')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(url.searchParams.get('hub.challenge')); return undefined;
  }
  fail(403, 'Verification failed.');
});
route('POST', '/hooks/messenger', { auth: false, csrf: false, raw: true }, ({ body, req }) => {
  const sig = String(req.headers['x-hub-signature-256'] || '');
  const want = 'sha256=' + crypto.createHmac('sha256', getSetting('messenger_app_secret') || 'x').update(body).digest('hex');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) fail(403, 'Bad signature.');
  const ev = JSON.parse(body.toString('utf8'));
  for (const e of ev.entry || []) for (const m of e.messaging || []) if (m.message?.text) omniIncoming('messenger', m.sender.id, null, m.message.text);
  return { ok: true };
});
route('POST', '/api/integrations/viber/webhook', { perm: 'settings.admin' }, async ({ req }) => {
  const url = `https://${req.headers.host}/hooks/viber`;
  const r = await fetch('https://chatapi.viber.com/pa/set_webhook', { method: 'POST', headers: { 'X-Viber-Auth-Token': getSetting('viber_token'), 'Content-Type': 'application/json' }, body: JSON.stringify({ url, event_types: ['message'] }) });
  return r.json();
});
route('POST', '/api/integrations/test/:what', { perm: 'settings.admin' }, async ({ params, body }) => {
  try {
    if (params.what === 'sms') return await sendSms(str(body.to, 30), 'CareConnect test message');
    if (params.what === 'teams') { await teamsPost('CareConnect test', 'Microsoft Teams integration is working.'); return { ok: true }; }
    if (params.what === 'fhir') return { result: await fhirLookupPhone(str(body.phone, 30)) };
    if (params.what === 'ldap') { const m = await import('./ldap.js'); return await m.ldapSync({ importContacts: !!body.import }); }
  } catch (e) { fail(502, e.message); }
  fail(404, 'Unknown test.');
});

// ======================= event-driven notifications =======================
F.onFeatureEvent(async (type, d) => {
  try {
    if (type === 'voicemail.new') {
      const mb = d.vm.mailbox;
      const users = F.mailboxMembers(mb).map((id) => one('SELECT * FROM users WHERE id=?', id)).filter(Boolean);
      const pushMod = await import('./webpush.js');
      pushMod.pushToUsers(users.map((u) => u.id), { title: '📨 New voicemail', body: `From ${d.vm.caller_label || 'unknown caller'} (${d.vm.duration}s)`, url: '/#/voicemail' });
      if (!getSetting('smtp_host')) return;
      const { sendMail } = await import('./mailer.js');
      for (const u of users.filter((x) => x.vm_email && x.email)) {
        await sendMail({ to: u.email, subject: `Voicemail from ${d.vm.caller_label || 'unknown caller'}`, text: `You have a new voicemail (${d.vm.duration}s) received ${new Date(d.vm.created).toLocaleString()}.\n\n— CareConnect`,
          attachments: [{ filename: `voicemail-${d.vm.id}${path.extname(d.vm.file)}`, contentType: d.vm.mime, content: fs.readFileSync(path.join(F.mediaDir('voicemail'), d.vm.file)) }] }).catch((e) => logEvent('warn', 'integration', `Voicemail e-mail failed: ${e.message}`));
      }
    } else if (type === 'fax.received' && d.ok && getSetting('smtp_host')) {
      const u = d.userId ? one('SELECT * FROM users WHERE id=?', d.userId) : null;
      const to = u?.email ? [u.email] : getSetting('notify_emails').split(',').map((s) => s.trim()).filter(Boolean);
      if (to.length && d.file && fs.existsSync(d.file)) {
        const { sendMail } = await import('./mailer.js');
        await sendMail({ to, subject: 'Fax received', text: 'A fax was received by CareConnect. The document is attached (TIFF).', attachments: [{ filename: path.basename(d.file), contentType: 'image/tiff', content: fs.readFileSync(d.file) }] });
      }
    } else if (type === 'code.triggered') {
      teamsPost(`🚨 ${d.label} — ${d.location}`, `${d.notes || ''} (called by ${d.by || 'system'})`, 'error').catch(() => {});
      (await import('./webpush.js')).pushToUsers(all('SELECT id FROM users WHERE active=1').map((u) => u.id), { title: `🚨 ${d.label}`, body: d.location, url: '/#/codes', urgent: true });
    } else if (type === 'nursecall.escalated' && d.level >= 2) {
      (await import('./webpush.js')).pushToUsers(all("SELECT u.id FROM users u JOIN departments dd ON dd.id=u.dept_id WHERE dd.name=? AND u.role IN ('nurse','charge_nurse')", d.ward).map((u) => u.id), { title: `⏱ Nurse call L${d.level}`, body: `Room ${d.room}-${d.bed} still unanswered`, url: '/#/nursecall', urgent: true });
    } else if (type === 'message.urgent') {
      // SMS fallback for recipients who are offline
      if (!getSetting('sms_provider')) return;
      for (const uid of d.recipients || []) {
        if (bus.isOnline(uid)) continue;
        const u = one('SELECT * FROM users WHERE id=?', uid);
        if (u?.mobile) sendSms(u.mobile, `[CareConnect ${d.priority.toUpperCase()}] ${d.from}: ${d.text}`.slice(0, 300)).catch((e) => logEvent('warn', 'integration', `SMS fallback failed: ${e.message}`));
      }
    } else if (type === 'emergency_call') {
      const ids = all("SELECT u.id FROM users u JOIN departments d ON d.id=u.dept_id WHERE d.code IN ('SEC','OPR') AND u.active=1").map((u) => u.id);
      bus.publish('alert', { kind: 'emergency_call', priority: 3, title: `🚑 Emergency number dialed: ${d.number}`, body: `${d.user.name} (${d.user.ext})` }, ids);
      logEvent('warn', 'code', `Emergency number ${d.number} dialed by ${d.user.name} (${d.user.ext})`);
    }
  } catch (e) { console.warn('[integrations]', e.message); }
});

// ======================= HL7 v2 (ADT) =======================
export function parseHl7(msg) {
  const segs = String(msg).replace(/\n/g, '\r').split('\r').filter(Boolean);
  const fs0 = segs[0]?.[3] || '|';
  const out = {};
  for (const s of segs) { const f = s.split(fs0); (out[f[0]] ||= []).push(f); }
  return out;
}
const comp = (field, i = 0) => String(field || '').split('^')[i] || '';
export function applyAdt(raw) {
  const m = parseHl7(raw);
  const msh = m.MSH?.[0];
  if (!msh) throw new Error('Missing MSH segment');
  const type = comp(msh[8], 1) || comp(msh[8], 0); // ADT^A01
  const ctrl = msh[9];
  const pid = m.PID?.[0] || [];
  const pv1 = m.PV1?.[0] || [];
  const mrn = comp(pid[3]);
  const name = [comp(pid[5], 1), comp(pid[5], 0)].filter(Boolean).join(' ');
  const roomName = comp(pv1[3], 1); const bed = comp(pv1[3], 2) || 'A';
  const room = roomName ? one('SELECT * FROM rooms WHERE room=?', roomName) : null;
  const attending = [comp(pv1[7], 2), comp(pv1[7], 1)].filter(Boolean).join(' ');
  if (!mrn) throw new Error('PID-3 (MRN) missing');
  const ex = one('SELECT * FROM patients WHERE mrn=?', mrn);
  if (['A03', 'A11', 'A13'].includes(type)) {
    if (ex) run("UPDATE patients SET status='discharged', discharged=?, room_id=NULL, updated=? WHERE id=?", Date.now(), Date.now(), ex.id);
  } else if (ex) {
    run("UPDATE patients SET name=?, sex=?, dob=?, phone=COALESCE(NULLIF(?,''),phone), room_id=?, bed=?, attending=?, status='admitted', updated=? WHERE id=?",
      name || ex.name, pid[8] || ex.sex, pid[7] || ex.dob, comp(pid[13]), room?.id || ex.room_id, bed, attending || ex.attending, Date.now(), ex.id);
  } else {
    insert("INSERT INTO patients(mrn,name,sex,dob,room_id,bed,attending,admitted,status,phone,source,updated) VALUES(?,?,?,?,?,?,?,?,'admitted',?,'hl7',?)",
      mrn, name, pid[8] || '', pid[7] || '', room?.id || null, bed, attending, Date.now(), comp(pid[13]), Date.now());
  }
  bus.publish('patients', {});
  return { type, ctrl, mrn, room: roomName, sendingApp: msh[2], sendingFacility: msh[3] };
}
const ack = (ctrl, code, app = '', fac = '', text = '') => `MSH|^~\\&|CARECONNECT|RGH|${app}|${fac}|${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}||ACK|${crypto.randomBytes(5).toString('hex')}|P|2.5\rMSA|${code}|${ctrl}${text ? `|${text}` : ''}\r`;

let hl7Server = null;
export function startHl7() {
  const port = Number(getSetting('hl7_port')) || 0;
  if (hl7Server) { hl7Server.close(); hl7Server = null; }
  if (!port) return null;
  hl7Server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.length > 5e6) return sock.destroy();
      let s, e;
      while ((s = buf.indexOf('\x0b')) >= 0 && (e = buf.indexOf('\x1c\x0d', s)) >= 0) {
        const msg = buf.slice(s + 1, e); buf = buf.slice(e + 2);
        let reply;
        try { const r = applyAdt(msg); reply = ack(r.ctrl, 'AA', r.sendingApp, r.sendingFacility); }
        catch (err) { reply = ack(parseHl7(msg).MSH?.[0]?.[9] || '', 'AE', '', '', String(err.message).slice(0, 80)); logEvent('warn', 'integration', `HL7 message rejected: ${err.message}`); }
        sock.write(`\x0b${reply}\x1c\x0d`);
      }
    });
    sock.on('error', () => {});
  });
  hl7Server.on('error', (e) => console.warn('[hl7]', e.message));
  hl7Server.listen(port, () => console.log(`  HL7 MLLP listener on tcp/${port}`));
  return hl7Server;
}
route('POST', '/api/hl7', { perm: 'settings.admin', raw: true }, ({ body }) => {
  try { return applyAdt(body.toString('utf8')); } catch (e) { fail(400, e.message); }
});
route('GET', '/api/patients', ({ user }) => {
  const rows = all("SELECT p.*, r.room FROM patients p LEFT JOIN rooms r ON r.id=p.room_id WHERE p.status='admitted' ORDER BY r.room");
  // minimum necessary: non-clinical staff see initials only (RA 10173)
  return ['admin', 'doctor', 'nurse', 'charge_nurse', 'operator'].includes(user.role) ? rows : rows.map((p) => ({ id: p.id, room: p.room, bed: p.bed, name: p.name.split(' ').map((w) => w[0]).join('.') + '.' }));
});

// ======================= FHIR R4 =======================
export async function fhirLookupPhone(phone) {
  const base = getSetting('fhir_base_url');
  if (!base) return null;
  const r = await fetch(`${base.replace(/\/$/, '')}/Patient?telecom=${encodeURIComponent(F.normalizePH(phone))}&_count=1`, {
    headers: { Accept: 'application/fhir+json', ...(getSetting('fhir_token') ? { Authorization: `Bearer ${getSetting('fhir_token')}` } : {}) }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`FHIR ${r.status}`);
  const b = await r.json();
  const p = b.entry?.[0]?.resource;
  if (!p) return null;
  const n = p.name?.[0];
  return { name: [n?.given?.join(' '), n?.family].filter(Boolean).join(' '), mrn: p.identifier?.[0]?.value, birthDate: p.birthDate, id: p.id };
}
route('GET', '/api/fhir/lookup', ({ url }) => fhirLookupPhone(str(url.searchParams.get('phone'), 30)).catch((e) => fail(502, e.message)));

// ======================= OIDC / Microsoft Entra ID single sign-on =======================
const oidcPending = new Map();
let discovery = null; let discoveryAt = 0; let jwks = null;
async function oidcConfig() {
  const iss = getSetting('oidc_issuer').replace(/\/$/, '');
  if (!iss) fail(400, 'Single sign-on is not configured.');
  if (!discovery || Date.now() - discoveryAt > 36e5 || discovery.issuer.replace(/\/$/, '') !== iss) {
    discovery = await (await fetch(`${iss}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) })).json();
    jwks = await (await fetch(discovery.jwks_uri, { signal: AbortSignal.timeout(8000) })).json();
    discoveryAt = Date.now();
  }
  return discovery;
}
const b64u = (b) => Buffer.from(b).toString('base64url');
export function verifyJwt(token, keys, { iss, aud, nonce }) {
  const [h, p, s] = String(token).split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  const jwk = keys.keys.find((k) => k.kid === header.kid) || (keys.keys.length === 1 ? keys.keys[0] : null);
  if (!jwk || header.alg !== 'RS256') throw new Error('Unsupported or unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('Bad token signature');
  const now = Date.now() / 1000;
  if (payload.exp < now - 60) throw new Error('Token expired');
  if (iss && payload.iss.replace(/\/$/, '') !== iss.replace(/\/$/, '') && !iss.includes('{tenantid}')) throw new Error('Wrong issuer');
  if (aud && ![].concat(payload.aud).includes(aud)) throw new Error('Wrong audience');
  if (nonce && payload.nonce !== nonce) throw new Error('Nonce mismatch');
  return payload;
}
route('GET', '/api/auth/oidc/start', { auth: false }, async ({ req, res }) => {
  const d = await oidcConfig();
  const state = b64u(crypto.randomBytes(16)); const nonce = b64u(crypto.randomBytes(16)); const verifier = b64u(crypto.randomBytes(32));
  const redirect = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}/api/auth/oidc/callback`;
  oidcPending.set(state, { nonce, verifier, redirect, exp: Date.now() + 10 * 6e4 });
  const q = new URLSearchParams({ client_id: getSetting('oidc_client_id'), response_type: 'code', scope: 'openid profile email', redirect_uri: redirect, state, nonce,
    code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', response_mode: 'query' });
  res.writeHead(302, { Location: `${d.authorization_endpoint}?${q}` }); res.end();
  return undefined;
});
route('GET', '/api/auth/oidc/callback', { auth: false }, async ({ req, res, url }) => {
  const st = oidcPending.get(url.searchParams.get('state') || '');
  oidcPending.delete(url.searchParams.get('state') || '');
  const back = (msg) => { res.writeHead(302, { Location: `/#/login?sso_error=${encodeURIComponent(msg)}` }); res.end(); return undefined; };
  if (!st || st.exp < Date.now()) return back('Sign-in expired, try again.');
  if (url.searchParams.get('error')) return back(url.searchParams.get('error_description') || url.searchParams.get('error'));
  try {
    const d = await oidcConfig();
    const tr = await fetch(d.token_endpoint, { method: 'POST', signal: AbortSignal.timeout(8000), body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'),
      redirect_uri: st.redirect, client_id: getSetting('oidc_client_id'), client_secret: getSetting('oidc_client_secret'), code_verifier: st.verifier }) });
    const tok = await tr.json();
    if (!tok.id_token) throw new Error(tok.error_description || 'No id_token returned');
    const claims = verifyJwt(tok.id_token, jwks, { iss: d.issuer, aud: getSetting('oidc_client_id'), nonce: st.nonce });
    const email = String(claims.email || claims.preferred_username || claims.upn || '').toLowerCase();
    let u = one('SELECT * FROM users WHERE oidc_sub=? AND active=1', claims.sub) || (email && one('SELECT * FROM users WHERE (lower(email)=? OR lower(username)=?) AND active=1', email, email.split('@')[0]));
    if (!u && getSetting('oidc_auto_create') === '1' && email) {
      const used = new Set(all('SELECT ext FROM users').map((r) => r.ext));
      let ext = 1200; while (used.has(String(ext)) && ext < 1999) ext++;
      const dept = one("SELECT id FROM departments WHERE code='ADM'") || one('SELECT id FROM departments LIMIT 1');
      const id = insert('INSERT INTO users(username,pw,name,role,title,dept_id,ext,email,status,created,oidc_sub,sip_password) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        email.split('@')[0], 'sso-only', claims.name || email, 'staff', '', dept.id, String(ext), email, 'available', Date.now(), claims.sub, crypto.randomBytes(12).toString('hex'));
      u = one('SELECT * FROM users WHERE id=?', id);
      logEvent('info', 'security', `SSO auto-created account for ${email} (ext ${ext})`);
    }
    if (!u) return back(`No CareConnect account is linked to ${email || 'this identity'}. Ask IT to add you.`);
    run('UPDATE users SET oidc_sub=? WHERE id=?', claims.sub, u.id);
    newSession(res, req, u.id);
    audit(u.id, 'auth.login', 'sso', ipOf(req));
    res.writeHead(302, { Location: '/' }); res.end();
  } catch (e) { logEvent('warn', 'security', `SSO sign-in failed: ${e.message}`); return back(e.message); }
  return undefined;
});

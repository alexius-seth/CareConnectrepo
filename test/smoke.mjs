// CareConnect — end-to-end smoke test against a running server.
// Usage: node test/smoke.mjs [baseUrl]   (uses the seeded demo accounts)
const BASE = process.argv[2] || 'http://127.0.0.1:8080';
const PW = process.env.CARECONNECT_DEMO_PASSWORD || 'CareConnect#2026';
let pass = 0, failN = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { failN++; console.log('  ✗', m); } };

class Client {
  constructor(name) { this.name = name; this.cookie = ''; this.events = []; }
  async req(path, method = 'GET', body) {
    const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', cookie: this.cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const sc = r.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const txt = await r.text(); let data; try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  }
  async login() { const r = await this.req('/api/login', 'POST', { username: this.name, password: PW }); this.me = r.data.user; return r; }
  async stream() {
    const ctl = new AbortController(); this.ctl = ctl;
    const r = await fetch(BASE + '/api/stream', { headers: { cookie: this.cookie }, signal: ctl.signal });
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value);
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /event: (.*)/.exec(frame)?.[1]; const d = /data: (.*)/.exec(frame)?.[1]; if (ev && d) this.events.push({ ev, data: JSON.parse(d) }); } } } catch {} })();
    await sleep(150);
    this.cid = this.events.find((e) => e.ev === 'hello')?.data.cid;
  }
  rtc(body) { return this.req('/api/rtc', 'POST', { ...body, dev: this.cid }); }
  got(ev, pred = () => true) { return this.events.find((e) => e.ev === ev && pred(e.data)); }
  close() { this.ctl?.abort(); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('Auth & RBAC');
const bad = new Client('admin'); const rb = await bad.req('/api/login', 'POST', { username: 'admin', password: 'wrong' });
ok(rb.status === 401, 'wrong password rejected');
const anon = await new Client('x').req('/api/bootstrap'); ok(anon.status === 401, 'unauthenticated API blocked');
const admin = new Client('admin'), op = new Client('operator1'), nurse = new Client('n.ramirez'), charge = new Client('n.aquino'), drA = new Client('dr.tan'), drB = new Client('dr.gonzales'), clerk = new Client('a.lopez');
for (const c of [admin, op, nurse, charge, drA, drB, clerk]) ok((await c.login()).status === 200, `login ${c.name}`);
ok((await nurse.req('/api/users', 'POST', { name: 'x' })).status === 403, 'nurse cannot create users');
ok((await nurse.req('/api/audit')).status === 403, 'nurse cannot read audit log');
ok((await clerk.req('/api/pages', 'POST', { zone: 'all', message: 'hi' })).status === 403, 'clerk cannot overhead page');
const csrf = await fetch(BASE + '/api/me/status', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: admin.cookie, origin: 'http://evil.example' }, body: '{"status":"busy"}' });
ok(csrf.status === 403, 'cross-origin POST blocked');
for (const c of [admin, op, nurse, charge, drA, drB, clerk]) await c.stream();

console.log('Bootstrap');
const b = (await admin.req('/api/bootstrap')).data;
ok(b.users.length >= 30 && b.departments.length === 16 && b.rooms.length === 30, `seed data (${b.users.length} users, ${b.rooms.length} rooms)`);
ok(Object.values(b.presence).filter((p) => p.online).length >= 7, 'presence shows online consoles');

console.log('Emergency code');
const code = (await nurse.req('/api/codes', 'POST', { type: 'BLUE', location: 'Room 305 bed B', dept_id: b.departments.find((d) => d.code === 'MW').id, notes: 'smoke test' })).data;
ok(code.id && code.status === 'active', 'nurse triggers Code Blue');
await sleep(200);
ok(drA.got('code', (d) => d.code.id === code.id), 'cardiologist receives code event');
ok(drA.got('page', (p) => p.priority === 'emergency'), 'overhead emergency page broadcast');
await drA.req(`/api/codes/${code.id}/ack`, 'POST');
const r1 = await nurse.req(`/api/codes/${code.id}/resolve`, 'POST', { outcome: 'x' }); ok(r1.status === 403, 'staff nurse cannot resolve code');
const r2 = await drA.req(`/api/codes/${code.id}/resolve`, 'POST', { outcome: 'ROSC achieved' }); ok(r2.status === 200 && r2.data.acks.length === 1 && r2.data.first_ack, 'doctor resolves; response time recorded');

console.log('Nurse call + escalation');
const room = b.rooms.find((r) => r.room === '305');
await admin.req('/api/settings', 'PUT', { nc_escalate_l1: 10, nc_escalate_l2: 20 });
await charge.req(`/api/rooms/${room.id}`, 'PUT', { nurse_id: nurse.me.id });
const key = (await admin.req('/api/settings')).data.bedside_key;
ok((await fetch(`${BASE}/api/bedside?room=305&key=wrong`)).status === 401, 'bedside rejects bad device key');
const bs = await fetch(`${BASE}/api/bedside`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: '305', bed: 'A', kind: 'pain', key }) });
const nc = await bs.json(); ok(bs.status === 200 && nc.priority === 2, 'bedside terminal raises pain request');
await sleep(200);
ok(nurse.got('alert', (a) => a.kind === 'nursecall' && a.id === nc.id), 'assigned nurse alerted (L0)');
ok(!drA.got('alert', (a) => a.kind === 'nursecall' && a.id === nc.id), 'unrelated staff not alerted');
console.log('  … waiting 12s for L1 escalation');
await sleep(12500);
ok(charge.got('alert', (a) => a.kind === 'nursecall' && a.id === nc.id && a.level === 1), 'charge nurse alerted on L1 escalation');
const ack = await nurse.req(`/api/nursecalls/${nc.id}/ack`, 'POST'); ok(ack.data.status === 'acknowledged', 'nurse accepts request');
const st = await (await fetch(`${BASE}/api/bedside?room=305&bed=A&key=${encodeURIComponent(key)}`)).json();
ok(st.current?.status === 'acknowledged', 'bedside sees "nurse on the way"');
ok((await nurse.req(`/api/nursecalls/${nc.id}/resolve`, 'POST')).data.status === 'resolved', 'request resolved');
await admin.req('/api/settings', 'PUT', { nc_escalate_l1: 60, nc_escalate_l2: 120 });

console.log('Contact center (IVR → queue → agent)');
const hours = (await admin.req('/api/business-hours')).data;
const main = (await admin.req('/api/inbound-routes')).data.find((r) => r.name === 'Main hospital line');
await admin.req(`/api/inbound-routes/${main.id}`, 'PUT', { hours_id: hours.find((h) => h.name === '24/7').id });
const inb = (await op.req('/api/inbound', 'POST', { number: '0917 111 2222', caller: 'Smoke Caller', digits: '2' })).data;
ok(inb.routed === 'queue' && inb.queue.ext === '6200', 'IVR option 2 routes to OPD Appointments');
await sleep(200);
ok(clerk.got('alert', (a) => a.kind === 'queue'), 'OPD agent alerted');
ok((await nurse.req(`/api/qcalls/${inb.id}/answer`, 'POST')).status === 403, 'non-agent cannot answer queue call');
ok((await clerk.req(`/api/qcalls/${inb.id}/answer`, 'POST')).data.status === 'active', 'agent answers');
ok((await op.req(`/api/qcalls/${inb.id}/answer`, 'POST')).status === 409, 'second agent cannot steal call');
ok((await clerk.req(`/api/qcalls/${inb.id}/end`, 'POST', { disposition: 'Appointment booked', notes: 'Cardio follow-up' })).status === 200, 'agent ends with disposition');
const msg5 = (await op.req('/api/inbound', 'POST', { number: '1', caller: 'x', digits: '5' })).data; ok(msg5.routed === 'message', 'IVR option 5 plays info message');

console.log('Telephony (WebRTC signalling)');
const call = await nurse.rtc({ type: 'offer', to: drA.me.ext, sdp: 'v=0 fake' });
ok(call.status === 200 && call.data.call_id, 'nurse dials doctor extension'); if (!call.data.call_id) console.log('   ', JSON.stringify(call.data));
await sleep(150); ok(drA.got('rtc', (m) => m.type === 'offer' && m.call_id === call.data.call_id), 'doctor receives offer');
ok((await drA.rtc({ type: 'answer', call_id: call.data.call_id, sdp: 'v=0 ans' })).status === 200, 'doctor answers');
await sleep(150); ok(nurse.got('rtc', (m) => m.type === 'answer'), 'nurse receives answer');
const third = await clerk.rtc({ type: 'offer', to: drA.me.ext, sdp: 'x' }); await sleep(100);
ok(third.data.call_id && drA.got('rtc', (m) => m.type === 'offer' && m.call_id === third.data.call_id && m.waiting), 'third party reaches call waiting');
await clerk.rtc({ type: 'hangup', call_id: third.data.call_id });
await nurse.rtc({ type: 'hangup', call_id: call.data.call_id });
const cardExt = b.departments.find((d) => d.code === 'CARD').ext;
const rg = await nurse.rtc({ type: 'offer', to: cardExt, sdp: 'x' });
ok(rg.data.ringing === 2 && rg.data.kind === 'ringgroup', 'ring group rings both cardiologists');
await drB.rtc({ type: 'answer', call_id: rg.data.call_id, sdp: 'y' });
await sleep(150); ok(drA.got('rtc', (m) => m.type === 'cancel' && m.call_id === rg.data.call_id && m.reason === 'answered_elsewhere'), 'other member stops ringing');
await drB.rtc({ type: 'hangup', call_id: rg.data.call_id });
const oc = await nurse.rtc({ type: 'offer', to: `8${cardExt}`, sdp: 'x' });
ok(oc.status === 200 && oc.data.kind === 'oncall', `on-call line 8${cardExt} → ${oc.data.label}`);
await nurse.rtc({ type: 'hangup', call_id: oc.data.call_id });
const cdr = (await admin.req('/api/calls?days=1&limit=10')).data;
ok(cdr.some((c) => c.kind === 'ringgroup' && c.status === 'answered'), 'CDR records ring-group call');

console.log('Messaging');
const m = (await nurse.req('/api/messages', 'POST', { to_user: drA.me.id, body: 'Pt 305A BP 80/50, please review', priority: 'urgent' })).data;
await sleep(150); ok(drA.got('message', (x) => x.id === m.id), 'DM delivered to doctor');
ok(!clerk.got('message', (x) => x.id === m.id), 'DM not leaked to others');
ok((await clerk.req(`/api/messages?channel=${encodeURIComponent(m.channel)}`)).status === 403, 'others cannot read the DM channel');
ok((await drA.req(`/api/messages/${m.id}/ack`, 'POST')).data.acks.length === 1, 'urgent message acknowledged');

console.log('Reports');
const s = (await admin.req('/api/stats')).data; ok(s.kpi && s.daily.length === 7 && s.hourly.length === 24, 'stats endpoint');
const csv = await fetch(BASE + '/api/calls.csv?days=1', { headers: { cookie: admin.cookie } }); ok(csv.status === 200 && (await csv.text()).startsWith('id,kind'), 'CDR CSV export');
ok((await admin.req('/api/audit?q=code')).data.length > 0, 'audit trail records code events');

for (const c of [admin, op, nurse, charge, drA, drB, clerk]) c.close();
console.log(`\n${pass} passed, ${failN} failed`);
process.exit(failN ? 1 : 0);

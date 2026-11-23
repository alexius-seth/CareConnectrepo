// CareConnect — Asterisk Manager Interface (AMI) compatible TCP server.
// Lets existing CTI / wallboard / CRM connectors written for Asterisk/Yeastar talk to CareConnect unchanged.
import net from 'node:net';
import crypto from 'node:crypto';
import { getSetting, one, run, audit } from './db.js';
import { onFeatureEvent } from './features.js';
import { activeCalls } from './telephony.js';
import { clickToCall } from './cti.js';

const sessions = new Set();
const frame = (obj) => Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n';

function authKey(secret) {
  if (!String(secret).startsWith('ccak_')) return null;
  const h = crypto.createHash('sha256').update(String(secret)).digest('hex');
  const k = one('SELECT * FROM api_keys WHERE key_hash=? AND revoked=0', h);
  if (!k) return null;
  const scopes = JSON.parse(k.scopes || '[]');
  if (!scopes.includes('calls') && !scopes.includes('admin')) return null;
  run('UPDATE api_keys SET last_used=? WHERE id=?', Date.now(), k.id);
  return one('SELECT * FROM users WHERE id=?', k.user_id);
}

async function handle(s, a) {
  const action = String(a.action || '').toLowerCase();
  const id = a.actionid;
  const reply = (o) => s.sock.write(frame({ Response: 'Success', ActionID: id, ...o }));
  const error = (m) => s.sock.write(frame({ Response: 'Error', ActionID: id, Message: m }));
  if (action === 'login') {
    const u = authKey(a.secret);
    if (!u) { s.fails = (s.fails || 0) + 1; error('Authentication failed'); if (s.fails >= 3) s.sock.destroy(); return; }
    s.user = u; s.events = String(a.events || 'on').toLowerCase() !== 'off';
    audit(u.id, 'ami.login', a.username || '', s.sock.remoteAddress);
    return reply({ Message: 'Authentication accepted' });
  }
  if (action === 'ping') return reply({ Ping: 'Pong', Timestamp: (Date.now() / 1000).toFixed(6) });
  if (!s.user) return error('Permission denied');
  switch (action) {
    case 'logoff': s.sock.write(frame({ Response: 'Goodbye', ActionID: id, Message: 'Thanks for all the fish.' })); return s.sock.end();
    case 'events': s.events = String(a.eventmask || 'on').toLowerCase() !== 'off'; return reply({ Events: s.events ? 'On' : 'Off' });
    case 'coreshowchannels': {
      reply({ EventList: 'start', Message: 'Channels will follow' });
      const list = activeCalls();
      for (const c of list) s.sock.write(frame({ Event: 'CoreShowChannel', ActionID: id, Channel: `CareConnect/${c.caller?.ext || 'guest'}-${c.uuid.slice(0, 8)}`, Uniqueid: c.uuid,
        CallerIDNum: c.caller?.ext, CallerIDName: c.caller?.name, ConnectedLineNum: c.callee?.ext, ConnectedLineName: c.callee?.name || c.label,
        ChannelStateDesc: c.state === 'active' ? 'Up' : 'Ringing', Duration: Math.round((Date.now() - (c.answered || c.started)) / 1000) }));
      return s.sock.write(frame({ Event: 'CoreShowChannelsComplete', ActionID: id, EventList: 'Complete', ListItems: list.length }));
    }
    case 'originate': {
      // Channel: PJSIP/1001 | SIP/1001 | Local/1001@... ; Exten: number to call
      const ext = /(\d{3,6})/.exec(String(a.channel || ''))?.[1];
      const caller = ext ? one('SELECT * FROM users WHERE ext=? AND active=1', ext) : null;
      if (!caller || !a.exten) return error('Originate requires Channel (with extension) and Exten');
      try { const r = await clickToCall(caller, String(a.exten), { by: s.user }); return reply({ Message: 'Originate successfully queued', Uniqueid: r.id }); }
      catch (e) { return error(e.message); }
    }
    case 'command': return error('Command action is not supported by CareConnect');
    default: return error('Invalid/unknown command');
  }
}

let server = null;
export function startAmi() {
  const port = Number(getSetting('ami_port')) || 0;
  if (server) { server.close(); server = null; for (const s of sessions) s.sock.destroy(); }
  if (!port) return null;
  server = net.createServer((sock) => {
    const s = { sock, user: null, events: true, buf: '' };
    sessions.add(s);
    sock.write('Asterisk Call Manager/7.0.3 (CareConnect)\r\n');
    sock.setTimeout(30 * 6e4, () => sock.destroy());
    sock.on('data', (d) => {
      s.buf += d.toString('utf8');
      if (s.buf.length > 65536) return sock.destroy();
      let i;
      while ((i = s.buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = s.buf.slice(0, i); s.buf = s.buf.slice(i).replace(/^\r?\n\r?\n/, '');
        const a = {};
        for (const line of block.split(/\r?\n/)) { const j = line.indexOf(':'); if (j > 0) a[line.slice(0, j).trim().toLowerCase()] = line.slice(j + 1).trim(); }
        if (Object.keys(a).length) handle(s, a).catch(() => {});
      }
    });
    sock.on('close', () => sessions.delete(s));
    sock.on('error', () => {});
  });
  server.on('error', (e) => console.warn('[ami]', e.message));
  server.listen(port, () => console.log(`  AMI-compatible manager interface on tcp/${port}`));
  return server;
}

// translate CareConnect events into AMI events
const MAP = {
  'call.started': (d) => ({ Event: 'Newchannel', Uniqueid: d.uuid, CallerIDNum: d.from?.ext, CallerIDName: d.from?.name, Exten: d.to, ChannelStateDesc: 'Ring' }),
  'call.answered': (d) => ({ Event: 'Newstate', Uniqueid: d.uuid, ChannelStateDesc: 'Up', ConnectedLineNum: d.by?.ext, ConnectedLineName: d.by?.name }),
  'call.ended': (d) => ({ Event: 'Hangup', Uniqueid: d.uuid, Cause: d.status === 'answered' ? 16 : 19, 'Cause-txt': d.status }),
  'code.triggered': (d) => ({ Event: 'UserEvent', UserEvent: 'CareConnectCode', Code: d.type, Location: d.location }),
  'nursecall.created': (d) => ({ Event: 'UserEvent', UserEvent: 'CareConnectNurseCall', Room: d.room, Bed: d.bed, Kind: d.kind }),
  'qcall.waiting': (d) => ({ Event: 'QueueCallerJoin', Queue: d.queue, CallerIDNum: d.number, CallerIDName: d.caller }),
};
onFeatureEvent((type, data) => {
  const f = MAP[type]; if (!f || !sessions.size) return;
  const ev = frame({ ...f(data), Privilege: 'call,all', Timestamp: (Date.now() / 1000).toFixed(6) });
  for (const s of sessions) if (s.user && s.events) { try { s.sock.write(ev); } catch {} }
});

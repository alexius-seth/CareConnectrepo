// CareConnect — SNMP v1/v2c agent (read-only) for the hospital NMS (Zabbix, PRTG, LibreNMS…)
import dgram from 'node:dgram';
import os from 'node:os';
import fs from 'node:fs';
import * as B from './ber.js';
import { getSetting, one, dbPath } from './db.js';
import { bus } from './bus.js';
import { activeCalls } from './telephony.js';

// Private enterprise arc. Replace 99999 with Ramos General Hospital's IANA PEN if one is registered.
export const ENTERPRISE = '1.3.6.1.4.1.99999.1';
const started = Date.now();
const gauge = (n) => ({ tag: 0x42, n: Math.max(0, Math.round(n)) });
const ticks = (n) => ({ tag: 0x43, n });

export function mib() {
  const mem = 1 - os.freemem() / os.totalmem();
  let dbKb = 0; try { dbKb = fs.statSync(dbPath()).size / 1024; } catch {}
  const entries = {
    '1.3.6.1.2.1.1.1.0': `CareConnect hospital communications platform on ${os.type()} ${os.release()}`,
    '1.3.6.1.2.1.1.2.0': { oid: ENTERPRISE },
    '1.3.6.1.2.1.1.3.0': ticks(Math.floor((Date.now() - started) / 10)),
    '1.3.6.1.2.1.1.4.0': getSetting('vapid_subject').replace('mailto:', ''),
    '1.3.6.1.2.1.1.5.0': os.hostname(),
    '1.3.6.1.2.1.1.6.0': getSetting('hospital_name'),
    [`${ENTERPRISE}.1.0`]: gauge(activeCalls().filter((c) => c.state === 'active').length),
    [`${ENTERPRISE}.2.0`]: gauge(bus.onlineUsers().size),
    [`${ENTERPRISE}.3.0`]: gauge(one("SELECT COUNT(*) AS n FROM qcalls WHERE status='waiting'").n),
    [`${ENTERPRISE}.4.0`]: gauge(one("SELECT COUNT(*) AS n FROM nurse_calls WHERE status IN ('open','acknowledged')").n),
    [`${ENTERPRISE}.5.0`]: gauge(one("SELECT COUNT(*) AS n FROM codes WHERE status='active'").n),
    [`${ENTERPRISE}.6.0`]: gauge(one("SELECT COUNT(*) AS n FROM trunks WHERE enabled=1 AND status='up'").n),
    [`${ENTERPRISE}.7.0`]: gauge(os.loadavg()[0] * 100),
    [`${ENTERPRISE}.8.0`]: gauge(mem * 100),
    [`${ENTERPRISE}.9.0`]: gauge(dbKb),
    [`${ENTERPRISE}.10.0`]: gauge(one('SELECT COUNT(*) AS n FROM voicemails WHERE heard=0').n),
  };
  return entries;
}
const cmpOid = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { if (x[i] === undefined) return -1; if (y[i] === undefined) return 1; if (x[i] !== y[i]) return x[i] - y[i]; } return 0; };
function encValue(v) {
  if (v === undefined) return B.tlv(0x80, Buffer.alloc(0)); // noSuchObject
  if (v === null) return B.tlv(0x82, Buffer.alloc(0));      // endOfMibView
  if (typeof v === 'string') return B.str(v);
  if (v.oid) return B.oid(v.oid);
  return B.int(v.n, v.tag);
}

export function handlePacket(msg, community) {
  const m = B.decode(msg);
  const version = B.toInt(m.children[0]);
  if (B.toStr(m.children[1]) !== community) return null;
  const pdu = m.children[2]; const kind = pdu.tag;
  const reqId = B.toInt(pdu.children[0]);
  const vbs = pdu.children[3].children.map((vb) => B.toOid(vb.children[0]));
  const table = mib(); const keys = Object.keys(table).sort(cmpOid);
  const out = [];
  const reps = kind === 0xa5 ? Math.min(B.toInt(pdu.children[2]) || 10, 50) : 1;
  for (const o of vbs) {
    if (kind === 0xa0) out.push([o, table[o]]);
    else {
      let cur = o;
      for (let r = 0; r < reps; r++) {
        const next = keys.find((k) => cmpOid(k, cur) > 0);
        if (!next) { out.push([cur, version === 0 ? undefined : null]); break; }
        out.push([next, table[next]]); cur = next;
      }
    }
  }
  const noSuch = version === 0 && out.some(([, v]) => v === undefined || v === null);
  const vbList = B.seq(...out.map(([o, v]) => B.seq(B.oid(o), noSuch ? B.nul() : encValue(v))));
  const resp = B.tlv(0xa2, Buffer.concat([B.int(reqId), B.int(noSuch ? 2 : 0), B.int(noSuch ? 1 : 0), vbList]));
  return B.seq(B.int(version), B.str(community), resp);
}

let sock = null;
export function startSnmp() {
  const port = Number(getSetting('snmp_port')) || 0;
  if (sock) { sock.close(); sock = null; }
  if (!port) return null;
  sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    try { const r = handlePacket(msg, getSetting('snmp_community')); if (r) sock.send(r, rinfo.port, rinfo.address); } catch {}
  });
  sock.on('error', (e) => console.warn('[snmp]', e.message));
  sock.bind(port, () => console.log(`  SNMP agent listening on udp/${port}`));
  return sock;
}

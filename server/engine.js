// CareConnect — background engine: escalations, SLA timers, ring timeouts, demo traffic
import { all, run, one, getNum, getSetting } from './db.js';
import { bus } from './bus.js';
import * as tel from './telephony.js';
import { nurseCallById, alertNurseCall, activeCodes, pushQueues, createInboundCall, createNurseCall, createCallback } from './services.js';
import { randomPhone, randomName } from './seed.js';

const lastCodeReminder = new Map();

function escalateNurseCalls(now) {
  const l1 = getNum('nc_escalate_l1') * 1000;
  const l2 = getNum('nc_escalate_l2') * 1000;
  for (const r of all("SELECT id, created, level FROM nurse_calls WHERE status='open'")) {
    const age = now - r.created;
    let next = r.level;
    if (age >= l2) next = Math.max(next, 2);
    else if (age >= l1) next = Math.max(next, 1);
    if (next > r.level) {
      run('UPDATE nurse_calls SET level=? WHERE id=?', next, r.id);
      const nc = nurseCallById(r.id);
      bus.publish('nursecall', { action: 'escalated', call: nc });
      alertNurseCall(nc, next);
    }
  }
}

function remindCodes(now) {
  const every = getNum('code_reminder') * 1000;
  for (const c of activeCodes()) {
    if (c.acks.length) continue;
    const last = lastCodeReminder.get(c.id) || c.triggered_at;
    if (now - last >= every) {
      lastCodeReminder.set(c.id, now);
      bus.publish('code', { action: 'reminder', code: c });
    }
  }
}

function queueTimers(now) {
  const abandon = getNum('queue_abandon') * 1000;
  let changed = false;
  for (const w of all("SELECT c.*, q.sla, q.name FROM qcalls c JOIN queues q ON q.id=c.queue_id WHERE c.status='waiting'")) {
    const age = now - w.entered;
    if (!w.sla_breached && age > w.sla * 1000) {
      run('UPDATE qcalls SET sla_breached=1 WHERE id=?', w.id);
      const sup = all("SELECT id FROM users WHERE role IN ('operator','admin') AND active=1").map((u) => u.id);
      bus.publish('alert', { kind: 'sla', id: w.id, priority: 2, title: `⏱ SLA breached — ${w.name}`, body: `${w.caller} has waited over ${w.sla}s` }, sup);
      changed = true;
    }
    if (!w.fs_uuid && (age > abandon || (w.source === 'demo' && age > 90e3 && Math.random() < 0.02))) {
      run("UPDATE qcalls SET status='abandoned', ended=? WHERE id=?", now, w.id);
      createCallback(w, 'abandoned');
      run(`INSERT INTO calls(uuid,kind,from_label,to_label,dialed,queue_id,started,ended,status,wait) VALUES(lower(hex(randomblob(16))),'inbound',?,?,?,?,?,?,'abandoned',?)`,
        w.number, w.name, '', w.queue_id, w.entered, now, Math.round(age / 1000));
      changed = true;
    }
  }
  if (changed) pushQueues();
}

// Demo traffic generator — realistic random inbound calls and bedside requests
function demoTraffic() {
  if (getSetting('demo_mode') !== '1') return;
  const waiting = one("SELECT COUNT(*) AS n FROM qcalls WHERE status='waiting'").n;
  if (waiting < 6 && Math.random() < 0.07) {
    const digits = ['0', '0', '1', '2', '2', '3', '4', '4', '5'][Math.floor(Math.random() * 9)];
    try { createInboundCall({ number: randomPhone(), caller: randomName(), digits, source: 'demo' }); } catch {}
  }
  const open = one("SELECT COUNT(*) AS n FROM nurse_calls WHERE status='open'").n;
  if (open < 5 && Math.random() < 0.035) {
    const rooms = all('SELECT id, beds FROM rooms');
    const room = rooms[Math.floor(Math.random() * rooms.length)];
    const beds = room.beds.split(',');
    const kinds = ['assist', 'assist', 'bathroom', 'pain', 'iv', 'assist', 'fall'];
    try { createNurseCall(room.id, beds[Math.floor(Math.random() * beds.length)], kinds[Math.floor(Math.random() * kinds.length)], 'demo'); } catch {}
  }
}

export function startEngine() {
  bus.on('online', () => tel.broadcastPresence());
  bus.on('offline', (uid, cid, fully) => { tel.onDeviceOffline(uid, cid, fully); tel.broadcastPresence(); });
  setInterval(() => {
    const now = Date.now();
    try {
      tel.tick();
      escalateNurseCalls(now);
      remindCodes(now);
      queueTimers(now);
      demoTraffic();
    } catch (e) { console.error('[engine]', e); }
  }, 2000);
  setInterval(() => bus.heartbeat(), 20000);
  setInterval(() => run('DELETE FROM sessions WHERE expires<?', Date.now()), 600000);
}

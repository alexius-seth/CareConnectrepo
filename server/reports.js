// CareConnect — analytics & reporting
import { all, one } from './db.js';
import { bus } from './bus.js';
import { activeCalls } from './telephony.js';
import { CODE_TYPES } from './constants.js';

const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function stats() {
  const now = Date.now();
  const today = startOfDay();
  const week = today - 6 * 864e5;
  const month = now - 30 * 864e5;

  const callsToday = one(`SELECT COUNT(*) AS n, SUM(status='answered') AS ans, SUM(status IN ('missed','abandoned','busy','declined')) AS lost FROM calls WHERE started>=?`, today);
  const q = one(`SELECT COUNT(*) AS offered, SUM(answered IS NOT NULL) AS answered, SUM(status='abandoned') AS abandoned,
                 SUM(answered IS NOT NULL AND sla_breached=0) AS in_sla, AVG(CASE WHEN answered IS NOT NULL THEN (answered-entered)/1000.0 END) AS asa
                 FROM qcalls WHERE entered>=?`, today);
  const nc = one(`SELECT COUNT(*) AS n, AVG((ack_at-created)/1000.0) AS resp, SUM(level>0) AS escalated FROM nurse_calls WHERE created>=? AND ack_at IS NOT NULL`, today);
  const codeResp = one(`SELECT AVG((first_ack-triggered_at)/1000.0) AS resp, COUNT(*) AS n FROM codes WHERE triggered_at>=? AND first_ack IS NOT NULL`, month);

  const kpi = {
    calls_today: callsToday.n || 0,
    answer_rate: callsToday.n ? Math.round((100 * (callsToday.ans || 0)) / callsToday.n) : 100,
    queue_offered: q.offered || 0,
    queue_asa: Math.round(q.asa || 0),
    queue_sla: q.answered ? Math.round((100 * (q.in_sla || 0)) / q.answered) : 100,
    queue_abandon_rate: q.offered ? Math.round((100 * (q.abandoned || 0)) / q.offered) : 0,
    waiting_now: one("SELECT COUNT(*) AS n FROM qcalls WHERE status='waiting'").n,
    active_calls: activeCalls().filter((c) => c.state === 'active').length + one("SELECT COUNT(*) AS n FROM qcalls WHERE status='active'").n,
    nurse_open: one("SELECT COUNT(*) AS n FROM nurse_calls WHERE status IN ('open','acknowledged')").n,
    nurse_resp: Math.round(nc.resp || 0),
    nurse_today: nc.n || 0,
    nurse_escalated: nc.escalated || 0,
    codes_active: one("SELECT COUNT(*) AS n FROM codes WHERE status='active'").n,
    code_resp_30d: Math.round(codeResp.resp || 0),
    codes_30d: codeResp.n || 0,
    staff_online: bus.onlineUsers().size,
    staff_total: one('SELECT COUNT(*) AS n FROM users WHERE active=1').n,
  };

  // last 24h, hourly: internal vs inbound
  const hourly = [];
  const h0 = Math.floor(now / 36e5) * 36e5 - 23 * 36e5;
  const rows = all('SELECT kind, started FROM calls WHERE started>=?', h0);
  for (let i = 0; i < 24; i++) hourly.push({ t: h0 + i * 36e5, internal: 0, inbound: 0 });
  for (const r of rows) {
    const i = Math.floor((r.started - h0) / 36e5);
    if (hourly[i]) hourly[i][r.kind === 'inbound' ? 'inbound' : 'internal']++;
  }

  // last 7 days: answered vs lost
  const daily = [];
  for (let i = 0; i < 7; i++) {
    const s = week + i * 864e5;
    const r = one(`SELECT SUM(status='answered') AS answered, SUM(status IN ('missed','busy','declined')) AS missed, SUM(status='abandoned') AS abandoned
                   FROM calls WHERE started>=? AND started<?`, s, s + 864e5);
    daily.push({ t: s, answered: r.answered || 0, missed: r.missed || 0, abandoned: r.abandoned || 0 });
  }

  const queues = all(`SELECT q.id, q.name, q.ext, q.sla, q.color, COUNT(c.id) AS offered,
                        SUM(c.answered IS NOT NULL) AS answered, SUM(c.status='abandoned') AS abandoned,
                        SUM(c.answered IS NOT NULL AND c.sla_breached=0) AS in_sla,
                        AVG(CASE WHEN c.answered IS NOT NULL THEN (c.answered-c.entered)/1000.0 END) AS asa,
                        AVG(CASE WHEN c.ended IS NOT NULL AND c.answered IS NOT NULL THEN (c.ended-c.answered)/1000.0 END) AS aht
                      FROM queues q LEFT JOIN qcalls c ON c.queue_id=q.id AND c.entered>=?
                      GROUP BY q.id ORDER BY q.ext`, week)
    .map((r) => ({ ...r, asa: Math.round(r.asa || 0), aht: Math.round(r.aht || 0), sla_pct: r.answered ? Math.round((100 * r.in_sla) / r.answered) : 100 }));

  const wards = all(`SELECT d.code, d.name, COUNT(n.id) AS calls, AVG((n.ack_at-n.created)/1000.0) AS resp,
                       SUM(n.level>0) AS escalated, SUM(n.priority>=3) AS critical
                     FROM departments d JOIN rooms r ON r.dept_id=d.id LEFT JOIN nurse_calls n ON n.room_id=r.id AND n.created>=?
                     GROUP BY d.id ORDER BY d.name`, week)
    .map((r) => ({ ...r, resp: Math.round(r.resp || 0) }));

  const codes = all(`SELECT type, COUNT(*) AS n, AVG((first_ack-triggered_at)/1000.0) AS resp FROM codes WHERE triggered_at>=? GROUP BY type ORDER BY n DESC`, month)
    .map((r) => ({ ...r, label: CODE_TYPES[r.type]?.label || r.type, color: CODE_TYPES[r.type]?.color, resp: Math.round(r.resp || 0) }));

  const agents = all(`SELECT u.id, u.name, u.ext, COUNT(c.id) AS handled, AVG((c.ended-c.answered)/1000.0) AS aht
                      FROM qcalls c JOIN users u ON u.id=c.agent_id WHERE c.entered>=? AND c.answered IS NOT NULL
                      GROUP BY u.id ORDER BY handled DESC LIMIT 10`, week).map((r) => ({ ...r, aht: Math.round(r.aht || 0) }));

  const dispositions = all(`SELECT COALESCE(disposition,'—') AS disposition, COUNT(*) AS n FROM qcalls WHERE entered>=? AND answered IS NOT NULL GROUP BY 1 ORDER BY n DESC`, week);

  return { kpi, hourly, daily, queues, wards, codes, agents, dispositions, generated: now };
}

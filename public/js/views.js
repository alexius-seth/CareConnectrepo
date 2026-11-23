// CareConnect — application views
import {
  html, raw, esc, $, $$, api, post, put, del, S, can, userById, deptById, deptByCode, presenceOf, initials,
  dur, since, timeStr, dateTime, ago, toast, toastErr, modal, confirmBox, formData, icon, changed,
} from './core.js';
import { dial } from './phone.js';

export const ACTIONS = {};
export const FORMS = {};
const ui = { stats: null, statsAt: 0 }; // cached analytics

// ======================= shared bits =======================
const C = () => S.constants;
const codeDef = (t) => C().CODE_TYPES[t] || { label: t, color: '#475569', desc: '' };
const ncDef = (k) => C().NURSE_CALL_KINDS[k] || { label: k, icon: '🔔', priority: 1 };
const pageHead = (title, sub, right = '') => html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p>${sub}</p>` : ''}</div><div class="row wrap">${right}</div></div>`;
const kpi = (label, value, sub = '', cls = '') => html`<div class="kpi ${cls}"><div class="l">${label}</div><div class="v">${value}</div>${sub ? html`<div class="s">${sub}</div>` : ''}</div>`;
const callBtn = (num, label = 'Call', cls = 'sm') => html`<button class="btn ${cls}" data-act="dial" data-num="${num}" title="Call ${num}">${icon('phone')} ${label}</button>`;
const userChip = (u, extra = '') => {
  if (!u) return html`<span class="muted">—</span>`;
  const p = presenceOf(u.id);
  return html`<span class="row" style="gap:8px"><span class="avatar">${initials(u.name)}<span class="dot ${p.cls}" title="${p.label}"></span></span>
    <span class="grow"><div style="font-weight:600">${u.name}</div><div class="muted small">${u.title || ''} · ${u.ext}${extra}</div></span></span>`;
};
const wards = () => S.departments.filter((d) => S.rooms.some((r) => r.dept_id === d.id));

ACTIONS.dial = (el) => dial(el.dataset.num);
ACTIONS.dm = (el) => { localStorage.setItem('cc.channel', `dm-user:${el.dataset.uid}`); location.hash = '#/messages'; };
ACTIONS.tab = (el) => { ui[el.dataset.group] = el.dataset.tab; changed('ui'); };
const tabs = (group, items, def) => {
  const cur = ui[group] || def;
  return html`<div class="tabs" role="tablist">${items.map(([k, l]) => html`<button role="tab" class="${cur === k ? 'active' : ''}" data-act="tab" data-group="${group}" data-tab="${k}">${l}</button>`)}</div>`;
};
const curTab = (group, def) => ui[group] || def;

// ---------- SVG charts ----------
function stackedBars(data, series, labelFn, height = 180) {
  const W = 640, H = height, pl = 28, pb = 22, pt = 8;
  const max = Math.max(1, ...data.map((d) => series.reduce((a, s) => a + (d[s.key] || 0), 0)));
  const nice = Math.ceil(max / 5) * 5 || 5;
  const bw = (W - pl) / data.length;
  let out = '';
  for (let i = 0; i <= 4; i++) {
    const y = pt + ((H - pt - pb) * i) / 4;
    out += `<line class="grid-l" x1="${pl}" x2="${W}" y1="${y}" y2="${y}"/><text x="${pl - 4}" y="${y + 3}" text-anchor="end">${Math.round(nice - (nice * i) / 4)}</text>`;
  }
  data.forEach((d, i) => {
    let y = H - pb;
    for (const s of series) {
      const h = ((d[s.key] || 0) / nice) * (H - pt - pb);
      if (h > 0) out += `<rect x="${pl + i * bw + bw * 0.15}" y="${y - h}" width="${bw * 0.7}" height="${h}" rx="2" fill="${s.color}"><title>${esc(labelFn(d, i))} · ${esc(s.label)}: ${d[s.key]}</title></rect>`;
      y -= h;
    }
    const step = data.length > 12 ? 3 : 1;
    if (i % step === 0) out += `<text x="${pl + i * bw + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(labelFn(d, i))}</text>`;
  });
  return raw(`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img">${out}</svg>
    <div class="legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>`);
}
const hBar = (label, value, max, color = 'var(--brand)', suffix = '') => html`<div class="bar-row"><span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${label}</span>
  <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, (100 * value) / Math.max(1, max))}%;background:${color}"></div></div><span class="num r" style="text-align:right">${value}${suffix}</span></div>`;

async function loadStats(force = false) {
  if (!force && ui.stats && Date.now() - ui.statsAt < 10000) return ui.stats;
  ui.stats = await api('/api/stats'); ui.statsAt = Date.now();
  return ui.stats;
}

// ======================= DASHBOARD =======================
const dashboard = {
  title: 'Command Center',
  topics: ['codes', 'nursecalls', 'queues', 'presence', 'oncall', 'stats', 'calls'],
  async load() { await loadStats(); },
  render() {
    const st = ui.stats;
    const k = st?.kpi || {};
    const waiting = S.queues.reduce((a, q) => a + q.waiting.length, 0);
    const longest = Math.max(0, ...S.queues.flatMap((q) => q.waiting.map((w) => (Date.now() - w.entered) / 1000)));
    return html`
      ${pageHead(`Command Center`, `${S.hospital} · live operations overview`, html`<a class="btn" href="#/wallboard">📺 Wallboard</a><a class="btn" href="#/reports">${icon('chart')} Full analytics</a>`)}
      <div class="kpis">
        ${kpi('Active emergency codes', S.codes.length, S.codes.length ? 'Respond now' : 'All clear', S.codes.length ? 'alert' : '')}
        ${kpi('Open nurse calls', S.nurseCalls.length, `${S.nurseCalls.filter((n) => n.level > 0 && n.status === 'open').length} escalated`, S.nurseCalls.some((n) => n.priority >= 3 && n.status === 'open') ? 'alert' : '')}
        ${kpi('Callers waiting', waiting, waiting ? `Longest ${dur(longest)}` : 'No queue', waiting > 3 ? 'warn' : '')}
        ${kpi('Calls today', k.calls_today ?? '—', `${k.answer_rate ?? '—'}% answered`)}
        ${kpi('Queue service level', `${k.queue_sla ?? '—'}%`, `ASA ${k.queue_asa ?? '—'}s · ${k.queue_abandon_rate ?? 0}% abandoned`)}
        ${kpi('Nurse response (avg)', `${k.nurse_resp ?? '—'}s`, `${k.nurse_today ?? 0} calls today`)}
        ${kpi('Staff online', `${Object.values(S.presence).filter((p) => p.online).length}/${S.users.length}`, `${S.activeCalls.filter((c) => c.state === 'active').length} live internal calls`)}
      </div>
      <div class="grid g-main">
        <div class="stack gap-16">
          <div class="card"><div class="card-h"><h2>Emergency codes</h2><a class="btn sm" href="#/codes">${icon('siren')} Call a code</a></div>
            <div class="card-b tight">${S.codes.length ? S.codes.map(codeRow) : html`<div class="empty">✅ No active codes</div>`}</div></div>
          <div class="card"><div class="card-h"><h2>Nurse calls</h2><a class="btn sm" href="#/nursecall">Open board</a></div>
            <div class="card-b tight">${S.nurseCalls.length ? S.nurseCalls.slice(0, 6).map(ncRow) : html`<div class="empty">No open bedside requests</div>`}</div></div>
          <div class="card"><div class="card-h"><h2>Call traffic · last 24 hours</h2></div><div class="card-b">
            ${st ? stackedBars(st.hourly, [{ key: 'internal', label: 'Internal', color: '#0e7490' }, { key: 'inbound', label: 'Inbound (PSTN/IVR)', color: '#7c3aed' }], (d) => new Date(d.t).getHours().toString().padStart(2, '0')) : 'Loading…'}</div></div>
        </div>
        <div class="stack gap-16">
          <div class="card"><div class="card-h"><h2>Call queues</h2><a class="btn sm" href="#/queues">Contact center</a></div>
            <div class="table-wrap"><table class="t"><thead><tr><th>Queue</th><th class="r">Waiting</th><th class="r">Agents</th><th class="r">SLA</th></tr></thead><tbody>
            ${S.queues.map((q) => html`<tr><td><span class="dot" style="background:${q.color}"></span> ${q.name}<div class="muted small">${q.ext}</div></td>
              <td class="r">${q.waiting.length ? html`<span class="badge ${q.waiting.length > 2 ? 'bad' : 'warn'}">${q.waiting.length}</span>` : '0'}</td>
              <td class="r">${q.members.filter((m) => m.online && m.logged_in).length}/${q.members.length}</td>
              <td class="r">${q.today.sla_pct}%</td></tr>`)}</tbody></table></div></div>
          <div class="card"><div class="card-h"><h2>On call now</h2><a class="btn sm" href="#/oncall">Roster</a></div>
            <div class="card-b stack" style="gap:10px">${S.oncallNow.length ? S.oncallNow.map((o) => html`<div class="row between">
              <div><div style="font-weight:600">${o.dept_name}</div><div class="muted small">${o.name} · until ${timeStr(o.ends)}</div></div>${callBtn(`8${o.dept_ext}`, `8${o.dept_ext}`)}</div>`) : html`<div class="muted">No on-call shifts right now.</div>`}</div></div>
        </div>
      </div>`;
  },
};
setInterval(() => { if (location.hash.startsWith('#/dashboard') || location.hash === '' || location.hash === '#/') loadStats(true).then(() => changed('stats')).catch(() => {}); }, 30000);

function codeRow(c) {
  const d = codeDef(c.type);
  const mine = c.acks.some((a) => a.user_id === S.me.id);
  return html`<div class="nc code-card" style="border-left-color:${d.color}">
    <div class="ic">🚨</div>
    <div class="grow"><div class="row wrap"><b style="color:${d.color}">${d.label}</b><span class="badge">${c.location}${c.dept_name ? ` · ${c.dept_name}` : ''}</span></div>
      <div class="muted small">${d.desc} · called by ${c.triggered_by_name || 'system'} · ${c.acks.length} responding${c.acks.length ? `: ${c.acks.map((a) => a.name).join(', ')}` : ''}</div></div>
    <span class="timer" data-since="${c.triggered_at}" data-late="60">${since(c.triggered_at)}</span>
    ${mine ? html`<span class="badge ok">Responding</span>` : html`<button class="btn sm danger" data-act="codeAck" data-id="${c.id}">Respond</button>`}
    ${can('code.resolve') ? html`<button class="btn sm" data-act="codeResolve" data-id="${c.id}">All clear</button>` : ''}
  </div>`;
}
function ncRow(n) {
  const d = ncDef(n.kind);
  const p = n.status === 'acknowledged' ? 'ack' : `p${n.priority}`;
  return html`<div class="nc ${n.status === 'open' ? `p${n.priority}` : ''}">
    <div class="ic">${d.icon}</div>
    <div class="grow"><div class="row wrap"><b>Room ${n.room}-${n.bed}</b><span class="badge">${n.ward}</span>
      ${n.level > 0 && n.status === 'open' ? html`<span class="badge bad">Escalated L${n.level}</span>` : ''}
      ${n.status === 'acknowledged' ? html`<span class="badge ok">${n.ack_name} en route</span>` : ''}</div>
      <div class="muted small">${d.label} · assigned ${n.nurse_name || 'unassigned'}${n.source === 'demo' ? ' · demo' : ''}</div></div>
    <span class="timer ${p}" data-since="${n.created}" data-late="${S.settings.nc_escalate_l1}">${since(n.created)}</span>
    ${can('nurse.handle') ? html`${n.status === 'open' ? html`<button class="btn sm primary" data-act="ncAck" data-id="${n.id}">Accept</button>` : ''}
      <button class="btn sm" data-act="ncResolve" data-id="${n.id}">Done</button>` : ''}
  </div>`;
}
ACTIONS.codeAck = async (el) => { try { await post(`/api/codes/${el.dataset.id}/ack`); } catch (e) { toastErr(e); } };
ACTIONS.codeResolve = (el) => {
  const c = S.codes.find((x) => x.id === Number(el.dataset.id));
  modal({
    title: `All clear — ${codeDef(c?.type).label}`,
    body: html`<form class="stack"><label class="f">Outcome / notes<input type="text" name="outcome" placeholder="e.g. ROSC achieved, transferred to ICU" maxlength="200"></label></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Announce all clear', cls: 'ok', onClick: async (w) => { await post(`/api/codes/${el.dataset.id}/resolve`, formData(w)); toast('All clear announced'); } }],
  });
};
ACTIONS.ncAck = async (el) => { try { await post(`/api/nursecalls/${el.dataset.id}/ack`); } catch (e) { toastErr(e); } };
ACTIONS.ncResolve = async (el) => { try { await post(`/api/nursecalls/${el.dataset.id}/resolve`); } catch (e) { toastErr(e); } };

// ======================= OPERATOR PANEL =======================
const operator = {
  title: 'Operator Panel',
  topics: ['presence', 'queues', 'calls', 'oncall', 'directory'],
  render() {
    const q = (ui.opq || '').toLowerCase();
    const filt = ui.opdept || '';
    const groups = S.departments.filter((d) => !filt || String(d.id) === filt).map((d) => ({
      d, users: S.users.filter((u) => u.dept_id === d.id && (!q || u.name.toLowerCase().includes(q) || u.ext.includes(q) || (u.title || '').toLowerCase().includes(q))),
    })).filter((g) => g.users.length || (!q && !filt));
    const online = Object.values(S.presence).filter((p) => p.online).length;
    const live = S.activeCalls;
    return html`
      ${pageHead('Operator Panel', `Real-time presence for every extension · ${online} online · click any tile to call`,
        html`<input type="search" id="op-search" placeholder="Search name, ext, role…" value="${ui.opq || ''}" style="width:220px">
          <select id="op-dept" style="width:200px"><option value="">All departments</option>${S.departments.map((d) => html`<option value="${d.id}" ${filt === String(d.id) ? 'selected' : ''}>${d.name}</option>`)}</select>`)}
      <div class="grid g-main">
        <div class="card"><div class="card-b">
          <div class="legend" style="margin-bottom:12px">${[['available', 'Available'], ['oncall', 'On a call'], ['busy', 'Busy'], ['dnd', 'DND'], ['away', 'Away'], ['break', 'Break'], ['offline', 'Offline']].map(([c, l]) => html`<span><span class="dot ${c}"></span> ${l}</span>`)}</div>
          ${groups.map((g) => html`<div class="dept-block"><div class="dept-title">${g.d.name} <span class="muted small">${g.d.floor}</span>
              <span class="grow"></span><button class="btn sm" data-act="dial" data-num="${g.d.ext}" title="Ring every available member">${icon('phone')} Ring group ${g.d.ext}</button></div>
            <div class="ext-grid">${g.users.map((u) => { const p = presenceOf(u.id); return html`<button class="ext ${p.cls === 'offline' ? 'offline' : ''}" data-act="dial" data-num="${u.ext}" title="${p.label}">
              <span class="avatar">${initials(u.name)}<span class="dot ${p.cls}"></span></span><span class="grow"><div class="n">${u.name}</div><div class="s">${u.ext} · ${p.label}</div></span></button>`; })}</div></div>`)}
        </div></div>
        <div class="stack gap-16">
          <div class="card"><div class="card-h"><h2>Live internal calls</h2><span class="badge">${live.length}</span></div>
            <div class="card-b tight">${live.length ? live.map((c) => html`<div class="wait-item"><span class="dot ${c.state === 'active' ? 'oncall' : 'away'}"></span>
              <div class="grow"><div style="font-weight:600">${c.caller?.name || '?'} → ${c.callee?.name || c.label}</div><div class="muted small">${c.state === 'active' ? 'Connected' : `Ringing ${c.ringing}`} · ${c.kind}</div></div>
              <span class="timer" data-since="${c.answered || c.started}">${since(c.answered || c.started)}</span></div>`) : html`<div class="empty">No internal calls in progress</div>`}</div></div>
          <div class="card"><div class="card-h"><h2>Waiting callers</h2><a class="btn sm" href="#/queues">Contact center</a></div>
            <div class="card-b tight">${waitingList(true)}</div></div>
          <div class="card"><div class="card-h"><h2>On-call quick dial</h2></div><div class="card-b stack" style="gap:8px">
            ${S.oncallNow.map((o) => html`<div class="row between"><span><b>${o.dept_name}</b><div class="muted small">${o.name}</div></span>${callBtn(`8${o.dept_ext}`, `8${o.dept_ext}`)}</div>`)}</div></div>
        </div>
      </div>`;
  },
  mount(el) {
    el.addEventListener('input', (e) => { if (e.target.id === 'op-search') { ui.opq = e.target.value; changed('ui'); } });
    el.addEventListener('change', (e) => { if (e.target.id === 'op-dept') { ui.opdept = e.target.value; changed('ui'); } });
  },
};

function waitingList(compact = false) {
  const items = S.queues.flatMap((q) => q.waiting.map((w) => ({ ...w, q })));
  items.sort((a, b) => b.q.priority - a.q.priority || a.entered - b.entered);
  if (!items.length) return html`<div class="empty">No callers waiting</div>`;
  return items.slice(0, compact ? 6 : 50).map((w) => html`<div class="wait-item">
    <span class="dot" style="background:${w.q.color}"></span>
    <div class="grow"><div style="font-weight:600">${w.caller}</div><div class="muted small">${w.number} · ${w.q.name}${w.ivr_path ? ` · IVR ${w.ivr_path}` : ''}</div></div>
    <span class="timer" data-since="${w.entered}" data-late="${w.q.sla}">${since(w.entered)}</span>
    ${canAnswer(w.q) ? html`<button class="btn sm ok" data-act="qAnswer" data-id="${w.id}">Answer</button>` : ''}</div>`);
}
const canAnswer = (q) => can('queue.answer') || q.members.some((m) => m.user_id === S.me.id);

// ======================= EMERGENCY CODES =======================
const codes = {
  title: 'Emergency Codes',
  topics: ['codes'],
  async load() { ui.codeHistory = await api('/api/codes'); },
  render() {
    const types = Object.entries(C().CODE_TYPES);
    const hist = (ui.codeHistory || []).filter((c) => c.status !== 'active');
    return html`
      ${pageHead('Emergency Codes', 'One tap broadcasts a full-screen alarm, an overhead voice page and a STAT message. Responders acknowledge, so you see exactly who is coming.')}
      <div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Call a code</h2><span class="muted small">Every staff member can call a code</span></div>
        <div class="card-b"><div class="code-grid">${types.map(([k, d]) => html`<button class="code-btn" style="background:${d.color}" data-act="codeNew" data-type="${k}"><b>${d.label}</b><span>${d.desc}</span></button>`)}</div></div></div>
      <div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Active codes</h2><span class="badge ${S.codes.length ? 'bad' : 'ok'}">${S.codes.length} active</span></div>
        <div class="card-b tight">${S.codes.length ? S.codes.map(codeRow) : html`<div class="empty">✅ No active codes</div>`}</div></div>
      <div class="card"><div class="card-h"><h2>Recent history</h2></div><div class="table-wrap"><table class="t">
        <thead><tr><th>Code</th><th>Location</th><th>Called</th><th>By</th><th class="r">First response</th><th class="r">Duration</th><th>Outcome</th></tr></thead>
        <tbody>${hist.length ? hist.slice(0, 40).map((c) => html`<tr><td><span class="dot" style="background:${codeDef(c.type).color}"></span> ${codeDef(c.type).label}</td>
          <td>${c.location}<div class="muted small">${c.dept_name || ''}</div></td><td>${dateTime(c.triggered_at)}</td><td>${c.triggered_by_name || '—'}</td>
          <td class="r num">${c.first_ack ? `${Math.round((c.first_ack - c.triggered_at) / 1000)}s` : '—'}</td>
          <td class="r num">${c.resolved_at ? dur((c.resolved_at - c.triggered_at) / 1000) : '—'}</td><td>${c.outcome || ''}</td></tr>`) : html`<tr><td colspan="7" class="empty">No history yet</td></tr>`}</tbody></table></div></div>`;
  },
};
ACTIONS.codeNew = (el) => {
  const t = el.dataset.type; const d = codeDef(t);
  modal({
    title: `Call ${d.label}`,
    body: html`<form class="stack">
      <div class="badge" style="background:${d.color};color:#fff;border:0;padding:6px 10px">${d.desc}</div>
      <label class="f">Department / area<select name="dept_id">${S.departments.map((x) => html`<option value="${x.id}" ${x.id === S.me.dept_id ? 'selected' : ''}>${x.name} (${x.floor})</option>`)}</select></label>
      <label class="f">Exact location *<input type="text" name="location" required maxlength="120" placeholder="e.g. Room 305 bed B, ER Trauma Bay 2, Main lobby"></label>
      <label class="f">Notes for responders<input type="text" name="notes" maxlength="300" placeholder="e.g. 68M unresponsive, CPR in progress"></label>
      <p class="small muted">This alerts ${d.all ? 'every device in the hospital' : `the response team (${d.responders.join(', ')}) with a full-screen alarm and everyone else with a banner`}, plays an overhead page, and is logged in the audit trail.</p></form>`,
    actions: [{ label: 'Cancel' }, { label: `Broadcast ${d.label}`, cls: 'danger', onClick: async (w) => {
      const f = formData(w);
      if (!f.location.trim()) { toast('Location is required', 'Responders need to know where to go.', 2); return false; }
      await post('/api/codes', { ...f, type: t });
    } }],
  });
};

// ======================= NURSE CALL =======================
const nursecall = {
  title: 'Nurse Call',
  topics: ['nursecalls', 'rooms', 'presence'],
  async load() { if (can('settings.admin')) ui.bedsideKey = (await api('/api/settings')).bedside_key; },
  render() {
    const ws = wards();
    const me = S.me;
    const def = ws.some((w) => w.id === me.dept_id) ? String(me.dept_id) : 'all';
    const cur = curTab('ward', def);
    const calls = S.nurseCalls.filter((n) => cur === 'all' || String(n.dept_id) === cur);
    const rooms = S.rooms.filter((r) => cur === 'all' || String(r.dept_id) === cur);
    const byBed = {}; for (const n of S.nurseCalls) byBed[`${n.room_id}-${n.bed}`] = n;
    const canAssign = can('rooms.assign') || me.role === 'charge_nurse';
    const nurses = S.users.filter((u) => ['nurse', 'charge_nurse'].includes(u.role));
    return html`
      ${pageHead('Nurse Call', `Bedside requests route to the assigned nurse, escalate to the charge nurse after ${S.settings.nc_escalate_l1}s and to an overhead page after ${S.settings.nc_escalate_l2}s.`,
        html`<button class="btn" data-act="ncRaise">${icon('bell')} Raise a request</button>
          ${ui.bedsideKey ? html`<button class="btn" data-act="bedsideLinks">Bedside terminals</button>` : ''}`)}
      ${tabs('ward', [['all', 'All wards'], ...ws.map((w) => [String(w.id), w.name])], def)}
      <div class="grid g-main">
        <div class="card"><div class="card-h"><h2>Open requests</h2><span class="badge ${calls.some((c) => c.priority >= 3) ? 'bad' : ''}">${calls.length}</span></div>
          <div class="card-b tight">${calls.length ? calls.map(ncRow) : html`<div class="empty">No open requests on this ward 🎉</div>`}</div></div>
        <div class="card"><div class="card-h"><h2>Ward map</h2><div class="legend"><span><i style="background:var(--info)"></i>Normal</span><span><i style="background:var(--warn)"></i>High</span><span><i style="background:var(--bad)"></i>Critical</span><span><i style="background:var(--ok)"></i>Nurse en route</span></div></div>
          <div class="card-b"><div class="ward-map">${rooms.map((r) => { const n = S.users.find((u) => u.id === r.nurse_id); return html`<div class="room">
            <div class="rn">${r.room}${n ? html`<span class="dot ${presenceOf(n.id).cls}" title="${n.name}: ${presenceOf(n.id).label}"></span>` : ''}</div>
            <div class="nurse">${n ? n.name.replace(/, RN$/, '') : 'Unassigned'}</div>
            <div class="beds">${r.beds.split(',').map((b) => { const c = byBed[`${r.id}-${b}`]; return html`<span class="bed ${c ? (c.status === 'acknowledged' ? 'ack' : `p${c.priority}`) : ''}" title="${c ? ncDef(c.kind).label : 'No request'}">${b}</span>`; })}</div></div>`; })}</div></div></div>
      </div>
      ${canAssign ? html`<div class="card" style="margin-top:16px"><div class="card-h"><h2>Room assignments</h2><span class="muted small">Charge nurses: assign who receives each room's calls</span></div>
        <div class="table-wrap"><table class="t"><thead><tr><th>Room</th><th>Ward</th><th>Assigned nurse</th></tr></thead><tbody>
        ${rooms.map((r) => html`<tr><td><b>${r.room}</b> <span class="muted small">beds ${r.beds}</span></td><td>${deptById(r.dept_id)?.name}</td>
          <td><select data-room="${r.id}" style="max-width:280px"><option value="">— Unassigned —</option>${nurses.filter((u) => u.dept_id === r.dept_id || u.id === r.nurse_id).map((u) => html`<option value="${u.id}" ${u.id === r.nurse_id ? 'selected' : ''}>${u.name}</option>`)}</select></td></tr>`)}
        </tbody></table></div></div>` : ''}`;
  },
  mount(el) {
    el.addEventListener('change', async (e) => {
      const s = e.target.closest('select[data-room]');
      if (!s) return;
      try { await put(`/api/rooms/${s.dataset.room}`, { nurse_id: s.value || null }); toast('Assignment saved'); } catch (err) { toastErr(err); }
    });
  },
};
ACTIONS.ncRaise = () => {
  const kinds = Object.entries(C().NURSE_CALL_KINDS);
  modal({
    title: 'Raise a nurse call',
    body: html`<form class="form-grid">
      <label class="f">Room<select name="room_id">${S.rooms.map((r) => html`<option value="${r.id}">${r.room} · ${deptById(r.dept_id)?.code}</option>`)}</select></label>
      <label class="f">Bed<input type="text" name="bed" value="A" maxlength="2"></label>
      <label class="f" style="grid-column:1/-1">Request<select name="kind">${kinds.map(([k, d]) => html`<option value="${k}">${d.icon} ${d.label}</option>`)}</select></label></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Send request', cls: 'primary', onClick: async (w) => { await post('/api/nursecalls', formData(w)); toast('Request sent'); } }],
  });
};
ACTIONS.bedsideLinks = () => {
  const link = (r, b) => `${location.origin}/bedside.html?room=${encodeURIComponent(r.room)}&bed=${b}&key=${encodeURIComponent(ui.bedsideKey)}`;
  modal({
    title: 'Bedside terminals', wide: true,
    body: html`<p class="muted small">Open these on the tablet / pillow-speaker terminal at each bed. Each link carries the device key (rotate it in Admin → Settings if a link leaks).</p>
      <div class="table-wrap" style="max-height:420px"><table class="t"><tbody>${S.rooms.map((r) => r.beds.split(',').map((b) => html`<tr><td><b>${r.room}-${b}</b></td><td>${deptById(r.dept_id)?.name}</td>
      <td class="r"><a class="btn sm" href="${link(r, b)}" target="_blank" rel="noopener">Open terminal</a></td></tr>`))}</tbody></table></div>`,
  });
};

// ======================= CONTACT CENTRE =======================
const queues = {
  title: 'Contact Center',
  topics: ['queues', 'myqcalls'],
  async load() {
    S.myQcalls = await api('/api/qcalls/mine');
    if (can('queue.sim') || can('ivr.edit')) ui.ivr = (await api('/api/ivr'))[0];
    ui.cbCount = (await api('/api/callbacks').catch(() => [])).length;
  },
  render() {
    const mine = S.myQcalls || [];
    const ivr = ui.ivr;
    return html`
      ${pageHead('Contact Center', 'Inbound IVR, skills-based queues and agent desktop — with SLA timers, dispositions and warm handoff to any extension.', html`<a class="btn" href="#/callbacks">📋 Callbacks${ui.cbCount ? html` <span class="badge solid">${ui.cbCount}</span>` : ''}</a>`)}
      ${mine.map((c) => liveQCall(c))}
      <div class="grid g3" style="margin-bottom:16px">${S.queues.map((q) => {
        const member = q.members.find((m) => m.user_id === S.me.id);
        return html`<div class="card queue-card" style="border-top-color:${q.color}"><div class="card-h"><div><h3>${q.name}</h3><div class="muted small">Queue ${q.ext} · SLA ${q.sla}s${q.priority ? ' · priority' : ''}</div></div>
          ${member ? html`<button class="btn sm ${member.logged_in ? 'ok' : ''}" data-act="qLogin" data-id="${q.id}" data-on="${member.logged_in ? 0 : 1}">${member.logged_in ? 'Logged in' : 'Log in'}</button>` : ''}</div>
          <div class="card-b"><div class="qstat">
            <div><b class="${q.waiting.length ? 'timer late' : ''}">${q.waiting.length}</b><span>Waiting</span></div>
            <div><b>${q.today.offered}</b><span>Offered today</span></div>
            <div><b>${q.today.avg_wait}s</b><span>Avg wait</span></div>
            <div><b>${q.today.sla_pct}%</b><span>In SLA</span></div></div>
            <div class="muted small" style="margin-top:10px">Agents: ${q.members.map((m) => html`<span class="row" style="display:inline-flex;gap:4px;margin-right:8px"><span class="dot ${m.online && m.logged_in ? presenceOf(m.user_id).cls : 'offline'}"></span>${m.name.split(',')[0]}</span>`)}</div>
          </div></div>`;
      })}</div>
      <div class="grid g2">
        <div class="card"><div class="card-h"><h2>Waiting callers</h2><span class="muted small">Highest priority first</span></div><div class="card-b tight">${waitingList()}</div></div>
        <div class="stack gap-16">
          ${can('queue.sim') && ivr ? html`<div class="card"><div class="card-h"><h2>Inbound call simulator</h2><span class="badge info">PSTN / SIP trunk</span></div><div class="card-b">
            <p class="muted small" style="margin-top:0">Simulates an outside caller reaching the main line and pressing an IVR option. In production these arrive from the SIP trunk.</p>
            <form data-form="simInbound" class="form-grid">
              <label class="f">Caller number<input type="tel" name="number" value="0917 555 0142" maxlength="30"></label>
              <label class="f">Caller name<input type="text" name="caller" value="Maria Dela Rosa" maxlength="60"></label>
              <label class="f">Dialed number (DID)<input type="text" name="did" placeholder="blank = main line" maxlength="30"></label>
              <label class="f">Keys pressed<input type="text" name="digits" list="ivr-keys" placeholder="e.g. 2  ·  9 627 1  ·  #1411" maxlength="40"></label>
              <datalist id="ivr-keys">${Object.entries(ivr.options).map(([k, o]) => html`<option value="${k}">${o.label}</option>`)}</datalist>
              <button class="btn primary" type="submit">${icon('phone')} Place inbound call</button></form>
            <div class="row" style="margin-top:10px"><label class="row small"><input type="checkbox" data-act="demoToggle" ${S.settings.demo_mode ? 'checked' : ''} ${can('settings.admin') ? '' : 'disabled'}> Demo traffic generator (random calls & bedside requests)</label></div>
          </div></div>` : ''}
          ${can('ivr.edit') && ivr ? html`<div class="card"><div class="card-h"><h2>IVR — ${ivr.name}</h2><button class="btn sm" data-act="ivrEdit">Edit menu</button></div><div class="card-b">
            <p style="margin-top:0" class="small">“${ivr.greeting}”</p>
            <table class="t"><tbody>${Object.entries(ivr.options).map(([k, o]) => html`<tr><td class="mono"><b>${k}</b></td><td>${o.label}</td><td class="muted small">${o.action === 'queue' ? `→ ${S.queues.find((q) => q.id === o.target)?.name}` : 'Plays message'}</td></tr>`)}</tbody></table>
            <div class="muted small" style="margin-top:6px">No input / invalid → option ${ivr.default_option}</div></div></div>` : ''}
        </div>
      </div>`;
  },
};
function liveQCall(c) {
  const ringing = c.status === 'ringing';
  return html`<div class="card live-call" style="margin-bottom:16px"><div class="card-h"><div class="row"><span class="badge ${ringing ? 'warn' : 'ok'}">${ringing ? 'Transferred to you' : 'Live call'}</span><h2>${c.caller}</h2><span class="muted">${c.number}</span></div>
    <span class="timer" data-since="${c.answered || c.entered}">${since(c.answered || c.entered)}</span></div>
    <div class="card-b">${ringing ? html`<p>${c.notes ? `Note from colleague: ${c.notes}` : 'A colleague transferred this caller to you.'}</p><button class="btn ok" data-act="qAnswer" data-id="${c.id}">Accept call</button>` : html`
      <div class="muted small" style="margin-bottom:8px">Queue: ${c.queue_name}${c.dnis ? ` · Line: ${c.dnis}` : ''} · IVR path ${c.ivr_path || '—'} · waited ${dur((c.answered - c.entered) / 1000)}${c.patient ? html` · <span class="badge info">Patient: ${c.patient}</span>` : ''}</div>
      <form data-form="qEnd" data-id="${c.id}" class="form-grid">
        <label class="f" style="grid-column:1/-1">Call notes<textarea name="notes" id="qnotes-${c.id}" maxlength="2000" placeholder="Reason for call, patient name / case no., action taken">${c.notes || ''}</textarea></label>
        <label class="f">Disposition<select name="disposition">${C().DISPOSITIONS.map((d) => html`<option>${d}</option>`)}</select></label>
        <button class="btn danger" type="submit">${icon('hang')} End & save</button>
        <button class="btn" type="button" data-act="qTransfer" data-id="${c.id}">${icon('transfer')} Transfer</button></form>`}
    </div></div>`;
}
ACTIONS.qAnswer = async (el) => {
  try { await post(`/api/qcalls/${el.dataset.id}/answer`); S.myQcalls = await api('/api/qcalls/mine'); location.hash = '#/queues'; changed('myqcalls'); } catch (e) { toastErr(e); }
};
ACTIONS.qLogin = async (el) => { try { await post(`/api/queues/${el.dataset.id}/login`, { logged_in: el.dataset.on === '1' }); } catch (e) { toastErr(e); } };
ACTIONS.qTransfer = (el) => {
  const notes = $(`#qnotes-${el.dataset.id}`)?.value || '';
  modal({
    title: 'Transfer caller',
    body: html`<form class="stack"><label class="f">To a queue<select name="queue_id"><option value="">—</option>${S.queues.map((q) => html`<option value="${q.id}">${q.name} (${q.ext})</option>`)}</select></label>
      <label class="f">…or to an extension<input type="text" name="ext" placeholder="e.g. 1411" maxlength="6"></label>
      <label class="f">Handoff note<input type="text" name="notes" value="${notes}" maxlength="300"></label></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Transfer', cls: 'primary', onClick: async (w) => {
      const f = formData(w);
      await post(`/api/qcalls/${el.dataset.id}/transfer`, f.ext ? { ext: f.ext, notes: f.notes } : { queue_id: f.queue_id, notes: f.notes });
      S.myQcalls = await api('/api/qcalls/mine'); changed('myqcalls'); toast('Caller transferred');
    } }],
  });
};
FORMS.qEnd = async (f, form) => { await post(`/api/qcalls/${form.dataset.id}/end`, f); S.myQcalls = await api('/api/qcalls/mine'); changed('myqcalls'); toast('Call saved'); };
FORMS.simInbound = async (f) => {
  const r = await post('/api/inbound', f);
  const where = r.state && r.state !== 'open' ? ` (${r.state}${r.holiday ? `: ${r.holiday}` : ''})` : '';
  const msg = { queue: () => `${f.caller} → ${r.queue.name}`, ext: () => `${f.caller} → ${r.to.name} (${r.to.ext})`, message: () => r.message, voicemail: () => `Voicemail ${r.mailbox || ''}`, rejected: () => r.message }[r.routed]?.() || r.message || r.routed;
  toast(`Inbound call: ${r.routed}${where}`, `${msg}${r.path ? ` · IVR ${r.path}` : ''}${r.autoclip ? ' · AutoCLIP' : ''}`);
};
ACTIONS.demoToggle = async (el) => { try { await put('/api/settings', { demo_mode: el.checked }); toast(`Demo traffic ${el.checked ? 'on' : 'off'}`); } catch (e) { toastErr(e); } };
ACTIONS.ivrEdit = () => { location.hash = '#/pbx'; };
ACTIONS.ivrEditOld = () => {
  const ivr = ui.ivr;
  const row = (k) => { const o = ivr.options[k] || { label: '', action: '' }; return html`<tr><td class="mono"><b>${k}</b></td>
    <td><input type="text" name="label_${k}" value="${o.label}" maxlength="80" placeholder="(unused)"></td>
    <td><select name="action_${k}"><option value="">Unused</option>${S.queues.map((q) => html`<option value="q${q.id}" ${o.action === 'queue' && o.target === q.id ? 'selected' : ''}>→ ${q.name}</option>`)}<option value="msg" ${o.action === 'message' ? 'selected' : ''}>Play message</option></select></td>
    <td><input type="text" name="msg_${k}" value="${o.message || ''}" maxlength="400" placeholder="Message text"></td></tr>`; };
  modal({
    title: 'Edit IVR menu', wide: true,
    body: html`<form class="stack"><label class="f">Greeting (text-to-speech)<textarea name="greeting" maxlength="1000">${ivr.greeting}</textarea></label>
      <div class="table-wrap"><table class="t"><thead><tr><th>Key</th><th>Label</th><th>Action</th><th>Message</th></tr></thead><tbody>${['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map(row)}</tbody></table></div>
      <label class="f">Default (no input)<select name="default_option">${['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((k) => html`<option ${ivr.default_option === k ? 'selected' : ''}>${k}</option>`)}</select></label></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Save IVR', cls: 'primary', onClick: async (w) => {
      const f = formData(w); const options = {};
      for (const k of '1234567890') {
        const a = f[`action_${k}`];
        if (!a) continue;
        options[k] = a === 'msg' ? { label: f[`label_${k}`], action: 'message', message: f[`msg_${k}`] } : { label: f[`label_${k}`], action: 'queue', target: Number(a.slice(1)) };
      }
      await put('/api/ivr', { greeting: f.greeting, default_option: f.default_option, options });
      ui.ivr = await api('/api/ivr'); changed('queues'); toast('IVR saved');
    } }],
  });
};

// ======================= ON-CALL =======================
const oncall = {
  title: 'On-Call Roster',
  topics: ['oncall'],
  async load() { const d = new Date(); d.setHours(0, 0, 0, 0); ui.ocFrom = d.getTime(); ui.roster = await api(`/api/oncall?from=${ui.ocFrom}&to=${ui.ocFrom + 7 * 864e5}`); },
  render() {
    const days = [...Array(7)].map((_, i) => ui.ocFrom + i * 864e5);
    const deptIds = [...new Set((ui.roster || []).map((r) => r.dept_id))];
    const dlist = S.departments.filter((d) => deptIds.includes(d.id));
    return html`
      ${pageHead('On-Call Roster', 'Dial 8 + the department extension to reach whoever is on call — the system routes it automatically by schedule.',
        can('oncall.edit') ? html`<button class="btn primary" data-act="ocAdd">+ Add shift</button>` : '')}
      <div class="kpis">${S.oncallNow.map((o) => html`<div class="kpi"><div class="l">${o.dept_name}</div><div style="font-weight:700;margin:4px 0">${o.name}</div>
        <div class="row between"><span class="s">until ${timeStr(o.ends)}</span>${callBtn(`8${o.dept_ext}`, `8${o.dept_ext}`)}</div></div>`)}</div>
      <div class="card"><div class="table-wrap"><table class="t"><thead><tr><th>Department</th>${days.map((d) => html`<th>${new Date(d).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</th>`)}</tr></thead>
        <tbody>${dlist.map((dep) => html`<tr><td><b>${dep.name}</b><div class="muted small mono">8${dep.ext}</div></td>${days.map((d) => {
          const shifts = ui.roster.filter((r) => r.dept_id === dep.id && r.starts < d + 864e5 && r.ends > d && r.starts >= d - 12 * 36e5);
          return html`<td style="min-width:130px">${shifts.filter((s) => s.starts >= d).map((s) => html`<div class="small" style="margin:2px 0">
            <span class="badge ${s.starts <= Date.now() && s.ends > Date.now() ? 'ok' : ''}">${s.label}</span> ${s.name.replace(/^Dr\. /, 'Dr. ')}
            ${can('oncall.edit') ? html`<button class="btn ghost sm" style="height:20px;padding:0 4px" data-act="ocDel" data-id="${s.id}" title="Remove shift">✕</button>` : ''}</div>`)}</td>`;
        })}</tr>`)}</tbody></table></div></div>`;
  },
};
ACTIONS.ocAdd = () => {
  const now = new Date(); now.setMinutes(0, 0, 0);
  const iso = (d) => new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  modal({
    title: 'Add on-call shift',
    body: html`<form class="form-grid">
      <label class="f">Department<select name="dept_id">${S.departments.map((d) => html`<option value="${d.id}">${d.name}</option>`)}</select></label>
      <label class="f">Staff<select name="user_id">${S.users.map((u) => html`<option value="${u.id}">${u.name} — ${deptById(u.dept_id)?.code}</option>`)}</select></label>
      <label class="f">Starts<input type="datetime-local" name="starts" value="${iso(now)}"></label>
      <label class="f">Ends<input type="datetime-local" name="ends" value="${iso(new Date(now.getTime() + 12 * 36e5))}"></label>
      <label class="f">Label<input type="text" name="label" value="On call" maxlength="40"></label></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Save shift', cls: 'primary', onClick: async (w) => {
      const f = formData(w);
      await post('/api/oncall', { ...f, starts: new Date(f.starts).getTime(), ends: new Date(f.ends).getTime() });
      await oncall.load(); changed('oncall'); toast('Shift added');
    } }],
  });
};
ACTIONS.ocDel = async (el) => {
  if (!(await confirmBox('Remove shift', 'Remove this on-call shift?', 'Remove', 'danger'))) return;
  try { await del(`/api/oncall/${el.dataset.id}`); await oncall.load(); changed('oncall'); } catch (e) { toastErr(e); }
};

// ======================= MESSAGING =======================
const lastRead = () => { try { return JSON.parse(localStorage.getItem('cc.read') || '{}'); } catch { return {}; } };
const setRead = (ch, id) => { const r = lastRead(); r[ch] = Math.max(r[ch] || 0, id); try { localStorage.setItem('cc.read', JSON.stringify(r)); } catch {} };
export function unreadCount() { const r = lastRead(); return (ui.channels || []).filter((c) => c.last_id > (r[c.channel] || 0)).length; }
export async function refreshChannels() { ui.channels = await api('/api/channels'); }
const dmOther = (ch) => { const m = /^dm:(\d+)-(\d+)$/.exec(ch); if (!m) return null; const a = Number(m[1]), b = Number(m[2]); return userById(a === S.me.id ? b : a); };
const chName = (ch) => (ch === 'all' ? '📢 All staff' : ch.startsWith('dept:') ? `# ${deptByCode(ch.slice(5))?.name || ch}` : dmOther(ch)?.name || 'Direct message');

const messages = {
  title: 'Secure Messaging',
  topics: ['messages'],
  async load() {
    await refreshChannels();
    let ch = localStorage.getItem('cc.channel') || 'all';
    if (ch.startsWith('dm-user:')) { const id = Number(ch.slice(8)); ch = `dm:${Math.min(id, S.me.id)}-${Math.max(id, S.me.id)}`; localStorage.setItem('cc.channel', ch); }
    ui.channel = ch;
    ui.msgs = await api(`/api/messages?channel=${encodeURIComponent(ch)}`);
    if (ui.msgs.length) setRead(ch, ui.msgs[ui.msgs.length - 1].id);
  },
  render() {
    const r = lastRead();
    const chs = ui.channels || [];
    const myDept = deptById(S.me.dept_id);
    const deptChans = [myDept, ...S.departments.filter((d) => d.id !== S.me.dept_id)].filter(Boolean).map((d) => `dept:${d.code}`);
    const dms = chs.filter((c) => c.channel.startsWith('dm:')).sort((a, b) => b.last_at - a.last_at).map((c) => c.channel);
    if (ui.channel.startsWith('dm:') && !dms.includes(ui.channel)) dms.unshift(ui.channel);
    const unread = (ch) => { const c = chs.find((x) => x.channel === ch); return c && c.last_id > (r[ch] || 0); };
    const item = (ch) => { const o = dmOther(ch); return html`<button class="${ui.channel === ch ? 'active' : ''}" data-act="chOpen" data-ch="${ch}">
      ${o ? html`<span class="avatar" style="width:26px;height:26px;font-size:10px">${initials(o.name)}<span class="dot ${presenceOf(o.id).cls}"></span></span>` : ''}
      <span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${chName(ch)}</span>${unread(ch) && ui.channel !== ch ? html`<span class="badge solid">new</span>` : ''}</button>`; };
    const other = dmOther(ui.channel);
    return html`
      ${pageHead('Secure Messaging', 'Hospital-only, audited messaging with STAT / urgent priority and read-acknowledgement — no personal chat apps for patient information.')}
      <div class="card chat">
        <div class="chat-list">
          <div class="grp">Broadcast</div>${item('all')}
          <div class="grp">Departments</div>${deptChans.map(item)}
          <div class="grp row between"><span>Direct</span><button class="btn ghost sm" data-act="dmNew">+ New</button></div>${dms.map(item)}
        </div>
        <div class="chat-main">
          <div class="card-h"><h2>${chName(ui.channel)}</h2>${other ? html`<div class="row">${callBtn(other.ext)}<span class="muted small">${presenceOf(other.id).label}</span></div>` : ''}</div>
          <div class="msgs" id="msgs">${(ui.msgs || []).map(msgEl)}</div>
          <form class="composer" data-form="msgSend">
            <textarea name="body" id="msg-body" placeholder="Message ${chName(ui.channel)} …  (Enter to send, Shift+Enter for new line)" maxlength="4000"></textarea>
            <select name="priority" aria-label="Priority"><option value="normal">Normal</option><option value="urgent">Urgent</option><option value="stat">STAT</option></select>
            <button class="btn primary" type="submit">Send</button></form>
        </div>
      </div>`;
  },
  mount(el) {
    const m = $('#msgs', el); if (m) m.scrollTop = m.scrollHeight;
    el.addEventListener('keydown', (e) => { if (e.target.id === 'msg-body' && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.target.form.requestSubmit(); } });
  },
};
function msgEl(m) {
  const me = m.sender_id === S.me.id;
  if (!m.sender_id) return html`<div class="msg sys"><div class="body">${m.body}</div><div class="meta">${timeStr(m.created)}</div></div>`;
  const needsAck = m.priority !== 'normal' && !me && !m.acks.some((a) => a.user_id === S.me.id);
  return html`<div class="msg ${me ? 'me' : ''} ${m.priority}">
    <div class="meta"><b>${me ? 'You' : m.sender_name}</b><span>${m.sender_ext || ''}</span><span>${dateTime(m.created)}</span>
      ${m.priority !== 'normal' ? html`<span class="badge ${m.priority === 'stat' ? 'bad' : 'warn'}">${m.priority.toUpperCase()}</span>` : ''}</div>
    <div class="body">${m.body}</div>
    ${m.priority !== 'normal' ? html`<div class="meta" style="margin-top:4px">${m.acks.length ? html`✓ Acknowledged by ${m.acks.map((a) => a.name).join(', ')}` : 'Not yet acknowledged'}
      ${needsAck ? html`<button class="btn sm primary" data-act="msgAck" data-id="${m.id}">Acknowledge</button>` : ''}</div>` : ''}
  </div>`;
}
ACTIONS.chOpen = async (el) => { localStorage.setItem('cc.channel', el.dataset.ch); await messages.load(); changed('messages'); };
ACTIONS.msgAck = async (el) => { try { await post(`/api/messages/${el.dataset.id}/ack`); } catch (e) { toastErr(e); } };
ACTIONS.dmNew = () => modal({
  title: 'New direct message',
  body: html`<form><label class="f">Staff member<select name="uid">${S.users.filter((u) => u.id !== S.me.id).map((u) => html`<option value="${u.id}">${u.name} — ${u.title}</option>`)}</select></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Open chat', cls: 'primary', onClick: async (w) => { localStorage.setItem('cc.channel', `dm-user:${formData(w).uid}`); await messages.load(); changed('messages'); } }],
});
FORMS.msgSend = async (f, form) => {
  if (!f.body.trim()) return;
  await post('/api/messages', { channel: ui.channel, body: f.body, priority: f.priority });
  form.reset();
  $('#msg-body')?.focus();
};
export function onMessage(m) {
  const ch = ui.channels?.find((c) => c.channel === m.channel);
  if (ch) { ch.last_id = m.id; ch.last_at = m.created; } else if (ui.channels) ui.channels.push({ channel: m.channel, last_id: m.id, last_at: m.created });
  if (location.hash.startsWith('#/messages') && ui.channel === m.channel) {
    ui.msgs = [...(ui.msgs || []), m]; setRead(m.channel, m.id);
    changed('messages');
    setTimeout(() => { const el = $('#msgs'); if (el) el.scrollTop = el.scrollHeight; }, 0);
    return true;
  }
  if (m.sender_id === S.me.id) setRead(m.channel, m.id);
  return false;
}
export function onMessageAck(m) {
  if (!ui.msgs) return;
  const i = ui.msgs.findIndex((x) => x.id === m.id);
  if (i >= 0) { ui.msgs[i] = m; if (location.hash.startsWith('#/messages')) changed('messages'); }
}

// ======================= PAGING =======================
const TEMPLATES = [
  'Visiting hours are now over. Thank you for your cooperation.',
  'Dr. ____, please call extension ____.',
  'Housekeeping to the Emergency Room, stat.',
  'Attention all staff: fire drill in five minutes.',
  'Rapid response team to ____.',
];
const paging = {
  title: 'Overhead Paging',
  topics: ['pages'],
  async load() { ui.pages = await api('/api/pages'); },
  render() {
    const listenAll = localStorage.getItem('cc.listenAll') === '1';
    return html`
      ${pageHead('Overhead Paging', 'Text-to-speech announcements to every console and paging speaker in the zone. Emergency codes page automatically.')}
      <div class="grid g2">
        <div class="card"><div class="card-h"><h2>New announcement</h2></div><div class="card-b">
          ${can('page.send') ? html`<form data-form="pageSend" class="stack">
            <div class="form-grid"><label class="f">Zone<select name="zone"><option value="all">📢 Entire hospital</option>${S.departments.map((d) => html`<option value="${d.code}">${d.name} (${d.floor})</option>`)}</select></label>
              <label class="f">Priority<select name="priority"><option value="normal">Normal</option><option value="high">High (repeat twice)</option></select></label></div>
            <label class="f">Message<textarea name="message" id="page-msg" maxlength="400" required placeholder="Type the announcement…"></textarea></label>
            <div class="row wrap">${TEMPLATES.map((t) => html`<button type="button" class="btn sm" data-act="pageTpl" data-t="${t}">${t.slice(0, 32)}…</button>`)}</div>
            <div class="row"><button type="button" class="btn" data-act="pagePreview">▶ Preview voice</button><button class="btn primary" type="submit">${icon('megaphone')} Broadcast</button></div></form>`
            : html`<p class="muted">Only operators, charge nurses and administrators can send overhead pages.</p>`}
          <label class="row small" style="margin-top:12px"><input type="checkbox" data-act="listenAll" ${listenAll ? 'checked' : ''}> Play announcements for all zones on this console (default: hospital-wide + my department)</label>
        </div></div>
        <div class="card"><div class="card-h"><h2>Recent pages</h2></div><div class="card-b tight">${(ui.pages || []).map((p) => html`<div class="wait-item">
          <span class="badge ${p.priority === 'emergency' ? 'bad' : p.priority === 'high' ? 'warn' : ''}">${p.zone === 'all' ? 'ALL' : p.zone}</span>
          <div class="grow"><div>${p.message}</div><div class="muted small">${p.sender_name || 'System'} · ${ago(p.created)}</div></div>
          <button class="btn sm ghost" data-act="pageReplay" data-t="${p.message}" title="Replay">▶</button></div>`)}</div></div>
      </div>`;
  },
};
ACTIONS.pageTpl = (el) => { const t = $('#page-msg'); if (t) { t.value = el.dataset.t; t.focus(); } };
ACTIONS.pagePreview = () => { const t = $('#page-msg')?.value; if (t) window.ccSpeak?.(t); };
ACTIONS.pageReplay = (el) => window.ccSpeak?.(el.dataset.t);
ACTIONS.listenAll = (el) => { try { localStorage.setItem('cc.listenAll', el.checked ? '1' : '0'); } catch {} };
FORMS.pageSend = async (f, form) => { await post('/api/pages', f); form.reset(); await paging.load(); changed('pages'); toast('Announcement broadcast'); };

// ======================= DIRECTORY =======================
const directory = {
  title: 'Directory',
  topics: ['presence', 'directory'],
  render() {
    const t = curTab('dir', 'staff');
    const q = (ui.dirq || '').toLowerCase();
    let body;
    if (t === 'staff') {
      const list = S.users.filter((u) => !q || [u.name, u.ext, u.title, deptById(u.dept_id)?.name].join(' ').toLowerCase().includes(q));
      body = html`<div class="table-wrap"><table class="t"><thead><tr><th>Name</th><th>Department</th><th>Ext</th><th>Status</th><th class="r">Actions</th></tr></thead><tbody>
        ${list.map((u) => html`<tr><td>${userChip(u)}</td><td>${deptById(u.dept_id)?.name}</td><td class="mono">${u.ext}</td><td>${presenceOf(u.id).label}</td>
          <td class="r"><div class="row" style="justify-content:flex-end">${u.id !== S.me.id ? html`${callBtn(u.ext)}<button class="btn sm" data-act="dm" data-uid="${u.id}">${icon('chat')} Message</button>` : html`<span class="badge">You</span>`}</div></td></tr>`)}
      </tbody></table></div>`;
    } else if (t === 'depts') {
      body = html`<div class="table-wrap"><table class="t"><thead><tr><th>Department</th><th>Floor</th><th>Ring group</th><th>On-call line</th><th>Online</th><th class="r"></th></tr></thead><tbody>
        ${S.departments.filter((d) => !q || d.name.toLowerCase().includes(q)).map((d) => { const m = S.users.filter((u) => u.dept_id === d.id); return html`<tr><td><b>${d.name}</b></td><td>${d.floor}</td><td class="mono">${d.ext}</td><td class="mono">8${d.ext}</td>
          <td>${m.filter((u) => S.presence[u.id]?.online).length}/${m.length}</td><td class="r">${callBtn(d.ext, 'Ring group')}</td></tr>`; })}</tbody></table></div>`;
    } else {
      body = html`<div class="card-b"><table class="t"><thead><tr><th>Dial</th><th>Routes to</th></tr></thead><tbody>${C().DIAL_PLAN.map((p) => html`<tr><td class="mono"><b>${p.pattern}</b></td><td>${p.meaning}</td></tr>`)}</tbody></table>
        <h3 style="margin:16px 0 8px">Inbound queues</h3><table class="t"><tbody>${S.queues.map((q2) => html`<tr><td class="mono">${q2.ext}</td><td>${q2.name}</td><td class="muted">${q2.dept_name}</td></tr>`)}</tbody></table></div>`;
    }
    return html`${pageHead('Directory', 'Every person, department and number in the hospital.', html`<input type="search" id="dir-search" placeholder="Search…" value="${ui.dirq || ''}" style="width:240px">`)}
      ${tabs('dir', [['staff', `Staff (${S.users.length})`], ['depts', 'Departments & ring groups'], ['plan', 'Dial plan']], 'staff')}
      <div class="card">${body}</div>`;
  },
  mount(el) { el.addEventListener('input', (e) => { if (e.target.id === 'dir-search') { ui.dirq = e.target.value; changed('ui'); } }); },
};

// ======================= REPORTS =======================
const reports = {
  title: 'Reports & Analytics',
  topics: ['stats', 'cdr'],
  async load() {
    await loadStats(true);
    const f = ui.cdrf || {};
    const qs = new URLSearchParams({ days: f.days || '7', ...(f.kind ? { kind: f.kind } : {}), ...(f.status ? { status: f.status } : {}), ...(f.q ? { q: f.q } : {}) });
    ui.cdrQs = qs.toString();
    ui.cdr = await api(`/api/calls?${ui.cdrQs}&limit=300`);
  },
  render() {
    const st = ui.stats; if (!st) return html`<p>Loading…</p>`;
    const k = st.kpi; const f = ui.cdrf || {};
    const maxW = Math.max(1, ...st.wards.map((w) => w.resp));
    const maxA = Math.max(1, ...st.agents.map((a) => a.handled));
    const statusBadge = (s) => html`<span class="badge ${s === 'answered' ? 'ok' : s === 'transferred' ? 'info' : ['missed', 'abandoned', 'busy', 'declined'].includes(s) ? 'bad' : ''}">${s}</span>`;
    return html`
      ${pageHead('Reports & Analytics', `Generated ${timeStr(st.generated)} · telephony, contact center, nurse call and emergency response KPIs`, html`<a class="btn" href="/api/calls.csv?${ui.cdrQs}">⬇ Export CDR (CSV)</a>`)}
      <div class="kpis">
        ${kpi('Calls today', k.calls_today, `${k.answer_rate}% answered`)}${kpi('Queue SLA today', `${k.queue_sla}%`, `ASA ${k.queue_asa}s`)}
        ${kpi('Abandon rate', `${k.queue_abandon_rate}%`, `${k.queue_offered} offered`)}${kpi('Nurse response', `${k.nurse_resp}s`, `${k.nurse_escalated} escalated today`)}
        ${kpi('Code response (30d)', `${k.code_resp_30d}s`, `${k.codes_30d} codes`)}
      </div>
      <div class="grid g2" style="margin-bottom:16px">
        <div class="card"><div class="card-h"><h2>Calls · last 7 days</h2></div><div class="card-b">${stackedBars(st.daily, [{ key: 'answered', label: 'Answered', color: '#16a34a' }, { key: 'missed', label: 'Missed/busy', color: '#d97706' }, { key: 'abandoned', label: 'Abandoned', color: '#dc2626' }], (d) => new Date(d.t).toLocaleDateString([], { weekday: 'short' }))}</div></div>
        <div class="card"><div class="card-h"><h2>Hourly load · last 24h</h2></div><div class="card-b">${stackedBars(st.hourly, [{ key: 'internal', label: 'Internal', color: '#0e7490' }, { key: 'inbound', label: 'Inbound', color: '#7c3aed' }], (d) => String(new Date(d.t).getHours()).padStart(2, '0'))}</div></div>
      </div>
      <div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Queue performance · 7 days</h2></div><div class="table-wrap"><table class="t">
        <thead><tr><th>Queue</th><th class="r">Offered</th><th class="r">Answered</th><th class="r">Abandoned</th><th class="r">ASA</th><th class="r">AHT</th><th class="r">SLA</th></tr></thead>
        <tbody>${st.queues.map((q) => html`<tr><td><span class="dot" style="background:${q.color}"></span> ${q.name} <span class="muted small">(${q.sla}s target)</span></td><td class="r num">${q.offered}</td><td class="r num">${q.answered || 0}</td>
          <td class="r num">${q.abandoned || 0}</td><td class="r num">${q.asa}s</td><td class="r num">${dur(q.aht)}</td><td class="r"><span class="badge ${q.sla_pct >= 80 ? 'ok' : q.sla_pct >= 60 ? 'warn' : 'bad'}">${q.sla_pct}%</span></td></tr>`)}</tbody></table></div></div>
      <div class="grid g3" style="margin-bottom:16px">
        <div class="card"><div class="card-h"><h2>Nurse response by ward (avg s)</h2></div><div class="card-b">${st.wards.map((w) => hBar(w.name, w.resp, maxW, w.resp > 90 ? '#dc2626' : w.resp > 60 ? '#d97706' : '#16a34a', 's'))}
          <div class="muted small">${st.wards.map((w) => `${w.code}: ${w.calls} calls, ${w.escalated} escalated`).join(' · ')}</div></div></div>
        <div class="card"><div class="card-h"><h2>Emergency codes · 30 days</h2></div><div class="card-b">${st.codes.length ? st.codes.map((c) => hBar(`${c.label} (${c.resp}s)`, c.n, Math.max(...st.codes.map((x) => x.n)), c.color)) : html`<div class="muted">None</div>`}</div></div>
        <div class="card"><div class="card-h"><h2>Top agents · 7 days</h2></div><div class="card-b">${st.agents.map((a) => hBar(a.name, a.handled, maxA))}</div></div>
      </div>
      <div class="card"><div class="card-h"><h2>Call detail records</h2><span class="muted small">${ui.cdr.length} shown</span></div>
        <div class="card-b"><form data-form="cdrFilter" class="form-grid">
          <label class="f">Search<input type="search" name="q" value="${f.q || ''}" placeholder="Name, number, ext"></label>
          <label class="f">Type<select name="kind"><option value="">All</option>${['internal', 'ringgroup', 'oncall', 'inbound'].map((x) => html`<option ${f.kind === x ? 'selected' : ''}>${x}</option>`)}</select></label>
          <label class="f">Status<select name="status"><option value="">All</option>${['answered', 'missed', 'abandoned', 'busy', 'declined', 'cancelled', 'transferred'].map((x) => html`<option ${f.status === x ? 'selected' : ''}>${x}</option>`)}</select></label>
          <label class="f">Period<select name="days">${[['1', 'Today / 24h'], ['7', '7 days'], ['30', '30 days']].map(([v, l]) => html`<option value="${v}" ${(f.days || '7') === v ? 'selected' : ''}>${l}</option>`)}</select></label>
          <button class="btn primary">Apply</button></form></div>
        <div class="table-wrap" style="max-height:520px"><table class="t"><thead><tr><th>Time</th><th>Type</th><th>From</th><th>To</th><th>Status</th><th class="r">Wait</th><th class="r">Talk</th><th>Disposition</th></tr></thead>
        <tbody>${ui.cdr.map((c) => html`<tr><td class="num">${dateTime(c.started)}</td><td><span class="badge">${c.kind}</span></td><td>${c.from_label}</td><td>${c.to_label}${c.queue_name ? html`<div class="muted small">${c.queue_name}</div>` : ''}</td>
          <td>${statusBadge(c.status)}</td><td class="r num">${c.wait}s</td><td class="r num">${dur(c.duration)}</td><td class="small">${c.disposition || ''}</td></tr>`)}</tbody></table></div></div>`;
  },
};
FORMS.cdrFilter = async (f) => { ui.cdrf = f; await reports.load(); changed('cdr'); };

// ======================= ADMIN =======================
const admin = {
  title: 'Administration',
  topics: ['directory', 'admin'],
  async load() {
    const t = curTab('adm', 'users');
    if (t === 'users') ui.allUsers = await api('/api/users');
    if (t === 'settings') ui.settings = await api('/api/settings');
    if (t === 'audit') ui.audit = await api(`/api/audit${ui.auditq ? `?q=${encodeURIComponent(ui.auditq)}` : ''}`);
  },
  render() {
    const t = curTab('adm', 'users');
    let body = '';
    if (t === 'users') {
      body = html`${window.ccAdminExtras ? raw(window.ccAdminExtras().__raw) : ''}<div class="card"><div class="card-h"><h2>Users & extensions</h2><button class="btn primary" data-act="userEdit">+ New user</button></div><div class="table-wrap"><table class="t">
        <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Department</th><th>Ext</th><th>Status</th><th class="r"></th></tr></thead>
        <tbody>${(ui.allUsers || []).map((u) => html`<tr style="${u.active ? '' : 'opacity:.5'}"><td><b>${u.name}</b><div class="muted small">${u.title}</div></td><td class="mono">${u.username}</td>
          <td>${C().ROLES[u.role]}</td><td>${deptById(u.dept_id)?.name}</td><td class="mono">${u.ext}</td><td>${u.active ? presenceOf(u.id).label : html`<span class="badge bad">Deactivated</span>`}</td>
          <td class="r"><div class="row" style="justify-content:flex-end"><button class="btn sm" data-act="userEdit" data-id="${u.id}">Edit</button><button class="btn sm" data-act="userReset" data-id="${u.id}">Reset password</button><button class="btn sm" data-act="unlock" data-id="${u.id}" title="Unlock / reset 2FA">Unlock</button></div></td></tr>`)}</tbody></table></div></div>`;
    } else if (t === 'settings') {
      const s = ui.settings || {};
      body = html`<div class="card"><div class="card-h"><h2>System settings</h2></div><div class="card-b"><form data-form="settingsSave" class="stack">
        <div class="form-grid">
          <label class="f">Hospital name<input type="text" name="hospital_name" value="${s.hospital_name}" maxlength="120"></label>
          <label class="f">Nurse call → charge nurse (s)<input type="number" name="nc_escalate_l1" value="${s.nc_escalate_l1}" min="10" max="3600"></label>
          <label class="f">Nurse call → overhead page (s)<input type="number" name="nc_escalate_l2" value="${s.nc_escalate_l2}" min="20" max="7200"></label>
          <label class="f">Code re-alert interval (s)<input type="number" name="code_reminder" value="${s.code_reminder}" min="10" max="600"></label>
          <label class="f">Queue abandon timeout (s)<input type="number" name="queue_abandon" value="${s.queue_abandon}" min="30" max="3600"></label>
          <label class="f">Internal ring timeout (s)<input type="number" name="ring_timeout" value="${s.ring_timeout}" min="10" max="120"></label>
          <label class="f">STUN server (multi-site / NAT)<input type="text" name="stun_server" value="${s.stun_server}" placeholder="stun:stun.example.org:3478"></label>
        </div>
        <label class="row"><input type="checkbox" name="demo_mode" value="1" ${s.demo_mode === '1' ? 'checked' : ''}> Demo traffic generator</label>
        <div class="row"><button class="btn primary">Save settings</button></div></form>
        <hr style="border:0;border-top:1px solid var(--line);margin:18px 0">
        <h3>Bedside terminal device key</h3><p class="muted small">Bedside tablets authenticate with this key. Rotating it immediately disconnects every terminal until re-provisioned.</p>
        <div class="row"><code class="mono" style="padding:6px 10px;background:var(--panel-2);border-radius:6px">${s.bedside_key}</code><button class="btn danger sm" data-act="rotateKey">Rotate key</button></div></div></div>`;
    } else {
      body = html`<div class="card"><div class="card-h"><h2>Audit trail</h2><form data-form="auditSearch" class="row"><input type="search" name="q" value="${ui.auditq || ''}" placeholder="Filter action, user, detail"><button class="btn">Filter</button></form></div>
        <div class="table-wrap" style="max-height:600px"><table class="t"><thead><tr><th>Time</th><th>User</th><th>Action</th><th>Detail</th><th>IP</th></tr></thead>
        <tbody>${(ui.audit || []).map((a) => html`<tr><td class="num">${dateTime(a.ts)}</td><td>${a.user_name || '—'}</td><td><span class="badge ${a.action.includes('failed') ? 'bad' : a.action.startsWith('code') ? 'warn' : ''}">${a.action}</span></td><td class="small">${a.detail}</td><td class="mono small">${a.ip}</td></tr>`)}</tbody></table></div></div>`;
    }
    return html`${pageHead('Administration', 'Users, extensions, system policies and the tamper-evident audit trail (RA 10173 Data Privacy Act).')}
      ${tabs('adm', [['users', 'Users & extensions'], ['settings', 'Settings'], ['audit', 'Audit trail']], 'users')}${body}`;
  },
};
ACTIONS.userEdit = (el) => {
  const u = el.dataset.id ? ui.allUsers.find((x) => x.id === Number(el.dataset.id)) : null;
  modal({
    title: u ? `Edit ${u.name}` : 'New user',
    body: html`<form class="form-grid">
      <label class="f">Full name<input type="text" name="name" value="${u?.name || ''}" maxlength="80"></label>
      <label class="f">Username<input type="text" name="username" value="${u?.username || ''}" maxlength="40"></label>
      <label class="f">Extension (1xxx)<input type="text" name="ext" value="${u?.ext || ''}" maxlength="4"></label>
      <label class="f">Role<select name="role">${Object.entries(C().ROLES).map(([k, l]) => html`<option value="${k}" ${u?.role === k ? 'selected' : ''}>${l}</option>`)}</select></label>
      <label class="f">Department<select name="dept_id">${S.departments.map((d) => html`<option value="${d.id}" ${u?.dept_id === d.id ? 'selected' : ''}>${d.name}</option>`)}</select></label>
      <label class="f">Job title<input type="text" name="title" value="${u?.title || ''}" maxlength="80"></label>
      <label class="f">Mobile (for SMS fallback)<input type="tel" name="mobile" value="${u?.mobile || ''}" maxlength="30"></label>
      ${u ? html`<label class="f">Account<select name="active"><option value="1" ${u.active ? 'selected' : ''}>Active</option><option value="0" ${u.active ? '' : 'selected'}>Deactivated</option></select></label>` : ''}</form>`,
    actions: [{ label: 'Cancel' }, { label: u ? 'Save' : 'Create user', cls: 'primary', onClick: async (w) => {
      const f = formData(w); if (u) f.active = f.active === '1';
      const r = u ? await put(`/api/users/${u.id}`, f) : await post('/api/users', f);
      await admin.load(); changed('admin');
      if (r.temp_password) modal({ title: 'User created', body: html`<p>Temporary password for <b>${r.user.username}</b> (shown once):</p><p class="mono" style="font-size:18px">${r.temp_password}</p>` });
      else toast('User saved');
    } }],
  });
};
ACTIONS.userReset = async (el) => {
  if (!(await confirmBox('Reset password', 'Generate a new temporary password and sign this user out everywhere?', 'Reset', 'danger'))) return;
  try { const r = await post(`/api/users/${el.dataset.id}/reset`); modal({ title: 'Temporary password', body: html`<p>Give this to the user securely (shown once):</p><p class="mono" style="font-size:18px">${r.temp_password}</p>` }); } catch (e) { toastErr(e); }
};
ACTIONS.rotateKey = async () => {
  if (!(await confirmBox('Rotate device key', 'All bedside terminals will stop working until they are re-provisioned with the new link.', 'Rotate', 'danger'))) return;
  try { ui.settings = await put('/api/settings', { bedside_key: 'rotate' }); changed('admin'); toast('Device key rotated'); } catch (e) { toastErr(e); }
};
FORMS.settingsSave = async (f) => { f.demo_mode = f.demo_mode === '1'; ui.settings = await put('/api/settings', f); changed('admin'); toast('Settings saved'); };
FORMS.auditSearch = async (f) => { ui.auditq = f.q; await admin.load(); changed('admin'); };

// tab changes on views that load data per tab
const origTab = ACTIONS.tab;
ACTIONS.tab = async (el) => { origTab(el); if (el.dataset.group === 'adm') { try { await admin.load(); changed('admin'); } catch (e) { toastErr(e); } } };

export const VIEWS = { dashboard, operator, codes, nursecall, queues, oncall, messages, paging, directory, reports, admin };
export const NAV = [
  ['dashboard', 'Command Center', 'dash'], ['operator', 'Operator Panel', 'operator'], ['codes', 'Emergency Codes', 'siren'],
  ['nursecall', 'Nurse Call', 'bell'], ['queues', 'Contact Center', 'queue'], ['oncall', 'On-Call Roster', 'calendar'],
  ['messages', 'Messaging', 'chat'], ['paging', 'Overhead Paging', 'megaphone'], ['directory', 'Directory', 'book'],
  ['reports', 'Reports', 'chart', 'reports.view'], ['admin', 'Administration', 'gear', 'users.admin'],
];

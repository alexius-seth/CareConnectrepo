// CareConnect — administration consoles: PBX & routing, security, integrations, operations
import { html, raw, $, api, post, put, del, S, can, userById, deptById, dur, dateTime, ago, toast, toastErr, modal, confirmBox, formData, changed } from './core.js';
import { ACTIONS, FORMS } from './views.js';

const ui = { data: {}, tab: {} };
const pageHead = (title, sub, right = '') => html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p>${sub}</p>` : ''}</div><div class="row wrap">${right}</div></div>`;
const tabs = (group, items, def) => { const c = ui.tab[group] || def; return html`<div class="tabs">${items.map(([k, l]) => html`<button class="${c === k ? 'active' : ''}" data-act="admTab" data-group="${group}" data-tab="${k}">${l}</button>`)}</div>`; };
const empty = (t) => html`<div class="empty">${t}</div>`;
const yes = (v) => (v ? html`<span class="badge ok">yes</span>` : html`<span class="muted">—</span>`);
const bytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} KB`);
const J = (s, d) => { try { return typeof s === 'string' ? JSON.parse(s) : s ?? d; } catch { return d; } };
let current = null; // view object currently shown
ACTIONS.admTab = async (el) => { ui.tab[el.dataset.group] = el.dataset.tab; try { await current?.load(); } catch (e) { toastErr(e); } changed('ui'); };

// ======================= destination helper =======================
const DEST_TYPES = [['ivr', 'IVR menu'], ['queue', 'Queue'], ['ext', 'Extension'], ['ringgroup', 'Ring group'], ['voicemail', 'Voicemail box'], ['conference', 'Conference'], ['message', 'Play message & hang up'], ['fax', 'Fax receive'], ['hangup', 'Hang up']];
function destLabel(d) {
  d = J(d, null); if (!d) return '—';
  const t = DEST_TYPES.find((x) => x[0] === d.type)?.[1] || d.type;
  if (d.type === 'queue') return `${t}: ${S.queues.find((q) => q.id === Number(d.target))?.name || d.target}`;
  if (d.type === 'ivr') return `${t}: ${(ui.data.ivr || []).find((m) => m.id === Number(d.target))?.name || `#${d.target}`}`;
  return d.target ? `${t}: ${d.target}` : t;
}
const destInput = (name, val) => { const d = J(val, {}) || {}; return html`<div class="row"><select name="${name}__type" style="max-width:180px"><option value="">— none —</option>${DEST_TYPES.map(([v, l]) => html`<option value="${v}" ${d.type === v ? 'selected' : ''}>${l}</option>`)}</select>
  <input type="text" name="${name}__target" value="${d.target ?? d.message ?? ''}" placeholder="queue id / ivr id / ext / message"></div>`; };
const readDest = (f, name) => { const type = f[`${name}__type`]; if (!type) return null; const tgt = f[`${name}__target`]; return type === 'message' ? { type, message: tgt } : { type, target: ['queue', 'ivr'].includes(type) ? Number(tgt) : tgt }; };

// ======================= generic resource engine =======================
const RES = {
  trunks: { ep: '/api/trunks', title: 'SIP trunk', cols: [['name', 'Name'], ['type', 'Type'], ['host', 'Host'], ['transport', 'Transport'], ['status', 'Status', (r) => html`<span class="badge ${r.status === 'up' ? 'ok' : r.status === 'down' ? 'bad' : ''}">${r.status || 'unknown'}</span>`], ['enabled', 'On', (r) => yes(r.enabled)]],
    fields: [['name', 'Name'], ['type', 'Type', 'select', [['register', 'Register (username/password)'], ['peer', 'Peer (IP authentication)']]], ['host', 'Provider host / IP'], ['port', 'Port', 'number'], ['transport', 'Transport', 'select', [['udp', 'UDP'], ['tcp', 'TCP'], ['tls', 'TLS']]],
      ['username', 'Username'], ['password', 'Password', 'password'], ['auth_user', 'Auth username (if different)'], ['from_domain', 'From domain'], ['caller_id', 'Default outbound caller ID'], ['codecs', 'Codecs (e.g. PCMA,PCMU,G722)'],
      ['max_channels', 'Max concurrent calls', 'number'], ['t38', 'T.38 fax', 'check'], ['srtp', 'SRTP (encrypted media)', 'check'], ['enabled', 'Enabled', 'check']],
    defaults: { type: 'register', port: 5060, transport: 'udp', codecs: 'PCMA,PCMU,G722', max_channels: 30, t38: 1, enabled: 1 } },
  inbound: { ep: '/api/inbound-routes', title: 'Inbound route', cols: [['name', 'Name'], ['did', 'DID'], ['cid', 'Caller ID'], ['hours_id', 'Hours', (r) => (ui.data.hours || []).find((h) => h.id === r.hours_id)?.name || '24/7'], ['dest_open', 'Open', (r) => destLabel(r.dest_open)], ['dest_closed', 'Closed', (r) => destLabel(r.dest_closed)], ['dnis_label', 'DNIS label'], ['priority', 'Prio']],
    fields: [['name', 'Name'], ['did', 'DID pattern (blank = any)'], ['cid', 'Caller-ID pattern (blank = any)'], ['hours_id', 'Business hours', 'select', () => [['', 'Always open'], ...(ui.data.hours || []).map((h) => [h.id, h.name])]],
      ['dest_open', 'Destination when open', 'dest'], ['dest_closed', 'When closed', 'dest'], ['dest_holiday', 'On holidays', 'dest'], ['dnis_label', 'Label shown to agents (DNIS)'], ['priority', 'Priority', 'number'], ['fax_detect', 'Fax line', 'check'], ['enabled', 'Enabled', 'check']],
    defaults: { priority: 0, enabled: 1 }, help: 'Patterns: X=0-9, Z=1-9, N=2-9, [..] set, . one or more, ! zero or more — or /regex/.' },
  outbound: { ep: '/api/outbound-routes', title: 'Outbound route', cols: [['name', 'Name'], ['pattern', 'Pattern'], ['trunk_ids', 'Trunks', (r) => J(r.trunk_ids, []).map((id) => (ui.data.trunks || []).find((t) => t.id === id)?.name || id).join(' → ') || html`<span class="badge warn">none</span>`],
    ['pin_required', 'PIN', (r) => yes(r.pin_required)], ['emergency', 'Emergency', (r) => yes(r.emergency)], ['roles', 'Roles', (r) => J(r.roles, []).join(', ') || 'all']],
    fields: [['name', 'Name'], ['pattern', 'Dial pattern'], ['trunk_ids', 'Trunks (failover order)', 'multi', () => (ui.data.trunks || []).map((t) => [t.id, t.name])], ['strip', 'Strip leading digits', 'number'], ['prepend', 'Prepend'],
      ['roles', 'Allowed roles (none = all)', 'multi', () => Object.entries(S.constants.ROLES)], ['pin_required', 'Require PIN', 'check'], ['emergency', 'Emergency route (always allowed)', 'check'], ['priority', 'Priority', 'number'], ['enabled', 'Enabled', 'check']],
    defaults: { strip: 0, priority: 0, enabled: 1 } },
  hours: { ep: '/api/business-hours', title: 'Business hours', plural: 'Business hours', cols: [['name', 'Name'], ['schedule', 'Schedule', (r) => Object.entries(J(r.schedule, {})).map(([d, rs]) => `${d} ${rs.map((x) => x.join('–')).join(',')}`).join(' · ')]],
    fields: [['name', 'Name'], ['schedule', 'Weekly schedule', 'week']] },
  holidays: { ep: '/api/holidays', title: 'Holiday', cols: [['name', 'Name'], ['date', 'Date'], ['end_date', 'Until'], ['recurring', 'Every year', (r) => yes(r.recurring)]],
    fields: [['name', 'Name'], ['date', 'Date (YYYY-MM-DD)'], ['end_date', 'Until (optional)'], ['recurring', 'Repeats every year', 'check']] },
  blocklist: { ep: '/api/blocklist', title: 'Block / allow rule', cols: [['kind', 'Rule', (r) => html`<span class="badge ${r.kind === 'block' ? 'bad' : 'ok'}">${r.kind}</span>`], ['direction', 'Direction'], ['pattern', 'Number pattern'], ['note', 'Note']],
    fields: [['kind', 'Rule', 'select', [['block', 'Block'], ['allow', 'Always allow']]], ['direction', 'Direction', 'select', [['in', 'Incoming'], ['out', 'Outgoing'], ['both', 'Both']]], ['pattern', 'Number pattern'], ['note', 'Note']], defaults: { kind: 'block', direction: 'in' } },
  pins: { ep: '/api/pins', title: 'PIN', cols: [['label', 'Label'], ['pin', 'PIN', () => '••••'], ['user_id', 'Owner', (r) => userById(r.user_id)?.name || '—'], ['enabled', 'On', (r) => yes(r.enabled)]],
    fields: [['pin', 'PIN (3–10 digits)'], ['label', 'Label'], ['user_id', 'Owner', 'select', () => [['', '—'], ...S.users.map((u) => [u.id, u.name])]], ['enabled', 'Enabled', 'check']], defaults: { enabled: 1 } },
  speed: { ep: '/api/speed-dials', title: 'Speed dial', cols: [['code', 'Code', (r) => `*99${r.code}`], ['number', 'Number'], ['label', 'Label'], ['owner_id', 'Scope', (r) => (r.owner_id ? userById(r.owner_id)?.name : 'Hospital-wide')]], fields: [['code', 'Code (1–3 digits)'], ['number', 'Number'], ['label', 'Label']] },
  rates: { ep: '/api/rates', title: 'Rate', cols: [['prefix', 'Prefix'], ['label', 'Destination'], ['per_min', 'Per minute', (r) => `${S.currency || '₱'}${Number(r.per_min).toFixed(2)}`], ['connect_fee', 'Connect fee'], ['increment', 'Billing increment (s)']],
    fields: [['prefix', 'Prefix (e.g. +639)'], ['label', 'Destination'], ['per_min', 'Price per minute', 'number'], ['connect_fee', 'Connection fee', 'number'], ['increment', 'Billing increment seconds', 'number']], defaults: { increment: 60, per_min: 0, connect_fee: 0 } },
  devices: { ep: '/api/devices', title: 'IP phone', cols: [['mac', 'MAC'], ['vendor', 'Vendor'], ['model', 'Model'], ['user_id', 'Assigned to', (r) => (userById(r.user_id) ? `${userById(r.user_id).name} (${userById(r.user_id).ext})` : '—')],
    ['registered', 'Registered', (r) => (r.registered ? html`<span class="badge ok">online</span>` : html`<span class="badge">offline</span>`)], ['last_provisioned', 'Provisioned', (r) => (r.last_provisioned ? ago(r.last_provisioned) : 'never')]],
    fields: [['mac', 'MAC address'], ['vendor', 'Vendor', 'select', [['yealink', 'Yealink'], ['grandstream', 'Grandstream'], ['fanvil', 'Fanvil']]], ['model', 'Model'], ['label', 'Location / label'],
      ['user_id', 'Assigned user', 'select', () => [['', '—'], ...S.users.map((u) => [u.id, `${u.name} (${u.ext})`])]], ['blf', 'BLF keys (blank = department colleagues)', 'multi', () => S.users.map((u) => [u.id, `${u.name} (${u.ext})`])]], defaults: { vendor: 'yealink' } },
  webhooks: { ep: '/api/webhooks', title: 'Webhook', cols: [['name', 'Name'], ['url', 'URL'], ['events', 'Events'], ['last_status', 'Last', (r) => (r.last_at ? html`<span class="badge ${r.last_status >= 200 && r.last_status < 300 ? 'ok' : 'bad'}">${r.last_status || 'error'}</span> ${ago(r.last_at)}` : '—')], ['enabled', 'On', (r) => yes(r.enabled)]],
    fields: [['name', 'Name'], ['url', 'Endpoint URL (https://…)'], ['events', 'Events (comma-separated or *)'], ['secret', 'Signing secret (HMAC-SHA256)'], ['enabled', 'Enabled', 'check']], defaults: { events: '*', enabled: 1 },
    help: 'Events: call.started, call.answered, call.ended, qcall.waiting, qcall.answered, qcall.ended, voicemail.new, code.triggered, code.resolved, nursecall.created, nursecall.escalated, message.urgent, fax.received, omni.message, trunk.status. Payloads are signed in the X-CareConnect-Signature header.' },
};
async function loadRes(key) { ui.data[key] = await api(RES[key].ep); }
function resTable(key, extraRowActions = null) {
  const R = RES[key]; const rows = ui.data[key] || [];
  return html`<div class="card"><div class="card-h"><h2>${R.plural || `${R.title}s`}</h2><button class="btn primary sm" data-act="resEdit" data-res="${key}">+ Add</button></div>
    ${R.help ? html`<div class="card-b muted small" style="padding-bottom:0">${R.help}</div>` : ''}
    <div class="table-wrap"><table class="t"><thead><tr>${R.cols.map(([, l]) => html`<th>${l}</th>`)}<th class="r"></th></tr></thead><tbody>
    ${rows.length ? rows.map((r) => html`<tr>${R.cols.map(([k, , f]) => html`<td>${f ? f(r) : r[k] ?? ''}</td>`)}
      <td class="r"><div class="row" style="justify-content:flex-end">${extraRowActions ? extraRowActions(r) : ''}<button class="btn sm" data-act="resEdit" data-res="${key}" data-id="${r.id}">Edit</button><button class="btn sm ghost" data-act="resDel" data-res="${key}" data-id="${r.id}">🗑</button></div></td></tr>`)
    : html`<tr><td colspan="${R.cols.length + 1}">${empty('Nothing configured yet')}</td></tr>`}</tbody></table></div></div>`;
}
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
function fieldInput([k, label, type = 'text', opts], row) {
  const v = row[k];
  const options = typeof opts === 'function' ? opts() : opts || [];
  if (type === 'check') return html`<label class="row" style="grid-column:1/-1"><input type="checkbox" name="${k}" ${v ? 'checked' : ''}> ${label}</label>`;
  if (type === 'select') return html`<label class="f">${label}<select name="${k}">${options.map(([ov, ol]) => html`<option value="${ov}" ${String(v ?? '') === String(ov) ? 'selected' : ''}>${ol}</option>`)}</select></label>`;
  if (type === 'multi') { const sel = J(v, []).map(String); return html`<label class="f" style="grid-column:1/-1">${label}<select name="${k}" multiple size="${Math.min(8, Math.max(3, options.length))}">${options.map(([ov, ol]) => html`<option value="${ov}" ${sel.includes(String(ov)) ? 'selected' : ''}>${ol}</option>`)}</select></label>`; }
  if (type === 'dest') return html`<label class="f" style="grid-column:1/-1">${label}${destInput(k, v)}</label>`;
  if (type === 'week') {
    const s = J(v, {});
    return html`<div style="grid-column:1/-1"><div class="f" style="margin-bottom:6px">${label} <span class="muted small">(leave blank = closed)</span></div><table class="t"><tbody>${DAYS.map((d) => { const r0 = (s[d] || [])[0] || ['', '']; return html`<tr><td style="width:60px">${d.toUpperCase()}</td>
      <td><input type="time" name="wk_${d}_a" value="${r0[0]}"></td><td><input type="time" name="wk_${d}_b" value="${r0[1] === '24:00' ? '23:59' : r0[1]}"></td></tr>`; })}</tbody></table></div>`;
  }
  return html`<label class="f">${label}<input type="${type === 'number' ? 'number' : type === 'password' ? 'password' : 'text'}" name="${k}" value="${type === 'password' && v ? '' : v ?? ''}" ${type === 'number' ? 'step="any"' : ''} ${type === 'password' && v ? 'placeholder="(unchanged)"' : ''}></label>`;
}
function readFields(R, w, row) {
  const f = formData(w); const out = {};
  for (const [k, , type = 'text'] of R.fields) {
    if (type === 'check') out[k] = !!f[k];
    else if (type === 'multi') out[k] = [...w.querySelector(`[name="${k}"]`).selectedOptions].map((o) => (/^\d+$/.test(o.value) ? Number(o.value) : o.value));
    else if (type === 'dest') out[k] = readDest(f, k);
    else if (type === 'week') out[k] = Object.fromEntries(DAYS.filter((d) => f[`wk_${d}_a`] && f[`wk_${d}_b`]).map((d) => [d, [[f[`wk_${d}_a`], f[`wk_${d}_b`] === '23:59' ? '24:00' : f[`wk_${d}_b`]]]]));
    else if (type === 'password') { if (f[k] || !row.id) out[k] = f[k]; }
    else out[k] = f[k];
  }
  return out;
}
ACTIONS.resEdit = (el) => {
  const key = el.dataset.res; const R = RES[key];
  const row = el.dataset.id ? (ui.data[key] || []).find((r) => r.id === Number(el.dataset.id)) : { ...(R.defaults || {}) };
  modal({ title: `${row.id ? 'Edit' : 'New'} ${R.title.toLowerCase()}`, wide: R.fields.length > 6,
    body: html`<form class="form-grid">${R.fields.map((fd) => fieldInput(fd, row))}</form>${R.help ? html`<p class="muted small">${R.help}</p>` : ''}`,
    actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async (w) => {
      const body = readFields(R, w.querySelector('form'), row);
      if (row.id) await put(`${R.ep}/${row.id}`, body); else await post(R.ep, body);
      await loadRes(key); changed('ui'); toast('Saved');
    } }] });
};
ACTIONS.resDel = async (el) => {
  const R = RES[el.dataset.res];
  if (!(await confirmBox(`Delete ${R.title.toLowerCase()}`, 'This cannot be undone.', 'Delete', 'danger'))) return;
  try { await del(`${R.ep}/${el.dataset.id}`); await loadRes(el.dataset.res); changed('ui'); } catch (e) { toastErr(e); }
};

// ======================= settings forms =======================
function settingsCard(title, fields, { note = '', extra = '' } = {}) {
  const s = ui.settings || {};
  const keys = fields.map((f) => f[0]).join(',');
  return html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>${title}</h2></div><div class="card-b">${note ? html`<p class="muted small" style="margin-top:0">${note}</p>` : ''}
    <form data-form="setSave" data-keys="${keys}" class="form-grid">${fields.map(([k, label, type = 'text', opts]) => {
      const v = s[k] ?? '';
      if (type === 'check') return html`<label class="row" style="grid-column:1/-1"><input type="checkbox" name="${k}" value="1" ${v === '1' ? 'checked' : ''}> ${label}</label>`;
      if (type === 'select') return html`<label class="f">${label}<select name="${k}">${opts.map(([ov, ol]) => html`<option value="${ov}" ${String(v) === String(ov) ? 'selected' : ''}>${ol}</option>`)}</select></label>`;
      if (type === 'textarea') return html`<label class="f" style="grid-column:1/-1">${label}<textarea name="${k}">${v}</textarea></label>`;
      return html`<label class="f">${label}<input type="${type}" name="${k}" value="${v}" autocomplete="off"></label>`;
    })}<div style="grid-column:1/-1" class="row"><button class="btn primary">Save</button>${extra}</div></form></div></div>`;
}
FORMS.setSave = async (f, form) => {
  const body = {};
  for (const k of form.dataset.keys.split(',')) { const el = form.querySelector(`[name="${k}"]`); body[k] = el?.type === 'checkbox' ? (el.checked ? '1' : '0') : f[k] ?? ''; }
  ui.settings = await put('/api/settings', body);
  toast('Settings saved'); changed('ui');
};
const loadSettings = async () => { ui.settings = await api('/api/settings'); };

// ======================= PBX & ROUTING =======================
const pbx = {
  title: 'PBX & routing', topics: ['admin'],
  async load() {
    current = pbx;
    const t = ui.tab.pbx || 'gateway';
    await loadSettings();
    if (t === 'gateway') ui.pbx = await api('/api/pbx/status');
    if (['trunks', 'outbound'].includes(t)) { await loadRes('trunks'); if (t === 'outbound') await loadRes('outbound'); }
    if (t === 'inbound') { await Promise.all([loadRes('inbound'), loadRes('hours')]); ui.data.ivr = await api('/api/ivr'); }
    if (t === 'ivr') { ui.data.ivr = await api('/api/ivr'); ui.prompts = await api('/api/prompts'); }
    if (t === 'hours') { await Promise.all([loadRes('hours'), loadRes('holidays')]); ui.movable = await api('/api/holidays/movable'); }
    if (t === 'media') { ui.prompts = await api('/api/prompts'); ui.moh = await api('/api/moh'); }
    if (t === 'screening') await Promise.all([loadRes('blocklist'), loadRes('pins')]);
    if (t === 'speed') await loadRes('speed');
    if (t === 'rates') await loadRes('rates');
    if (t === 'phones') { await loadRes('devices'); ui.prov = await api('/api/provisioning/info'); }
  },
  render() {
    const t = ui.tab.pbx || 'gateway';
    let body = '';
    if (t === 'gateway') {
      const p = ui.pbx || {};
      body = html`<div class="kpis">
          <div class="kpi ${p.mode === 'freeswitch' && !p.connected ? 'alert' : ''}"><div class="l">Media engine</div><div class="v" style="font-size:18px">${p.mode === 'freeswitch' ? 'FreeSWITCH' : 'Browser P2P'}</div><div class="s">${p.mode === 'freeswitch' ? (p.connected ? `connected · ${p.version || ''}` : `not connected${p.lastError ? ` — ${p.lastError}` : ''}`) : 'internal calls only'}</div></div>
          <div class="kpi"><div class="l">SIP registrations</div><div class="v">${p.registrations?.length ?? 0}</div><div class="s">desk phones & softphones</div></div>
          <div class="kpi"><div class="l">Live channels</div><div class="v">${p.channels?.length ?? 0}</div></div></div>
        ${settingsCard('FreeSWITCH gateway', [['media_mode', 'Media mode', 'select', [['p2p', 'Browser peer-to-peer (no PBX server)'], ['freeswitch', 'FreeSWITCH gateway (SIP trunks, IP phones, fax)']]],
          ['fs_host', 'FreeSWITCH host'], ['fs_esl_port', 'Event Socket port', 'number'], ['fs_esl_password', 'Event Socket password', 'password'], ['fs_domain', 'SIP domain'], ['fs_sip_port', 'SIP port', 'number'],
          ['fs_wss_url', 'Verto WebSocket URL (wss://pbx:8082)'], ['fs_media_path', 'Shared media path as seen by FreeSWITCH'], ['public_host', 'Public hostname / IP (NAT)']],
          { note: html`mod_xml_curl must POST to <code class="mono">${location.origin}${p.xml_curl_url || ''}</code> for directory, dialplan and configuration (see deploy/freeswitch).`, extra: html`<button type="button" class="btn" data-act="pbxDo" data-do="reconnect">Reconnect</button><button type="button" class="btn" data-act="pbxDo" data-do="sync">Push trunks to FreeSWITCH</button>` })}
        ${settingsCard('WebRTC network (remote & multi-site)', [['stun_server', 'STUN server'], ['turn_url', 'TURN URL(s)'], ['turn_secret', 'TURN shared secret (coturn REST)', 'password']], { note: 'Time-limited TURN credentials are issued per user, so remote staff and home-based doctors can call through NAT/firewalls.' })}
        <div class="card" style="margin-bottom:16px"><div class="card-h"><h2>FreeSWITCH console</h2><span class="muted small">diagnostic commands only</span></div><div class="card-b">
          <form data-form="pbxCmd" class="row"><input type="text" name="command" placeholder="sofia status · show registrations · show channels · sofia global siptrace on" style="flex:1"><button class="btn">Run</button></form>
          ${ui.pbxOut ? html`<pre class="mono small" style="white-space:pre-wrap;max-height:300px;overflow:auto;background:var(--panel-2);padding:10px;border-radius:8px">${ui.pbxOut}</pre>` : ''}</div></div>
        <div class="card"><div class="card-h"><h2>Registrations</h2></div><div class="table-wrap"><table class="t"><thead><tr><th>Ext</th><th>Device</th><th>IP</th><th>Type</th></tr></thead><tbody>
          ${(p.registrations || []).flatMap((r) => r.devices.map((d) => html`<tr><td class="mono">${r.ext}</td><td>${d.ua}</td><td class="mono">${d.ip || ''}</td><td>${d.kind}</td></tr>`))}</tbody></table></div></div>`;
    } else if (t === 'trunks') body = resTable('trunks');
    else if (t === 'inbound') body = resTable('inbound');
    else if (t === 'outbound') body = html`${resTable('outbound')}${settingsCard('Outbound policy', [['outbound_prefix', 'Outside-line prefix'], ['emergency_numbers', 'Emergency numbers'], ['allowed_country_codes', 'Allowed country codes (without +)'], ['max_calls_per_min', 'Max calls / user / minute', 'number'], ['max_calls_per_day', 'Max calls / user / day', 'number'], ['currency', 'Currency']])}`;
    else if (t === 'ivr') body = ivrList();
    else if (t === 'hours') body = html`${resTable('hours')}<div style="height:16px"></div>${resTable('holidays')}<div style="height:16px"></div>
      ${settingsCard('Movable Philippine holidays (computed automatically)', [['ph_movable_holidays', 'Treat Holy Week and National Heroes Day as holidays', 'check']],
        { note: html`Upcoming: ${(ui.movable || []).map((h) => `${h.name} ${h.date}`).join(' · ')}. Eid’l Fitr / Eid’l Adha and special non-working days are proclaimed yearly — add them as holidays above.` })}`;
    else if (t === 'media') body = mediaTab();
    else if (t === 'screening') body = html`${resTable('blocklist')}<div style="height:16px"></div>${resTable('pins')}`;
    else if (t === 'speed') body = resTable('speed');
    else if (t === 'rates') body = resTable('rates');
    else if (t === 'phones') {
      const pv = ui.prov || {};
      body = html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Auto-provisioning</h2><button class="btn sm" data-act="provRotate">Rotate password</button></div><div class="card-b">
        <p class="muted small" style="margin-top:0">Set DHCP option 66 (or each phone's provisioning URL) to the address below. Phones download their SIP account, BLF keys (department colleagues), phonebook, voicemail key (*97) and Manila time zone.</p>
        <table class="t"><tbody><tr><td>Provisioning URL</td><td class="mono">${pv.url}</td></tr><tr><td>HTTP username</td><td class="mono">${pv.username}</td></tr><tr><td>HTTP password</td><td class="mono">${pv.password}</td></tr><tr><td>SIP server</td><td class="mono">${pv.sip_server}</td></tr>
        <tr><td>Remote phonebook</td><td class="mono">${pv.url}phonebook-yealink.xml · ${pv.url}phonebook-grandstream.xml</td></tr></tbody></table></div></div>${resTable('devices')}`;
    } else if (t === 'telephony') {
      body = html`${settingsCard('Call handling', [['ring_timeout', 'Ring timeout (s)', 'number'], ['voicemail_after', 'Send to voicemail after (s)', 'number'], ['park_timeout', 'Park timeout (s)', 'number'],
        ['autoclip_enabled', 'AutoCLIP — return calls go to the person who called', 'check'], ['autoclip_hours', 'AutoCLIP window (hours)', 'number']])}
        ${settingsCard('Recording & privacy', [['record_internal', 'Record all internal calls', 'check'], ['record_announce', 'Announce recording to callers', 'check'], ['recording_retention_days', 'Keep recordings (days, 0 = forever)', 'number']],
          { note: 'RA 10173: inform parties of recording; keep only as long as needed. Playback and deletion are audited.' })}`;
    }
    return html`${pageHead('PBX & routing', 'Everything a PBX does — trunks, DID/DOD routing, IVR, hours, phones — driven by CareConnect as the brain.')}
      ${tabs('pbx', [['gateway', 'Gateway'], ['trunks', 'SIP trunks'], ['inbound', 'Inbound routes'], ['outbound', 'Outbound routes'], ['ivr', 'IVR menus'], ['hours', 'Hours & holidays'], ['media', 'Prompts & music'], ['screening', 'Block list & PINs'], ['speed', 'Speed dial'], ['rates', 'Call rates'], ['phones', 'IP phones'], ['telephony', 'Call settings']], 'gateway')}${body}`;
  },
};
ACTIONS.pbxDo = async (el) => {
  try {
    if (el.dataset.do === 'reconnect') await post('/api/pbx/reconnect');
    else { const r = await post('/api/pbx/sync-trunks'); ui.pbxOut = r.output; }
    toast('Done'); await pbx.load(); changed('ui');
  } catch (e) { toastErr(e); }
};
FORMS.pbxCmd = async (f) => { const r = await post('/api/pbx/command', f); ui.pbxOut = r.output; changed('ui'); };
ACTIONS.provRotate = async () => { await post('/api/provisioning/rotate'); ui.prov = await api('/api/provisioning/info'); changed('ui'); toast('Provisioning password rotated', 'Update DHCP option 66 credentials on the phones.'); };

// ---- IVR menus ----
const IVR_ACTIONS = [['queue', 'Queue'], ['ext', 'Extension'], ['ringgroup', 'Ring group'], ['ivr', 'Sub-menu'], ['voicemail', 'Voicemail box'], ['dialbyname', 'Dial by name'], ['message', 'Play message'], ['conference', 'Conference'], ['hangup', 'Hang up']];
function ivrList() {
  return html`<div class="card"><div class="card-h"><h2>IVR menus</h2><button class="btn primary sm" data-act="ivrEdit2">+ New menu</button></div><div class="table-wrap"><table class="t"><thead><tr><th>#</th><th>Name</th><th>Greeting</th><th>Keys</th><th></th></tr></thead><tbody>
    ${(ui.data.ivr || []).map((m) => html`<tr><td>${m.id}</td><td><b>${m.name}</b></td><td class="small" style="max-width:380px">${m.greeting}</td>
      <td class="small">${Object.entries(m.options).map(([k, o]) => `${k}: ${o.label || o.action}`).join(' · ')}</td><td class="r"><button class="btn sm" data-act="ivrEdit2" data-id="${m.id}">Edit</button>${m.id !== 1 ? html`<button class="btn sm ghost" data-act="ivrDel" data-id="${m.id}">🗑</button>` : ''}</td></tr>`)}</tbody></table></div></div>`;
}
ACTIONS.ivrEdit2 = (el) => {
  const m = el.dataset.id ? ui.data.ivr.find((x) => x.id === Number(el.dataset.id)) : { name: '', greeting: '', options: {}, default_option: '0', allow_ext: 1, timeout: 5, repeats: 2 };
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '*', '#'];
  modal({ title: m.id ? `Edit IVR — ${m.name}` : 'New IVR menu', wide: true,
    body: html`<form class="stack"><div class="form-grid"><label class="f">Name<input type="text" name="name" value="${m.name}"></label>
      <label class="f">Recorded prompt<select name="prompt_id"><option value="">— text-to-speech greeting —</option>${(ui.prompts || []).map((p) => html`<option value="${p.id}" ${m.prompt_id === p.id ? 'selected' : ''}>${p.name}</option>`)}</select></label>
      <label class="f">Timeout (s)<input type="number" name="timeout" value="${m.timeout}"></label><label class="f">Repeats<input type="number" name="repeats" value="${m.repeats}"></label>
      <label class="f">Default (no input)<select name="default_option">${keys.map((k) => html`<option ${m.default_option === k ? 'selected' : ''}>${k}</option>`)}</select></label>
      <label class="row"><input type="checkbox" name="allow_ext" ${m.allow_ext ? 'checked' : ''}> Callers may dial an extension directly</label></div>
      <label class="f">Greeting (spoken by text-to-speech)<textarea name="greeting">${m.greeting}</textarea></label>
      <div class="table-wrap"><table class="t"><thead><tr><th>Key</th><th>Label</th><th>Action</th><th>Target / message</th></tr></thead><tbody>${keys.map((k) => { const o = m.options[k] || {}; return html`<tr><td class="mono"><b>${k}</b></td>
        <td><input type="text" name="label_${k}" value="${o.label || ''}" placeholder="(unused)"></td>
        <td><select name="action_${k}"><option value="">Unused</option>${IVR_ACTIONS.map(([v, l]) => html`<option value="${v}" ${o.action === v ? 'selected' : ''}>${l}</option>`)}</select></td>
        <td><input type="text" name="target_${k}" value="${o.message || o.target || ''}" placeholder="${'queue id · menu id · ext · text'}"></td></tr>`; })}</tbody></table></div>
      <p class="muted small">Queue ids: ${S.queues.map((q) => `${q.id}=${q.name}`).join(', ')} · Menu ids: ${(ui.data.ivr || []).map((x) => `${x.id}=${x.name}`).join(', ')}</p></form>`,
    actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async (w) => {
      const f = formData(w); const options = {};
      for (const k of keys) { const a = f[`action_${k}`]; if (!a) continue; const tgt = f[`target_${k}`]; options[k] = { label: f[`label_${k}`], action: a, ...(a === 'message' ? { message: tgt } : ['dialbyname', 'hangup'].includes(a) ? {} : { target: tgt }) }; }
      const body = { name: f.name, greeting: f.greeting, prompt_id: f.prompt_id || null, default_option: f.default_option, allow_ext: !!f.allow_ext, timeout: f.timeout, repeats: f.repeats, options };
      if (m.id) await put(`/api/ivr/${m.id}`, body); else await post('/api/ivr', body);
      ui.data.ivr = await api('/api/ivr'); changed('ui'); toast('IVR saved');
    } }] });
};
ACTIONS.ivrDel = async (el) => { if (!(await confirmBox('Delete IVR menu', 'Routes pointing at it will fall back to the main menu.', 'Delete', 'danger'))) return; await del(`/api/ivr/${el.dataset.id}`); ui.data.ivr = await api('/api/ivr'); changed('ui'); };

// ---- prompts & music on hold ----
function mediaTab() {
  const m = ui.moh || { playlists: [], files: [] };
  const pl = m.playlists.find((p) => p.is_default) || m.playlists[0];
  return html`<div class="grid g2">
    <div class="card"><div class="card-h"><h2>Custom prompts</h2><label class="btn sm">⬆ Upload audio<input type="file" accept="audio/*" data-upload="prompt" hidden></label></div><div class="card-b">
      <form data-form="promptTts" class="row"><input type="text" name="name" placeholder="Name" style="width:140px"><input type="text" name="text" placeholder="Text-to-speech prompt" style="flex:1"><button class="btn">Add</button></form></div>
      <div class="table-wrap"><table class="t"><tbody>${(ui.prompts || []).map((p) => html`<tr><td><b>${p.name}</b><div class="muted small">${p.text || ''}</div></td><td>${p.file ? html`<audio controls preload="none" src="/api/media/prompts/${p.file}" style="height:30px;width:200px"></audio>` : html`<button class="btn sm" data-act="ttsSay" data-t="${p.text}">▶ TTS</button>`}</td>
        <td><button class="btn sm ghost" data-act="promptDel" data-id="${p.id}">🗑</button></td></tr>`)}</tbody></table></div></div>
    <div class="card"><div class="card-h"><h2>Music on hold</h2><label class="btn sm">⬆ Upload music<input type="file" accept="audio/*" data-upload="moh" hidden></label></div><div class="card-b">
      ${pl ? html`<form data-form="mohSave" data-id="${pl.id}" class="form-grid"><label class="f">Playback<select name="mode"><option value="order" ${pl.mode === 'order' ? 'selected' : ''}>In order</option><option value="random" ${pl.mode === 'random' ? 'selected' : ''}>Shuffle</option></select></label>
        <label class="f">…or stream URL (internet radio)<input type="text" name="stream_url" value="${pl.stream_url || ''}" placeholder="https://"></label><button class="btn primary">Save</button></form>` : ''}
      <p class="muted small">With no files a soft built-in melody plays. Use only music the hospital is licensed to broadcast.</p></div>
      <div class="table-wrap"><table class="t"><tbody>${m.files.map((f) => html`<tr><td>${f.name}</td><td class="small muted">${bytes(f.size)}</td><td><audio controls preload="none" src="/api/media/moh/${f.file}" style="height:30px;width:200px"></audio></td>
        <td><button class="btn sm ghost" data-act="mohDel" data-id="${f.id}">🗑</button></td></tr>`)}</tbody></table></div></div></div>`;
}
FORMS.promptTts = async (f, form) => { await post('/api/prompts', f); form.reset(); ui.prompts = await api('/api/prompts'); changed('ui'); };
ACTIONS.promptDel = async (el) => { await del(`/api/prompts/${el.dataset.id}`); ui.prompts = await api('/api/prompts'); changed('ui'); };
ACTIONS.ttsSay = (el) => window.ccSpeak?.(el.dataset.t);
ACTIONS.mohDel = async (el) => { await del(`/api/moh/files/${el.dataset.id}`); ui.moh = await api('/api/moh'); changed('ui'); };
FORMS.mohSave = async (f, form) => { const pl = ui.moh.playlists.find((p) => p.id === Number(form.dataset.id)); await put(`/api/moh/${pl.id}`, { name: pl.name, files: pl.files, mode: f.mode, stream_url: f.stream_url }); ui.moh = await api('/api/moh'); toast('Saved'); };
async function handleUpload(inp) {
  const file = inp.files?.[0]; if (!file) return;
  const kind = inp.dataset.upload;
  const url = kind === 'moh' ? '/api/moh/files' : kind === 'prompt' ? '/api/prompts/upload' : kind === 'backup' ? '/api/backups/upload' : kind === 'geo' ? '/api/security/geo' : `/api/import/${kind}`;
  const q = kind === 'moh' || kind === 'prompt' ? `?name=${encodeURIComponent(file.name.replace(/\.[^.]+$/, ''))}&mime=${encodeURIComponent(file.type)}` : '';
  try {
    const r = await fetch(url + q, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Upload failed');
    if (kind === 'users') toast('Import finished', `${j.created} created, ${j.updated} updated${j.errors.length ? `, ${j.errors.length} errors: ${j.errors.slice(0, 3).map((e) => `row ${e.row}: ${e.error}`).join('; ')}` : ''}`, j.errors.length ? 2 : 1);
    else if (kind === 'geo') toast('GeoIP ranges loaded', `${j.ranges} networks`);
    else toast('Uploaded', file.name);
    await current?.load(); changed('ui');
  } catch (e) { toastErr(e); }
}

// ======================= SYSTEM (security · integrations · operations) =======================
const system = {
  title: 'System', topics: ['admin'],
  async load() {
    current = system;
    const t = ui.tab.sys || 'security';
    await loadSettings();
    if (t === 'security') { ui.sec = await api('/api/security/status'); ui.iprules = await api('/api/security/ip-rules'); }
    if (t === 'api') { ui.keys = await api('/api/apikeys'); await loadRes('webhooks'); }
    if (t === 'backup') ui.backups = await api('/api/backups');
    if (t === 'health') ui.health = await api('/api/system/health');
    if (t === 'events') ui.events = await api('/api/events');
    if (t === 'troubleshoot') ui.logs = (await api('/api/troubleshoot/logs')).lines;
  },
  render() {
    const t = ui.tab.sys || 'security';
    let body = '';
    if (t === 'security') {
      const s = ui.sec || {};
      body = html`<div class="kpis">
          <div class="kpi ${s.failed_logins_24h > 20 ? 'warn' : ''}"><div class="l">Failed sign-ins (24h)</div><div class="v">${s.failed_logins_24h ?? 0}</div></div>
          <div class="kpi"><div class="l">Auto-blocked IPs</div><div class="v">${s.auto_blocks ?? 0}</div></div>
          <div class="kpi"><div class="l">Staff with 2FA</div><div class="v">${s.users_2fa ?? 0}/${s.users_total ?? 0}</div></div>
          <div class="kpi ${s.tls ? '' : 'warn'}"><div class="l">Transport</div><div class="v" style="font-size:18px">${s.tls ? 'HTTPS / TLS' : 'HTTP'}</div><div class="s">${s.tls ? 'encrypted' : 'enable TLS for LAN use'}</div></div>
          <div class="kpi"><div class="l">Global blocklist</div><div class="v">${s.global_blocklist?.networks ?? 0}</div><div class="s">${s.global_blocklist?.refreshed ? ago(s.global_blocklist.refreshed) : 'not loaded'}</div></div></div>
        ${(s.locked_accounts || []).length ? html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Locked accounts</h2></div><div class="card-b">${s.locked_accounts.map((u) => html`<div class="row between"><span>${u.name} (${u.username}) until ${dateTime(u.locked_until)}</span><button class="btn sm" data-act="unlock" data-id="${u.id}">Unlock</button></div>`)}</div></div>` : ''}
        ${settingsCard('Password & sign-in policy', [['pw_min_length', 'Minimum length', 'number'], ['pw_require_upper', 'Require uppercase', 'check'], ['pw_require_lower', 'Require lowercase', 'check'], ['pw_require_digit', 'Require number', 'check'], ['pw_require_symbol', 'Require symbol', 'check'],
          ['pw_expiry_days', 'Password expiry (days, 0 = never)', 'number'], ['lockout_attempts', 'Lock account after N failures', 'number'], ['lockout_minutes', 'Lockout minutes', 'number'], ['require_2fa_roles', 'Roles that must use 2FA (e.g. admin,operator)']])}
        ${settingsCard('Network defense', [['autoblock_attempts', 'Auto-block IP after N failures / 10 min', 'number'], ['autoblock_minutes', 'Auto-block duration (min)', 'number'], ['admin_ip_allow', 'Admin access only from (CIDRs, blank = anywhere)'],
          ['blocklist_url', 'Global anti-hacking blocklist URL (e.g. FireHOL level1)'], ['geo_allowed_countries', 'Allowed countries (ISO codes, e.g. PH)']],
          { extra: html`<button type="button" class="btn" data-act="blRefresh">Refresh blocklist</button><label class="btn">⬆ Load GeoIP CSV<input type="file" accept=".csv" data-upload="geo" hidden></label>` })}
        <div class="card"><div class="card-h"><h2>IP rules</h2><span class="muted small">Your IP: ${s.your_ip}${s.your_country ? ` (${s.your_country})` : ''}</span></div><div class="card-b">
          <form data-form="ipAdd" class="form-grid"><label class="f">Rule<select name="kind"><option value="block">Block</option><option value="allow">Allow (bypass blocks)</option></select></label><label class="f">IP or CIDR<input type="text" name="cidr" placeholder="203.0.113.0/24"></label>
            <label class="f">Expires after (hours, blank = never)<input type="number" name="hours"></label><label class="f">Note<input type="text" name="note"></label><button class="btn primary">Add rule</button></form></div>
          <div class="table-wrap"><table class="t"><tbody>${(ui.iprules || []).map((r) => html`<tr><td><span class="badge ${r.kind === 'block' ? 'bad' : 'ok'}">${r.kind}</span></td><td class="mono">${r.cidr}</td><td>${r.note}</td><td><span class="badge">${r.source}</span></td><td>${r.expires ? `until ${dateTime(r.expires)}` : 'permanent'}</td>
            <td class="r"><button class="btn sm ghost" data-act="ipDel" data-id="${r.id}">🗑</button></td></tr>`)}</tbody></table></div></div>`;
    } else if (t === 'api') {
      body = html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>API keys</h2><div class="row"><a class="btn sm" href="/api/v1/openapi.json" target="_blank" rel="noopener">OpenAPI spec</a><a class="btn sm" href="/sdk/careconnect-sdk.js" target="_blank" rel="noopener">JS SDK</a><button class="btn primary sm" data-act="keyNew">+ New key</button></div></div>
          <div class="table-wrap"><table class="t"><thead><tr><th>Name</th><th>Key</th><th>Acts as</th><th>Scopes</th><th>Last used</th><th></th></tr></thead><tbody>${(ui.keys || []).map((k) => html`<tr style="${k.revoked ? 'opacity:.5' : ''}"><td>${k.name}</td><td class="mono">${k.prefix}…</td><td>${k.user_name}</td><td>${J(k.scopes, []).join(', ')}</td><td>${k.last_used ? ago(k.last_used) : 'never'}</td>
            <td class="r">${k.revoked ? html`<span class="badge">revoked</span>` : html`<button class="btn sm ghost" data-act="keyRevoke" data-id="${k.id}">Revoke</button>`}</td></tr>`)}</tbody></table></div></div>
        ${resTable('webhooks', (r) => html`<button class="btn sm" data-act="hookTest" data-id="${r.id}">Test</button>`)}<div style="height:16px"></div>
        ${settingsCard('Protocol interfaces', [['ami_port', 'AMI-compatible manager port (0 = off, e.g. 5038)', 'number'], ['snmp_port', 'SNMP agent UDP port (0 = off, e.g. 1161)', 'number'], ['snmp_community', 'SNMP community', 'password'],
          ['ldap_server_port', 'LDAP phonebook server port (0 = off, e.g. 10389)', 'number'], ['ldap_server_password', 'LDAP phonebook bind password (blank = anonymous)', 'password']],
          { note: 'AMI lets Asterisk/Yeastar-style CTI tools connect (log in with an API key that has the "calls" scope as Secret). SNMP serves health metrics to Zabbix/PRTG. Phones search the LDAP phonebook.' })}`;
    } else if (t === 'integrations') {
      body = html`${settingsCard('Microsoft Entra ID / OIDC single sign-on', [['oidc_issuer', 'Issuer URL (https://login.microsoftonline.com/<tenant>/v2.0)'], ['oidc_client_id', 'Client ID'], ['oidc_client_secret', 'Client secret', 'password'], ['oidc_label', 'Button label'], ['oidc_auto_create', 'Create accounts on first sign-in', 'check']],
          { note: `Redirect URI to register: ${location.origin}/api/auth/oidc/callback` })}
        ${settingsCard('Active Directory / LDAP', [['ldap_url', 'LDAP URL (ldaps://dc.hospital.local)'], ['ldap_auth', 'Allow sign-in with AD password', 'check'], ['ldap_upn_suffix', 'UPN suffix (e.g. @ramosgeneral.local)'], ['ldap_bind_dn', 'Service account DN'], ['ldap_bind_pw', 'Service account password', 'password'], ['ldap_base_dn', 'Base DN'], ['ldap_user_filter', 'User filter']],
          { extra: html`<button type="button" class="btn" data-act="intTest" data-what="ldap">Sync users now</button>` })}
        ${settingsCard('Microsoft Teams', [['teams_webhook_url', 'Teams channel incoming-webhook URL']], { extra: html`<button type="button" class="btn" data-act="intTest" data-what="teams">Send test</button>` })}
        ${settingsCard('SMS gateway', [['sms_provider', 'Provider', 'select', [['', '— off —'], ['semaphore', 'Semaphore (PH)'], ['twilio', 'Twilio'], ['http', 'Generic HTTP']]], ['sms_api_key', 'API key / auth token', 'password'], ['sms_account', 'Account SID (Twilio)'], ['sms_sender', 'Sender name / number'], ['sms_url_template', 'HTTP URL template ({to} {text} {key})']],
          { note: `Inbound SMS webhook: ${location.origin}/hooks/sms. Used for urgent-message fallback to offline staff and the omnichannel inbox.`, extra: html`<button type="button" class="btn" data-act="intTest" data-what="sms">Send test SMS</button>` })}
        ${settingsCard('Viber & Facebook Messenger', [['viber_token', 'Viber bot token', 'password'], ['messenger_page_token', 'Messenger page access token', 'password'], ['messenger_app_secret', 'Meta app secret', 'password'], ['messenger_verify_token', 'Messenger verify token']],
          { note: `Webhooks: ${location.origin}/hooks/viber · ${location.origin}/hooks/messenger`, extra: html`<button type="button" class="btn" data-act="viberHook">Register Viber webhook</button>` })}
        ${settingsCard('Hospital information system', [['hl7_port', 'HL7 v2 MLLP listener port (0 = off, e.g. 2575)', 'number'], ['fhir_base_url', 'FHIR R4 base URL'], ['fhir_token', 'FHIR bearer token', 'password'], ['crm_screenpop_url', 'Screen-pop URL for answered calls ({number} {name} {dnis})']],
          { note: 'ADT^A01/A02/A03/A08 messages keep patient names on rooms, nurse calls and caller lookup. Also accepts HL7 over HTTPS: POST /api/hl7.', extra: html`<button type="button" class="btn" data-act="intTest" data-what="fhir">Test FHIR lookup</button>` })}`;
    } else if (t === 'notify') {
      body = html`${settingsCard('E-mail (SMTP)', [['smtp_host', 'SMTP host (e.g. smtp.office365.com)'], ['smtp_port', 'Port', 'number'], ['smtp_secure', 'Security', 'select', [['starttls', 'STARTTLS'], ['tls', 'TLS (465)'], ['none', 'None']]], ['smtp_user', 'Username'], ['smtp_pass', 'Password', 'password'], ['smtp_from', 'From address']],
          { extra: html`<button type="button" class="btn" data-act="testMail">Send test e-mail</button>` })}
        ${settingsCard('Event notifications', [['notify_emails', 'Send alerts to (comma-separated e-mails)'], ['notify_events', 'Event categories (code, trunk_down, security, backup_failed, disk_low, pbx)'], ['vapid_subject', 'Push contact (mailto:)']])}`;
    } else if (t === 'backup') {
      body = html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Backups</h2><div class="row"><button class="btn primary sm" data-act="backupNow">Back up now</button><label class="btn sm">⬆ Upload backup<input type="file" accept=".db" data-upload="backup" hidden></label></div></div>
          <div class="table-wrap"><table class="t"><tbody>${(ui.backups || []).map((b) => html`<tr><td class="mono">${b.file}</td><td>${dateTime(b.created)}</td><td>${bytes(b.size)}</td>
            <td class="r"><a class="btn sm" href="/api/backups/${encodeURIComponent(b.file)}">⬇ Download</a><button class="btn sm danger" data-act="restore" data-file="${b.file}">Restore</button></td></tr>`)}</tbody></table></div></div>
        ${settingsCard('Schedule, archiving & network drive', [['backup_time', 'Daily backup time (HH:MM)'], ['backup_keep', 'Keep last N backups', 'number'], ['network_drive_path', 'Network drive path (mounted SMB/NFS share)'], ['archive_after_days', 'Archive recordings after (days)', 'number'], ['archive_delete_local', 'Delete local copy after archiving', 'check']],
          { extra: html`<button type="button" class="btn" data-act="ndTest">Test network drive</button><button type="button" class="btn" data-act="archiveNow">Run archive now</button>` })}`;
    } else if (t === 'health') body = healthView();
    else if (t === 'troubleshoot') {
      body = html`<div class="grid g2" style="margin-bottom:16px">
          <div class="card"><div class="card-h"><h2>Network tests</h2></div><div class="card-b stack">
            <form data-form="tsPing" class="row"><input type="text" name="host" placeholder="Host / IP" style="flex:1"><button class="btn">Ping</button></form>
            <form data-form="tsPort" class="row"><input type="text" name="host" placeholder="Host" style="flex:1"><input type="number" name="port" placeholder="Port" style="width:100px"><button class="btn">Test port</button></form>
            <button class="btn" data-act="webrtcTest">Test this browser's WebRTC connectivity</button></div></div>
          <div class="card"><div class="card-h"><h2>Result</h2></div><div class="card-b"><pre class="mono small" style="white-space:pre-wrap;max-height:220px;overflow:auto;margin:0">${ui.tsOut || 'Run a test…'}</pre></div></div></div>
        <div class="card"><div class="card-h"><h2>Server log</h2><button class="btn sm" data-act="admTab" data-group="sys" data-tab="troubleshoot">Refresh</button></div><div class="card-b"><pre class="mono small" style="white-space:pre-wrap;max-height:420px;overflow:auto;margin:0">${(ui.logs || []).join('\n')}</pre></div></div>`;
    } else if (t === 'events') {
      body = html`<div class="card"><div class="table-wrap" style="max-height:640px"><table class="t"><thead><tr><th>Time</th><th>Level</th><th>Category</th><th>Message</th></tr></thead><tbody>
        ${(ui.events || []).map((e) => html`<tr><td class="num">${dateTime(e.ts)}</td><td><span class="badge ${e.level === 'error' ? 'bad' : e.level === 'warn' ? 'warn' : ''}">${e.level}</span></td><td>${e.category}</td><td>${e.message}</td></tr>`)}</tbody></table></div></div>`;
    }
    return html`${pageHead('System', 'Security, integrations and operations.')}
      ${tabs('sys', [['security', 'Security'], ['api', 'API & interfaces'], ['integrations', 'Integrations'], ['notify', 'Notifications'], ['backup', 'Backup & archive'], ['health', 'System health'], ['troubleshoot', 'Troubleshooting'], ['events', 'Event log']], 'security')}${body}`;
  },
};
function spark(points, key, max = 100, color = 'var(--brand)') {
  if (!points.length) return '';
  const W = 300, H = 50;
  const d = points.map((p, i) => `${(i / Math.max(1, points.length - 1)) * W},${H - (Math.min(max, p[key] || 0) / max) * H}`).join(' ');
  return raw(`<svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none" style="height:50px"><polyline fill="none" stroke="${color}" stroke-width="2" points="${d}"/></svg>`);
}
function healthView() {
  const h = ui.health; if (!h) return '';
  const n = h.now; const hist = h.history;
  const card = (l, v, s, k, max, c) => html`<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s}</div>${k ? spark(hist, k, max, c) : ''}</div>`;
  return html`<div class="kpis">${card('CPU', `${n.cpu}%`, `load ${h.host.load.map((x) => x.toFixed(2)).join(' ')}`, 'cpu', 100)}${card('Memory', `${n.mem}%`, `${bytes(h.host.total_mem)} total`, 'mem', 100, '#7c3aed')}
      ${card('Event-loop delay', `${n.loop_ms} ms`, 'server responsiveness', 'loop_ms', 50, '#d97706')}${card('Disk', n.disk_pct != null ? `${n.disk_pct}%` : '—', 'data volume', 'disk_pct', 100, '#dc2626')}
      ${card('Connected consoles', n.clients, `${n.rps} req/s`, 'clients', Math.max(10, ...hist.map((x) => x.clients)), '#16a34a')}
      ${card('PBX', h.pbx?.mode === 'freeswitch' ? (h.pbx.connected ? 'online' : 'offline') : 'P2P', h.pbx?.version || '', null)}
      ${card('Trunks up', `${h.counts.trunks_up}/${h.counts.trunks}`, `${h.counts.calls_24h} calls / 24h`, null)}</div>
    <div class="grid g2"><div class="card"><div class="card-h"><h2>Host</h2></div><div class="card-b"><table class="t"><tbody>
      <tr><td>Hostname</td><td>${h.host.hostname}</td></tr><tr><td>Platform</td><td>${h.host.platform}</td></tr><tr><td>CPU</td><td>${h.host.cpus} × ${h.host.cpu_model}</td></tr>
      <tr><td>Uptime</td><td>${dur(h.host.uptime)}</td></tr><tr><td>CareConnect</td><td>Node ${h.process.node} · up ${dur(h.process.uptime)}</td></tr></tbody></table></div></div>
    <div class="card"><div class="card-h"><h2>Storage</h2></div><div class="card-b"><table class="t"><tbody>${Object.entries(h.storage).map(([k, v]) => html`<tr><td>${k}</td><td class="r">${bytes(v)}</td></tr>`)}</tbody></table></div></div></div>`;
}
setInterval(() => { if (location.hash.startsWith('#/system') && (ui.tab.sys === 'health')) system.load().then(() => changed('ui')).catch(() => {}); }, 15000);

ACTIONS.unlock = async (el) => { await post(`/api/users/${el.dataset.id}/unlock`, {}); await system.load(); changed('ui'); };
ACTIONS.blRefresh = async () => { try { const r = await post('/api/security/blocklist/refresh'); toast('Blocklist refreshed', `${r.count} networks`); await system.load(); changed('ui'); } catch (e) { toastErr(e); } };
FORMS.ipAdd = async (f, form) => { await post('/api/security/ip-rules', f); form.reset(); await system.load(); changed('ui'); };
ACTIONS.ipDel = async (el) => { await del(`/api/security/ip-rules/${el.dataset.id}`); await system.load(); changed('ui'); };
ACTIONS.keyNew = () => modal({ title: 'New API key', body: html`<form class="form-grid"><label class="f">Name<input type="text" name="name" placeholder="e.g. CRM integration"></label>
    <label class="f">Acts as user<select name="user_id">${S.users.map((u) => html`<option value="${u.id}" ${u.id === S.me.id ? 'selected' : ''}>${u.name}</option>`)}</select></label>
    <label class="f" style="grid-column:1/-1">Scopes<select name="scopes" multiple size="4"><option value="read" selected>read</option><option value="write">write</option><option value="calls">calls (click-to-call, AMI)</option><option value="admin">admin</option></select></label>
    <label class="f" style="grid-column:1/-1">Allowed source IPs (CIDRs, optional)<input type="text" name="ip_allow"></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Create', cls: 'primary', onClick: async (w) => {
    const f = formData(w); f.scopes = [...w.querySelector('[name=scopes]').selectedOptions].map((o) => o.value);
    const r = await post('/api/apikeys', f); ui.keys = await api('/api/apikeys'); changed('ui');
    modal({ title: 'API key created', body: html`<p>${r.note}</p><p class="mono" style="word-break:break-all;font-size:15px;background:var(--panel-2);padding:10px;border-radius:8px">${r.key}</p><p class="muted small">Use as: Authorization: Bearer &lt;key&gt;</p>` });
  } }] });
ACTIONS.keyRevoke = async (el) => { if (!(await confirmBox('Revoke key', 'Integrations using it stop working immediately.', 'Revoke', 'danger'))) return; await del(`/api/apikeys/${el.dataset.id}`); ui.keys = await api('/api/apikeys'); changed('ui'); };
ACTIONS.hookTest = async (el) => { try { const r = await post(`/api/webhooks/${el.dataset.id}/test`); toast('Webhook test', `HTTP ${r.last_status}`); await loadRes('webhooks'); changed('ui'); } catch (e) { toastErr(e); } };
ACTIONS.intTest = async (el) => {
  const what = el.dataset.what; let body = {};
  if (what === 'sms') { const to = prompt('Send a test SMS to which mobile number?'); if (!to) return; body = { to }; }
  if (what === 'fhir') { const phone = prompt('Look up which patient phone number?'); if (!phone) return; body = { phone }; }
  try { const r = await post(`/api/integrations/test/${what}`, body); toast('Test succeeded', JSON.stringify(r).slice(0, 200)); } catch (e) { toastErr(e); }
};
ACTIONS.viberHook = async () => { try { const r = await post('/api/integrations/viber/webhook'); toast('Viber', r.status_message || JSON.stringify(r)); } catch (e) { toastErr(e); } };
ACTIONS.testMail = async () => { const to = prompt('Send a test e-mail to:'); if (!to) return; try { await post('/api/troubleshoot/email', { to }); toast('Test e-mail sent'); } catch (e) { toastErr(e); } };
ACTIONS.backupNow = async () => { try { const r = await post('/api/backups'); toast('Backup created', r.file); await system.load(); changed('ui'); } catch (e) { toastErr(e); } };
ACTIONS.restore = (el) => modal({ title: 'Restore backup', body: html`<form class="stack"><p>Restore <b>${el.dataset.file}</b>? The current database is backed up first, then replaced. Everyone's console will reload.</p><label class="f">Type RESTORE to confirm<input type="text" name="confirm"></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Restore', cls: 'danger', onClick: async (w) => { await post('/api/backups/restore', { file: el.dataset.file, confirm: formData(w).confirm }); } }] });
ACTIONS.ndTest = async () => { try { const r = await post('/api/network-drive/test'); toast('Network drive OK', `${r.free_gb} GB free`); } catch (e) { toastErr(e); } };
ACTIONS.archiveNow = async () => { try { const r = await post('/api/archive/run'); toast('Archive complete', `${r.archived} archived, ${r.purged} purged`); } catch (e) { toastErr(e); } };
FORMS.tsPing = async (f) => { ui.tsOut = 'Pinging…'; changed('ui'); ui.tsOut = (await post('/api/troubleshoot/ping', f)).output; changed('ui'); };
FORMS.tsPort = async (f) => { const r = await post('/api/troubleshoot/port', f); ui.tsOut = r.open ? `${f.host}:${f.port} is OPEN (${r.ms} ms)` : `${f.host}:${f.port} is CLOSED — ${r.error}`; changed('ui'); };
ACTIONS.webrtcTest = async () => {
  const pc = new RTCPeerConnection({ iceServers: S.iceServers || [] });
  pc.createDataChannel('t'); const found = [];
  pc.onicecandidate = (e) => { if (e.candidate) found.push(e.candidate.candidate.split(' ')[7]); };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => setTimeout(r, 3000)); pc.close();
  const types = [...new Set(found)];
  ui.tsOut = `ICE servers configured: ${(S.iceServers || []).length}\nCandidate types gathered: ${types.join(', ') || 'none'}\n${types.includes('relay') ? '✔ TURN relay reachable — remote calls will work through firewalls.' : types.includes('srflx') ? '✔ STUN works. Add TURN for strict corporate/mobile networks.' : 'ℹ Host candidates only — fine on the hospital LAN; configure STUN/TURN for remote users.'}`;
  changed('ui');
};

// users admin extras live on the existing Administration page
export function adminExtras() {
  return html`<div class="row wrap" style="margin-bottom:12px"><a class="btn sm" href="/api/export/users">⬇ Export users CSV</a><label class="btn sm">⬆ Import users CSV<input type="file" accept=".csv" data-upload="users" hidden></label>
    <span class="muted small">CSV columns: username, name, ext, role, department, title, email, mobile, password (optional)</span></div>`;
}
document.addEventListener('change', (e) => { const inp = e.target.closest('input[type=file][data-upload]'); if (inp) handleUpload(inp).finally(() => { inp.value = ''; }); });

export const ADMIN_VIEWS = { pbx, system };
export const ADMIN_NAV = [['pbx', 'PBX & routing', 'queue', 'pbx.admin'], ['system', 'System', 'gear', 'settings.admin']];
void deptById;

// CareConnect — Phase 2–5 user views: voicemail, recordings, my settings, contacts, meetings, inbox, fax, callbacks
import { html, $, api, post, put, del, S, can, userById, deptById, presenceOf, initials, dur, since, timeStr, dateTime, ago, toast, toastErr, modal, confirmBox, formData, icon, changed, sounds } from './core.js';
import { ACTIONS, FORMS } from './views.js';
import { dial } from './phone.js';

const ui = {};
const pageHead = (title, sub, right = '') => html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p>${sub}</p>` : ''}</div><div class="row wrap">${right}</div></div>`;
const callBtn = (num, label = 'Call', cls = 'sm') => html`<button class="btn ${cls}" data-act="dial" data-num="${num}">${icon('phone')} ${label}</button>`;
const empty = (t) => html`<div class="empty">${t}</div>`;
const tab = (group, items, def) => { const c = ui[group] || def; return html`<div class="tabs">${items.map(([k, l]) => html`<button class="${c === k ? 'active' : ''}" data-act="tab2" data-group="${group}" data-tab="${k}">${l}</button>`)}</div>`; };
ACTIONS.tab2 = (el) => { ui[el.dataset.group] = el.dataset.tab; const v = VIEWS2[location.hash.slice(2).split('?')[0]]; (v?.load ? v.load() : Promise.resolve()).then(() => changed('ui')).catch(toastErr); };
const upload = async (url, file) => {
  const r = await fetch(url, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Upload failed (${r.status})`);
  return j;
};
const mailboxName = (mb) => (mb.startsWith('user:') ? 'My mailbox' : `${deptById(S.departments.find((d) => `dept:${d.code}` === mb)?.id)?.name || mb} (group)`);

// ======================= VOICEMAIL =======================
const voicemail = {
  title: 'Voicemail', topics: ['voicemail'], refreshOn: ['voicemail'],
  async load() { ui.vms = await api('/api/voicemail'); },
  render() {
    const vms = ui.vms || [];
    return html`${pageHead('Voicemail', 'Personal and department (group) mailboxes. Messages are also e-mailed to you when Voicemail-to-Email is on (My settings). Dial *97 from any phone.')}
      <div class="card">${vms.length ? html`<div class="table-wrap"><table class="t"><thead><tr><th></th><th>From</th><th>Mailbox</th><th>Received</th><th class="r">Length</th><th>Message</th><th class="r"></th></tr></thead><tbody>
        ${vms.map((v) => html`<tr style="${v.heard ? '' : 'font-weight:600'}"><td>${v.heard ? '' : html`<span class="badge info">NEW</span>`}${v.folder === 'saved' ? html`<span class="badge">saved</span>` : ''}</td>
          <td>${v.caller_label || 'Unknown caller'}<div class="muted small">${v.source}</div></td><td class="small">${mailboxName(v.mailbox)}</td><td>${dateTime(v.created)}</td><td class="r num">${dur(v.duration)}</td>
          <td><audio controls preload="none" src="/api/voicemail/${v.id}/audio" style="height:32px;max-width:260px"></audio></td>
          <td class="r"><div class="row" style="justify-content:flex-end">
            ${v.caller_user ? callBtn(userById(v.caller_user)?.ext || '', 'Call back') : ''}
            <button class="btn sm" data-act="vmDo" data-id="${v.id}" data-do="${v.heard ? 'unheard' : 'heard'}">${v.heard ? 'Mark new' : 'Mark heard'}</button>
            <button class="btn sm" data-act="vmDo" data-id="${v.id}" data-do="email">E-mail</button>
            <button class="btn sm" data-act="vmDo" data-id="${v.id}" data-do="save">Save</button>
            <button class="btn sm ghost" data-act="vmDo" data-id="${v.id}" data-do="delete" title="Delete">🗑</button></div></td></tr>`)}
      </tbody></table></div>` : empty('📭 No voicemail')}</div>`;
  },
};
ACTIONS.vmDo = async (el) => {
  const d = el.dataset.do;
  try {
    await post(`/api/voicemail/${el.dataset.id}`, d === 'unheard' ? { action: 'heard', value: false } : { action: d });
    if (d === 'email') toast('Sent to your e-mail');
    await voicemail.load(); changed('voicemail');
  } catch (e) { toastErr(e); }
};

// ======================= RECORDINGS =======================
const recordings = {
  title: 'Recordings', topics: [],
  async load() { ui.recs = await api(`/api/recordings?days=${ui.recDays || 30}`); },
  render() {
    const r = ui.recs || [];
    return html`${pageHead('Call recordings', 'Recorded per policy (Admin → Telephony) or on demand. Every playback is written to the audit trail. Both parties see a recording indicator during the call.',
      html`<select id="rec-days" style="width:150px">${[[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']].map(([v, l]) => html`<option value="${v}" ${(ui.recDays || 30) === v ? 'selected' : ''}>${l}</option>`)}</select>`)}
      <div class="card">${r.length ? html`<div class="table-wrap"><table class="t"><thead><tr><th>When</th><th>Call</th><th>Type</th><th class="r">Length</th><th>Recording</th><th>By</th>${can('settings.admin') ? html`<th></th>` : ''}</tr></thead><tbody>
        ${r.map((x) => html`<tr><td>${dateTime(x.created)}</td><td>${x.from_label || ''} → ${x.to_label || ''}</td><td><span class="badge">${x.kind}</span>${x.archived ? html` <span class="badge">archived</span>` : ''}</td>
          <td class="r num">${dur(x.duration)}</td><td><audio controls preload="none" src="/api/recordings/${x.id}/audio" style="height:32px;max-width:260px"></audio></td><td>${x.by_name || 'PBX'}</td>
          ${can('settings.admin') ? html`<td><button class="btn sm ghost" data-act="recDel" data-id="${x.id}">🗑</button></td>` : ''}</tr>`)}</tbody></table></div>` : empty('No recordings in this period')}</div>`;
  },
  mount(el) { el.addEventListener('change', async (e) => { if (e.target.id === 'rec-days') { ui.recDays = Number(e.target.value); await recordings.load(); changed('ui'); } }); },
};
ACTIONS.recDel = async (el) => { if (!(await confirmBox('Delete recording', 'This permanently deletes the audio file.', 'Delete', 'danger'))) return; try { await del(`/api/recordings/${el.dataset.id}`); await recordings.load(); changed('ui'); } catch (e) { toastErr(e); } };

// ======================= MY SETTINGS =======================
const RING_LABELS = { internal: 'Internal calls', ringgroup: 'Department ring group', oncall: 'On-call line', external: 'Outside / queue', vip: 'VIP / boss', intercom: 'Intercom' };
const RINGTONES = ['classic', 'soft', 'urgent', 'chirp', 'double', 'triple'];
const mySettings = {
  title: 'My settings', topics: [],
  async load() { S.myCfg = await api('/api/me/settings'); ui.mySpeed = await api('/api/speed-dials'); },
  render() {
    const c = S.myCfg || {};
    const f = c.fwd || {};
    const fwdRow = (k, label, help) => html`<tr><td><b>${label}</b><div class="muted small">${help}</div></td>
      <td><input type="checkbox" name="fwd_${k}_on" ${f[k]?.on ? 'checked' : ''}></td><td><input type="text" name="fwd_${k}_to" value="${f[k]?.to || ''}" placeholder="ext, mobile, or vm" maxlength="30"></td></tr>`;
    const others = S.users.filter((u) => u.id !== S.me.id);
    const t = ui.myTab || 'calls';
    return html`${pageHead('My settings', `${S.me.name} · ext ${S.me.ext}`)}
      ${tab('myTab', [['calls', 'Calls & forwarding'], ['voicemail', 'Voicemail'], ['boss', 'Boss / secretary'], ['ring', 'Ringtones'], ['security', 'Security & devices'], ['speed', 'Speed dials']], 'calls')}
      ${t === 'calls' ? html`<form data-form="mySave" class="card"><div class="card-b stack">
        <div class="table-wrap"><table class="t"><thead><tr><th>Forward when…</th><th>On</th><th>Forward to</th></tr></thead><tbody>
          ${fwdRow('always', 'Always', 'Every call goes straight to the destination')}
          ${fwdRow('busy', 'Busy / DND', 'You are on a call (and call waiting is off) or on Do Not Disturb')}
          ${fwdRow('noanswer', 'No answer', `After ${S.settings.ring_timeout || 30}s of ringing`)}
          ${fwdRow('offline', 'Unavailable', 'No CareConnect device or desk phone is online')}</tbody></table></div>
        <label class="row"><input type="checkbox" name="call_waiting" ${c.call_waiting ? 'checked' : ''}> Call waiting — let a second call ring while I'm on a call</label>
        <label class="row"><input type="checkbox" name="intercom" ${c.intercom ? 'checked' : ''}> Accept intercom (auto-answer) calls (*5 + my ext)</label>
        <div class="form-grid"><label class="f">Recording<select name="record_policy">${[['never', 'Never'], ['on_demand', 'On demand (Record button)'], ['always', 'Always record my calls']].map(([v, l]) => html`<option value="${v}" ${c.record_policy === v ? 'selected' : ''}>${l}</option>`)}</select></label>
          <label class="f">E-mail<input type="text" name="email" value="${c.email}" maxlength="120"></label>
          <label class="f">Mobile (forwarding / SMS fallback)<input type="tel" name="mobile" value="${c.mobile}" maxlength="30"></label></div>
        <div><button class="btn primary">Save</button></div></div></form>` : ''}
      ${t === 'voicemail' ? html`<form data-form="mySave" class="card"><div class="card-b stack">
        <label class="row"><input type="checkbox" name="vm_enabled" ${c.vm_enabled ? 'checked' : ''}> Voicemail enabled</label>
        <label class="row"><input type="checkbox" name="vm_email" ${c.vm_email ? 'checked' : ''}> Voicemail to e-mail (sends the audio file to ${c.email || 'your e-mail'})</label>
        <div class="form-grid"><label class="f">Mode<select name="vm_mode"><option value="record" ${c.vm_mode === 'record' ? 'selected' : ''}>Take messages</option><option value="announce" ${c.vm_mode === 'announce' ? 'selected' : ''}>Announcement only (no messages)</option></select></label>
          <label class="f">Voicemail PIN (desk phones, *97)<input type="text" name="vm_pin" value="${c.vm_pin}" inputmode="numeric" maxlength="10"></label></div>
        <label class="f">Greeting (spoken to callers)<textarea name="vm_greeting" maxlength="500" placeholder="You have reached ${S.me.name}. Please leave a message after the tone.">${c.vm_greeting}</textarea></label>
        <div class="row"><button class="btn primary">Save</button><button type="button" class="btn" data-act="ttsPreview">▶ Preview greeting</button></div></div></form>` : ''}
      ${t === 'boss' ? html`<form data-form="mySave" class="card"><div class="card-b stack">
        <p class="muted" style="margin:0">Boss–Secretary: when filtering is on, calls to you ring your secretary first. People on your VIP list always reach you directly.</p>
        <div class="form-grid"><label class="f">Secretary<select name="secretary_id"><option value="">— none —</option>${others.map((u) => html`<option value="${u.id}" ${c.secretary_id === u.id ? 'selected' : ''}>${u.name} (${u.ext})</option>`)}</select></label></div>
        <label class="row"><input type="checkbox" name="boss_filter" ${c.boss_filter ? 'checked' : ''}> Filter my calls through my secretary</label>
        <label class="f">VIP callers (always ring me)<select name="boss_vip" multiple size="8">${others.map((u) => html`<option value="${u.id}" ${(c.boss_vip || []).includes(u.id) ? 'selected' : ''}>${u.name} — ${u.title}</option>`)}</select></label>
        <div><button class="btn primary">Save</button></div></div></form>` : ''}
      ${t === 'ring' ? html`<form data-form="mySave" class="card"><div class="card-b stack"><p class="muted" style="margin:0">Distinctive ringtones tell you who's calling before you look.</p>
        <table class="t"><tbody>${Object.entries(RING_LABELS).map(([k, l]) => html`<tr><td>${l}</td><td><select name="ring_${k}" style="width:160px">${RINGTONES.map((r) => html`<option ${((c.ringtones || {})[k] || '') === r ? 'selected' : ''}>${r}</option>`)}</select></td>
          <td><button type="button" class="btn sm" data-act="ringPreview" data-k="${k}">▶</button></td></tr>`)}</tbody></table>
        <div><button class="btn primary">Save</button></div></div></form>` : ''}
      ${t === 'security' ? html`<div class="grid g2">
        <div class="card"><div class="card-h"><h2>Sign-in security</h2></div><div class="card-b stack">
          <div>Two-factor authentication: ${c.totp_enabled ? html`<span class="badge ok">On</span>` : html`<span class="badge warn">Off</span>`}</div>
          <div class="row">${c.totp_enabled ? html`<button class="btn" data-act="disable2fa">Turn off 2FA</button>` : html`<button class="btn primary" data-act="enable2fa">Set up 2FA</button>`}<button class="btn" data-act="changePw">Change password</button></div></div></div>
        <div class="card"><div class="card-h"><h2>Notifications on this device</h2></div><div class="card-b stack">
          <p class="muted" style="margin:0">Get emergency codes, escalated nurse calls, missed calls and voicemail even when CareConnect is closed. Install it from the browser menu (“Install app” / “Add to Home Screen”) for a desktop or mobile app.</p>
          <div class="row"><button class="btn primary" data-act="enablePush">Enable notifications</button><button class="btn" data-act="testPush">Send test</button></div></div></div>
        <div class="card" style="grid-column:1/-1"><div class="card-h"><h2>Desk phone / SIP app credentials</h2><button class="btn sm" data-act="rotateSip">Generate new password</button></div><div class="card-b">
          <p class="muted" style="margin-top:0">For IP phones or mobile SIP apps (e.g. Linphone, Zoiper) when the FreeSWITCH gateway is enabled. Hospital IT normally provisions desk phones automatically.</p>
          <table class="t"><tbody><tr><td>SIP server</td><td class="mono">${c.sip_server || '—'}</td></tr><tr><td>Domain</td><td class="mono">${c.sip_domain}</td></tr><tr><td>Username / auth ID</td><td class="mono">${c.sip_user}</td></tr>
          <tr><td>Password</td><td class="mono">${ui.showSip ? c.sip_password : '••••••••••'} <button class="btn sm ghost" data-act="showSip">${ui.showSip ? 'Hide' : 'Show'}</button></td></tr></tbody></table></div></div></div>` : ''}
      ${t === 'speed' ? html`<div class="card"><div class="card-h"><h2>Speed dials</h2><span class="muted small">Dial *99 + code</span></div><div class="card-b">
        <form data-form="speedAdd" class="form-grid"><label class="f">Code<input type="text" name="code" maxlength="3" inputmode="numeric"></label><label class="f">Number<input type="text" name="number" maxlength="40"></label><label class="f">Label<input type="text" name="label" maxlength="80"></label><button class="btn primary">Add</button></form></div>
        <div class="table-wrap"><table class="t"><thead><tr><th>Code</th><th>Number</th><th>Label</th><th></th></tr></thead><tbody>${(ui.mySpeed || []).map((s) => html`<tr><td class="mono">*99${s.code}</td><td>${s.number}</td><td>${s.label}${s.owner_id ? '' : html` <span class="badge">hospital-wide</span>`}</td>
          <td class="r">${callBtn(`*99${s.code}`, 'Dial')}${s.owner_id === S.me.id || can('settings.admin') ? html` <button class="btn sm ghost" data-act="speedDel" data-id="${s.id}">🗑</button>` : ''}</td></tr>`)}</tbody></table></div></div>` : ''}`;
  },
};
FORMS.mySave = async (f, form) => {
  const body = {};
  const has = (n) => form.querySelector(`[name="${n}"]`);
  if (has('fwd_always_to')) body.fwd = Object.fromEntries(['always', 'busy', 'noanswer', 'offline'].map((k) => [k, { on: !!f[`fwd_${k}_on`], to: f[`fwd_${k}_to`] || '' }]));
  for (const k of ['call_waiting', 'intercom', 'vm_enabled', 'vm_email', 'boss_filter']) if (has(k)) body[k] = !!f[k];
  for (const k of ['record_policy', 'email', 'mobile', 'vm_mode', 'vm_pin', 'vm_greeting', 'secretary_id']) if (has(k)) body[k] = f[k];
  if (has('boss_vip')) body.boss_vip = [...form.querySelector('[name="boss_vip"]').selectedOptions].map((o) => Number(o.value));
  if (has('ring_internal')) body.ringtones = Object.fromEntries(Object.keys(RING_LABELS).map((k) => [k, f[`ring_${k}`]]));
  await put('/api/me/settings', body);
  S.myCfg = await api('/api/me/settings');
  toast('Settings saved');
};
ACTIONS.ttsPreview = () => window.ccSpeak?.(($('[name=vm_greeting]')?.value) || `You have reached ${S.me.name}. Please leave a message after the tone.`);
ACTIONS.ringPreview = (el) => sounds.ring($(`[name=ring_${el.dataset.k}]`)?.value || 'classic');
ACTIONS.enable2fa = () => window.ccEnroll2fa?.(false);
ACTIONS.disable2fa = () => modal({ title: 'Turn off 2FA', body: html`<form><label class="f">Confirm with your password<input type="password" name="password"></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Turn off', cls: 'danger', onClick: async (w) => { await post('/api/me/2fa/disable', formData(w)); await mySettings.load(); changed('ui'); } }] });
ACTIONS.changePw = () => modal({ title: 'Change password', body: html`<form class="stack"><label class="f">Current password<input type="password" name="current"></label><label class="f">New password<input type="password" name="next"></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Update', cls: 'primary', onClick: async (w) => { await post('/api/me/password', formData(w)); toast('Password changed'); } }] });
ACTIONS.enablePush = async () => { try { await window.ccEnablePush(); toast('Notifications enabled on this device'); } catch (e) { toastErr(e); } };
ACTIONS.testPush = async () => { try { await post('/api/push/test'); toast('Test sent'); } catch (e) { toastErr(e); } };
ACTIONS.showSip = () => { ui.showSip = !ui.showSip; changed('ui'); };
ACTIONS.rotateSip = async () => { if (!(await confirmBox('New SIP password', 'Desk phones and SIP apps using the old password will stop registering until updated (auto-provisioned phones update themselves).', 'Generate'))) return; try { await post('/api/me/sip-password'); await mySettings.load(); ui.showSip = true; changed('ui'); } catch (e) { toastErr(e); } };
FORMS.speedAdd = async (f, form) => { await post('/api/speed-dials', f); form.reset(); ui.mySpeed = await api('/api/speed-dials'); changed('ui'); };
ACTIONS.speedDel = async (el) => { try { await del(`/api/speed-dials/${el.dataset.id}`); ui.mySpeed = await api('/api/speed-dials'); changed('ui'); } catch (e) { toastErr(e); } };

// ======================= CONTACTS (phonebook) =======================
const contacts = {
  title: 'Contacts', topics: [],
  async load() { S.phonebook = await api('/api/phonebook'); },
  render() {
    const q = (ui.pbq || '').toLowerCase();
    const list = (S.phonebook || []).filter((p) => !q || [p.name, p.company, p.number, p.tags].join(' ').toLowerCase().includes(q));
    return html`${pageHead('Contacts', 'Hospital-wide phonebook (also pushed to IP phones) plus your personal contacts. VIP callers ring with priority in queues.',
      html`<input type="search" id="pb-search" placeholder="Search…" value="${ui.pbq || ''}" style="width:200px"><button class="btn primary" data-act="pbEdit">+ Contact</button>
        ${can('users.admin') ? html`<a class="btn" href="/api/export/phonebook">⬇ Export</a><label class="btn">⬆ Import CSV<input type="file" accept=".csv,text/csv" data-import="phonebook" hidden></label>` : ''}`)}
      <div class="card"><div class="table-wrap"><table class="t"><thead><tr><th>Name</th><th>Organisation</th><th>Number</th><th>Mobile</th><th>Tags</th><th class="r"></th></tr></thead><tbody>
      ${list.map((p) => html`<tr><td><b>${p.name}</b> ${p.vip ? html`<span class="badge warn">VIP</span>` : ''} ${p.owner_id ? html`<span class="badge">personal</span>` : ''}</td><td>${p.company}</td><td class="mono">${p.number}</td><td class="mono">${p.mobile || ''}</td><td class="small">${p.tags}</td>
        <td class="r"><div class="row" style="justify-content:flex-end">${callBtn(p.number)}${(p.owner_id === S.me.id || (!p.owner_id && can('phonebook.edit'))) ? html`<button class="btn sm" data-act="pbEdit" data-id="${p.id}">Edit</button><button class="btn sm ghost" data-act="pbDel" data-id="${p.id}">🗑</button>` : ''}</div></td></tr>`)}
      </tbody></table></div></div>`;
  },
  mount(el) {
    el.addEventListener('input', (e) => { if (e.target.id === 'pb-search') { ui.pbq = e.target.value; changed('ui'); } });
    el.addEventListener('change', async (e) => {
      const inp = e.target.closest('[data-import]'); if (!inp?.files?.[0]) return;
      try { const r = await upload(`/api/import/${inp.dataset.import}`, inp.files[0]); toast('Import finished', `${r.created} added, ${r.updated || 0} updated, ${r.errors.length} errors`); await contacts.load(); changed('ui'); } catch (err) { toastErr(err); }
    });
  },
};
ACTIONS.pbEdit = (el) => {
  const p = el.dataset.id ? S.phonebook.find((x) => x.id === Number(el.dataset.id)) : {};
  modal({ title: p.id ? 'Edit contact' : 'New contact', body: html`<form class="form-grid">
    <label class="f">Name<input type="text" name="name" value="${p.name || ''}" maxlength="120"></label><label class="f">Organisation<input type="text" name="company" value="${p.company || ''}"></label>
    <label class="f">Number<input type="tel" name="number" value="${p.number || ''}"></label><label class="f">Mobile<input type="tel" name="mobile" value="${p.mobile || ''}"></label>
    <label class="f">E-mail<input type="text" name="email" value="${p.email || ''}"></label><label class="f">Tags<input type="text" name="tags" value="${p.tags || ''}"></label>
    <label class="row"><input type="checkbox" name="vip" ${p.vip ? 'checked' : ''}> VIP</label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async (w) => { const f = formData(w); f.vip = !!f.vip; if (p.id) await put(`/api/phonebook/${p.id}`, f); else await post('/api/phonebook', f); await contacts.load(); changed('ui'); } }] });
};
ACTIONS.pbDel = async (el) => { try { await del(`/api/phonebook/${el.dataset.id}`); await contacts.load(); changed('ui'); } catch (e) { toastErr(e); } };

// ======================= MEETINGS / TELEMEDICINE =======================
const meetings = {
  title: 'Meetings & telemedicine', topics: ['calls'],
  async load() { ui.rooms = await api('/api/conferences'); },
  render() {
    const live = Object.fromEntries((S.confs || []).map((c) => [c.ext, c]));
    return html`${pageHead('Meetings & telemedicine', 'Audio/video rooms for huddles, case conferences and patient video visits. Patients join with a one-time link — no app or account.',
      can('conference.host') ? html`<button class="btn primary" data-act="roomEdit">+ New room</button>` : '')}
      <div class="grid g3">${(ui.rooms || []).map((r) => { const l = live[r.ext]; return html`<div class="card"><div class="card-h"><div><h3>${r.video ? '🎥' : '🎙️'} ${r.name}</h3><div class="muted small">Dial ${r.ext}${r.pin ? ' · PIN protected' : ''}${r.moderator_pin ? ' · moderator PIN' : ''}</div></div>
          ${l ? html`<span class="badge ok">${l.members.length} in room</span>` : html`<span class="badge">empty</span>`}</div>
        <div class="card-b stack">${l ? html`<div class="small">${l.members.map((m) => m.name).join(', ')} · since ${timeStr(l.started)}</div>` : ''}
          <div class="row wrap">${callBtn(r.ext, 'Join', '')}${can('conference.host') ? html`<button class="btn" data-act="guestLink" data-id="${r.id}">🔗 Patient link</button><button class="btn ghost" data-act="roomEdit" data-id="${r.id}">Edit</button>` : ''}</div></div></div>`; })}</div>`;
  },
};
ACTIONS.guestLink = async (el) => {
  try { const r = await post(`/api/conferences/${el.dataset.id}/guest-link`); const url = `${location.origin}${r.url}`;
    modal({ title: 'Patient invite link', body: html`<p>Send this private link to the patient (SMS, Viber or e-mail). Creating a new link invalidates the previous one.</p><input type="text" readonly value="${url}">`,
      actions: [{ label: 'Close' }, { label: 'Copy link', cls: 'primary', onClick: async () => { await navigator.clipboard.writeText(url); toast('Copied'); } }] });
  } catch (e) { toastErr(e); }
};
ACTIONS.roomEdit = (el) => {
  const r = el.dataset.id ? ui.rooms.find((x) => x.id === Number(el.dataset.id)) : { max_members: 8 };
  modal({ title: r.id ? 'Edit room' : 'New room', body: html`<form class="form-grid">
    <label class="f">Number (75xx)<input type="text" name="ext" value="${r.ext || ''}" maxlength="4"></label><label class="f">Name<input type="text" name="name" value="${r.name || ''}"></label>
    <label class="f">PIN<input type="text" name="pin" value="${r.pin || ''}" inputmode="numeric"></label><label class="f">Moderator PIN<input type="text" name="moderator_pin" value="${r.moderator_pin || ''}" inputmode="numeric"></label>
    <label class="f">Max participants<input type="number" name="max_members" value="${r.max_members}" min="2" max="50"></label>
    <label class="row"><input type="checkbox" name="video" ${r.video ? 'checked' : ''}> Video room</label></form>`,
  actions: [...(r.id ? [{ label: 'Delete', cls: 'danger', onClick: async () => { await del(`/api/conferences/${r.id}`); await meetings.load(); changed('ui'); } }] : []), { label: 'Cancel' },
    { label: 'Save', cls: 'primary', onClick: async (w) => { const f = formData(w); f.video = !!f.video; if (r.id) await put(`/api/conferences/${r.id}`, f); else await post('/api/conferences', f); await meetings.load(); changed('ui'); } }] });
};

// ======================= OMNICHANNEL INBOX =======================
const inbox = {
  title: 'Inbox', topics: ['omni'], refreshOn: ['omni'],
  async load() { ui.convs = await api(`/api/omni?status=${ui.omniStatus || 'open'}`); if (ui.convId) ui.conv = await api(`/api/omni/${ui.convId}`).catch(() => null); },
  render() {
    const cv = ui.conv;
    const chIcon = { sms: '💬', viber: '🟣', messenger: '🔵' };
    return html`${pageHead('Omnichannel inbox', 'Patient and public messages from SMS, Viber and Facebook Messenger in one queue — assign, reply and close.',
      html`<select id="omni-status" style="width:140px">${['open', 'closed'].map((s) => html`<option ${ui.omniStatus === s ? 'selected' : ''}>${s}</option>`)}</select><button class="btn primary" data-act="omniNew">+ New SMS</button>`)}
      <div class="card chat"><div class="chat-list">${(ui.convs || []).length ? ui.convs.map((c) => html`<button class="${ui.convId === c.id ? 'active' : ''}" data-act="omniOpen" data-id="${c.id}">
          <span>${chIcon[c.channel] || '💬'}</span><span class="grow" style="overflow:hidden"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${c.contact_name}</div><div class="muted small" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${c.last || ''}</div></span>
          ${c.unread ? html`<span class="badge solid">${c.unread}</span>` : ''}</button>`) : empty('No conversations')}</div>
        <div class="chat-main">${cv ? html`<div class="card-h"><div><h2>${cv.conversation.contact_name}</h2><div class="muted small">${cv.conversation.channel} · ${cv.conversation.contact}${cv.conversation.assigned_to ? ` · assigned to ${userById(cv.conversation.assigned_to)?.name}` : ''}</div></div>
            <div class="row"><button class="btn sm" data-act="omniDo" data-do="assign">Assign to me</button>${cv.conversation.channel === 'sms' ? callBtn(cv.conversation.contact) : ''}<button class="btn sm" data-act="omniDo" data-do="close">Close</button></div></div>
          <div class="msgs" id="omni-msgs">${cv.messages.map((m) => html`<div class="msg ${m.direction === 'out' ? 'me' : ''}"><div class="meta"><b>${m.direction === 'out' ? m.sender_name || 'Staff' : cv.conversation.contact_name}</b><span>${dateTime(m.created)}</span>${m.status === 'failed' ? html`<span class="badge bad">failed</span>` : ''}</div><div class="body">${m.body}</div></div>`)}</div>
          <form class="composer" data-form="omniReply"><textarea name="text" placeholder="Reply via ${cv.conversation.channel}…" maxlength="1600"></textarea><button class="btn primary">Send</button></form>`
        : empty('Select a conversation')}</div></div>`;
  },
  mount(el) {
    el.addEventListener('change', async (e) => { if (e.target.id === 'omni-status') { ui.omniStatus = e.target.value; ui.convId = null; ui.conv = null; await inbox.load(); changed('ui'); } });
    const m = $('#omni-msgs', el); if (m) m.scrollTop = m.scrollHeight;
  },
};
ACTIONS.omniOpen = async (el) => { ui.convId = Number(el.dataset.id); await inbox.load(); changed('ui'); setTimeout(() => { const m = $('#omni-msgs'); if (m) m.scrollTop = m.scrollHeight; }, 0); };
ACTIONS.omniDo = async (el) => { try { await post(`/api/omni/${ui.convId}`, { action: el.dataset.do }); if (el.dataset.do === 'close') { ui.convId = null; ui.conv = null; } await inbox.load(); changed('ui'); } catch (e) { toastErr(e); } };
FORMS.omniReply = async (f, form) => { if (!f.text.trim()) return; await post(`/api/omni/${ui.convId}`, { text: f.text }); form.reset(); await inbox.load(); changed('ui'); };
ACTIONS.omniNew = () => modal({ title: 'New SMS', body: html`<form class="stack"><label class="f">Mobile number<input type="tel" name="to" placeholder="0917 123 4567"></label><label class="f">Name (optional)<input type="text" name="name"></label><label class="f">Message<textarea name="text" maxlength="1600"></textarea></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Send', cls: 'primary', onClick: async (w) => { const r = await post('/api/omni', formData(w)); ui.convId = r.id; await inbox.load(); changed('ui'); } }] });

// ======================= FAX =======================
const fax = {
  title: 'Fax', topics: ['fax'], refreshOn: ['fax'],
  async load() { ui.faxes = await api('/api/fax'); },
  render() {
    return html`${pageHead('Fax', 'T.38 fax over the SIP trunk (FreeSWITCH gateway). Received faxes are e-mailed to the addressee or the notification list.')}
      ${can('fax.send') ? html`<div class="card" style="margin-bottom:16px"><div class="card-h"><h2>Send a fax</h2></div><div class="card-b"><form data-form="faxSend" class="form-grid">
        <label class="f">Fax number<input type="tel" name="to" placeholder="0459612345"></label><label class="f">Document (TIFF)<input type="file" name="file" accept=".tif,.tiff,image/tiff"></label><button class="btn primary">Send fax</button></form></div></div>` : ''}
      <div class="card"><div class="table-wrap"><table class="t"><thead><tr><th>When</th><th>Direction</th><th>Remote</th><th class="r">Pages</th><th>Status</th><th>By</th><th></th></tr></thead><tbody>
      ${(ui.faxes || []).length ? ui.faxes.map((x) => html`<tr><td>${dateTime(x.created)}</td><td>${x.direction === 'in' ? '📥 Received' : '📤 Sent'}</td><td class="mono">${x.remote || ''}</td><td class="r">${x.pages || 0}</td>
        <td><span class="badge ${x.status === 'failed' ? 'bad' : x.status === 'received' || x.status === 'sent' ? 'ok' : 'info'}">${x.status}</span>${x.error ? html`<div class="muted small">${x.error}</div>` : ''}</td><td>${x.user_name || ''}</td>
        <td>${x.file ? html`<a class="btn sm" href="/api/fax/${x.id}/file">⬇ TIFF</a>` : ''}</td></tr>`) : html`<tr><td colspan="7">${empty('No faxes yet')}</td></tr>`}</tbody></table></div></div>`;
  },
};
FORMS.faxSend = async (f, form) => {
  const file = form.querySelector('[name=file]').files[0];
  if (!file) throw new Error('Choose a TIFF document.');
  const r = await fetch(`/api/fax?to=${encodeURIComponent(f.to)}&mime=${encodeURIComponent(file.type || 'image/tiff')}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
  const j = await r.json(); if (!r.ok) throw new Error(j.error);
  toast(j.status === 'failed' ? 'Fax could not be sent' : 'Fax queued', j.error || f.to, j.status === 'failed' ? 2 : 1);
  form.reset(); await fax.load(); changed('ui');
};

// ======================= CALLBACKS (queue missed-call disposition) =======================
const callbacks = {
  title: 'Callbacks', topics: ['callbacks'], refreshOn: ['callbacks'],
  async load() { ui.cbs = await api(`/api/callbacks?status=${ui.cbStatus || 'open'}`); },
  render() {
    return html`${pageHead('Callbacks', 'Callers who hung up in a queue, or asked to be called back, become tasks here so nobody is forgotten.',
      html`<select id="cb-status" style="width:150px">${[['open', 'Open'], ['done', 'Completed'], ['dismissed', 'Dismissed']].map(([v, l]) => html`<option value="${v}" ${(ui.cbStatus || 'open') === v ? 'selected' : ''}>${l}</option>`)}</select>`)}
      <div class="card"><div class="table-wrap"><table class="t"><thead><tr><th>Caller</th><th>Queue</th><th>Reason</th><th>When</th><th>Assigned</th><th class="r"></th></tr></thead><tbody>
      ${(ui.cbs || []).length ? ui.cbs.map((c) => html`<tr><td><b>${c.name || 'Unknown'}</b><div class="mono small">${c.number}</div></td><td>${c.queue_name || ''}</td><td><span class="badge ${c.reason === 'abandoned' ? 'warn' : 'info'}">${c.reason}</span></td>
        <td>${ago(c.created)}</td><td>${c.assigned_name || '—'}</td><td class="r"><div class="row" style="justify-content:flex-end">${c.status === 'open' ? html`
          <button class="btn sm" data-act="cbDo" data-id="${c.id}" data-do="claim">Claim</button>${callBtn(c.number, 'Call')}
          <button class="btn sm ok" data-act="cbDone" data-id="${c.id}">Done</button><button class="btn sm ghost" data-act="cbDo" data-id="${c.id}" data-do="dismiss">Dismiss</button>` : html`<span class="muted small">${c.disposition || ''}</span>`}</div></td></tr>`) : html`<tr><td colspan="6">${empty('No callbacks 🎉')}</td></tr>`}</tbody></table></div></div>`;
  },
  mount(el) { el.addEventListener('change', async (e) => { if (e.target.id === 'cb-status') { ui.cbStatus = e.target.value; await callbacks.load(); changed('ui'); } }); },
};
ACTIONS.cbDo = async (el) => { try { await post(`/api/callbacks/${el.dataset.id}`, { action: el.dataset.do }); await callbacks.load(); changed('ui'); } catch (e) { toastErr(e); } };
ACTIONS.cbDone = (el) => modal({ title: 'Complete callback', body: html`<form class="stack"><label class="f">Outcome<select name="disposition">${['Called back — resolved', 'No answer', 'Wrong number', 'Left message', 'Appointment booked'].map((d) => html`<option>${d}</option>`)}</select></label><label class="f">Notes<input type="text" name="notes"></label></form>`,
  actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', onClick: async (w) => { await post(`/api/callbacks/${el.dataset.id}`, { action: 'done', ...formData(w) }); await callbacks.load(); changed('ui'); } }] });

// ======================= WALLBOARD (TV display) =======================
const wallboard = {
  title: 'Wallboard', topics: ['codes', 'nursecalls', 'queues', 'presence', 'oncall', 'calls'],
  render() {
    const ward = ui.wallWard || '';
    const ncs = S.nurseCalls.filter((n) => !ward || String(n.dept_id) === ward);
    const waiting = S.queues.reduce((a, q) => a + q.waiting.length, 0);
    const wards = S.departments.filter((d) => S.rooms.some((r) => r.dept_id === d.id));
    const C = S.constants;
    return html`<div class="wall">
      <div class="wall-head"><div><b>${S.hospital}</b> · CareConnect wallboard</div>
        <div class="row"><select id="wall-ward" style="width:220px">${[['', 'All wards'], ...wards.map((w) => [String(w.id), w.name])].map(([v, l]) => html`<option value="${v}" ${ward === v ? 'selected' : ''}>${l}</option>`)}</select>
          <span class="wall-clock" id="wall-clock">${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><a class="btn sm" href="#/dashboard">Exit</a></div></div>
      ${S.codes.length ? html`<div class="wall-codes">${S.codes.map((c) => html`<div class="wall-code" style="background:${C.CODE_TYPES[c.type].color}">🚨 ${C.CODE_TYPES[c.type].label} — ${c.location} · <span data-since="${c.triggered_at}">${since(c.triggered_at)}</span> · ${c.acks.length} responding</div>`)}</div>` : ''}
      <div class="wall-grid">
        <div class="wall-card"><h2>Nurse calls ${ncs.length ? html`<span class="badge solid">${ncs.length}</span>` : ''}</h2>
          ${ncs.length ? ncs.slice(0, 10).map((n) => html`<div class="wall-row ${n.status === 'open' ? `p${n.priority}` : 'ack'}"><span class="wall-big">${n.room}-${n.bed}</span>
            <span class="grow">${C.NURSE_CALL_KINDS[n.kind]?.icon} ${C.NURSE_CALL_KINDS[n.kind]?.label}<div class="small">${n.status === 'acknowledged' ? `${n.ack_name} en route` : n.nurse_name || 'unassigned'}${n.level ? ` · ESCALATED L${n.level}` : ''}</div></span>
            <span class="wall-big mono" data-since="${n.created}" data-late="${S.settings.nc_escalate_l1}">${since(n.created)}</span></div>`) : html`<div class="wall-empty">✅ No open requests</div>`}</div>
        <div class="wall-card"><h2>Callers waiting ${waiting ? html`<span class="badge solid">${waiting}</span>` : ''}</h2>
          ${S.queues.map((q) => { const longest = q.waiting[0]; return html`<div class="wall-row"><span class="dot" style="background:${q.color};width:14px;height:14px"></span><span class="grow">${q.name}<div class="small">${q.members.filter((m) => m.online && m.logged_in).length} agents · SLA today ${q.today.sla_pct}%</div></span>
            <span class="wall-big">${q.waiting.length}</span>${longest ? html`<span class="mono wall-mid ${(Date.now() - longest.entered) / 1000 > q.sla ? 'late' : ''}" data-since="${longest.entered}" data-late="${q.sla}">${since(longest.entered)}</span>` : html`<span class="wall-mid muted">—</span>`}</div>`; })}</div>
        <div class="wall-card"><h2>On call now</h2>${S.oncallNow.map((o) => html`<div class="wall-row"><span class="grow"><b>${o.dept_name}</b><div class="small">${o.name}</div></span><span class="mono wall-mid">8${o.dept_ext}</span></div>`)}</div>
        <div class="wall-card"><h2>Staff online</h2>
          <div class="wall-big" style="font-size:56px">${Object.values(S.presence).filter((p) => p.online).length}<span class="muted" style="font-size:24px"> / ${S.users.length}</span></div>
          <div class="small">${S.activeCalls.filter((c) => c.state === 'active').length} internal calls · ${(S.confs || []).length} meetings · ${(S.parks || []).length} parked</div></div>
      </div></div>`;
  },
  mount(el) { el.addEventListener('change', (e) => { if (e.target.id === 'wall-ward') { ui.wallWard = e.target.value; try { localStorage.setItem('cc.wallWard', ui.wallWard); } catch {} changed('ui'); } }); },
};
try { ui.wallWard = localStorage.getItem('cc.wallWard') || ''; } catch {}
setInterval(() => { const c = document.getElementById('wall-clock'); if (c) c.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }, 10000);

export const VIEWS2 = { wallboard, voicemail, recordings, settings: mySettings, contacts, meetings, inbox, fax, callbacks };
export const NAV2 = [
  ['voicemail', 'Voicemail', 'bell'], ['meetings', 'Meetings & telemed', 'operator'], ['contacts', 'Contacts', 'book'], ['callbacks', 'Callbacks', 'queue', 'queue.answer'],
  ['inbox', 'Omnichannel inbox', 'chat', 'omni.handle'], ['fax', 'Fax', 'book'], ['recordings', 'Recordings', 'mic'], ['settings', 'My settings', 'gear'],
];
void dial; void presenceOf; void initials;

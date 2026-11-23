// CareConnect — FreeSWITCH gateway.
// FreeSWITCH = SIP/RTP/media engine.  CareConnect = brain.
//   • mod_xml_curl → POST /fs/xml : CareConnect returns the user directory (SIP/Verto auth), SIP profiles + trunks,
//     Verto (WebRTC) config, and a freshly computed dialplan for EVERY call.
//   • mod_event_socket (ESL) : CareConnect mirrors registrations/channels/trunks, writes CDR, answers queue calls,
//     click-to-call (CTI), transfers, recordings, voicemail and fax hand-off.
import crypto from 'node:crypto';
import path from 'node:path';
import { all, one, run, insert, getSetting, getNum, setSetting, audit } from '../db.js';
import { bus } from '../bus.js';
import { route, fail, str, int, ipOf } from '../http.js';
import { EslClient } from './esl.js';
import { state, channelOfExt, ringingFor } from './state.js';
import * as F from '../features.js';
import { logEvent } from '../events.js';

let esl = null;
const logRing = []; // recent FreeSWITCH log lines for Troubleshooting
export const fsEnabled = () => getSetting('media_mode') === 'freeswitch';
export const domain = () => getSetting('fs_domain') || 'careconnect.local';
export const gwName = (t) => `trunk_${t.id}`;
const x = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const v = (s) => String(s ?? '').replace(/[,{}\[\]'"\s]/g, '_'); // safe for channel variable values
export const mediaPath = (sub) => path.join(getSetting('fs_media_path') || F.DATA_DIR, sub);

// ======================= connection =======================
export function startFreeswitch() {
  if (esl) { esl.close(); esl = null; }
  state.connected = false;
  if (!getSetting('fs_xml_secret')) setSetting('fs_xml_secret', crypto.randomBytes(18).toString('base64url'));
  if (!fsEnabled()) return null;
  esl = new EslClient({ host: getSetting('fs_host'), port: getNum('fs_esl_port') || 8021, password: getSetting('fs_esl_password') });
  esl.on('ready', async () => {
    state.connected = true; state.connectedAt = Date.now(); state.lastError = null;
    try { state.version = (await esl.api('version')).trim(); } catch {}
    await syncRegistrations().catch(() => {});
    logEvent('info', 'pbx', `Connected to FreeSWITCH ${state.version || ''} at ${getSetting('fs_host')}`);
    pushStatus();
  });
  esl.on('disconnected', () => { state.connected = false; logEvent('error', 'trunk_down', 'Lost connection to FreeSWITCH — outside calls and desk phones are offline'); pushStatus(); });
  esl.on('error', (e) => { state.lastError = e.message; pushStatus(); });
  esl.on('event', (ev) => { try { onEvent(ev); } catch (e) { console.error('[fs event]', e); } });
  esl.on('log', (line) => { logRing.push(line); if (logRing.length > 500) logRing.shift(); });
  esl.connect();
  return esl;
}
export const fsStatus = () => ({
  mode: getSetting('media_mode'), connected: state.connected, lastError: state.lastError, version: state.version, connectedAt: state.connectedAt,
  host: getSetting('fs_host'), registrations: [...state.registrations].reduce((a, [, m]) => a + m.size, 0), channels: state.channels.size,
  wss: getSetting('fs_wss_url') || null,
});
const pushStatus = () => bus.publish('pbx_status', fsStatus(), all("SELECT id FROM users WHERE role='admin'").map((u) => u.id));
export const fsApi = (cmd) => { if (!esl || !state.connected) throw { status: 503, message: 'FreeSWITCH is not connected.' }; return esl.api(cmd); };
export const fsBg = (cmd) => { if (!esl || !state.connected) throw { status: 503, message: 'FreeSWITCH is not connected.' }; return esl.bgapi(cmd, crypto.randomUUID()); };
export const fsLogs = () => logRing.slice(-300);

async function syncRegistrations() {
  const xml = await esl.api('sofia xmlstatus profile internal reg');
  state.registrations.clear();
  for (const m of xml.matchAll(/<registration>([\s\S]*?)<\/registration>/g)) {
    const g = (t) => (new RegExp(`<${t}>([^<]*)</${t}>`).exec(m[1]) || [])[1] || '';
    const ext = g('user').split('@')[0];
    addReg(ext, g('contact'), { ua: g('agent'), ip: g('network-ip'), kind: 'sip' });
  }
}
function addReg(ext, contact, info) {
  if (!ext) return;
  if (!state.registrations.has(ext)) state.registrations.set(ext, new Map());
  state.registrations.get(ext).set(contact || info.ip, { ...info, at: Date.now() });
  const mac = /([0-9a-f]{2}[:-]?){5}[0-9a-f]{2}/i.exec(info.ua || '')?.[0]?.replace(/[:-]/g, '').toLowerCase();
  if (mac) run('UPDATE devices SET registered=1, reg_at=?, user_agent=?, last_ip=? WHERE mac=?', Date.now(), info.ua, info.ip, mac);
  bus.publish('presence_hint', {});
}
function delReg(ext, contact) {
  state.registrations.get(ext)?.delete(contact);
  if (!state.registrations.get(ext)?.size) { state.registrations.delete(ext); run('UPDATE devices SET registered=0 WHERE user_id=(SELECT id FROM users WHERE ext=?)', ext); }
  bus.publish('presence_hint', {});
}

// ======================= events → state / CDR / features =======================
const evVar = (ev, k) => ev[`variable_${k}`];
function onEvent(ev) {
  const name = ev['Event-Name']; const sub = ev['Event-Subclass'];
  const uuid = ev['Unique-ID'];
  if (name === 'CUSTOM') {
    if (sub === 'sofia::register') addReg(ev['from-user'] || ev.username, ev.contact, { ua: ev['user-agent'], ip: ev['network-ip'], kind: 'sip', expires: Number(ev.expires) });
    else if (sub === 'sofia::unregister' || sub === 'sofia::expire') delReg(ev['from-user'] || ev.username, ev.contact);
    else if (sub === 'verto::login') { if (ev.verto_success !== '0') addReg(String(ev.verto_login || '').split('@')[0], `verto:${ev.verto_sessid}`, { ua: 'CareConnect WebRTC (Verto)', ip: ev.verto_client_address, kind: 'verto' }); }
    else if (sub === 'verto::client_disconnect') { for (const [ext, m] of state.registrations) if (m.has(`verto:${ev.verto_sessid}`)) delReg(ext, `verto:${ev.verto_sessid}`); }
    else if (sub === 'sofia::gateway_state') onGateway(ev);
    else if (sub === 'careconnect::queue') onQueueEnter(ev);
    else if (sub === 'spandsp::rxfaxresult' || sub === 'spandsp::txfaxresult') onFax(ev, sub.startsWith('spandsp::rx'));
    return;
  }
  if (name === 'CHANNEL_CREATE') {
    const outboundLeg = ev['Call-Direction'] === 'outbound';
    state.channels.set(uuid, {
      uuid, direction: ev['Call-Direction'], state: outboundLeg ? 'ringing' : 'dialing', created: Date.now(), answered: null,
      ext: outboundLeg ? (evVar(ev, 'dialed_user') || ev['Caller-Callee-ID-Number']) : (ev['Caller-Username'] || ev['Caller-Caller-ID-Number']),
      cid: ev['Caller-Caller-ID-Number'], cidName: ev['Caller-Caller-ID-Name'], dest: ev['Caller-Destination-Number'], context: ev['Caller-Context'],
    });
    bus.publish('presence_hint', {});
  } else if (name === 'CHANNEL_ANSWER' || name === 'CHANNEL_BRIDGE') {
    const c = state.channels.get(uuid); if (c) { c.state = 'active'; c.answered ||= Date.now(); if (ev['Other-Leg-Unique-ID']) c.other = ev['Other-Leg-Unique-ID']; }
    if (name === 'CHANNEL_BRIDGE' && evVar(ev, 'cc_qcall')) onQueueBridge(ev);
    bus.publish('presence_hint', {});
  } else if (name === 'CHANNEL_HOLD' || name === 'CHANNEL_UNHOLD') {
    const c = state.channels.get(uuid); if (c) c.held = name === 'CHANNEL_HOLD';
  } else if (name === 'CHANNEL_HANGUP_COMPLETE') {
    state.channels.delete(uuid);
    if (ev['Call-Direction'] === 'inbound') writeCdr(ev);
    bus.publish('presence_hint', {});
  } else if (name === 'RECORD_STOP') onRecordStop(ev);
}

function onGateway(ev) {
  const id = Number(String(ev.Gateway || '').replace('trunk_', ''));
  if (!id) return;
  const st = /^REGED$|^UP$/.test(ev.State) || ev.Ping_Status === 'UP' ? 'up' : ['FAIL_WAIT', 'UNREGED', 'FAILED', 'DOWN'].includes(ev.State) ? 'down' : String(ev.State || '').toLowerCase();
  const t = one('SELECT * FROM trunks WHERE id=?', id);
  if (!t) return;
  if (t.status !== st) {
    run('UPDATE trunks SET status=?, status_at=? WHERE id=?', st, Date.now(), id);
    F.emit('trunk.status', { trunk: t.name, status: st });
    if (st === 'down') logEvent('error', 'trunk_down', `SIP trunk "${t.name}" is DOWN (${ev.State})`);
    else if (st === 'up') logEvent('info', 'trunk_down', `SIP trunk "${t.name}" is up`);
    bus.publish('trunks', {});
  }
}

let services = null;
const svc = async () => (services ||= await import('../services.js'));
async function onQueueEnter(ev) {
  const s = await svc();
  s.enqueueCall({ queueId: Number(ev.cc_queue || evVar(ev, 'cc_queue')), number: ev['Caller-Caller-ID-Number'], caller: ev['Caller-Caller-ID-Name'],
    fsUuid: ev['Unique-ID'], dnis: evVar(ev, 'cc_dnis'), routeId: Number(evVar(ev, 'cc_route')) || null, ivrPath: evVar(ev, 'cc_ivr_path') || '', source: 'pstn' });
}
async function onQueueBridge(ev) {
  const id = Number(evVar(ev, 'cc_qcall'));
  const q = one('SELECT q.*, qu.record FROM qcalls q JOIN queues qu ON qu.id=q.queue_id WHERE q.id=?', id);
  if (q?.record && q.fs_uuid) {
    const file = path.join(mediaPath('recordings'), `${new Date().toISOString().slice(0, 7)}`, `q${id}-${q.fs_uuid}.wav`);
    await fsApi(`uuid_setvar ${q.fs_uuid} cc_record queue`).catch(() => {});
    await fsApi(`uuid_record ${q.fs_uuid} start ${file}`).catch(() => {});
  }
}
async function onRecordStop(ev) {
  const file = ev['Record-File-Path'];
  const secs = Number(evVar(ev, 'record_seconds') || 0);
  const mailbox = evVar(ev, 'cc_vm_mailbox');
  if (mailbox) {
    if (secs < 1) return;
    F.storeVoicemail({ mailbox, existingFile: file, mime: 'audio/wav', callerLabel: `${ev['Caller-Caller-ID-Name'] || ''} ${ev['Caller-Caller-ID-Number'] || ''}`.trim(), duration: secs, source: 'sip' });
  } else if (evVar(ev, 'cc_record')) {
    F.storeRecording({ existingFile: file, mime: 'audio/wav', callUuid: ev['Unique-ID'], kind: evVar(ev, 'cc_record'), duration: secs });
  }
}
async function onFax(ev, inbound) {
  const ok = ev['fax-success'] === '1';
  if (inbound) {
    const file = evVar(ev, 'cc_fax_file');
    const id = insert('INSERT INTO fax(direction,remote,local,user_id,pages,file,status,created,error,fs_uuid) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'in', ev['fax-remote-station-id'] || ev['Caller-Caller-ID-Number'], evVar(ev, 'cc_did'), Number(evVar(ev, 'cc_fax_user')) || null,
      Number(ev['fax-document-transferred-pages'] || 0), file ? path.basename(file) : null, ok ? 'received' : 'failed', Date.now(), ok ? null : ev['fax-result-text'], ev['Unique-ID']);
    F.emit('fax.received', { id, ok, file, userId: Number(evVar(ev, 'cc_fax_user')) || null });
  } else {
    run('UPDATE fax SET status=?, pages=?, error=? WHERE fs_uuid=? OR id=?', ok ? 'sent' : 'failed', Number(ev['fax-document-transferred-pages'] || 0), ok ? null : ev['fax-result-text'], ev['Unique-ID'], Number(evVar(ev, 'cc_fax_id')) || 0);
  }
  bus.publish('fax', {});
}

function writeCdr(ev) {
  const g = (k) => evVar(ev, k);
  if (g('cc_nocdr')) return;
  const ctx = ev['Caller-Context'];
  const outbound = !!g('cc_outbound');
  const kind = g('cc_kind') || (outbound ? 'outbound' : ctx === 'public' ? 'inbound' : 'internal');
  const start = Number(g('start_epoch') || 0) * 1000 || Date.now();
  const answer = Number(g('answer_epoch') || 0) * 1000 || null;
  const billsec = Number(g('billsec') || 0);
  const cause = ev['Hangup-Cause'];
  const status = billsec > 0 || answer ? 'answered' : cause === 'USER_BUSY' ? 'busy' : cause === 'ORIGINATOR_CANCEL' ? 'cancelled' : g('cc_vm_mailbox') ? 'voicemail' : 'missed';
  const from = one('SELECT * FROM users WHERE ext=?', ev['Caller-Caller-ID-Number'] || '');
  const external = outbound ? g('cc_dialed') : ctx === 'public' ? ev['Caller-Caller-ID-Number'] : null;
  const cost = outbound && billsec ? F.costOf(external, billsec) : 0;
  insert(`INSERT INTO calls(uuid,kind,from_user,from_label,to_label,dialed,started,answered,ended,status,duration,wait,cost,trunk,did,external,fs_uuid,disposition)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  crypto.randomUUID(), kind, from?.id || null, from ? `${from.name} (${from.ext})` : `${ev['Caller-Caller-ID-Name'] || ''} ${ev['Caller-Caller-ID-Number'] || ''}`.trim(),
  g('cc_label') || ev['Caller-Destination-Number'], ev['Caller-Destination-Number'], start, answer, Date.now(), status, billsec,
  Math.round(((answer || Date.now()) - start) / 1000), cost, g('cc_trunk') || null, g('cc_did') || null, external, ev['Unique-ID'], cause !== 'NORMAL_CLEARING' ? cause : null);
  F.emit('call.ended', { uuid: ev['Unique-ID'], status, duration: billsec, kind, external });
  const qid = Number(g('cc_qcall_caller'));
  if (qid) svc().then((s) => s.fsCallerHangup(qid));
  bus.publish('cdr', {});
}

// ======================= control (used by CTI, contact centre, fax) =======================
export async function originateClickToCall(user, dest) {
  const vars = `{origination_caller_id_name='Calling ${v(dest)}',origination_caller_id_number=${v(dest)},sip_auto_answer=true,cc_click2call=1}`;
  await fsBg(`originate ${vars}user/${user.ext}@${domain()} ${v(dest)} XML careconnect`);
  return { id: crypto.randomUUID() };
}
export async function answerQueueCall(qcall, agent) {
  const vars = `{origination_caller_id_name='${v(qcall.caller)}',origination_caller_id_number=${v(qcall.number)},cc_qcall=${qcall.id},cc_kind=queue,cc_nocdr=1}`;
  await fsBg(`originate ${vars}user/${agent.ext}@${domain()} &intercept(${qcall.fs_uuid})`);
}
export const hangupUuid = (uuid, cause = 'NORMAL_CLEARING') => fsApi(`uuid_kill ${uuid} ${cause}`);
export const transferUuid = (uuid, dest, context = 'careconnect') => fsApi(`uuid_transfer ${uuid} ${v(dest)} XML ${context}`);
export const holdUuid = (uuid, off = false) => fsApi(`uuid_hold ${off ? 'off ' : ''}${uuid}`);
export const siptrace = (on) => fsApi(`sofia global siptrace ${on ? 'on' : 'off'}`);
export async function sendFax({ number, file, faxId, user }) {
  const r = F.resolveOutbound(user, number);
  if (!r.trunks.length) throw { status: 400, message: 'No trunk on that route.' };
  const vars = `{fax_ident=${v(getSetting('hospital_name'))},fax_header=${v(getSetting('hospital_name'))},fax_enable_t38=true,fax_enable_t38_request=true,cc_fax_id=${faxId},cc_nocdr=1}`;
  await fsBg(`originate ${vars}sofia/gateway/${gwName(r.trunks[0])}/${v(r.number)} &txfax(${file})`);
}
export async function syncTrunks() {
  await fsApi('reloadxml');
  for (const t of all('SELECT * FROM trunks')) await fsApi(`sofia profile external killgw ${gwName(t)}`).catch(() => {});
  return fsApi('sofia profile external rescan');
}

// ======================= mod_xml_curl =======================
const doc = (inner) => `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<document type="freeswitch/xml">\n${inner}\n</document>`;
export const NOT_FOUND = doc('<section name="result"><result status="not found"/></section>');
const act = (app, data) => `      <action application="${x(app)}"${data !== undefined ? ` data="${x(data)}"` : ''}/>`;
function dialplanDoc(context, actions, name = 'careconnect') {
  return doc(`<section name="dialplan" description="CareConnect">\n  <context name="${x(context)}">\n    <extension name="${x(name)}">\n      <condition field="destination_number" expression="^.*$">\n${actions.join('\n')}\n      </condition>\n    </extension>\n  </context>\n</section>`);
}

// ---- directory: SIP + Verto authentication, caller-ID ----
export function directoryXml(p) {
  if (p.purpose === 'gateways' || p.purpose === 'network-list') return doc(`<section name="directory"><domain name="${x(domain())}"><params/><variables/></domain></section>`);
  const userName = p.user || (p['Event-Name'] === 'REQUEST_PARAMS' && p.user);
  const u = userName ? one('SELECT u.*, d.name AS dept FROM users u LEFT JOIN departments d ON d.id=u.dept_id WHERE u.ext=? AND u.active=1', String(userName)) : null;
  if (!u) return NOT_FOUND;
  return doc(`<section name="directory">
  <domain name="${x(domain())}">
    <params><param name="dial-string" value="{^^:sip_invite_domain=\${dialed_domain}:presence_id=\${dialed_user}@\${dialed_domain}}\${sofia_contact(*/\${dialed_user}@\${dialed_domain})},\${verto_contact(\${dialed_user}@\${dialed_domain})}"/>
      <param name="jsonrpc-allowed-methods" value="verto"/><param name="jsonrpc-allowed-event-channels" value="demo,conference,presence"/></params>
    <groups><group name="default"><users>
      <user id="${x(u.ext)}">
        <params>
          <param name="password" value="${x(u.sip_password)}"/>
          <param name="vm-password" value="${x(u.vm_pin || '')}"/>
        </params>
        <variables>
          <variable name="user_context" value="careconnect"/>
          <variable name="cc_uid" value="${u.id}"/>
          <variable name="effective_caller_id_name" value="${x(u.name)}"/>
          <variable name="effective_caller_id_number" value="${x(u.ext)}"/>
          <variable name="outbound_caller_id_number" value="${x(u.outbound_cid || '')}"/>
          <variable name="callgroup" value="${x(u.dept || '')}"/>
          <variable name="call_timeout" value="${getNum('ring_timeout')}"/>
        </variables>
      </user>
    </users></group></groups>
  </domain>
</section>`);
}

// ---- configuration: sofia.conf (profiles + trunks), verto.conf, acl.conf ----
export function configurationXml(p) {
  const key = p.key_value;
  if (key === 'sofia.conf') {
    const trunks = all('SELECT * FROM trunks WHERE enabled=1');
    const gw = trunks.map((t) => `        <gateway name="${gwName(t)}">
          <param name="realm" value="${x(t.host)}:${t.port || 5060}"/><param name="proxy" value="${x(t.host)}:${t.port || 5060}"/>
          <param name="register" value="${t.type === 'register' ? 'true' : 'false'}"/>
          ${t.username ? `<param name="username" value="${x(t.username)}"/>` : ''}${t.password ? `<param name="password" value="${x(t.password)}"/>` : ''}
          ${t.auth_user ? `<param name="auth-username" value="${x(t.auth_user)}"/>` : ''}
          ${t.from_domain ? `<param name="from-domain" value="${x(t.from_domain)}"/>` : ''}
          <param name="register-transport" value="${x(t.transport || 'udp')}"/><param name="caller-id-in-from" value="true"/>
          <param name="extension-in-contact" value="true"/><param name="context" value="public"/><param name="ping" value="30"/>
          <variables><variable name="cc_trunk" value="${x(t.name)}" direction="inbound"/>
            <variable name="absolute_codec_string" value="${x(t.codecs || 'PCMA,PCMU')}"/>
            ${t.t38 ? '<variable name="fax_enable_t38" value="true"/>' : ''}${t.srtp ? '<variable name="rtp_secure_media" value="mandatory"/>' : ''}</variables>
        </gateway>`).join('\n');
    const sipPort = getNum('fs_sip_port') || 5060;
    return doc(`<section name="configuration"><configuration name="sofia.conf" description="CareConnect SIP profiles">
  <global_settings><param name="log-level" value="0"/><param name="debug-presence" value="0"/></global_settings>
  <profiles>
    <profile name="internal">
      <settings>
        <param name="context" value="careconnect"/><param name="sip-port" value="${sipPort}"/><param name="rtp-ip" value="\$\${local_ip_v4}"/><param name="sip-ip" value="\$\${local_ip_v4}"/>
        <param name="ext-rtp-ip" value="${x(getSetting('public_host') || '$${local_ip_v4}')}"/><param name="ext-sip-ip" value="${x(getSetting('public_host') || '$${local_ip_v4}')}"/>
        <param name="auth-calls" value="true"/><param name="apply-inbound-acl" value="domains"/><param name="force-register-domain" value="${x(domain())}"/>
        <param name="force-subscription-domain" value="${x(domain())}"/><param name="force-register-db-domain" value="${x(domain())}"/>
        <param name="manage-presence" value="true"/><param name="presence-hosts" value="${x(domain())}"/><param name="inbound-codec-prefs" value="OPUS,G722,PCMA,PCMU"/>
        <param name="outbound-codec-prefs" value="OPUS,G722,PCMA,PCMU"/><param name="dtmf-type" value="rfc2833"/><param name="nonce-ttl" value="60"/>
        <param name="multiple-registrations" value="contact"/><param name="tls" value="true"/><param name="tls-sip-port" value="${sipPort + 1}"/>
        <param name="tls-version" value="tlsv1.2"/><param name="rtp-timeout-sec" value="300"/><param name="send-message-query-on-register" value="true"/>
        <param name="auth-subscriptions" value="true"/><param name="disable-transcoding" value="false"/>
      </settings>
    </profile>
    <profile name="external">
      <gateways>
${gw}
      </gateways>
      <settings>
        <param name="context" value="public"/><param name="sip-port" value="5080"/><param name="rtp-ip" value="\$\${local_ip_v4}"/><param name="sip-ip" value="\$\${local_ip_v4}"/>
        <param name="ext-rtp-ip" value="${x(getSetting('public_host') || '$${local_ip_v4}')}"/><param name="ext-sip-ip" value="${x(getSetting('public_host') || '$${local_ip_v4}')}"/>
        <param name="auth-calls" value="false"/><param name="apply-inbound-acl" value="trunks"/><param name="inbound-codec-prefs" value="PCMA,PCMU,G722"/>
        <param name="outbound-codec-prefs" value="PCMA,PCMU,G722"/><param name="dtmf-type" value="rfc2833"/><param name="t38-passthru" value="true"/>
        <param name="manage-presence" value="false"/>
      </settings>
    </profile>
  </profiles>
</configuration></section>`);
  }
  if (key === 'acl.conf') {
    const hosts = all('SELECT host FROM trunks WHERE enabled=1').map((t) => t.host).filter((h) => /^\d+\.\d+\.\d+\.\d+$/.test(h));
    return doc(`<section name="configuration"><configuration name="acl.conf" description="Network Lists"><network-lists>
  <list name="trunks" default="deny">${hosts.map((h) => `<node type="allow" cidr="${h}/32"/>`).join('')}</list>
  <list name="domains" default="deny"><node type="allow" domain="${x(domain())}"/></list>
</network-lists></configuration></section>`);
  }
  if (key === 'verto.conf') {
    const wss = getSetting('fs_wss_url');
    const port = (wss && Number(new URL(wss).port)) || 8082;
    return doc(`<section name="configuration"><configuration name="verto.conf" description="CareConnect WebRTC">
  <settings><param name="debug" value="0"/></settings>
  <profiles><profile name="careconnect">
    <param name="bind-local" value="0.0.0.0:${port}" secure="true"/>
    <param name="force-register-domain" value="${x(domain())}"/><param name="secure-combined" value="\$\${certs_dir}/wss.pem"/>
    <param name="userauth" value="true"/><param name="context" value="careconnect"/><param name="dialplan" value="XML"/>
    <param name="mcast-ip" value="224.1.1.1"/><param name="mcast-port" value="1337"/><param name="rtp-ip" value="\$\${local_ip_v4}"/>
    <param name="ext-rtp-ip" value="${x(getSetting('public_host') || '$${local_ip_v4}')}"/><param name="outbound-codec-string" value="opus,pcmu,pcma"/>
    <param name="inbound-codec-string" value="opus,pcmu,pcma"/><param name="apply-candidate-acl" value="localnet.auto"/><param name="timer-name" value="soft"/>
  </profile></profiles>
</configuration></section>`);
  }
  return NOT_FOUND;
}

// ---- dialplan ----
const tts = (text) => act('speak', `flite|kal|${String(text).replace(/\|/g, ' ')}`);
const promptFile = (promptId, fallbackText) => {
  const p = promptId ? one('SELECT * FROM prompts WHERE id=?', promptId) : null;
  if (p?.file) return path.join(mediaPath('prompts'), p.file);
  return `say:${String(p?.text || fallbackText || '').replace(/[|]/g, ' ')}`;
};
const mohUri = () => {
  const m = one('SELECT * FROM moh WHERE is_default=1') || one('SELECT * FROM moh ORDER BY id LIMIT 1');
  if (m?.stream_url) return m.stream_url.replace(/^https?:/, 'shout:');
  return 'local_stream://moh';
};
const ttsVars = () => [act('set', 'tts_engine=flite'), act('set', 'tts_voice=kal')];

function bridgeTo(uids, { hunt = false, intercom = false } = {}) {
  const users = uids.map((id) => one('SELECT ext FROM users WHERE id=?', id)).filter(Boolean);
  const pre = intercom ? '[sip_auto_answer=true,sip_h_Call-Info=<sip:${domain_name}>;answer-after=0,verto_auto_answer=true]' : hunt ? '[leg_timeout=15]' : '';
  return users.map((u) => `${pre}user/${u.ext}@${domain()}`).join(hunt ? '|' : ',');
}

function vmActions(mailbox, greeting, announceOnly = false) {
  const file = path.join(mediaPath('voicemail'), `vm-\${uuid}.wav`);
  return [act('answer'), act('sleep', '500'), ...ttsVars(), tts(greeting || 'Please leave a message after the tone.'),
    ...(announceOnly ? [act('hangup')] : [act('set', `cc_vm_mailbox=${mailbox}`), act('playback', 'tone_stream://%(500,0,800)'),
      act('set', 'record_waste_resources=true'), act('record', `${file} 120 200 3`), act('hangup')])];
}
function enqueueActions(queueId, extra = {}) {
  const q = one('SELECT * FROM queues WHERE id=?', queueId);
  if (!q) return [act('hangup', 'UNALLOCATED_NUMBER')];
  return [act('answer'), act('sleep', '300'), ...ttsVars(), act('set', `cc_queue=${q.id}`), act('set', `cc_qcall_caller=pending`),
    act('set', `cc_dnis=${v(extra.dnis || q.name)}`), act('set', `cc_route=${extra.routeId || ''}`), act('set', `cc_ivr_path=${v(extra.ivrPath || '')}`),
    act('set', `cc_label=${v(q.name)}`), act('set', 'cc_kind=inbound'),
    act('playback', promptFile(null, `Thank you for calling ${getSetting('hospital_name')}. Please hold, your call will be answered by the next available staff.`)),
    act('event', `Event-Subclass=careconnect::queue,Event-Name=CUSTOM,cc_queue=${q.id}`),
    act('endless_playback', mohUri())];
}
function ivrActions(menuId, ctx) {
  const m = F.ivrMenu(menuId);
  if (!m) return [act('hangup')];
  const maxDigits = m.allow_ext ? 5 : 1;
  return [act('answer'), act('sleep', '500'), ...ttsVars(),
    act('play_and_get_digits', `1 ${maxDigits} ${(m.repeats || 2) + 1} ${(m.timeout || 5) * 1000} # ${promptFile(m.prompt_id, m.greeting)} silence_stream://250 cc_digits \\d+|\\*|# 3000`),
    act('transfer', `ccivr_${m.id}_\${cc_digits} XML ${ctx}`)];
}
function destActions(dest, ctx, meta = {}) {
  if (!dest) return [act('hangup', 'UNALLOCATED_NUMBER')];
  switch (dest.type) {
    case 'ivr': return ivrActions(dest.target, ctx);
    case 'queue': return enqueueActions(dest.target, meta);
    case 'ext': case 'ringgroup': return [act('set', 'cc_external=1'), act('transfer', `${v(dest.target)} XML careconnect`)];
    case 'conference': return [act('transfer', `${v(dest.target)} XML careconnect`)];
    case 'voicemail': { const mb = F.mailboxFor(dest.target); return vmActions(mb, `Please leave a message for ${dest.label || 'us'} after the tone.`); }
    case 'message': return [act('answer'), act('sleep', '300'), ...ttsVars(), tts(dest.message || dest.label || ''), act('hangup')];
    case 'fax': {
      const file = path.join(mediaPath('fax'), `fax-\${uuid}.tif`);
      return [act('answer'), act('set', 'fax_enable_t38=true'), act('set', 'fax_enable_t38_request=true'), act('set', `cc_fax_file=${file}`),
        act('set', `cc_fax_user=${dest.target || ''}`), act('playback', 'silence_stream://2000'), act('rxfax', file), act('hangup')];
    }
    default: return [act('hangup', 'NORMAL_CLEARING')];
  }
}

/** Build the dialplan for one call. p = mod_xml_curl POST params. */
export function dialplanXml(p) {
  const ctx = p['Hunt-Context'] || p['Caller-Context'] || 'careconnect';
  const dest = String(p['Hunt-Destination-Number'] || p['Caller-Destination-Number'] || '');
  const cid = String(p['Caller-Caller-ID-Number'] || '');
  const did = p.variable_cc_did || p['variable_sip_req_user'] || p['variable_sip_to_user'] || dest;

  // ---------- inbound from SIP trunks ----------
  if (ctx === 'public') {
    let m;
    if ((m = /^ccivr_(\d+)_(.*)$/.exec(dest))) {
      const r = F.ivrWalk(Number(m[1]), [m[2].startsWith('#') || m[2].length > 1 ? `#${m[2].replace('#', '')}` : m[2]]);
      if (r.dest.type === 'ivr') return dialplanDoc(ctx, ivrActions(r.dest.target, ctx));
      if (r.dest.type === 'dialbyname') return dialplanDoc(ctx, [...ttsVars(), act('play_and_get_digits', `2 4 3 6000 # say:Enter the first letters of the person's name silence_stream://250 cc_dbn \\d+`), act('transfer', `ccdbn_\${cc_dbn} XML public`)]);
      return dialplanDoc(ctx, [act('set', `cc_ivr_path=${v(r.path.join('>'))}`), ...destActions(r.dest, ctx, { ivrPath: r.path.join('>') })]);
    }
    if ((m = /^ccdbn_(\d+)$/.exec(dest))) {
      const hits = F.dialByName(m[1]);
      if (!hits.length) return dialplanDoc(ctx, [...ttsVars(), tts('No matching name was found.'), act('hangup')]);
      if (hits.length === 1) return dialplanDoc(ctx, [...ttsVars(), tts(`Connecting you to ${hits[0].name}.`), act('transfer', `${hits[0].ext} XML careconnect`)]);
      const list = hits.map((h, i) => `For ${h.name}, press ${i + 1}.`).join(' ');
      return dialplanDoc(ctx, [...ttsVars(), act('play_and_get_digits', `1 1 3 6000 # say:${list} silence_stream://250 cc_pick \\d`), act('transfer', `ccdbnpick_${m[1]}_\${cc_pick} XML public`)]);
    }
    if ((m = /^ccdbnpick_(\d+)_(\d)$/.exec(dest))) {
      const h = F.dialByName(m[1])[Number(m[2]) - 1];
      return dialplanDoc(ctx, h ? [act('transfer', `${h.ext} XML careconnect`)] : [act('hangup')]);
    }
    if ((m = /^ccq_(\d+)$/.exec(dest))) return dialplanDoc(ctx, enqueueActions(Number(m[1])));
    const r = F.resolveInbound({ did, cid });
    if (r.action === 'reject') return dialplanDoc(ctx, [act('set', 'cc_kind=blocked'), act('respond', '603 Declined')]);
    return dialplanDoc(ctx, [act('set', `cc_did=${v(did)}`), act('set', `cc_dnis=${v(r.dnis || did)}`), act('set', `cc_route=${r.route?.id || ''}`),
      act('set', `cc_tc=${r.state}`), act('export', 'cc_did=${cc_did}'), ...destActions(r.dest, ctx, { dnis: r.dnis, routeId: r.route?.id })]);
  }

  // ---------- internal (registered phones + WebRTC) ----------
  const caller = one('SELECT * FROM users WHERE ext=? AND active=1', String(p['variable_user_name'] || p['Caller-Username'] || cid))
    || { id: 0, name: p['Caller-Caller-ID-Name'] || cid || 'Outside caller', ext: cid, role: 'external', dept_id: null };
  const base = [act('set', 'hangup_after_bridge=true'), act('set', 'continue_on_fail=true'), act('set', `call_timeout=${getNum('ring_timeout')}`),
    act('set', 'ringback=${us-ring}'), act('set', 'transfer_ringback=${us-ring}'), act('set', `hold_music=${mohUri()}`)];
  let m;
  if ((m = /^ccfwd_(\d+)_(.*)$/.exec(dest))) { // after a failed bridge to a user
    const u = one('SELECT * FROM users WHERE ext=?', m[1]);
    const disp = m[2];
    if (!u || disp === 'SUCCESS' || disp === 'ORIGINATOR_CANCEL') return dialplanDoc(ctx, [act('hangup')]);
    const fwd = (() => { try { return JSON.parse(u.fwd || '{}'); } catch { return {}; } })();
    const rule = disp === 'USER_BUSY' ? fwd.busy : disp === 'NO_ANSWER' || disp === 'ALLOTTED_TIMEOUT' ? fwd.noanswer : fwd.offline;
    if (rule?.on && rule.to && rule.to !== 'vm') return dialplanDoc(ctx, [...base, act('set', 'cc_kind=forward'), act('transfer', `${v(rule.to)} XML careconnect`)]);
    if (u.vm_enabled) return dialplanDoc(ctx, vmActions(`user:${u.id}`, u.vm_greeting || `${u.name} is not available. Please leave a message after the tone.`, u.vm_mode === 'announce'));
    return dialplanDoc(ctx, [act('respond', disp === 'USER_BUSY' ? '486 Busy Here' : '480 Temporarily Unavailable')]);
  }
  if ((m = /^ccpin_(\d+)_(.+)$/.exec(dest))) return dialplanDoc(ctx, outboundActions(caller, m[2], m[1], base));
  if (dest === '700') return dialplanDoc(ctx, [act('answer'), act('valet_park', 'careconnect auto in 7001 7009')]);
  if (/^700[1-9]$/.test(dest)) return dialplanDoc(ctx, [act('answer'), act('valet_park', `careconnect ${dest}`)]);

  const r = (() => { try { return resolveDialFs(dest, caller); } catch (e) { return { error: 'err', message: e.message }; } })();
  if (r.action === 'outbound') return dialplanDoc(ctx, outboundActions(caller, r.number, null, base));
  if (r.action === 'voicemail') return dialplanDoc(ctx, vmActions(r.mailbox, r.greeting, r.announceOnly));
  if (r.action === 'voicemail_box') {
    const box = all("SELECT * FROM voicemails WHERE mailbox=? AND folder='inbox' ORDER BY heard, created DESC LIMIT 20", r.mailbox);
    const unheard = box.filter((b) => !b.heard).length;
    run("UPDATE voicemails SET heard=1 WHERE mailbox=? AND heard=0", r.mailbox);
    return dialplanDoc(ctx, [act('answer'), act('sleep', '400'), ...ttsVars(), tts(`You have ${unheard} new message${unheard === 1 ? '' : 's'}.`),
      ...box.slice(0, 10).flatMap((b) => [tts(`Message from ${b.caller_label || 'unknown caller'}.`), act('playback', path.join(mediaPath('voicemail'), b.file))]), tts('End of messages. Goodbye.'), act('hangup')]);
  }
  if (r.action === 'conference') {
    const c = r.room;
    return dialplanDoc(ctx, [act('answer'), act('set', 'cc_kind=conference'), act('set', `cc_label=${v(c.name)}`),
      act('conference', `cc${c.ext}@${c.video ? 'video-mcu-stereo' : 'default'}${c.pin ? `+${c.pin}` : ''}${c.record ? '+flags{}' : ''}`)]);
  }
  if (r.action === 'monitor') {
    const ch = channelOfExt(r.agent.ext);
    if (!ch) return dialplanDoc(ctx, [act('answer'), ...ttsVars(), tts(`${r.agent.name} is not on a call.`), act('hangup')]);
    audit(caller.id, `call.monitor_${r.mode}`, r.agent.ext);
    if (r.mode === 'barge') return dialplanDoc(ctx, [act('answer'), act('set', 'cc_kind=monitor'), act('three_way', ch.uuid)]);
    return dialplanDoc(ctx, [act('answer'), act('set', 'cc_kind=monitor'), act('set', 'eavesdrop_enable_dtmf=true'),
      ...(r.mode === 'whisper' ? [act('set', 'eavesdrop_whisper_aleg=true')] : []), act('eavesdrop', ch.uuid)]);
  }
  if (r.action === 'pickup') {
    const ch = r.uuid ? { uuid: r.uuid } : null;
    return dialplanDoc(ctx, ch ? [act('intercept', ch.uuid)] : [act('answer'), ...ttsVars(), tts('There is no call to pick up.'), act('hangup')]);
  }
  if (r.error) {
    const code = { busy: '486 Busy Here', not_found: '404 Not Found', forbidden: '403 Forbidden', offline: '480 Temporarily Unavailable' }[r.error] || '480 Temporarily Unavailable';
    return dialplanDoc(ctx, [act('answer'), act('sleep', '300'), ...ttsVars(), tts(r.message || 'The number you dialed is not available.'), act('respond', code)]);
  }
  // targets: user / ring group / on-call / intercom / secretary
  const single = r.targets.length === 1 && r.toUser;
  const recordAlways = r.toUser?.record_policy === 'always' || caller.record_policy === 'always' || getSetting('record_internal') === '1';
  const recFile = path.join(mediaPath('recordings'), new Date().toISOString().slice(0, 7), '${uuid}.wav');
  const actions = [...base, act('set', `cc_kind=${r.kind}`), act('set', `cc_label=${v(r.label)}`),
    ...(recordAlways ? [act('set', 'cc_record=call'), act('set', 'RECORD_STEREO=true'), act('record_session', recFile)] : []),
    act('bridge', bridgeTo(r.targets, { hunt: r.hunt, intercom: r.kind === 'intercom' }))];
  if (single) actions.push(act('transfer', `ccfwd_${r.toUser.ext}_\${originate_disposition} XML careconnect`));
  else if (r.dept) actions.push(...vmActions(`dept:${r.dept.code}`, `No one in ${r.dept.name} is available. Please leave a message after the tone.`));
  return dialplanDoc(ctx, actions);
}

function outboundActions(caller, number, pin, base) {
  try {
    const r = F.resolveOutbound(caller, number, pin);
    if (!r.trunks.length) return [act('answer'), ...ttsVars(), tts('No outside line is configured for that number.'), act('hangup', 'NO_ROUTE_DESTINATION')];
    const cidNum = caller.outbound_cid || r.trunks[0].caller_id || '';
    const recFile = path.join(mediaPath('recordings'), new Date().toISOString().slice(0, 7), '${uuid}.wav');
    return [...base, act('set', 'cc_outbound=1'), act('set', 'cc_kind=outbound'), act('set', `cc_dialed=${v(r.dialed)}`), act('set', `cc_route=${r.route.id}`),
      act('set', `cc_trunk=${v(r.trunks[0].name)}`), act('set', `cc_label=${v(r.dialed)}${r.emergency ? ' (EMERGENCY)' : ''}`),
      ...(cidNum ? [act('set', `effective_caller_id_number=${v(cidNum)}`)] : []),
      ...(caller.record_policy === 'always' ? [act('set', 'cc_record=call'), act('record_session', recFile)] : []),
      act('bridge', r.trunks.map((t) => `sofia/gateway/${gwName(t)}/${v(r.number)}`).join('|')), act('hangup')];
  } catch (e) {
    if (e.code === 'pin_required') return [act('answer'), ...ttsVars(), act('play_and_get_digits', `3 10 3 7000 # say:${pin ? 'Invalid PIN. ' : ''}Please enter your authorization PIN followed by the pound key. silence_stream://250 cc_pin \\d+`), act('transfer', `ccpin_\${cc_pin}_${v(number)} XML careconnect`)];
    return [act('answer'), ...ttsVars(), tts(e.message || 'This call is not allowed.'), act('respond', '403 Forbidden')];
  }
}

// resolveDial in FreeSWITCH mode: FreeSWITCH decides reachability, CareConnect decides routing.
let tel = null;
export function setTelephony(t) { tel = t; }
function resolveDialFs(dest, caller) {
  const r = tel.resolveDial(dest, caller, { fs: true });
  if (r.action === 'pickup' || dest === '*8' || /^\*\*\d+$/.test(dest)) {
    const exts = dest.startsWith('**') ? [dest.slice(2)] : all('SELECT ext FROM users WHERE dept_id=? AND id<>?', caller.dept_id, caller.id).map((u) => u.ext);
    const ch = ringingFor(exts);
    return { action: 'pickup', uuid: ch?.uuid || null };
  }
  return r;
}

// ======================= HTTP endpoint for mod_xml_curl =======================
route('POST', '/fs/xml', { auth: false, form: true, csrf: false }, ({ req, res, url, body }) => {
  const secret = getSetting('fs_xml_secret');
  const given = url.searchParams.get('secret') || '';
  const okIp = ipOf(req) === getSetting('fs_host') || ipOf(req) === '127.0.0.1' || ipOf(req) === '::1';
  if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret)) || !okIp) {
    res.writeHead(403, { 'Content-Type': 'text/xml' }); res.end(NOT_FOUND); return undefined;
  }
  let xml = NOT_FOUND;
  try {
    if (body.section === 'directory') xml = directoryXml(body);
    else if (body.section === 'configuration') xml = configurationXml(body);
    else if (body.section === 'dialplan') xml = dialplanXml(body);
  } catch (e) { console.error('[fs/xml]', e); xml = NOT_FOUND; }
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(xml);
  return undefined;
});

// ======================= admin API =======================
route('GET', '/api/pbx/status', { perm: 'pbx.admin' }, () => ({ ...fsStatus(), xml_curl_url: `/fs/xml?secret=${getSetting('fs_xml_secret')}`,
  registrations: [...state.registrations].map(([ext, mm]) => ({ ext, devices: [...mm.values()] })), channels: [...state.channels.values()] }));
route('POST', '/api/pbx/reconnect', { perm: 'pbx.admin' }, ({ user, req }) => { startFreeswitch(); audit(user.id, 'pbx.reconnect', '', ipOf(req)); return fsStatus(); });
route('POST', '/api/pbx/command', { perm: 'pbx.admin' }, async ({ user, body, req }) => {
  const cmd = str(body.command, 200);
  const allowed = /^(status|version|sofia (status|xmlstatus)( .*)?|show (channels|calls|registrations|codec)( as json)?|reloadxml|sofia global siptrace (on|off)|sofia profile (internal|external) (rescan|restart|killgw \S+|siptrace (on|off))( reloadxml)?|conference list|valet_info|fsctl loglevel \d|uptime)$/;
  if (!allowed.test(cmd)) fail(400, 'Only read-only / diagnostic FreeSWITCH commands are allowed here.');
  audit(user.id, 'pbx.command', cmd, ipOf(req));
  return { output: await fsApi(cmd) };
});
route('POST', '/api/pbx/sync-trunks', { perm: 'pbx.admin' }, async ({ user, req }) => { audit(user.id, 'pbx.sync_trunks', '', ipOf(req)); return { output: await syncTrunks() }; });
route('GET', '/api/pbx/logs', { perm: 'pbx.admin' }, () => ({ lines: fsLogs() }));

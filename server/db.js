// CareConnect — persistence layer (Node built-in SQLite, zero dependencies)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

let db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS departments(
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  floor TEXT, ext TEXT UNIQUE, kind TEXT DEFAULT 'clinical');
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pw TEXT NOT NULL,
  name TEXT NOT NULL, role TEXT NOT NULL, title TEXT, dept_id INTEGER REFERENCES departments(id),
  ext TEXT UNIQUE, mobile TEXT, status TEXT DEFAULT 'available', active INTEGER DEFAULT 1, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER, expires INTEGER, ip TEXT);
CREATE TABLE IF NOT EXISTS calls(
  id INTEGER PRIMARY KEY, uuid TEXT, kind TEXT, from_user INTEGER, from_label TEXT,
  to_user INTEGER, to_label TEXT, dialed TEXT, queue_id INTEGER,
  started INTEGER, answered INTEGER, ended INTEGER, status TEXT,
  duration INTEGER DEFAULT 0, wait INTEGER DEFAULT 0, disposition TEXT, notes TEXT);
CREATE INDEX IF NOT EXISTS calls_started ON calls(started);
CREATE TABLE IF NOT EXISTS codes(
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, location TEXT, dept_id INTEGER, notes TEXT,
  triggered_by INTEGER, triggered_at INTEGER, status TEXT DEFAULT 'active',
  first_ack INTEGER, resolved_at INTEGER, resolved_by INTEGER, outcome TEXT);
CREATE TABLE IF NOT EXISTS code_acks(
  code_id INTEGER, user_id INTEGER, ts INTEGER, PRIMARY KEY(code_id, user_id));
CREATE TABLE IF NOT EXISTS rooms(
  id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL, room TEXT UNIQUE NOT NULL,
  beds TEXT DEFAULT 'A', nurse_id INTEGER);
CREATE TABLE IF NOT EXISTS nurse_calls(
  id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL, bed TEXT, kind TEXT, priority INTEGER,
  source TEXT, created INTEGER, level INTEGER DEFAULT 0, ack_at INTEGER, ack_by INTEGER,
  resolved_at INTEGER, resolved_by INTEGER, status TEXT DEFAULT 'open');
CREATE INDEX IF NOT EXISTS nc_created ON nurse_calls(created);
CREATE TABLE IF NOT EXISTS queues(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, ext TEXT UNIQUE, dept_id INTEGER,
  sla INTEGER DEFAULT 20, priority INTEGER DEFAULT 0, color TEXT);
CREATE TABLE IF NOT EXISTS queue_members(
  queue_id INTEGER, user_id INTEGER, logged_in INTEGER DEFAULT 1, PRIMARY KEY(queue_id, user_id));
CREATE TABLE IF NOT EXISTS qcalls(
  id INTEGER PRIMARY KEY, queue_id INTEGER, number TEXT, caller TEXT, ivr_path TEXT,
  entered INTEGER, agent_id INTEGER, answered INTEGER, ended INTEGER,
  status TEXT DEFAULT 'waiting', disposition TEXT, notes TEXT, sla_breached INTEGER DEFAULT 0, source TEXT);
CREATE INDEX IF NOT EXISTS qcalls_entered ON qcalls(entered);
CREATE TABLE IF NOT EXISTS ivr(
  id INTEGER PRIMARY KEY, name TEXT, number TEXT, greeting TEXT, options TEXT, default_option TEXT);
CREATE TABLE IF NOT EXISTS oncall(
  id INTEGER PRIMARY KEY, dept_id INTEGER, user_id INTEGER, starts INTEGER, ends INTEGER, label TEXT);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, channel TEXT NOT NULL, sender_id INTEGER, body TEXT NOT NULL,
  priority TEXT DEFAULT 'normal', created INTEGER);
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, id);
CREATE TABLE IF NOT EXISTS message_acks(
  message_id INTEGER, user_id INTEGER, ts INTEGER, PRIMARY KEY(message_id, user_id));
CREATE TABLE IF NOT EXISTS pages(
  id INTEGER PRIMARY KEY, sender_id INTEGER, zone TEXT, message TEXT, priority TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY, ts INTEGER, user_id INTEGER, action TEXT, detail TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`;

const clean = (args) => args.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

export function initDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  migrate();
  dbFile = file;
  return db;
}
let dbFile;
export const dbPath = () => dbFile;
export const rawDb = () => db;
/** Close and reopen (used by restore). */
export function reopenDb() { try { db.close(); } catch {} return initDb(dbFile); }

// ---- schema v2: Yeastar-parity + hospital features ----
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS voicemails(id INTEGER PRIMARY KEY, mailbox TEXT NOT NULL, caller_user INTEGER, caller_label TEXT,
  created INTEGER, duration INTEGER DEFAULT 0, file TEXT, mime TEXT, heard INTEGER DEFAULT 0, folder TEXT DEFAULT 'inbox', source TEXT);
CREATE INDEX IF NOT EXISTS vm_box ON voicemails(mailbox, created);
CREATE TABLE IF NOT EXISTS recordings(id INTEGER PRIMARY KEY, call_uuid TEXT, call_id INTEGER, file TEXT, mime TEXT, created INTEGER,
  duration INTEGER DEFAULT 0, by_user INTEGER, kind TEXT, archived INTEGER DEFAULT 0, size INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS conferences(id INTEGER PRIMARY KEY, ext TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pin TEXT, moderator_pin TEXT,
  video INTEGER DEFAULT 0, max_members INTEGER DEFAULT 8, guest_token TEXT, record INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS speed_dials(id INTEGER PRIMARY KEY, owner_id INTEGER, code TEXT NOT NULL, number TEXT NOT NULL, label TEXT);
CREATE TABLE IF NOT EXISTS phonebook(id INTEGER PRIMARY KEY, owner_id INTEGER, name TEXT NOT NULL, company TEXT, number TEXT NOT NULL,
  mobile TEXT, email TEXT, tags TEXT, vip INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS blocklist(id INTEGER PRIMARY KEY, kind TEXT DEFAULT 'block', direction TEXT DEFAULT 'in', pattern TEXT NOT NULL, note TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS pins(id INTEGER PRIMARY KEY, pin TEXT NOT NULL, user_id INTEGER, label TEXT, enabled INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS business_hours(id INTEGER PRIMARY KEY, name TEXT NOT NULL, schedule TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS holidays(id INTEGER PRIMARY KEY, name TEXT NOT NULL, date TEXT NOT NULL, end_date TEXT, recurring INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS prompts(id INTEGER PRIMARY KEY, name TEXT NOT NULL, text TEXT, file TEXT, mime TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS moh(id INTEGER PRIMARY KEY, name TEXT NOT NULL, files TEXT DEFAULT '[]', mode TEXT DEFAULT 'order', stream_url TEXT, is_default INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS moh_files(id INTEGER PRIMARY KEY, name TEXT, file TEXT, mime TEXT, size INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS trunks(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, type TEXT DEFAULT 'register', host TEXT, port INTEGER DEFAULT 5060,
  transport TEXT DEFAULT 'udp', username TEXT, password TEXT, auth_user TEXT, from_domain TEXT, caller_id TEXT, codecs TEXT DEFAULT 'PCMA,PCMU,G722',
  max_channels INTEGER DEFAULT 30, enabled INTEGER DEFAULT 1, t38 INTEGER DEFAULT 1, srtp INTEGER DEFAULT 0, status TEXT, status_at INTEGER);
CREATE TABLE IF NOT EXISTS inbound_routes(id INTEGER PRIMARY KEY, name TEXT NOT NULL, did TEXT, cid TEXT, hours_id INTEGER,
  dest_open TEXT NOT NULL, dest_closed TEXT, dest_holiday TEXT, priority INTEGER DEFAULT 0, dnis_label TEXT, fax_detect INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS outbound_routes(id INTEGER PRIMARY KEY, name TEXT NOT NULL, pattern TEXT NOT NULL, trunk_ids TEXT DEFAULT '[]',
  strip INTEGER DEFAULT 0, prepend TEXT, roles TEXT, pin_required INTEGER DEFAULT 0, emergency INTEGER DEFAULT 0, priority INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS rates(id INTEGER PRIMARY KEY, prefix TEXT NOT NULL, label TEXT, per_min REAL DEFAULT 0, connect_fee REAL DEFAULT 0, increment INTEGER DEFAULT 60);
CREATE TABLE IF NOT EXISTS devices(id INTEGER PRIMARY KEY, mac TEXT UNIQUE NOT NULL, vendor TEXT, model TEXT, user_id INTEGER, label TEXT,
  blf TEXT DEFAULT '[]', last_provisioned INTEGER, last_ip TEXT, registered INTEGER DEFAULT 0, reg_at INTEGER, user_agent TEXT);
CREATE TABLE IF NOT EXISTS fax(id INTEGER PRIMARY KEY, direction TEXT, remote TEXT, local TEXT, user_id INTEGER, pages INTEGER, file TEXT,
  status TEXT, created INTEGER, error TEXT, fs_uuid TEXT);
CREATE TABLE IF NOT EXISTS callbacks(id INTEGER PRIMARY KEY, number TEXT, name TEXT, queue_id INTEGER, reason TEXT, created INTEGER,
  status TEXT DEFAULT 'open', assigned_to INTEGER, done_at INTEGER, disposition TEXT, notes TEXT, qcall_id INTEGER);
CREATE TABLE IF NOT EXISTS api_keys(id INTEGER PRIMARY KEY, name TEXT, prefix TEXT, key_hash TEXT UNIQUE, user_id INTEGER, scopes TEXT,
  created INTEGER, last_used INTEGER, revoked INTEGER DEFAULT 0, ip_allow TEXT);
CREATE TABLE IF NOT EXISTS webhooks(id INTEGER PRIMARY KEY, name TEXT, url TEXT NOT NULL, events TEXT DEFAULT '*', secret TEXT, enabled INTEGER DEFAULT 1,
  last_status INTEGER, last_at INTEGER, failures INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS ip_rules(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, cidr TEXT NOT NULL, note TEXT, source TEXT DEFAULT 'manual', created INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, category TEXT, message TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS patients(id INTEGER PRIMARY KEY, mrn TEXT UNIQUE, name TEXT, sex TEXT, dob TEXT, room_id INTEGER, bed TEXT,
  attending TEXT, admitted INTEGER, discharged INTEGER, status TEXT DEFAULT 'admitted', phone TEXT, source TEXT, updated INTEGER);
CREATE TABLE IF NOT EXISTS omni_conversations(id INTEGER PRIMARY KEY, channel TEXT, external_id TEXT, contact TEXT, contact_name TEXT,
  assigned_to INTEGER, status TEXT DEFAULT 'open', updated INTEGER, unread INTEGER DEFAULT 0, UNIQUE(channel, external_id));
CREATE TABLE IF NOT EXISTS omni_messages(id INTEGER PRIMARY KEY, conv_id INTEGER, direction TEXT, body TEXT, created INTEGER, sender_id INTEGER, status TEXT);
CREATE TABLE IF NOT EXISTS push_subs(id INTEGER PRIMARY KEY, user_id INTEGER, endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS campons(id INTEGER PRIMARY KEY, caller_id INTEGER, target_id INTEGER, created INTEGER, status TEXT DEFAULT 'waiting');
CREATE TABLE IF NOT EXISTS ivr_menus(id INTEGER PRIMARY KEY, name TEXT NOT NULL, greeting TEXT, prompt_id INTEGER, options TEXT DEFAULT '{}',
  default_option TEXT, allow_ext INTEGER DEFAULT 1, timeout INTEGER DEFAULT 5, repeats INTEGER DEFAULT 2);
`;
const USER_COLUMNS = {
  email: 'TEXT', fwd: "TEXT DEFAULT '{}'", call_waiting: 'INTEGER DEFAULT 1', intercom: 'INTEGER DEFAULT 1',
  vm_enabled: 'INTEGER DEFAULT 1', vm_pin: 'TEXT', vm_greeting: 'TEXT', vm_mode: "TEXT DEFAULT 'record'", vm_email: 'INTEGER DEFAULT 1',
  secretary_id: 'INTEGER', boss_filter: 'INTEGER DEFAULT 0', boss_vip: "TEXT DEFAULT '[]'",
  ringtones: "TEXT DEFAULT '{}'", record_policy: "TEXT DEFAULT 'on_demand'",
  totp_secret: 'TEXT', totp_enabled: 'INTEGER DEFAULT 0', pw_changed: 'INTEGER', pw_must_change: 'INTEGER DEFAULT 0',
  failed_logins: 'INTEGER DEFAULT 0', locked_until: 'INTEGER', sip_password: 'TEXT', outbound_cid: 'TEXT', ldap_dn: 'TEXT',
  oidc_sub: 'TEXT', can_international: 'INTEGER DEFAULT 0', group_ids: "TEXT DEFAULT '[]'",
};
const COLUMN_ADDS = {
  calls: { cost: 'REAL DEFAULT 0', trunk: 'TEXT', did: 'TEXT', recording_id: 'INTEGER', external: 'TEXT', fs_uuid: 'TEXT', device: 'TEXT' },
  qcalls: { dnis: 'TEXT', fs_uuid: 'TEXT', route_id: 'INTEGER', patient: 'TEXT', priority_boost: 'INTEGER DEFAULT 0' },
  queues: { strategy: "TEXT DEFAULT 'ringall'", moh_id: 'INTEGER', record: 'INTEGER DEFAULT 1', announce_position: 'INTEGER DEFAULT 1',
    max_wait: 'INTEGER DEFAULT 300', overflow: 'TEXT', callback_offer: 'INTEGER DEFAULT 1' },
  departments: { strategy: "TEXT DEFAULT 'ringall'" },
  rooms: { patient_id: 'INTEGER' },
};
function addColumns(table, cols) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [c, type] of Object.entries(cols)) if (!have.has(c)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${c} ${type}`);
}
function migrate() {
  db.exec(SCHEMA_V2);
  addColumns('users', USER_COLUMNS);
  for (const [t, cols] of Object.entries(COLUMN_ADDS)) addColumns(t, cols);
  // the original single IVR moves into ivr_menus as menu #1
  if (!db.prepare('SELECT COUNT(*) AS n FROM ivr_menus').get().n) {
    const old = db.prepare('SELECT * FROM ivr ORDER BY id LIMIT 1').get();
    if (old) db.prepare('INSERT INTO ivr_menus(id,name,greeting,options,default_option) VALUES(1,?,?,?,?)').run(old.name, old.greeting, old.options, old.default_option);
  }
  db.prepare("UPDATE users SET sip_password=lower(hex(randomblob(12))) WHERE sip_password IS NULL").run();
  db.prepare("UPDATE users SET vm_pin=substr(abs(random()) % 900000 + 100000, 1, 6) WHERE vm_pin IS NULL").run();
  db.prepare('UPDATE users SET pw_changed=created WHERE pw_changed IS NULL').run();
}

export const all = (sql, ...a) => db.prepare(sql).all(...clean(a)).map((r) => ({ ...r }));
export const one = (sql, ...a) => { const r = db.prepare(sql).get(...clean(a)); return r ? { ...r } : null; };
export const run = (sql, ...a) => db.prepare(sql).run(...clean(a));
export const insert = (sql, ...a) => Number(run(sql, ...a).lastInsertRowid);
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---- settings ----
export const DEFAULT_SETTINGS = {
  hospital_name: 'Ramos General Hospital',
  nc_escalate_l1: '60',     // seconds before an unanswered nurse call escalates to charge nurse + ward
  nc_escalate_l2: '120',    // seconds before overhead page + switchboard
  code_reminder: '45',      // seconds between re-alerts for un-acknowledged emergency codes
  queue_abandon: '300',     // seconds before a waiting caller is treated as abandoned
  ring_timeout: '30',       // seconds an internal call rings before it is recorded as missed
  demo_mode: '0',
  bedside_key: '',
  stun_server: '',
  // ---- telephony ----
  media_mode: 'p2p',            // p2p (browser-to-browser) | freeswitch
  voicemail_after: '25',        // seconds before unanswered internal calls go to voicemail
  park_timeout: '120', recording_retention_days: '365', record_internal: '0', record_announce: '1',
  autoclip_hours: '24', autoclip_enabled: '1', default_hours_id: '', ph_movable_holidays: '1',
  outbound_prefix: '9', emergency_numbers: '911,117', allowed_country_codes: '63', max_calls_per_min: '6', max_calls_per_day: '300',
  currency: 'PHP',
  // ---- FreeSWITCH gateway ----
  fs_host: '127.0.0.1', fs_esl_port: '8021', fs_esl_password: 'ClueCon', fs_domain: 'careconnect.local', fs_sip_port: '5060',
  fs_wss_url: '', fs_xml_secret: '', fs_media_path: '', public_host: '',
  turn_url: '', turn_secret: '',
  // ---- security ----
  pw_min_length: '10', pw_require_upper: '1', pw_require_lower: '1', pw_require_digit: '1', pw_require_symbol: '0', pw_expiry_days: '0',
  lockout_attempts: '5', lockout_minutes: '15', autoblock_attempts: '20', autoblock_minutes: '60',
  require_2fa_roles: '', admin_ip_allow: '', blocklist_url: '', geo_allowed_countries: '',
  // ---- email / notifications ----
  smtp_host: '', smtp_port: '587', smtp_secure: 'starttls', smtp_user: '', smtp_pass: '', smtp_from: 'CareConnect <careconnect@localhost>',
  notify_emails: '', notify_events: 'code,trunk_down,security,backup_failed,disk_low',
  // ---- data ----
  backup_time: '02:00', backup_keep: '14', network_drive_path: '', archive_after_days: '90', archive_delete_local: '0',
  // ---- directory / protocols ----
  ldap_url: '', ldap_bind_dn: '', ldap_bind_pw: '', ldap_base_dn: '', ldap_user_filter: '(sAMAccountName={username})', ldap_upn_suffix: '', ldap_auth: '0',
  ldap_server_port: '0', ldap_server_password: '', snmp_port: '0', snmp_community: 'public', ami_port: '0',
  // ---- integrations ----
  hl7_port: '0', fhir_base_url: '', fhir_token: '', crm_screenpop_url: '',
  oidc_issuer: '', oidc_client_id: '', oidc_client_secret: '', oidc_label: 'Sign in with Microsoft', oidc_auto_create: '0',
  teams_webhook_url: '',
  sms_provider: '', sms_api_key: '', sms_sender: '', sms_account: '', sms_url_template: '',
  viber_token: '', messenger_page_token: '', messenger_app_secret: '', messenger_verify_token: '',
  vapid_public: '', vapid_private: '', vapid_subject: 'mailto:it@ramosgeneral.local',
};
export function getSetting(k) {
  const r = one('SELECT value FROM settings WHERE key=?', k);
  return r ? r.value : DEFAULT_SETTINGS[k];
}
export const getNum = (k) => Number(getSetting(k)) || Number(DEFAULT_SETTINGS[k]) || 0;
export function setSetting(k, v) {
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v));
}
export function allSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of all('SELECT key, value FROM settings')) out[r.key] = r.value;
  return out;
}

// ---- passwords (scrypt) ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  try {
    const [alg, s, h] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expect = Buffer.from(h, 'base64');
    const got = crypto.scryptSync(String(pw), Buffer.from(s, 'base64'), expect.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(expect, got);
  } catch { return false; }
}

export function audit(userId, action, detail = '', ip = '') {
  run('INSERT INTO audit(ts,user_id,action,detail,ip) VALUES(?,?,?,?,?)', Date.now(), userId || null, action,
    typeof detail === 'string' ? detail : JSON.stringify(detail), ip);
}

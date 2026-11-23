// CareConnect — first-run seed data for Ramos General Hospital (fictitious staff, demo history)
import crypto from 'node:crypto';
import { one, all, insert, run, tx, hashPassword, setSetting } from './db.js';
import { CODE_TYPES, NURSE_CALL_KINDS } from './constants.js';

export const DEMO_PASSWORD = process.env.CARECONNECT_DEMO_PASSWORD || 'CareConnect#2026';
/** CARECONNECT_PRODUCTION=1 → real deployment: departments, rooms, queues and IVR only; a single admin account; no fictitious staff, history or patients. */
export const PRODUCTION = process.env.CARECONNECT_PRODUCTION === '1';
export let INITIAL_ADMIN_PASSWORD = null;

const DEPTS = [
  ['ER', 'Emergency Room', 'Ground Floor', '2000', 'clinical'],
  ['ICU', 'Intensive Care Unit', '2nd Floor', '2100', 'clinical'],
  ['OB', 'OB-Gyne & Delivery Room', '2nd Floor', '2200', 'clinical'],
  ['MW', 'Medical Ward', '3rd Floor', '2300', 'ward'],
  ['SW', 'Surgical Ward', '4th Floor', '2400', 'ward'],
  ['PED', 'Pediatrics Ward', '5th Floor', '2500', 'ward'],
  ['CARD', 'Cardiology', '2nd Floor', '2700', 'clinical'],
  ['OR', 'Operating Room & Anesthesia', '2nd Floor', '2800', 'clinical'],
  ['RAD', 'Radiology & Imaging', 'Ground Floor', '2900', 'ancillary'],
  ['LAB', 'Laboratory', 'Ground Floor', '3000', 'ancillary'],
  ['PHA', 'Pharmacy', 'Ground Floor', '3100', 'ancillary'],
  ['ADM', 'Admitting & OPD', 'Ground Floor', '3200', 'admin'],
  ['BIL', 'Billing & PhilHealth', 'Ground Floor', '3300', 'admin'],
  ['OPR', 'Switchboard', 'Ground Floor', '3400', 'admin'],
  ['ENG', 'Engineering & IT', 'Basement', '3500', 'support'],
  ['SEC', 'Security', 'Ground Floor', '3600', 'support'],
];

// username, name, role, title, dept, ext
const USERS = [
  ['admin', 'System Administrator', 'admin', 'IT Systems Administrator', 'ENG', '1000'],
  ['operator1', 'Liza Manalo', 'operator', 'Telephone Operator', 'OPR', '1001'],
  ['operator2', 'Rommel Bautista', 'operator', 'Telephone Operator', 'OPR', '1002'],
  ['dr.santos', 'Dr. Miguel Santos', 'doctor', 'ER Physician', 'ER', '1101'],
  ['dr.reyes', 'Dr. Andrea Reyes', 'doctor', 'ER Physician', 'ER', '1102'],
  ['n.cruz', 'Joanna Cruz, RN', 'charge_nurse', 'ER Charge Nurse', 'ER', '1111'],
  ['n.garcia', 'Paolo Garcia, RN', 'nurse', 'ER Nurse', 'ER', '1112'],
  ['dr.villanueva', 'Dr. Carlos Villanueva', 'doctor', 'Intensivist', 'ICU', '1201'],
  ['n.dizon', 'Grace Dizon, RN', 'charge_nurse', 'ICU Charge Nurse', 'ICU', '1211'],
  ['n.lim', 'Kevin Lim, RN', 'nurse', 'ICU Nurse', 'ICU', '1212'],
  ['dr.mendoza', 'Dr. Patricia Mendoza', 'doctor', 'OB-Gynecologist', 'OB', '1301'],
  ['n.flores', 'Maricel Flores, RN', 'nurse', 'Delivery Room Nurse', 'OB', '1311'],
  ['n.aquino', 'Rosario Aquino, RN', 'charge_nurse', 'Medical Ward Charge Nurse', 'MW', '1411'],
  ['n.ramirez', 'Juan Ramirez, RN', 'nurse', 'Staff Nurse', 'MW', '1412'],
  ['n.torres', 'Bea Torres, RN', 'nurse', 'Staff Nurse', 'MW', '1413'],
  ['n.navarro', 'Mark Navarro, RN', 'nurse', 'Staff Nurse', 'MW', '1414'],
  ['n.castillo', 'Elena Castillo, RN', 'charge_nurse', 'Surgical Ward Charge Nurse', 'SW', '1511'],
  ['n.ocampo', 'Daniel Ocampo, RN', 'nurse', 'Staff Nurse', 'SW', '1512'],
  ['n.pascual', 'Lea Pascual, RN', 'nurse', 'Staff Nurse', 'SW', '1513'],
  ['dr.delacruz', 'Dr. Sofia Dela Cruz', 'doctor', 'Pediatrician', 'PED', '1601'],
  ['n.soriano', 'Camille Soriano, RN', 'charge_nurse', 'Pediatrics Charge Nurse', 'PED', '1611'],
  ['n.morales', 'Ivan Morales, RN', 'nurse', 'Staff Nurse', 'PED', '1612'],
  ['dr.tan', 'Dr. Richard Tan', 'doctor', 'Cardiologist', 'CARD', '1701'],
  ['dr.gonzales', 'Dr. Hannah Gonzales', 'doctor', 'Cardiologist', 'CARD', '1702'],
  ['dr.rivera', 'Dr. Antonio Rivera', 'doctor', 'Anesthesiologist', 'OR', '1801'],
  ['n.salazar', 'Nina Salazar, RN', 'nurse', 'OR Nurse', 'OR', '1811'],
  ['t.domingo', 'Arnel Domingo', 'staff', 'Radiologic Technologist', 'RAD', '1901'],
  ['t.valdez', 'Kristine Valdez', 'staff', 'Medical Technologist', 'LAB', '1902'],
  ['p.fernandez', 'Ramon Fernandez, RPh', 'staff', 'Pharmacist', 'PHA', '1903'],
  ['a.marquez', 'Joy Marquez', 'staff', 'Admitting Clerk', 'ADM', '1921'],
  ['a.lopez', 'Cris Lopez', 'staff', 'OPD Appointments Clerk', 'ADM', '1922'],
  ['b.rosales', 'Teresa Rosales', 'staff', 'Billing & PhilHealth Officer', 'BIL', '1931'],
  ['b.santiago', 'Noel Santiago', 'staff', 'Billing Clerk', 'BIL', '1932'],
  ['e.medina', 'Jerome Medina', 'staff', 'Biomedical / IT Technician', 'ENG', '1941'],
  ['s.ramos', 'Ernesto Ramos', 'staff', 'Security Supervisor', 'SEC', '1951'],
  ['s.yu', 'Victor Yu', 'staff', 'Security Guard', 'SEC', '1952'],
];

const ROOMS = [
  ['MW', ['301', '302', '303', '304', '305', '306', '307', '308', '309', '310'], 'A,B'],
  ['SW', ['401', '402', '403', '404', '405', '406', '407', '408'], 'A,B'],
  ['PED', ['501', '502', '503', '504', '505', '506'], 'A'],
  ['ICU', ['ICU-1', 'ICU-2', 'ICU-3', 'ICU-4', 'ICU-5', 'ICU-6'], 'A'],
];

const QUEUES = [
  ['Switchboard / Operator', '6000', 'OPR', 30, 0, '#0e7490', ['operator1', 'operator2']],
  ['ER Hotline', '6100', 'ER', 10, 2, '#dc2626', ['n.cruz', 'n.garcia', 'dr.santos', 'dr.reyes']],
  ['OPD Appointments', '6200', 'ADM', 45, 0, '#7c3aed', ['a.lopez', 'a.marquez', 'operator2']],
  ['Billing & PhilHealth', '6300', 'BIL', 60, 0, '#ca8a04', ['b.rosales', 'b.santiago']],
  ['Admitting & Room Inquiry', '6400', 'ADM', 30, 1, '#16a34a', ['a.marquez', 'operator1']],
];

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const PH_PREFIX = ['0917', '0918', '0920', '0927', '0939', '0945', '0956', '0966', '0977', '0995', '045'];
export const randomPhone = () => { const p = pick(PH_PREFIX); return p === '045' ? `(045) ${rnd(900, 999)}-${rnd(1000, 9999)}` : `${p} ${rnd(100, 999)} ${rnd(1000, 9999)}`; };
const FIRST = ['Maria', 'Jose', 'Ana', 'Pedro', 'Carmen', 'Ricardo', 'Luz', 'Eduardo', 'Rosa', 'Fernando', 'Gloria', 'Alfredo', 'Teresita', 'Rogelio', 'Imelda', 'Benjamin', 'Corazon', 'Danilo'];
const LAST = ['Dela Rosa', 'Mercado', 'Panganiban', 'Salvador', 'Ignacio', 'Manalastas', 'Tolentino', 'Gutierrez', 'Samonte', 'Lacson', 'Yap', 'Vergara', 'Cabrera', 'Pineda'];
export const randomName = () => `${pick(FIRST)} ${pick(LAST)}`;

export function seedIfEmpty() {
  if (one('SELECT COUNT(*) AS n FROM users').n > 0) return false;
  console.log(PRODUCTION ? '[seed] First run — production setup (no demo data) …' : '[seed] First run — creating Ramos General Hospital demo data …');
  const now = Date.now();
  tx(() => {
    const deptId = {};
    for (const [code, name, floor, ext, kind] of DEPTS) {
      deptId[code] = insert('INSERT INTO departments(code,name,floor,ext,kind) VALUES(?,?,?,?,?)', code, name, floor, ext, kind);
    }
    if (PRODUCTION) INITIAL_ADMIN_PASSWORD = process.env.CARECONNECT_ADMIN_PASSWORD || `${crypto.randomBytes(9).toString('base64url')}A7`;
    const pw = hashPassword(PRODUCTION ? INITIAL_ADMIN_PASSWORD : DEMO_PASSWORD);
    const uid = {};
    for (const [username, name, role, title, dept, ext] of USERS) {
      if (PRODUCTION && username !== 'admin') continue;
      uid[username] = insert('INSERT INTO users(username,pw,name,role,title,dept_id,ext,status,created,pw_must_change) VALUES(?,?,?,?,?,?,?,?,?,?)',
        username, pw, name, role, title, deptId[dept], ext, 'available', now, PRODUCTION ? 1 : 0);
    }
    // rooms + round-robin nurse assignment
    for (const [dept, rooms, beds] of ROOMS) {
      const nurses = all("SELECT id FROM users WHERE dept_id=? AND role IN ('nurse','charge_nurse') ORDER BY role DESC, id", deptId[dept]).map((r) => r.id);
      rooms.forEach((room, i) => insert('INSERT INTO rooms(dept_id,room,beds,nurse_id) VALUES(?,?,?,?)', deptId[dept], room, beds, nurses.length ? nurses[i % nurses.length] : null));
    }
    // queues
    const qid = {};
    for (const [name, ext, dept, sla, prio, color, members] of QUEUES) {
      qid[ext] = insert('INSERT INTO queues(name,ext,dept_id,sla,priority,color) VALUES(?,?,?,?,?,?)', name, ext, deptId[dept], sla, prio, color);
      for (const m of members) if (uid[m]) insert('INSERT INTO queue_members(queue_id,user_id,logged_in) VALUES(?,?,1)', qid[ext], uid[m]);
    }
    // IVR — main hospital line
    const options = {
      1: { label: 'Emergency Room hotline', action: 'queue', target: qid['6100'] },
      2: { label: 'OPD appointments & doctor schedules', action: 'queue', target: qid['6200'] },
      3: { label: 'Billing, PhilHealth & HMO', action: 'queue', target: qid['6300'] },
      4: { label: 'Admitting & patient room inquiry', action: 'queue', target: qid['6400'] },
      5: { label: 'Visiting hours & directions', action: 'message', message: 'Visiting hours are 9 AM to 8 PM daily. Two visitors per patient at a time.' },
      0: { label: 'Speak to the operator', action: 'queue', target: qid['6000'] },
    };
    insert('INSERT INTO ivr(name,number,greeting,options,default_option) VALUES(?,?,?,?,?)',
      'Main Hospital Line', 'Main trunk', 'Thank you for calling Ramos General Hospital. If this is a medical emergency, press 1. For OPD appointments, press 2. For billing and PhilHealth, press 3. For admitting and room inquiries, press 4. For visiting hours, press 5. To speak to the operator, press 0.',
      JSON.stringify(options), '0');

    if (!PRODUCTION) { // demo staff schedule, 7 days of history and sample messages are never created in production
    // on-call roster — 12h shifts for the next 7 days (and yesterday)
    const roster = { ER: ['dr.santos', 'dr.reyes'], ICU: ['dr.villanueva'], CARD: ['dr.tan', 'dr.gonzales'], OR: ['dr.rivera'], PED: ['dr.delacruz'], OB: ['dr.mendoza'], RAD: ['t.domingo'], ENG: ['e.medina'], MW: ['n.aquino'], SW: ['n.castillo'] };
    const day0 = new Date(); day0.setHours(8, 0, 0, 0);
    for (let d = -1; d < 7; d++) {
      for (const [dept, docs] of Object.entries(roster)) {
        for (let s = 0; s < 2; s++) {
          const starts = day0.getTime() + d * 864e5 + s * 432e5;
          const who = docs[(d + 1 + s) % docs.length];
          insert('INSERT INTO oncall(dept_id,user_id,starts,ends,label) VALUES(?,?,?,?,?)', deptId[dept], uid[who], starts, starts + 432e5, s ? 'Night' : 'Day');
        }
      }
    }

    // ---- 7 days of realistic history for analytics ----
    const staffIds = Object.values(uid);
    const allUsers = all('SELECT id,name,ext FROM users');
    const byId = Object.fromEntries(allUsers.map((u) => [u.id, u]));
    const hourWeight = (h) => (h >= 8 && h <= 17 ? 5 : h >= 6 && h <= 21 ? 2 : 0.6);
    const randTime = (daysBack) => {
      for (;;) {
        const t = now - Math.random() * daysBack * 864e5;
        if (Math.random() * 5 < hourWeight(new Date(t).getHours())) return Math.floor(t);
      }
    };
    for (let i = 0; i < 520; i++) {
      const a = byId[pick(staffIds)], b = byId[pick(staffIds)];
      if (a.id === b.id) continue;
      const started = randTime(7);
      const answeredOk = Math.random() < 0.86;
      const wait = rnd(2, 18) * 1000;
      const dur = answeredOk ? rnd(15, 420) : 0;
      insert('INSERT INTO calls(uuid,kind,from_user,from_label,to_user,to_label,dialed,started,answered,ended,status,duration,wait) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        crypto.randomUUID(), 'internal', a.id, `${a.name} (${a.ext})`, b.id, `${b.name} (${b.ext})`, b.ext, started,
        answeredOk ? started + wait : null, started + wait + dur * 1000, answeredOk ? 'answered' : 'missed', dur, Math.round(wait / 1000));
    }
    const queues = all('SELECT * FROM queues');
    const qmembers = all('SELECT * FROM queue_members');
    for (let i = 0; i < 640; i++) {
      const q = Math.random() < 0.3 ? queues[0] : pick(queues);
      const entered = randTime(7);
      const waitS = Math.max(2, Math.round(-Math.log(Math.random()) * q.sla * 0.8));
      const abandoned = waitS > q.sla * 2.5 && Math.random() < 0.6;
      const members = qmembers.filter((m) => m.queue_id === q.id);
      const agent = abandoned ? null : pick(members).user_id;
      const talk = rnd(30, 360);
      const ended = entered + waitS * 1000 + (abandoned ? 0 : talk * 1000);
      const disp = abandoned ? null : pick(['Resolved', 'Information given', 'Appointment booked', 'Transferred', 'Information given']);
      const number = randomPhone();
      insert('INSERT INTO qcalls(queue_id,number,caller,ivr_path,entered,agent_id,answered,ended,status,disposition,sla_breached,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        q.id, number, randomName(), q.ext === '6000' ? '0' : '', entered, agent, abandoned ? null : entered + waitS * 1000, ended,
        abandoned ? 'abandoned' : 'completed', disp, waitS > q.sla ? 1 : 0, 'history');
      insert('INSERT INTO calls(uuid,kind,from_label,to_user,to_label,dialed,queue_id,started,answered,ended,status,duration,wait,disposition) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        crypto.randomUUID(), 'inbound', number, agent, agent ? `${byId[agent].name} (${byId[agent].ext})` : q.name, q.ext, q.id, entered,
        abandoned ? null : entered + waitS * 1000, ended, abandoned ? 'abandoned' : 'answered', abandoned ? 0 : talk, waitS, disp);
    }
    const rooms = all('SELECT * FROM rooms');
    const kinds = Object.keys(NURSE_CALL_KINDS);
    for (let i = 0; i < 380; i++) {
      const room = pick(rooms);
      const kind = Math.random() < 0.85 ? pick(['assist', 'assist', 'bathroom', 'pain', 'iv']) : pick(kinds);
      const created = randTime(7);
      const resp = Math.max(8, Math.round(-Math.log(Math.random()) * 70));
      const level = resp > 120 ? 2 : resp > 60 ? 1 : 0;
      insert('INSERT INTO nurse_calls(room_id,bed,kind,priority,source,created,level,ack_at,ack_by,resolved_at,resolved_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        room.id, pick(room.beds.split(',')), kind, NURSE_CALL_KINDS[kind].priority, 'history', created, level, created + resp * 1000, room.nurse_id,
        created + (resp + rnd(60, 600)) * 1000, room.nurse_id, 'resolved');
    }
    const codeKeys = Object.keys(CODE_TYPES);
    for (let i = 0; i < 18; i++) {
      const type = Math.random() < 0.6 ? 'BLUE' : pick(codeKeys);
      const t = now - Math.random() * 30 * 864e5;
      const room = pick(rooms);
      const ack = rnd(12, 95);
      insert('INSERT INTO codes(type,location,dept_id,notes,triggered_by,triggered_at,status,first_ack,resolved_at,resolved_by,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        type, `Room ${room.room}`, room.dept_id, '', pick(staffIds), t, 'resolved', t + ack * 1000, t + rnd(600, 2400) * 1000, pick(staffIds),
        type === 'BLUE' ? pick(['ROSC achieved', 'Transferred to ICU', 'Stabilized']) : 'All clear');
    }
    // starter messages
    const sys = (ch, body, by, mins, prio = 'normal') => insert('INSERT INTO messages(channel,sender_id,body,priority,created) VALUES(?,?,?,?,?)', ch, by, body, prio, now - mins * 6e4);
    sys('all', 'Welcome to CareConnect — Ramos General Hospital\'s unified communications platform. Use the softphone (bottom-right) to call any extension, department, or on-call clinician.', uid.admin, 240);
    sys('all', 'Reminder: Fire drill (Code Red simulation) on Friday 10:00 AM. Please review evacuation routes.', uid.admin, 180);
    sys(`dept:${'MW'}`, 'Room 305-B for discharge at 2 PM, pending billing clearance.', uid['n.aquino'], 55);
    sys(`dept:${'ER'}`, 'Two incoming from vehicular accident, ETA 10 mins. Prepare trauma bay 1 and 2.', uid['n.cruz'], 30, 'urgent');
    sys(`dept:${'PHA'}`, 'Stock alert: Ceftriaxone 1g down to 40 vials. Reorder submitted.', uid['p.fernandez'], 90);
    } // end demo-only data
    setSetting('bedside_key', crypto.randomBytes(9).toString('base64url'));
  });
  console.log('[seed] Done.');
  return true;
}

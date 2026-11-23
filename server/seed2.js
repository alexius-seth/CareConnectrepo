// CareConnect — seed data for v2 features (runs once per table when empty; safe on upgraded databases)
import { all, one, insert, run, setSetting, getSetting } from './db.js';
import { PRODUCTION } from './seed.js';

const empty = (t) => one(`SELECT COUNT(*) AS n FROM ${t}`).n === 0;
const qid = (ext) => one('SELECT id FROM queues WHERE ext=?', ext)?.id;

export function seedV2() {
  // fresh databases: the main IVR is seeded into the legacy table after migrations ran — copy it into ivr_menus
  if (empty('ivr_menus')) {
    const old = one('SELECT * FROM ivr ORDER BY id LIMIT 1');
    if (old) insert('INSERT INTO ivr_menus(id,name,greeting,options,default_option) VALUES(1,?,?,?,?)', old.name, old.greeting, old.options, old.default_option);
  }
  if (empty('business_hours')) {
    const wk = [['07:00', '19:00']];
    insert('INSERT INTO business_hours(name,schedule) VALUES(?,?)', 'OPD & Billing hours', JSON.stringify({ mon: wk, tue: wk, wed: wk, thu: wk, fri: wk, sat: [['08:00', '12:00']] }));
    insert('INSERT INTO business_hours(name,schedule) VALUES(?,?)', '24/7', JSON.stringify(Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [['00:00', '24:00']]]))));
  }
  if (empty('holidays')) {
    const y = new Date().getFullYear();
    // Philippine regular holidays (fixed-date). Movable feasts (Holy Week, Eid) are added yearly by the administrator.
    for (const [n, md] of [['New Year’s Day', '01-01'], ['Araw ng Kagitingan', '04-09'], ['Labor Day', '05-01'], ['Independence Day', '06-12'],
      ['Ninoy Aquino Day', '08-21'], ['All Saints’ Day', '11-01'], ['Bonifacio Day', '11-30'], ['Feast of the Immaculate Conception', '12-08'],
      ['Christmas Eve', '12-24'], ['Christmas Day', '12-25'], ['Rizal Day', '12-30'], ['New Year’s Eve', '12-31']]) insert('INSERT INTO holidays(name,date,recurring) VALUES(?,?,1)', n, `${y}-${md}`);
  }
  if (empty('inbound_routes') && qid('6100')) {
    insert('INSERT INTO inbound_routes(name,did,cid,hours_id,dest_open,dest_closed,dest_holiday,priority,dnis_label) VALUES(?,?,?,?,?,?,?,?,?)',
      'ER direct line', '0459610911', '', null, JSON.stringify({ type: 'queue', target: qid('6100') }), null, null, 10, 'ER Direct');
    insert('INSERT INTO inbound_routes(name,did,cid,hours_id,dest_open,dest_closed,dest_holiday,priority,dnis_label) VALUES(?,?,?,?,?,?,?,?,?)',
      'Main hospital line', '', '', 1, JSON.stringify({ type: 'ivr', target: 1 }), JSON.stringify({ type: 'ivr', target: 2 }), JSON.stringify({ type: 'ivr', target: 2 }), 0, 'Main line');
  }
  if (one('SELECT COUNT(*) AS n FROM ivr_menus').n < 2 && qid('6000')) {
    insert('INSERT INTO ivr_menus(id,name,greeting,options,default_option) VALUES(2,?,?,?,?)', 'After-hours menu',
      'Thank you for calling Ramos General Hospital. Our offices are closed. For a medical emergency press 1. For admitting and room inquiries press 4. To leave a message for the billing office press 3.',
      JSON.stringify({ 1: { label: 'Emergency Room hotline', action: 'queue', target: qid('6100') }, 4: { label: 'Admitting (24/7)', action: 'queue', target: qid('6400') },
        3: { label: 'Billing voicemail', action: 'voicemail', target: '3300' }, 0: { label: 'Operator', action: 'queue', target: qid('6000') } }), '0');
    // the main menu gains dial-by-name on 9
    const m = one('SELECT * FROM ivr_menus WHERE id=1');
    const o = JSON.parse(m.options || '{}');
    if (!o[9]) { o[9] = { label: 'Dial by name', action: 'dialbyname' }; run('UPDATE ivr_menus SET options=?, greeting=? WHERE id=1', JSON.stringify(o), `${m.greeting} To reach a person by name, press 9. If you know the extension, dial it now.`); }
  }
  if (empty('outbound_routes')) {
    insert('INSERT INTO outbound_routes(name,pattern,trunk_ids,emergency,priority) VALUES(?,?,?,?,?)', 'Emergency (911 / 117)', '/^(911|117)$/', '[]', 1, 100);
    insert('INSERT INTO outbound_routes(name,pattern,trunk_ids,priority) VALUES(?,?,?,?)', 'PH mobile', '09XXXXXXXXX', '[]', 50);
    insert('INSERT INTO outbound_routes(name,pattern,trunk_ids,priority) VALUES(?,?,?,?)', 'PH landline', '0[2-8]XXXXXX.', '[]', 40);
    insert('INSERT INTO outbound_routes(name,pattern,trunk_ids,roles,pin_required,priority) VALUES(?,?,?,?,?,?)', 'International (PIN)', '00.', '[]', JSON.stringify(['admin', 'doctor', 'operator']), 1, 10);
  }
  if (empty('rates')) {
    for (const [p, l, r] of [['+639', 'PH mobile', 5.5], ['+632', 'Metro Manila landline', 2.0], ['+6345', 'Pampanga / Tarlac landline', 1.0], ['+63', 'PH landline (other)', 3.0], ['+1', 'USA / Canada', 12.0], ['+65', 'Singapore', 15.0], ['+971', 'UAE', 25.0]])
      insert('INSERT INTO rates(prefix,label,per_min,connect_fee,increment) VALUES(?,?,?,?,60)', p, l, r, 0);
  }
  if (empty('conferences')) {
    insert('INSERT INTO conferences(ext,name,pin,moderator_pin,video,max_members) VALUES(?,?,?,?,?,?)', '7500', 'Daily huddle', '', '', 0, 12);
    insert('INSERT INTO conferences(ext,name,pin,moderator_pin,video,max_members) VALUES(?,?,?,?,?,?)', '7501', 'Telemedicine room 1', '', '4321', 1, 4);
    insert('INSERT INTO conferences(ext,name,pin,moderator_pin,video,max_members) VALUES(?,?,?,?,?,?)', '7502', 'Code Blue debrief', '1234', '', 0, 10);
  }
  if (empty('speed_dials')) {
    for (const [c, n, l] of [['1', '911', 'National emergency hotline'], ['2', '0459610911', 'ER direct line'], ['3', '82700', 'Cardiology on-call'], ['4', '3600', 'Security']])
      insert('INSERT INTO speed_dials(owner_id,code,number,label) VALUES(NULL,?,?,?)', c, n, l);
  }
  if (empty('phonebook') && !PRODUCTION) {
    for (const [n, co, num, tags, vip] of [['Red Cross Blood Services', 'Philippine Red Cross', '143', 'blood,emergency', 0], ['City Fire Station', 'BFP', '0459825555', 'emergency', 0],
      ['PhilHealth Regional Office III', 'PhilHealth', '0459637878', 'insurance', 0], ['Medical Director (mobile)', 'Ramos General Hospital', '09171234567', 'leadership', 1],
      ['Oxygen supplier — 24h', 'Central Luzon Gas', '09189876543', 'supplier', 0], ['DOH Region III', 'Department of Health', '0459611270', 'government', 0]])
      insert('INSERT INTO phonebook(owner_id,name,company,number,tags,vip,created) VALUES(NULL,?,?,?,?,?,?)', n, co, num, tags, vip, Date.now());
  }
  if (empty('blocklist')) insert('INSERT INTO blocklist(kind,direction,pattern,note,created) VALUES(?,?,?,?,?)', 'block', 'out', '1900.', 'Premium-rate numbers', Date.now());
  if (empty('pins') && !PRODUCTION) insert('INSERT INTO pins(pin,user_id,label) VALUES(?,?,?)', '24680', one("SELECT id FROM users WHERE username='admin'")?.id || null, 'Administration long-distance PIN');
  if (empty('moh')) insert('INSERT INTO moh(name,files,mode,is_default) VALUES(?,?,?,1)', 'Default', '[]', 'order');
  if (empty('prompts')) insert('INSERT INTO prompts(name,text,created) VALUES(?,?,?)', 'Queue welcome', 'Thank you for calling Ramos General Hospital. Please hold, your call is important to us.', Date.now());
  if (!getSetting('default_hours_id')) setSetting('default_hours_id', '');
  // department ring strategies: wards hunt through nurses one by one
  run("UPDATE departments SET strategy='sequential' WHERE code IN ('MW','SW','PED') AND (strategy IS NULL OR strategy='ringall')");
  // demo patients so nurse call / screen-pop have context
  if (empty('patients') && !PRODUCTION) {
    const rooms = all("SELECT r.* FROM rooms r JOIN departments d ON d.id=r.dept_id WHERE d.code IN ('MW','SW','PED','ICU') ORDER BY r.id");
    const names = ['Juan Dela Paz', 'Lourdes Mercado', 'Andres Bautista', 'Remedios Santos', 'Felipe Galang', 'Cecilia Yap', 'Ramon Ocampo', 'Teodora Lim', 'Miguel Sison', 'Rosa Manalo', 'Pablo David', 'Victoria Cruz'];
    rooms.slice(0, 12).forEach((r, i) => insert("INSERT INTO patients(mrn,name,sex,room_id,bed,attending,admitted,status,phone,source,updated) VALUES(?,?,?,?,?,?,?,'admitted',?,'seed',?)",
      `RGH-${String(240100 + i)}`, names[i], i % 2 ? 'F' : 'M', r.id, 'A', 'Dr. Miguel Santos', Date.now() - (i + 1) * 864e5, `0917555${String(1000 + i)}`, Date.now()));
  }
}

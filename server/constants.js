// CareConnect — shared domain constants (also delivered to the client in /api/bootstrap)

// Emergency code catalogue. `responders` = department codes that get the full-screen alarm,
// `all` = every signed-in device gets the full-screen alarm (facility-wide events).
export const CODE_TYPES = {
  BLUE:   { label: 'Code Blue',   desc: 'Adult cardiac / respiratory arrest',  color: '#1d4ed8', responders: ['ER', 'ICU', 'CARD', 'OR'], all: false },
  WHITE:  { label: 'Code White',  desc: 'Pediatric / neonatal emergency',       color: '#64748b', responders: ['PED', 'ER', 'ICU', 'OB'], all: false },
  RED:    { label: 'Code Red',    desc: 'Fire or smoke',                        color: '#dc2626', responders: ['ENG', 'SEC'], all: true },
  PINK:   { label: 'Code Pink',   desc: 'Infant / child abduction — lockdown',  color: '#db2777', responders: ['SEC', 'PED', 'OB'], all: true },
  ORANGE: { label: 'Code Orange', desc: 'Mass casualty / external disaster',    color: '#ea580c', responders: ['ER', 'OR', 'ICU', 'ADM', 'LAB', 'RAD'], all: true },
  GRAY:   { label: 'Code Gray',   desc: 'Combative or aggressive person',       color: '#475569', responders: ['SEC'], all: false },
  SILVER: { label: 'Code Silver', desc: 'Person with a weapon / active threat', color: '#94a3b8', responders: ['SEC'], all: true },
  BLACK:  { label: 'Code Black',  desc: 'Bomb threat / suspicious package',     color: '#111827', responders: ['SEC', 'ENG'], all: true },
  GREEN:  { label: 'Code Green',  desc: 'Evacuation ordered',                   color: '#16a34a', responders: ['SEC', 'ENG'], all: true },
  YELLOW: { label: 'Code Yellow', desc: 'Internal disaster / utility failure',  color: '#ca8a04', responders: ['ENG', 'SEC'], all: false },
};

// Bedside / nurse-call request types. priority: 1 normal, 2 high, 3 critical
export const NURSE_CALL_KINDS = {
  assist:    { label: 'Nurse assistance', priority: 1, icon: '🔔' },
  bathroom:  { label: 'Bathroom assistance', priority: 1, icon: '🚻' },
  pain:      { label: 'Pain / discomfort', priority: 2, icon: '⚠️' },
  iv:        { label: 'IV / pump alarm', priority: 2, icon: '💧' },
  fall:      { label: 'Bed exit / fall alarm', priority: 3, icon: '🛏️' },
  emergency: { label: 'Staff emergency', priority: 3, icon: '🚨' },
};

export const ROLES = {
  admin: 'Administrator',
  operator: 'Switchboard Operator',
  doctor: 'Physician',
  charge_nurse: 'Charge Nurse',
  nurse: 'Nurse',
  staff: 'Staff',
};

// Role-based permissions. Admin gets everything.
export const PERMS = {
  admin: ['*'],
  operator: ['queue.answer', 'queue.sim', 'page.send', 'oncall.edit', 'code.resolve', 'nurse.handle', 'ivr.edit', 'reports.view',
    'call.monitor', 'recordings.view', 'omni.handle', 'phonebook.edit', 'conference.host', 'fax.send', 'callback.handle'],
  doctor: ['code.resolve', 'nurse.handle', 'reports.view', 'conference.host', 'fax.send'],
  charge_nurse: ['code.resolve', 'page.send', 'nurse.handle', 'rooms.assign', 'oncall.edit', 'reports.view', 'call.monitor', 'conference.host'],
  nurse: ['nurse.handle'],
  staff: ['fax.send'],
};
export const can = (user, perm) => !!user && (PERMS[user.role] || []).some((p) => p === '*' || p === perm);

export const STATUSES = ['available', 'busy', 'dnd', 'away', 'break'];
export const DISPOSITIONS = ['Resolved', 'Information given', 'Appointment booked', 'Transferred', 'Callback scheduled', 'Emergency dispatched', 'Wrong number', 'Other'];

// Dial plan (Yeastar-style numbering)
//   1xxx  staff extensions
//   2xxx–3xxx  department ring groups (ring all available members)
//   6xxx  inbound call queues (external only)
//   8 + dept ext  → whoever is on call for that department right now
//   0 / *0  → switchboard operator
export const DIAL_PLAN = [
  { pattern: '1xxx', meaning: 'Staff extension' },
  { pattern: '2xxx / 3xxx', meaning: 'Department ring group (rings every available member)' },
  { pattern: '8 + dept ext', meaning: 'Current on-call clinician for that department (e.g. 82700 = Cardiology on-call)' },
  { pattern: '6xxx', meaning: 'Inbound call queue (external callers via IVR)' },
  { pattern: '0', meaning: 'Switchboard operator' },
  { pattern: '7001–7009', meaning: 'Call parking slots (park during a call, dial the slot to retrieve)' },
  { pattern: '7500–7599', meaning: 'Conference rooms (audio / video / telemedicine)' },
  { pattern: '*5 + ext', meaning: 'Intercom (auto-answer)' },
  { pattern: '*8 / ** + ext', meaning: 'Group pickup / directed pickup of a ringing phone' },
  { pattern: '*90 / *91 / *92 + ext', meaning: 'Supervisor listen / whisper / barge-in' },
  { pattern: '*97 / *98', meaning: 'My voicemail / any voicemail box' },
  { pattern: '*99 + code', meaning: 'Speed dial (personal or global)' },
  { pattern: '9 + number', meaning: 'Outside line via SIP trunk (FreeSWITCH gateway)' },
  { pattern: '911 / 117', meaning: 'Emergency services (always allowed, notifies Security & Switchboard)' },
];
export const RINGTONES = ['classic', 'soft', 'urgent', 'chirp', 'double', 'triple'];
export const RING_KINDS = { internal: 'Internal calls', ringgroup: 'Department ring group', oncall: 'On-call line', external: 'Outside / queue calls', vip: 'VIP / boss', intercom: 'Intercom' };
export const WEBHOOK_EVENTS = ['call.started', 'call.answered', 'call.ended', 'qcall.waiting', 'qcall.answered', 'qcall.ended', 'voicemail.new',
  'code.triggered', 'code.resolved', 'nursecall.created', 'nursecall.escalated', 'nursecall.resolved', 'message.urgent', 'fax.received', 'omni.message', 'trunk.status'];

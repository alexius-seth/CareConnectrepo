// CareConnect — event log & notification hub (email, SMS, Microsoft Teams, Web Push, webhooks)
import { all, insert, getSetting, one } from './db.js';
import { bus } from './bus.js';

const recentKeys = new Map(); // de-duplicate bursts of identical events

/** Log a system event and fan out notifications according to Admin → Notifications. */
export function logEvent(level, category, message, data = null) {
  const now = Date.now();
  const key = `${category}|${message}`;
  if (recentKeys.has(key) && now - recentKeys.get(key) < 60000) return;
  recentKeys.set(key, now);
  if (recentKeys.size > 500) recentKeys.clear();
  try {
    insert('INSERT INTO events(ts,level,category,message,data) VALUES(?,?,?,?,?)', now, level, category, message, data ? JSON.stringify(data) : null);
  } catch {}
  const admins = all("SELECT id FROM users WHERE role='admin' AND active=1").map((u) => u.id);
  bus.publish('sysevent', { ts: now, level, category, message }, admins);
  const wanted = getSetting('notify_events').split(',').map((x) => x.trim());
  if (wanted.includes(category) || (category === 'security' && level !== 'info' && wanted.includes('security'))) notify(`[CareConnect] ${category.toUpperCase()}: ${message}`, message, { level, category, data }).catch(() => {});
}

/** Send a notification through every configured channel. */
export async function notify(subject, text, { level = 'info', emails = null, users = null } = {}) {
  const tasks = [];
  const to = emails || getSetting('notify_emails').split(',').map((x) => x.trim()).filter(Boolean);
  if (to.length && getSetting('smtp_host')) tasks.push(import('./mailer.js').then((m) => m.sendMail({ to, subject, text })));
  if (getSetting('teams_webhook_url')) tasks.push(import('./integrations.js').then((m) => m.teamsPost(subject, text, level)));
  if (users?.length) tasks.push(import('./webpush.js').then((m) => m.pushToUsers(users, { title: subject, body: text })));
  const res = await Promise.allSettled(tasks);
  for (const r of res) if (r.status === 'rejected') console.warn('[notify]', r.reason?.message || r.reason);
  return res;
}

export const recentEvents = (limit = 200, category = null) => category
  ? all('SELECT * FROM events WHERE category=? ORDER BY id DESC LIMIT ?', category, limit)
  : all('SELECT * FROM events ORDER BY id DESC LIMIT ?', limit);
export const eventCount = (sinceMs, level) => one('SELECT COUNT(*) AS n FROM events WHERE ts>? AND level=?', sinceMs, level).n;

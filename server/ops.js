// CareConnect — operations: backup & restore, remote archiving (network drive), retention,
// system performance dashboard, troubleshooting tools, event logs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { all, one, run, audit, getSetting, getNum, dbPath, rawDb, reopenDb } from './db.js';
import { route, fail, str, int, ipOf } from './http.js';
import { bus } from './bus.js';
import * as F from './features.js';
import { logEvent, recentEvents } from './events.js';

// ======================= backup & restore =======================
const backupDir = () => F.mediaDir('backups');
export function backupNow(reason = 'manual') {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const file = path.join(backupDir(), `careconnect-${stamp}.db`);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  rawDb().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const keep = getNum('backup_keep') || 14;
  const list = fs.readdirSync(backupDir()).filter((f) => f.endsWith('.db')).sort();
  for (const f of list.slice(0, Math.max(0, list.length - keep))) fs.unlinkSync(path.join(backupDir(), f));
  const nd = getSetting('network_drive_path');
  if (nd) { try { fs.mkdirSync(path.join(nd, 'backups'), { recursive: true }); fs.copyFileSync(file, path.join(nd, 'backups', path.basename(file))); } catch (e) { logEvent('error', 'backup_failed', `Copy to network drive failed: ${e.message}`); } }
  logEvent('info', 'backup', `Backup created (${reason}): ${path.basename(file)}`);
  return { file: path.basename(file), size: fs.statSync(file).size };
}
export const listBackups = () => fs.readdirSync(backupDir()).filter((f) => f.endsWith('.db')).sort().reverse()
  .map((f) => ({ file: f, size: fs.statSync(path.join(backupDir(), f)).size, created: fs.statSync(path.join(backupDir(), f)).mtimeMs }));

export function restoreBackup(file) {
  const src = path.join(backupDir(), path.basename(file));
  if (!fs.existsSync(src)) fail(404, 'Backup not found.');
  const head = Buffer.alloc(16); const fd = fs.openSync(src, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
  if (!head.toString('latin1').startsWith('SQLite format 3')) fail(400, 'Not a CareConnect backup.');
  backupNow('pre-restore safety copy');
  const target = dbPath();
  rawDb().close();
  for (const ext of ['-wal', '-shm']) { try { fs.unlinkSync(target + ext); } catch {} }
  fs.copyFileSync(src, target);
  reopenDb();
  logEvent('warn', 'backup', `Database restored from ${path.basename(file)}`);
  bus.publish('reload', { reason: 'restore' });
  return { ok: true };
}

/** Move old recordings / voicemail / fax to the network drive; enforce retention. */
export function archiveAndRetention() {
  const nd = getSetting('network_drive_path');
  const after = getNum('archive_after_days') * 864e5;
  const delLocal = getSetting('archive_delete_local') === '1';
  let archived = 0, purged = 0;
  if (nd && fs.existsSync(nd)) {
    for (const r of all('SELECT * FROM recordings WHERE archived=0 AND created<?', Date.now() - after)) {
      const src = path.join(F.mediaDir('recordings'), r.file);
      const dst = path.join(nd, 'recordings', r.file);
      try { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); if (delLocal) fs.unlinkSync(src); run('UPDATE recordings SET archived=1 WHERE id=?', r.id); archived++; } catch {}
    }
  }
  const keepDays = getNum('recording_retention_days');
  if (keepDays > 0) {
    for (const r of all('SELECT * FROM recordings WHERE created<?', Date.now() - keepDays * 864e5)) {
      try { fs.unlinkSync(path.join(F.mediaDir('recordings'), r.file)); } catch {}
      run('DELETE FROM recordings WHERE id=?', r.id); purged++;
    }
  }
  for (const v of all("SELECT * FROM voicemails WHERE folder='deleted' AND created<?", Date.now() - 30 * 864e5)) {
    try { fs.unlinkSync(path.join(F.mediaDir('voicemail'), v.file)); } catch {}
    run('DELETE FROM voicemails WHERE id=?', v.id);
  }
  run('DELETE FROM events WHERE ts<?', Date.now() - 180 * 864e5);
  if (archived || purged) logEvent('info', 'backup', `Archive: ${archived} recordings copied to network drive, ${purged} purged by retention policy`);
  return { archived, purged };
}

let lastBackupDay = '';
setInterval(() => {
  const now = new Date();
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const day = now.toISOString().slice(0, 10);
  if (hm === getSetting('backup_time') && lastBackupDay !== day) {
    lastBackupDay = day;
    try { backupNow('scheduled'); archiveAndRetention(); } catch (e) { logEvent('error', 'backup_failed', `Scheduled backup failed: ${e.message}`); }
  }
}, 30000).unref();

route('GET', '/api/backups', { perm: 'settings.admin' }, () => listBackups());
route('POST', '/api/backups', { perm: 'settings.admin' }, ({ user, req }) => { const r = backupNow('manual'); audit(user.id, 'backup.create', r.file, ipOf(req)); return r; });
route('POST', '/api/backups/restore', { perm: 'settings.admin' }, ({ user, body, req }) => {
  if (body.confirm !== 'RESTORE') fail(400, 'Type RESTORE to confirm.');
  audit(user.id, 'backup.restore', str(body.file, 120), ipOf(req));
  return restoreBackup(str(body.file, 120));
});
route('GET', '/api/backups/:file', { perm: 'settings.admin' }, ({ params, res, user, req }) => {
  const f = path.join(backupDir(), path.basename(params.file));
  if (!fs.existsSync(f)) fail(404, 'Not found.');
  audit(user.id, 'backup.download', params.file, ipOf(req));
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(f)}"` });
  fs.createReadStream(f).pipe(res);
  return undefined;
});
route('POST', '/api/backups/upload', { perm: 'settings.admin', raw: true, maxBody: 2e9 }, ({ body, user, req }) => {
  if (!body.subarray(0, 15).toString('latin1').startsWith('SQLite format 3')) fail(400, 'Not a CareConnect backup file.');
  const name = `uploaded-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16)}.db`;
  fs.writeFileSync(path.join(backupDir(), name), body);
  audit(user.id, 'backup.upload', name, ipOf(req));
  return { file: name };
});
route('POST', '/api/archive/run', { perm: 'settings.admin' }, () => archiveAndRetention());
route('POST', '/api/network-drive/test', { perm: 'settings.admin' }, () => {
  const nd = getSetting('network_drive_path');
  if (!nd) fail(400, 'Set the network drive path first (a mounted SMB/NFS share, e.g. /mnt/hospital-nas/careconnect).');
  const probe = path.join(nd, `.careconnect-test-${Date.now()}`);
  try { fs.mkdirSync(nd, { recursive: true }); fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); } catch (e) { fail(400, `Cannot write to ${nd}: ${e.message}`); }
  const st = fs.statfsSync(nd);
  return { ok: true, free_gb: Math.round((st.bavail * st.bsize) / 1e9) };
});

// ======================= system performance =======================
const loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();
const history = [];
let lastCpu = os.cpus().map((c) => c.times);
let reqCount = 0;
export const countRequest = () => { reqCount++; };
function sample() {
  const cpus = os.cpus().map((c) => c.times);
  let idle = 0, total = 0;
  cpus.forEach((t, i) => { const p = lastCpu[i] || t; const d = Object.keys(t).reduce((a, k) => a + (t[k] - p[k]), 0); total += d; idle += t.idle - p.idle; });
  lastCpu = cpus;
  let disk = null;
  try { const st = fs.statfsSync(F.DATA_DIR); disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize }; } catch {}
  const s = {
    t: Date.now(), cpu: total ? Math.round(100 * (1 - idle / total)) : 0, mem: Math.round(100 * (1 - os.freemem() / os.totalmem())),
    rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed, loop_ms: Math.round(loop.mean / 1e6 * 10) / 10,
    clients: bus.count(), rps: Math.round(reqCount / 10), disk_pct: disk ? Math.round(100 * (1 - disk.free / disk.total)) : null,
  };
  reqCount = 0; loop.reset();
  history.push(s); if (history.length > 360) history.shift();
  if (disk && s.disk_pct > 90) logEvent('warn', 'disk_low', `Disk ${s.disk_pct}% full on CareConnect data volume`);
  return s;
}
setInterval(sample, 10000).unref();
route('GET', '/api/system/health', { perm: 'settings.admin' }, async () => {
  const fsx = await import('./pbx/freeswitch.js').catch(() => null);
  let dbSize = 0; try { dbSize = fs.statSync(dbPath()).size; } catch {}
  const dirSize = (d) => { let n = 0; const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else n += fs.statSync(f).size; } }; try { walk(F.mediaDir(d)); } catch {} return n; };
  return {
    now: history[history.length - 1] || sample(), history,
    host: { hostname: os.hostname(), platform: `${os.type()} ${os.release()} (${os.arch()})`, cpus: os.cpus().length, cpu_model: os.cpus()[0]?.model, total_mem: os.totalmem(), uptime: os.uptime(), load: os.loadavg() },
    process: { node: process.version, uptime: process.uptime(), pid: process.pid },
    storage: { db: dbSize, recordings: dirSize('recordings'), voicemail: dirSize('voicemail'), backups: dirSize('backups'), fax: dirSize('fax') },
    pbx: fsx ? fsx.fsStatus() : null,
    counts: { users: one('SELECT COUNT(*) AS n FROM users WHERE active=1').n, calls_24h: one('SELECT COUNT(*) AS n FROM calls WHERE started>?', Date.now() - 864e5).n,
      trunks_up: one("SELECT COUNT(*) AS n FROM trunks WHERE enabled=1 AND status='up'").n, trunks: one('SELECT COUNT(*) AS n FROM trunks WHERE enabled=1').n },
  };
});

// ======================= event logs & troubleshooting =======================
route('GET', '/api/events', { perm: 'settings.admin' }, ({ url }) => recentEvents(int(url.searchParams.get('limit')) || 200, url.searchParams.get('category') || null));
route('POST', '/api/troubleshoot/email', { perm: 'settings.admin' }, async ({ body }) => {
  const m = await import('./mailer.js');
  try { return await m.sendMail({ to: str(body.to, 200), subject: 'CareConnect test e-mail', text: `This is a test message from CareConnect at ${new Date().toLocaleString()}.` }); }
  catch (e) { fail(502, e.message); }
});
route('POST', '/api/troubleshoot/ping', { perm: 'settings.admin' }, ({ body }) => new Promise((resolve) => {
  const host = str(body.host, 120);
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) fail(400, 'Enter a hostname or IP address.');
  execFile('ping', ['-c', '4', host], { timeout: 15000 }, (err, stdout, stderr) => resolve({ output: (stdout || '') + (stderr || '') || err?.message }));
}));
route('POST', '/api/troubleshoot/port', { perm: 'settings.admin' }, async ({ body }) => {
  const host = str(body.host, 120); const port = int(body.port);
  if (!/^[A-Za-z0-9.:-]+$/.test(host) || !(port > 0 && port < 65536)) fail(400, 'Enter host and port.');
  const net = await import('node:net');
  return new Promise((resolve) => {
    const t0 = Date.now(); const s = net.connect({ host, port });
    s.setTimeout(4000, () => { s.destroy(); resolve({ open: false, error: 'timeout' }); });
    s.on('connect', () => { s.end(); resolve({ open: true, ms: Date.now() - t0 }); });
    s.on('error', (e) => resolve({ open: false, error: e.message }));
  });
});
route('GET', '/api/troubleshoot/logs', { perm: 'settings.admin' }, () => ({ lines: serverLog.slice(-400) }));

// capture server console output for the Troubleshooting page
export const serverLog = [];
for (const lvl of ['log', 'warn', 'error']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => { serverLog.push(`${new Date().toISOString()} ${lvl.toUpperCase()} ${a.map((x) => (typeof x === 'string' ? x : x?.stack || JSON.stringify(x))).join(' ')}`); if (serverLog.length > 1000) serverLog.shift(); orig(...a); };
}

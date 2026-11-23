// CareConnect — dependency-free SMTP client (STARTTLS / implicit TLS, AUTH PLAIN/LOGIN, attachments)
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';
import { getSetting } from './db.js';

function smtpSession(sock) {
  let buf = ''; const waiters = [];
  const onData = (d) => {
    buf += d.toString('utf8');
    // a full reply ends with a line "NNN text" (no dash)
    for (;;) {
      const m = /(^|\r\n)(\d{3}) [^\r\n]*\r\n/.exec(buf);
      if (!m) break;
      const end = m.index + m[0].length;
      const reply = buf.slice(0, end); buf = buf.slice(end);
      const w = waiters.shift(); if (w) w.resolve({ code: Number(m[2]), text: reply.trim() });
    }
  };
  sock.on('data', onData);
  sock.on('error', (e) => { while (waiters.length) waiters.shift().reject(e); });
  const read = () => new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  const cmd = async (line, expect) => {
    if (line !== null) sock.write(line + '\r\n');
    const r = await read();
    if (expect && !expect.includes(r.code)) throw new Error(`SMTP ${line?.split(' ')[0] || 'greeting'} failed: ${r.text}`);
    return r;
  };
  return { cmd, detach: () => sock.off('data', onData) };
}

const b64 = (s) => Buffer.from(s).toString('base64');
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const addrOnly = (a) => (/<([^>]+)>/.exec(a)?.[1] || a).trim();

export function buildMime({ from, to, subject, text, html, attachments = [] }) {
  const boundary = `cc_${crypto.randomBytes(12).toString('hex')}`;
  const headers = [
    `From: ${from}`, `To: ${to.join(', ')}`, `Subject: ${encodeHeader(subject)}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${os.hostname() || 'careconnect'}>`, 'MIME-Version: 1.0', 'X-Mailer: CareConnect',
  ];
  const parts = [];
  parts.push(`Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(text || ''))}`);
  if (html) parts.push(`Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(html))}`);
  for (const a of attachments) {
    parts.push(`Content-Type: ${a.contentType || 'application/octet-stream'}; name="${a.filename}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${a.filename}"\r\n\r\n${wrap76(Buffer.from(a.content).toString('base64'))}`);
  }
  const body = parts.map((p) => `--${boundary}\r\n${p}`).join('\r\n') + `\r\n--${boundary}--\r\n`;
  return `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${body}`;
}

export async function sendMail({ to, subject, text, html, attachments, config = null }) {
  const c = config || {
    host: getSetting('smtp_host'), port: Number(getSetting('smtp_port')) || 587, secure: getSetting('smtp_secure'),
    user: getSetting('smtp_user'), pass: getSetting('smtp_pass'), from: getSetting('smtp_from'),
  };
  if (!c.host) throw new Error('SMTP is not configured (Admin → Notifications).');
  const rcpts = (Array.isArray(to) ? to : String(to).split(',')).map((x) => x.trim()).filter(Boolean);
  if (!rcpts.length) throw new Error('No recipients.');
  const connect = () => new Promise((resolve, reject) => {
    const opts = { host: c.host, port: c.port, servername: c.host, rejectUnauthorized: c.rejectUnauthorized !== false };
    const s = c.secure === 'tls' ? tls.connect(opts, () => resolve(s)) : net.connect(opts, () => resolve(s));
    s.setTimeout(30000, () => s.destroy(new Error('SMTP timeout')));
    s.once('error', reject);
  });
  let sock = await connect();
  let sess = smtpSession(sock);
  try {
    await sess.cmd(null, [220]);
    const helo = os.hostname() || 'careconnect';
    let ehlo = await sess.cmd(`EHLO ${helo}`, [250]);
    if (c.secure === 'starttls' || (c.secure !== 'none' && c.secure !== 'tls' && /STARTTLS/i.test(ehlo.text))) {
      await sess.cmd('STARTTLS', [220]);
      sess.detach();
      sock = await new Promise((resolve, reject) => { const t = tls.connect({ socket: sock, servername: c.host, rejectUnauthorized: c.rejectUnauthorized !== false }, () => resolve(t)); t.once('error', reject); });
      sess = smtpSession(sock);
      ehlo = await sess.cmd(`EHLO ${helo}`, [250]);
    }
    if (c.user) {
      if (/AUTH[^\r\n]*PLAIN/i.test(ehlo.text)) await sess.cmd(`AUTH PLAIN ${b64(`\0${c.user}\0${c.pass}`)}`, [235]);
      else { await sess.cmd('AUTH LOGIN', [334]); await sess.cmd(b64(c.user), [334]); await sess.cmd(b64(c.pass), [235]); }
    }
    await sess.cmd(`MAIL FROM:<${addrOnly(c.from)}>`, [250]);
    for (const r of rcpts) await sess.cmd(`RCPT TO:<${addrOnly(r)}>`, [250, 251]);
    await sess.cmd('DATA', [354]);
    const msg = buildMime({ from: c.from, to: rcpts, subject, text, html, attachments }).replace(/\r\n\./g, '\r\n..');
    await sess.cmd(`${msg}\r\n.`, [250]);
    await sess.cmd('QUIT', [221]).catch(() => {});
    return { ok: true, recipients: rcpts.length };
  } finally { sock.end(); }
}

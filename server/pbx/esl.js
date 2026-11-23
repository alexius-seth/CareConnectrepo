// CareConnect — FreeSWITCH Event Socket Library (inbound mode) client, dependency-free.
import net from 'node:net';
import { EventEmitter } from 'node:events';

export const EVENTS = [
  'CHANNEL_CREATE', 'CHANNEL_ANSWER', 'CHANNEL_BRIDGE', 'CHANNEL_HANGUP_COMPLETE', 'CHANNEL_HOLD', 'CHANNEL_UNHOLD', 'CHANNEL_PROGRESS',
  'RECORD_STOP', 'BACKGROUND_JOB', 'HEARTBEAT',
  'CUSTOM', 'sofia::register', 'sofia::unregister', 'sofia::expire', 'sofia::gateway_state', 'verto::login', 'verto::client_disconnect',
  'careconnect::queue', 'spandsp::rxfaxresult', 'spandsp::txfaxresult', 'conference::maintenance', 'valet_parking::info',
];

/** Parse one ESL frame from a buffer. Returns { headers, body, rest } or null when incomplete. */
export function parseFrame(buf) {
  const sep = buf.indexOf('\n\n');
  if (sep < 0) return null;
  const headers = {};
  for (const line of buf.subarray(0, sep).toString('utf8').split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) { const v = line.slice(i + 1).trim(); let dv = v; try { dv = decodeURIComponent(v); } catch {} headers[line.slice(0, i).trim()] = dv; }
  }
  const len = Number(headers['Content-Length'] || 0);
  const start = sep + 2;
  if (buf.length < start + len) return null;
  return { headers, body: buf.subarray(start, start + len).toString('utf8'), rest: buf.subarray(start + len) };
}

export class EslClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 8021, password = 'ClueCon', reconnect = true } = {}) {
    super();
    Object.assign(this, { host, port, password, reconnect });
    this.connected = false; this.authed = false; this.queue = []; this.buf = Buffer.alloc(0); this.retry = 1000; this.closing = false;
  }
  connect() {
    this.closing = false;
    this.sock = net.connect({ host: this.host, port: this.port });
    this.sock.setKeepAlive(true, 30000);
    this.sock.on('connect', () => { this.connected = true; this.retry = 1000; });
    this.sock.on('data', (d) => this.onData(d));
    this.sock.on('error', (e) => { this.lastError = e.message; this.emit('error', e); });
    this.sock.on('close', () => {
      const was = this.authed;
      this.connected = false; this.authed = false;
      for (const q of this.queue) q.reject(new Error('ESL disconnected'));
      this.queue = [];
      if (was) this.emit('disconnected');
      if (this.reconnect && !this.closing) { setTimeout(() => this.connect(), this.retry); this.retry = Math.min(this.retry * 2, 30000); }
    });
    return this;
  }
  close() { this.closing = true; this.reconnect = false; try { this.sock?.end(); } catch {} }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const f = parseFrame(this.buf);
      if (!f) break;
      this.buf = f.rest;
      this.onFrame(f);
    }
  }
  onFrame({ headers, body }) {
    const ct = headers['Content-Type'];
    if (ct === 'auth/request') { this.sock.write(`auth ${this.password}\n\n`); this.authing = true; return; }
    if (ct === 'command/reply' && this.authing) {
      this.authing = false;
      if (String(headers['Reply-Text']).startsWith('+OK')) {
        this.authed = true;
        this.sock.write(`event json ${EVENTS.join(' ')}\n\n`);
        this.queue.push({ resolve: () => this.emit('ready'), reject: () => {} });
      } else { this.lastError = 'ESL authentication failed'; this.emit('error', new Error(this.lastError)); this.reconnect = false; this.sock.end(); }
      return;
    }
    if (ct === 'command/reply' || ct === 'api/response') {
      const q = this.queue.shift();
      if (q) q.resolve(ct === 'api/response' ? body : headers['Reply-Text'] || '');
      return;
    }
    if (ct === 'text/event-json') {
      let ev; try { ev = JSON.parse(body); } catch { return; }
      this.emit('event', ev);
      return;
    }
    if (ct === 'log/data') { this.emit('log', `${headers['Log-Level'] || ''} ${body}`.trim()); return; }
    if (ct === 'text/disconnect-notice') this.sock.end();
  }
  send(cmd) {
    if (!this.authed) return Promise.reject(new Error('FreeSWITCH is not connected'));
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.sock.write(`${cmd}\n\n`);
      setTimeout(() => reject(new Error('ESL command timeout')), 15000).unref?.();
    });
  }
  api(cmd) { return this.send(`api ${cmd}`); }
  bgapi(cmd, jobUuid) { return this.send(`bgapi ${cmd}${jobUuid ? `\nJob-UUID: ${jobUuid}` : ''}`); }
}

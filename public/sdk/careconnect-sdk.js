/*!
 * CareConnect JavaScript SDK — works in browsers and Node.js 18+.
 *   const cc = new CareConnect({ baseUrl: 'https://careconnect.hospital.local', apiKey: 'ccak_…' });
 *   await cc.dial('1411', { from: '1001' });
 *   cc.on('call.ended', (e) => console.log(e));  cc.connect();
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CareConnect = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  class CareConnect {
    constructor({ baseUrl = '', apiKey }) {
      if (!apiKey) throw new Error('CareConnect SDK: apiKey is required');
      this.baseUrl = baseUrl.replace(/\/$/, ''); this.apiKey = apiKey; this.handlers = {};
    }
    async request(method, path, body) {
      const r = await fetch(this.baseUrl + path, { method, headers: { Authorization: `Bearer ${this.apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const data = await r.json().catch(() => null);
      if (!r.ok) { const e = new Error((data && data.error) || `HTTP ${r.status}`); e.status = r.status; throw e; }
      return data;
    }
    // ---- directory ----
    users() { return this.request('GET', '/api/users'); }
    oncall() { return this.request('GET', '/api/oncall/now'); }
    phonebook() { return this.request('GET', '/api/phonebook'); }
    // ---- calls ----
    dial(to, { from } = {}) { return this.request('POST', '/api/cti/dial', { to, ext: from }); }
    control(action, to) { return this.request('POST', `/api/cti/${action}`, { to }); }
    calls(params = {}) { return this.request('GET', `/api/calls?${new URLSearchParams(params)}`); }
    activeCalls() { return this.request('GET', '/api/calls/active'); }
    queues() { return this.request('GET', '/api/queues'); }
    // ---- clinical ----
    triggerCode(type, location, { deptId, notes } = {}) { return this.request('POST', '/api/codes', { type, location, dept_id: deptId, notes }); }
    nurseCall(roomId, kind, bed = 'A') { return this.request('POST', '/api/nursecalls', { room_id: roomId, kind, bed }); }
    sendHl7(message) { return fetch(`${this.baseUrl}/api/hl7`, { method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'text/plain' }, body: message }).then((r) => r.json()); }
    // ---- messaging ----
    message({ channel, toUser, body, priority = 'normal' }) { return this.request('POST', '/api/messages', { channel, to_user: toUser, body, priority }); }
    page(message, zone = 'all') { return this.request('POST', '/api/pages', { message, zone }); }
    stats() { return this.request('GET', '/api/stats'); }
    // ---- events ----
    on(event, fn) { (this.handlers[event] ||= []).push(fn); return this; }
    connect(events = []) {
      if (typeof EventSource === 'undefined') throw new Error('EventSource not available — in Node use a polyfill such as "eventsource".');
      const q = new URLSearchParams({ api_key: this.apiKey, ...(events.length ? { events: events.join(',') } : {}) });
      this.es = new EventSource(`${this.baseUrl}/api/v1/events?${q}`);
      const names = new Set([...Object.keys(this.handlers), ...events]);
      for (const n of names) this.es.addEventListener(n, (e) => (this.handlers[n] || []).forEach((f) => f(JSON.parse(e.data))));
      return this;
    }
    close() { this.es?.close(); }
  }
  return CareConnect;
}));

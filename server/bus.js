// CareConnect — realtime event bus over Server-Sent Events (device-aware)
let nextId = 1;
const clients = new Map(); // cid -> { uid, res, device, since }
const listeners = { online: [], offline: [], event: [] };

export const bus = {
  on(evt, fn) { listeners[evt].push(fn); },

  add(uid, res, device = 'Web') {
    const id = nextId++;
    const wasOnline = this.isOnline(uid);
    clients.set(id, { uid, res, device, since: Date.now() });
    if (!wasOnline) listeners.online.forEach((f) => f(uid));
    return id;
  },

  remove(id) {
    const c = clients.get(id);
    if (!c) return;
    clients.delete(id);
    listeners.offline.forEach((f) => f(c.uid, id, !this.isOnline(c.uid)));
  },

  isOnline(uid) { for (const c of clients.values()) if (c.uid === uid) return true; return false; },
  onlineUsers() { return new Set([...clients.values()].map((c) => c.uid)); },
  devicesOf(uid) { return [...clients].filter(([, c]) => c.uid === uid).map(([id, c]) => ({ cid: id, device: c.device, since: c.since })); },
  ownerOf(cid) { return clients.get(cid)?.uid ?? null; },
  count() { return clients.size; },

  /** publish(event, data, uids?, exceptCid?) — uids: array/Set of user ids, or null for everyone */
  publish(event, data, uids = null, exceptCid = null) {
    const target = uids ? new Set(uids) : null;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [id, c] of clients) {
      if (target && !target.has(c.uid)) continue;
      if (id === exceptCid) continue;
      try { c.res.write(frame); } catch { this.remove(id); }
    }
    listeners.event.forEach((f) => { try { f(event, data, uids); } catch {} });
  },

  /** Send to one device (SSE connection). */
  toDevice(cid, event, data) {
    const c = clients.get(cid);
    if (!c) return false;
    try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { this.remove(cid); return false; }
  },

  kick(uid) {
    for (const [id, c] of clients) if (c.uid === uid) { try { c.res.end(); } catch {} this.remove(id); }
  },

  heartbeat() {
    for (const [id, c] of clients) { try { c.res.write(': ping\n\n'); } catch { this.remove(id); } }
  },
};

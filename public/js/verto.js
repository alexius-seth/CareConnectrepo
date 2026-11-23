// CareConnect — minimal FreeSWITCH Verto (JSON-RPC over WebSocket) client.
// Used when Admin → PBX gateway is in FreeSWITCH mode: the browser becomes a registered endpoint
// that can reach PSTN trunks, IP desk phones, FreeSWITCH IVRs and conferences.
export class VertoClient {
  constructor({ url, login, passwd, onInvite, onAnswer, onMedia, onBye, onState }) {
    Object.assign(this, { url, login, passwd, onInvite, onAnswer, onMedia, onBye, onState });
    this.sessid = crypto.randomUUID(); this.id = 1; this.pending = new Map(); this.ready = false; this.closed = false;
  }
  connect() {
    this.ws = new WebSocket(this.url);
    this.ws.onopen = () => this.call('login', { login: this.login, passwd: this.passwd, sessid: this.sessid })
      .then(() => { this.ready = true; this.onState?.('ready'); }).catch((e) => this.onState?.('error', e.message));
    this.ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data));
    this.ws.onclose = () => { this.ready = false; this.onState?.('closed'); if (!this.closed) setTimeout(() => this.connect(), 3000); };
    this.ws.onerror = () => this.onState?.('error', 'WebSocket error');
  }
  close() { this.closed = true; try { this.ws.close(); } catch {} }
  call(method, params) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params: { sessid: this.sessid, ...params }, id }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} timed out`)); } }, 15000);
    });
  }
  reply(id, method) { this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: { method } })); }
  onMessage(m) {
    if (m.id && this.pending.has(m.id) && !m.method) {
      const p = this.pending.get(m.id); this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'Verto error')); else p.resolve(m.result);
      return;
    }
    const prm = m.params || {};
    switch (m.method) {
      case 'verto.invite': this.reply(m.id, m.method); this.onInvite?.(prm); break;
      case 'verto.answer': this.reply(m.id, m.method); this.onAnswer?.(prm); break;
      case 'verto.media': this.reply(m.id, m.method); this.onMedia?.(prm); break;
      case 'verto.bye': this.reply(m.id, m.method); this.onBye?.(prm); break;
      case 'verto.punt': this.close(); this.onState?.('punted'); break;
      default: if (m.id && m.method) this.reply(m.id, m.method);
    }
  }
  dialog(callID, extra = {}) { return { callID, login: this.login, ...extra }; }
  invite(callID, dest, sdp, callerName, callerNum) {
    return this.call('verto.invite', { sdp, dialogParams: this.dialog(callID, { destination_number: dest, caller_id_name: callerName, caller_id_number: callerNum, useVideo: false, useStereo: false, screenShare: false, dedEnc: false, mirrorInput: false, outgoingBandwidth: 'default', incomingBandwidth: 'default' }) });
  }
  answer(callID, sdp) { return this.call('verto.answer', { sdp, dialogParams: this.dialog(callID) }); }
  bye(callID) { return this.call('verto.bye', { dialogParams: this.dialog(callID), cause: 'NORMAL_CLEARING', causeCode: 16 }).catch(() => {}); }
  hold(callID, on) { return this.call('verto.modify', { action: on ? 'hold' : 'unhold', dialogParams: this.dialog(callID) }); }
  transfer(callID, destination) { return this.call('verto.modify', { action: 'transfer', destination, dialogParams: this.dialog(callID) }); }
  dtmf(callID, digit) { return this.call('verto.info', { dtmf: String(digit), dialogParams: this.dialog(callID) }); }
}

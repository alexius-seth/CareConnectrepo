// CareConnect — minimal ASN.1 BER codec (enough for LDAP v3 and SNMP v2c)
export const T = { BOOL: 0x01, INT: 0x02, OCTET: 0x04, NULL: 0x05, OID: 0x06, ENUM: 0x0a, SEQ: 0x30, SET: 0x31 };

function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = []; while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
export const tlv = (tag, content) => { const c = Buffer.isBuffer(content) ? content : Buffer.from(content); return Buffer.concat([Buffer.from([tag]), encLen(c.length), c]); };
export const seq = (...items) => tlv(T.SEQ, Buffer.concat(items));
export const set = (...items) => tlv(T.SET, Buffer.concat(items));
export const ctx = (n, content, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, Buffer.concat([].concat(content)));
export const app = (n, content, constructed = true) => tlv((constructed ? 0x60 : 0x40) | n, Buffer.concat([].concat(content)));
export const str = (s, tag = T.OCTET) => tlv(tag, Buffer.from(String(s), 'utf8'));
export const nul = () => Buffer.from([T.NULL, 0]);
export function int(n, tag = T.INT) {
  let v = BigInt(n); const bytes = [];
  do { bytes.unshift(Number(v & 0xffn)); v >>= 8n; } while (v > 0n && v !== -1n);
  if (BigInt(n) >= 0n && bytes[0] & 0x80) bytes.unshift(0);
  return tlv(tag, Buffer.from(bytes));
}
export const bool = (b) => tlv(T.BOOL, Buffer.from([b ? 0xff : 0]));
export function oid(dotted) {
  const p = String(dotted).split('.').map(Number);
  const out = [p[0] * 40 + p[1]];
  for (const n of p.slice(2)) {
    const stack = [n & 0x7f]; let v = n >>> 7;
    while (v) { stack.unshift((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(...stack);
  }
  return tlv(T.OID, Buffer.from(out));
}

/** Decode one TLV at offset; returns { tag, len, value(Buffer), end, children? } */
export function decode(buf, off = 0) {
  const tag = buf[off];
  let len = buf[off + 1]; let p = off + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p + i]; p += n; }
  if (p + len > buf.length) throw new Error('BER: truncated');
  const value = buf.subarray(p, p + len);
  const node = { tag, len, value, end: p + len, start: off };
  if (tag & 0x20) { node.children = []; let q = 0; while (q < value.length) { const ch = decode(value, q); node.children.push(ch); q = ch.end; } }
  return node;
}
/** Length of a complete PDU at the start of buf, or -1 if incomplete. */
export function pduLength(buf) {
  if (buf.length < 2) return -1;
  let len = buf[1]; let p = 2;
  if (len & 0x80) { const n = len & 0x7f; if (buf.length < 2 + n) return -1; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[2 + i]; p += n; }
  return buf.length >= p + len ? p + len : -1;
}
export const toInt = (node) => { let v = 0n; for (const b of node.value) v = (v << 8n) | BigInt(b); if (node.value[0] & 0x80) v -= 1n << BigInt(node.value.length * 8); return Number(v); };
export const toStr = (node) => node.value.toString('utf8');
export function toOid(node) {
  const b = node.value; const out = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = (v << 7) | (b[i] & 0x7f); if (!(b[i] & 0x80)) { out.push(v); v = 0; } }
  return out.join('.');
}

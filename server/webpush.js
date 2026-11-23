// CareConnect — Web Push (VAPID + RFC 8291 aes128gcm), dependency-free.
// Lets the installed CareConnect app (desktop / Android / iOS PWA) receive alerts while closed.
import crypto from 'node:crypto';
import { all, run, insert, one, getSetting, setSetting } from './db.js';
import { route, fail, str } from './http.js';

export function vapidKeys() {
  let pub = getSetting('vapid_public'); let priv = getSetting('vapid_private');
  if (!pub || !priv) {
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    pub = ecdh.getPublicKey().toString('base64url'); priv = ecdh.getPrivateKey().toString('base64url');
    setSetting('vapid_public', pub); setSetting('vapid_private', priv);
  }
  return { pub, priv };
}
function vapidJwt(endpoint) {
  const { pub, priv } = vapidKeys();
  const aud = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: getSetting('vapid_subject') || 'mailto:admin@localhost' })).toString('base64url');
  const pubBuf = Buffer.from(pub, 'base64url');
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: priv, x: pubBuf.subarray(1, 33).toString('base64url'), y: pubBuf.subarray(33, 65).toString('base64url') }, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${header}.${payload}.${sig}`;
}
/** RFC 8291 message encryption */
export function encryptPayload(p256dhB64, authB64, plaintext) {
  const uaPublic = Buffer.from(p256dhB64, 'base64url');
  const authSecret = Buffer.from(authB64, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}
export async function sendPush(sub, data) {
  const body = encryptPayload(sub.p256dh, sub.auth, JSON.stringify(data));
  const r = await fetch(sub.endpoint, { method: 'POST', signal: AbortSignal.timeout(10000), body, headers: {
    TTL: '86400', Urgency: data.urgent ? 'high' : 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
    Authorization: `vapid t=${vapidJwt(sub.endpoint)}, k=${vapidKeys().pub}` } });
  if (r.status === 404 || r.status === 410) run('DELETE FROM push_subs WHERE id=?', sub.id);
  return r.status;
}
export async function pushToUsers(userIds, data) {
  if (!userIds?.length) return;
  const subs = all(`SELECT * FROM push_subs WHERE user_id IN (${userIds.map(() => '?').join(',')})`, ...userIds);
  await Promise.allSettled(subs.map((s) => sendPush(s, data)));
}

route('GET', '/api/push/key', () => ({ key: vapidKeys().pub }));
route('POST', '/api/push/subscribe', ({ user, body }) => {
  const endpoint = str(body.endpoint, 1000);
  if (!/^https:\/\//.test(endpoint) || !body.keys?.p256dh || !body.keys?.auth) fail(400, 'Invalid subscription.');
  run('DELETE FROM push_subs WHERE endpoint=?', endpoint);
  insert('INSERT INTO push_subs(user_id,endpoint,p256dh,auth,created) VALUES(?,?,?,?,?)', user.id, endpoint, str(body.keys.p256dh, 200), str(body.keys.auth, 100), Date.now());
  return { ok: true };
});
route('POST', '/api/push/test', async ({ user }) => {
  const n = one('SELECT COUNT(*) AS n FROM push_subs WHERE user_id=?', user.id).n;
  if (!n) fail(400, 'This device has not enabled notifications yet.');
  await pushToUsers([user.id], { title: 'CareConnect', body: 'Push notifications are working on this device.', url: '/' });
  return { ok: true, devices: n };
});

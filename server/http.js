// CareConnect — HTTP routing core shared by every route module
import crypto from 'node:crypto';
import { one, run } from './db.js';
import { can } from './constants.js';

export const SESSION_TTL = 12 * 36e5;
export const COOKIE = 'cc_session';
const routes = [];

export const fail = (status, message, extra = {}) => { throw { status, message, ...extra }; };
export const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
export const int = (v) => (v === null || v === undefined || v === '' ? null : Number.parseInt(v, 10));
export const bool = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
export const ipOf = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

/**
 * route(method, pattern, opts, fn)
 * opts.auth=false   public endpoint
 * opts.perm         permission required (see constants.PERMS)
 * opts.raw=true     body is delivered as a Buffer (uploads)
 * opts.form=true    body is application/x-www-form-urlencoded (FreeSWITCH, webhooks)
 * opts.csrf=false   skip the same-origin JSON guard (machine-to-machine endpoints)
 * opts.maxBody      bytes (default 1 MB)
 */
export function route(method, pattern, opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {}; }
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, fn, ...opts, auth: opts.auth !== false });
}

export const sendJson = (res, status, obj, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};

export function readRaw(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject({ status: 413, message: 'Payload too large' }); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export const cookieOf = (req, name) => {
  for (const p of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = p.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
};

// ---- pluggable hooks (set by security.js / apikeys) ----
const hooks = { beforeRequest: [], resolveApiKey: null };
export const onBeforeRequest = (fn) => hooks.beforeRequest.push(fn);
export const setApiKeyResolver = (fn) => { hooks.resolveApiKey = fn; };

export function sessionUser(req) {
  const tok = cookieOf(req, COOKIE);
  if (!tok) return null;
  const s = one('SELECT * FROM sessions WHERE token=? AND expires>?', tok, Date.now());
  if (!s) return null;
  const u = one('SELECT * FROM users WHERE id=? AND active=1', s.user_id);
  if (!u) return null;
  if (s.expires - Date.now() < SESSION_TTL / 2) run('UPDATE sessions SET expires=? WHERE token=?', Date.now() + SESSION_TTL, tok);
  u.token = tok;
  return u;
}

function apiKeyUser(req, url) {
  const h = String(req.headers.authorization || '');
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : (url.pathname.startsWith('/api/v1/') ? url.searchParams.get('api_key') : null);
  if (!key || !hooks.resolveApiKey) return null;
  return hooks.resolveApiKey(key, req);
}

export function newSession(res, req, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  run('INSERT INTO sessions(token,user_id,created,expires,ip) VALUES(?,?,?,?,?)', token, userId, Date.now(), Date.now() + SESSION_TTL, ipOf(req));
  const secure = req.socket.encrypted ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}`);
  return token;
}

export async function dispatch(req, res, url) {
  const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
  if (!r) return sendJson(res, 404, { error: 'Not found' });
  try {
    for (const h of hooks.beforeRequest) h(req, url, r);
    let user = null;
    let viaKey = false;
    if (r.auth) {
      user = sessionUser(req);
      if (!user) { user = apiKeyUser(req, url); viaKey = !!user; }
      if (!user) fail(401, 'Please sign in.');
      if (viaKey && user.scopes && !user.scopes.includes(req.method === 'GET' ? 'read' : 'write') && !user.scopes.includes('admin')) fail(403, 'API key scope does not allow this.');
    }
    // CSRF hardening for browser sessions: state-changing requests must be same-origin
    if (req.method !== 'GET' && r.csrf !== false && !viaKey) {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) fail(403, 'Cross-origin request blocked.');
      if (!r.raw && !r.form && !String(req.headers['content-type'] || '').includes('application/json')) fail(415, 'Use application/json.');
    }
    if (r.perm && !can(user, r.perm)) fail(403, 'You do not have permission for this action.');
    const m = r.re.exec(url.pathname);
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    let body = {};
    if (req.method !== 'GET') {
      const buf = await readRaw(req, r.maxBody || 1e6);
      if (r.raw) body = buf;
      else if (r.form || String(req.headers['content-type'] || '').includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(buf.toString('utf8')));
      else if (buf.length) { try { body = JSON.parse(buf.toString('utf8')); } catch { fail(400, 'Invalid JSON'); } }
      req.rawBody = buf;
    }
    const out = await r.fn({ req, res, url, user, body, params, viaKey });
    if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
  } catch (e) {
    if (e && e.status) return res.headersSent ? res.end() : sendJson(res, e.status, { error: e.message, code: e.code, toUser: e.toUser, ...(e.extra || {}) });
    console.error('[api]', req.method, url.pathname, e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
  }
}
export const allRoutes = () => routes.map((r) => ({ method: r.method, path: r.re.source, perm: r.perm, auth: r.auth }));

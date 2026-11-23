// CareConnect — Hospital Unified Communications & Operations Platform
// Entry point: HTTP(S) server, static files, module wiring, protocol services.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, setSetting } from './db.js';
import { seedIfEmpty, DEMO_PASSWORD, PRODUCTION, INITIAL_ADMIN_PASSWORD } from './seed.js';
import { seedV2 } from './seed2.js';
import { dispatch } from './http.js';
import './security.js';
import { onSettingsChanged } from './api.js';
import './features-api.js';
import { countRequest } from './ops.js';
import './integrations.js';
import './webpush.js';
import './openapi.js';
import * as tel from './telephony.js';
import { startFreeswitch, setTelephony } from './pbx/freeswitch.js';
import './pbx/provision.js';
import { startEngine } from './engine.js';
import { startLdapServer } from './ldap.js';
import { startSnmp } from './snmp.js';
import { startAmi } from './ami.js';
import { startHl7 } from './integrations.js';
import { bus } from './bus.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

initDb(process.env.CARECONNECT_DB || path.join(ROOT, 'data', 'careconnect.db'));
const seeded = seedIfEmpty();
seedV2();
// Infrastructure settings can be pinned by the installer through environment variables (they win over the database).
const ENV_SETTINGS = { CC_MEDIA_MODE: 'media_mode', CC_FS_HOST: 'fs_host', CC_FS_ESL_PORT: 'fs_esl_port', CC_FS_ESL_PASSWORD: 'fs_esl_password',
  CC_FS_DOMAIN: 'fs_domain', CC_FS_SIP_PORT: 'fs_sip_port', CC_FS_WSS_URL: 'fs_wss_url', CC_FS_XML_SECRET: 'fs_xml_secret',
  CC_FS_MEDIA_PATH: 'fs_media_path', CC_PUBLIC_HOST: 'public_host', CC_HOSPITAL_NAME: 'hospital_name' };
for (const [env, key] of Object.entries(ENV_SETTINGS)) if (process.env[env]) setSetting(key, process.env[env]);
setTelephony(tel);
startEngine();
bus.on('event', (name) => { if (name === 'presence_hint') tel.broadcastPresence(); });

// protocol services (each is off until a port / mode is configured in Admin)
const services = { freeswitch: startFreeswitch, ldap: startLdapServer, snmp: startSnmp, ami: startAmi, hl7: startHl7 };
for (const [name, start] of Object.entries(services)) { try { start(); } catch (e) { console.warn(`[${name}]`, e.message); } }
onSettingsChanged((keys) => {
  const k = keys.join(' ');
  if (/media_mode|fs_/.test(k)) startFreeswitch();
  if (/ldap_server/.test(k)) startLdapServer();
  if (/snmp_/.test(k)) startSnmp();
  if (/ami_port/.test(k)) startAmi();
  if (/hl7_port/.test(k)) startHl7();
});

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.zip': 'application/zip',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss: ws:; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=(), display-capture=(self)',
};

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': st.size };
    if (p === '/sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
}

async function handler(req, res) {
  countRequest();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (req.socket.encrypted) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/fs/') || url.pathname.startsWith('/prov/') || url.pathname.startsWith('/hooks/')) return await dispatch(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { res.writeHead(500); res.end('Server error'); }
  }
}

// TLS is required for microphone/camera access on any host other than localhost.
const tls = process.env.TLS_CERT && process.env.TLS_KEY ? { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) } : null;
const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.keepAliveTimeout = 65000;
server.requestTimeout = 0; // SSE streams stay open

server.listen(PORT, HOST, () => {
  const scheme = tls ? 'https' : 'http';
  console.log(`\n  CareConnect is running →  ${scheme}://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}\n`);
  if (seeded && PRODUCTION) console.log(`  Production setup complete. Sign in as  admin  with the initial password:  ${INITIAL_ADMIN_PASSWORD}\n  You will be asked to change it immediately.\n`);
  else if (seeded) console.log(`  Demo accounts created. Password for every demo account: ${DEMO_PASSWORD}\n  (change it under Admin → Users, or set CARECONNECT_DEMO_PASSWORD before first run)\n`);
});

const shutdown = () => { console.log('\nShutting down CareConnect …'); server.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

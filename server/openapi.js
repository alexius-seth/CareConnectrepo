// CareConnect — public API surface: OpenAPI 3 document + integration event stream (/api/v1)
import { route, str } from './http.js';
import { bus } from './bus.js';
import { getSetting } from './db.js';
import { onFeatureEvent } from './features.js';

const op = (summary, tag, extra = {}) => ({ summary, tags: [tag], security: [{ bearer: [] }], responses: { 200: { description: 'OK' }, 401: { description: 'Missing / invalid key' }, 403: { description: 'Scope or permission denied' } }, ...extra });
const body = (props, required = []) => ({ requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required, properties: props } } } } });
const S = (type, description) => ({ type, description });

export const OPENAPI = () => ({
  openapi: '3.0.3',
  info: { title: 'CareConnect API', version: '2.0.0', description: `REST API of ${getSetting('hospital_name')} CareConnect. Authenticate with an API key: \`Authorization: Bearer ccak_…\`. Keys carry scopes (read, write, calls, admin) and act as the user they were issued for, with that user's permissions.` },
  servers: [{ url: '/' }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/api/bootstrap': { get: op('Directory, presence, queues, codes and nurse calls in one call', 'Directory') },
    '/api/users': { get: op('List staff & extensions', 'Directory') },
    '/api/phonebook': { get: op('Hospital phonebook', 'Directory'), post: op('Add contact', 'Directory', body({ name: S('string'), number: S('string'), company: S('string') }, ['name', 'number'])) },
    '/api/oncall/now': { get: op('Who is on call right now, per department', 'Directory') },
    '/api/cti/dial': { post: op('Click-to-call: ring the user’s softphone / desk phone, then dial', 'Calls', body({ to: S('string', 'Number to call'), ext: S('string', 'Originating extension (requires calls/admin scope for others)') }, ['to'])) },
    '/api/cti/{action}': { post: op('Desk-phone control (hangup, hold, unhold, transfer)', 'Calls', { parameters: [{ name: 'action', in: 'path', required: true, schema: { type: 'string', enum: ['hangup', 'hold', 'unhold', 'transfer'] } }] }) },
    '/api/calls': { get: op('Call detail records (filters: days, kind, status, q, limit)', 'Calls') },
    '/api/calls.csv': { get: op('CDR export (CSV)', 'Calls') },
    '/api/calls/active': { get: op('Calls in progress', 'Calls') },
    '/api/queues': { get: op('Queues with waiting callers, agents and today’s SLA', 'Contact centre') },
    '/api/callbacks': { get: op('Missed / abandoned caller callbacks', 'Contact centre') },
    '/api/codes': { get: op('Emergency codes', 'Clinical'), post: op('Trigger an emergency code', 'Clinical', body({ type: S('string', 'BLUE, RED, PINK, …'), location: S('string'), dept_id: S('integer'), notes: S('string') }, ['type', 'location'])) },
    '/api/nursecalls': { get: op('Open nurse calls', 'Clinical'), post: op('Raise a nurse call', 'Clinical', body({ room_id: S('integer'), bed: S('string'), kind: S('string') }, ['room_id', 'kind'])) },
    '/api/hl7': { post: op('Submit an HL7 v2 ADT message (A01/A02/A03/A08) as text', 'Clinical') },
    '/api/patients': { get: op('Admitted patients by room (minimum necessary)', 'Clinical') },
    '/api/messages': { post: op('Send a secure message', 'Messaging', body({ channel: S('string', 'all | dept:CODE'), to_user: S('integer'), body: S('string'), priority: S('string', 'normal | urgent | stat') }, ['body'])) },
    '/api/pages': { post: op('Overhead page (text-to-speech)', 'Messaging', body({ zone: S('string', 'all or dept code'), message: S('string'), priority: S('string') }, ['message'])) },
    '/api/voicemail': { get: op('Voicemail for the key’s user', 'Messaging') },
    '/api/stats': { get: op('Operational KPIs and analytics', 'Reports') },
    '/api/v1/events': { get: op('Server-Sent Events stream of integration events (call.*, qcall.*, code.*, nursecall.*, voicemail.new, …). Pass ?api_key= because EventSource cannot set headers.', 'Events') },
  },
});
route('GET', '/api/v1/openapi.json', { auth: false }, () => OPENAPI());

// integration event stream for API-key clients (wallboards, CRM, BI)
const streams = new Set();
route('GET', '/api/v1/events', ({ req, res, url }) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const filter = str(url.searchParams.get('events'), 500).split(',').map((s) => s.trim()).filter(Boolean);
  const s = { res, filter };
  streams.add(s);
  res.write(`event: hello\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
  req.on('close', () => streams.delete(s));
  return undefined;
});
onFeatureEvent((type, data) => {
  if (!streams.size) return;
  const frame = `event: ${type}\ndata: ${JSON.stringify(JSON.parse(JSON.stringify(data, (k, v) => (['pw', 'sip_password', 'file'].includes(k) ? undefined : v))))}\n\n`;
  for (const s of streams) if (!s.filter.length || s.filter.includes(type)) { try { s.res.write(frame); } catch { streams.delete(s); } }
});
setInterval(() => { for (const s of streams) { try { s.res.write(': ping\n\n'); } catch { streams.delete(s); } } }, 20000).unref();
void bus;

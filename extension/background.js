// CareConnect Click-to-Call — background service worker
async function dial(number) {
  const { server, apiKey, ext } = await chrome.storage.sync.get(['server', 'apiKey', 'ext']);
  if (!server || !apiKey) { chrome.runtime.openOptionsPage(); return { ok: false, error: 'Set the CareConnect server and API key first.' }; }
  const r = await fetch(`${server.replace(/\/$/, '')}/api/cti/dial`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ to: number, ext: ext || undefined }) });
  const j = await r.json().catch(() => ({}));
  return r.ok ? { ok: true } : { ok: false, error: j.error || `HTTP ${r.status}` };
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => { if (msg.type === 'dial') { dial(msg.number).then(reply); return true; } return false; });
chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.create({ id: 'cc-dial', title: 'Call "%s" with CareConnect', contexts: ['selection'] }));
chrome.contextMenus.onClicked.addListener((info) => { if (info.menuItemId === 'cc-dial' && info.selectionText) dial(info.selectionText.replace(/[^0-9+*#]/g, '')); });

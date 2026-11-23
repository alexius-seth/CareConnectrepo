const $ = (id) => document.getElementById(id);
chrome.storage.sync.get(['server', 'apiKey', 'ext'], (v) => { $('server').value = v.server || ''; $('apiKey').value = v.apiKey || ''; $('ext').value = v.ext || ''; });
$('save').onclick = () => chrome.storage.sync.set({ server: $('server').value.trim(), apiKey: $('apiKey').value.trim(), ext: $('ext').value.trim() }, () => { $('msg').textContent = 'Saved.'; });
$('dial').onclick = () => chrome.runtime.sendMessage({ type: 'dial', number: $('quick').value }, (r) => { $('msg').textContent = r?.ok ? 'Calling — answer your phone.' : (r?.error || 'Failed'); });

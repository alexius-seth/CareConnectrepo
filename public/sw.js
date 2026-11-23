// CareConnect service worker — app-shell cache + Web Push alerts (works while the app is closed)
const CACHE = 'careconnect-v2';
const SHELL = ['/', '/index.html', '/css/app.css', '/js/app.js', '/js/core.js', '/js/views.js', '/js/views2.js', '/js/admin.js', '/js/phone.js', '/js/conference.js', '/js/verto.js', '/favicon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))); self.clients.claim(); });

// Network-first for the app shell; never cache API, media or event streams.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || /^\/(api|fs|prov|hooks)\//.test(url.pathname)) return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {}); return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match('/index.html'))));
});

self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data.json(); } catch { d = { title: 'CareConnect', body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'CareConnect', {
    body: d.body || '', icon: '/favicon.svg', badge: '/favicon.svg', tag: d.tag || undefined, renotify: !!d.urgent,
    requireInteraction: !!d.urgent, vibrate: d.urgent ? [300, 100, 300, 100, 300] : [100], data: { url: d.url || '/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = e.notification.data?.url || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if (new URL(c.url).origin === location.origin) { c.focus(); c.navigate(target).catch(() => {}); return; }
    return self.clients.openWindow(target);
  }));
});

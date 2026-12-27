// Keeps the app and the last scorecard available offline, and shows wicket notifications.
const SHELL = 'shell-v1';
const DATA = 'data-v1';

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    const res = await fetch('/', { cache: 'no-cache' });
    const html = await res.clone().text();
    await cache.put('/', res);
    // The built page names its hashed files; the stylesheet names the fonts.
    const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
    await cache.addAll(assets);
    for (const css of assets.filter((a) => a.endsWith('.css'))) {
      const text = await (await cache.match(css, { ignoreVary: true })).text();
      const fonts = [...text.matchAll(/url\((\/assets\/[^)]+-latin-\d+-normal[^)]*\.woff2)\)/g)].map((m) => m[1]);
      await cache.addAll(fonts);
    }
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== DATA) await caches.delete(k);
    await self.clients.claim();
  })());
});

const networkFirst = async (req, name, key) => {
  const cache = await caches.open(name);
  try {
    const res = await fetch(req);
    if (res.ok) await cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key, { ignoreVary: true });
    if (hit) return hit;
    throw err;
  }
};
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (e.request.mode === 'navigate') return e.respondWith(networkFirst(e.request, SHELL, '/'));
  // Only public match data is kept. Anything tied to a login goes straight to the network.
  if (/^\/api\/matches(\/[^/]+)?$/.test(url.pathname)) return e.respondWith(networkFirst(e.request, DATA, url.pathname));
  if (url.pathname.startsWith('/api/')) return;
  e.respondWith(caches.match(e.request, { ignoreVary: true }).then((hit) => hit || fetch(e.request).then((res) => {
    if (res.ok && url.pathname.startsWith('/assets/')) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
    return res;
  })));
});

self.addEventListener('push', (e) => {
  const d = e.data?.json() ?? {};
  e.waitUntil(self.registration.showNotification(d.title ?? 'Wicket!', { body: d.body, icon: '/icon-192.png', badge: '/icon-192.png', tag: `wicket-${d.matchId}`, renotify: true, data: { matchId: d.matchId } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open[0]) return open[0].focus();
    return self.clients.openWindow('/');
  })());
});

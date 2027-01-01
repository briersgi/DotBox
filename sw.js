// Keeps Dotbox working offline. It asks the network first so updates arrive, and falls back to the stored copy.
const CACHE = 'dotbox-1', FILES = ['./', 'advance.js', 'core.js', 'demo.js', 'dex1.js', 'disc.js', 'home.js', 'index.html', 'mgba-wasm.js', 'mgba.js', 'psx-card-fix.txt', 'psx-engine.js', 'psx-wasm.js', 'psx-worker.js', 'trade.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); });
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== CACHE).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url); if (r.method !== 'GET') return;
  const font = /^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname); if (u.origin !== location.origin && !font) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE), old = await c.match(r, { ignoreSearch: true }); if (font && old) return old;
    const net = fetch(r).then(x => { if (x.ok || x.type === 'opaque') c.put(r, x.clone()); return x; });
    if (!old) return net; net.catch(() => {});
    return Promise.race([net.catch(() => old), new Promise(ok => setTimeout(() => ok(old), 2500))]);
  })());
});

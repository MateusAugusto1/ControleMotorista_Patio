const CACHE_NAME = 'patio-static-v3';
const STATIC_ASSETS = ['/', '/styles.css', '/offline.js', '/rules.js', '/app.js', '/yard.js', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

/**
 * Rede primeiro, cache só quando ela falha: correções chegam a todos na próxima abertura.
 * Dados (/api) e anexos (/uploads) nunca passam por aqui, para não ficarem guardados no aparelho.
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const path = url.pathname === '/index.html' ? '/' : url.pathname;
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !STATIC_ASSETS.includes(path)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(event.request, { signal: AbortSignal.timeout(5000) });
      if (response.ok) await cache.put(path, response.clone());
      return response;
    } catch {
      return (await cache.match(path)) || Response.error();
    }
  })());
});

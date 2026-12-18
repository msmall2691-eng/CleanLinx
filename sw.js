const CACHE = 'tb-__BUILD__';
const SHELL = [
  '/',
  '/cleaner.html',
  '/shared.html'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Only handle this site's own files. Re-fetching another site's file from here
  // (Google sign-in code, Google Fonts, photos, Stripe) runs under this worker's
  // connect-src, which blocks it, so those loads failed once the worker was installed.
  if (url.origin !== self.location.origin) return;
  // Let the browser fetch video byte ranges itself; the cache can't store partial responses.
  if (e.request.headers.has('range')) return;
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(
      fetch(e.request).catch(() => caches.match(e.request))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then(r => r || fetch(e.request).then(res => {
      if (res.ok && res.type === 'basic') {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return res;
    }))
  );
});

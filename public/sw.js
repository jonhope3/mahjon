const CACHE_NAME = 'mahjon-cache-v43';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './favicon.svg',
  './manifest.json',
  // Self-hosted fonts - precached so a cold offline launch (airplane mode)
  // renders with the real typefaces instead of a fallback + layout shift.
  './fonts/fonts.css',
  './fonts/fraunces-500-latin.woff2',
  './fonts/fraunces-500-latin-ext.woff2',
  './fonts/nunito-400-latin.woff2',
  './fonts/nunito-400-latin-ext.woff2',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(PRECACHE_ASSETS)),
    // Do not skipWaiting here - stay "waiting" so the in-app banner can prompt reload
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(
          keys.map(key => {
            if (key !== CACHE_NAME) {
              return caches.delete(key);
            }
          }),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Skip APIs, PeerJS cloud server connections, and development WebSockets
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.host.includes('peerjs') || (url.host.includes('localhost:5173') && url.pathname.includes('/ws'))) {
    return;
  }

  // HTML navigations (including ?room= invite links): Network-First so online
  // players always load the matching latest build, with instant offline fallback.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then(networkResponse => {
          if (
            networkResponse &&
            networkResponse.status === 200 &&
            networkResponse.type === 'basic'
          ) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy));
          }
          return networkResponse;
        })
        .catch(() =>
          caches
            .match('./index.html')
            .then(res => res || caches.match('./')),
        ),
    );
    return;
  }

  // Static assets: Cache-First with background refresh
  event.respondWith(
    caches.match(event.request).then(cachedResponse => {
      if (cachedResponse) {
        fetch(event.request)
          .then(networkResponse => {
            if (networkResponse && networkResponse.status === 200) {
              caches.open(CACHE_NAME).then(cache => cache.put(event.request, networkResponse));
            }
          })
          .catch(() => {
            /* offline */
          });
        return cachedResponse;
      }

      return fetch(event.request).then(networkResponse => {
        if (
          !networkResponse ||
          networkResponse.status !== 200 ||
          (networkResponse.type !== 'basic' && networkResponse.type !== 'cors')
        ) {
          return networkResponse;
        }

        const responseToCache = networkResponse.clone();
        caches.open(CACHE_NAME).then(cache => {
          cache.put(event.request, responseToCache);
        });

        return networkResponse;
      });
    }),
  );
});

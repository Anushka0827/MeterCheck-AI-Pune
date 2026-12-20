/**
 * @file public/sw.js
 * @description Offline-first Service Worker for MeterCheck AI (Pune Auto & Cab Fare Verifier).
 * Guarantees 100% offline Pune RTO fare & unrecalibrated-meter calculation while strictly
 * never caching passenger photos, voice audio, POST requests, or AI/OCR API responses.
 */

const CACHE_NAME = 'metercheck-pwa-v2';

const PRECACHE_URLS = [
  '/',
  '/?source=pwa',
  '/index.html',
  '/styles.css',
  '/mobile-pwa.css',
  '/studio.css',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.svg',
  '/icons/icon-512.svg',
  '/images/pune-auto-studio.jpg',
  '/vendor/leaflet/leaflet.css',
  '/vendor/leaflet/leaflet.js',
  '/js/tariff-engine.js',
  '/js/pune-on-ground.js',
  '/js/journey-state.js',
  '/js/fare-summary.js',
  '/js/landing.js',
  '/js/map-view.js',
  '/js/pwa-mobile.js',
  '/js/i18n.js',
  '/js/voice-client.js',
  '/js/app.js',
  '/config/tariff.json',
];

const OFFLINE_API_Payload = JSON.stringify({
  error: 'You are offline. Official Pune RTO fare calculation still works locally!',
});

/**
 * Determine whether a request targets a privacy-sensitive or live API route
 * that must NEVER be stored in CacheStorage.
 * @param {Request} request
 * @param {URL} url
 * @returns {boolean}
 */
function isUncacheableApiOrMutation(request, url) {
  if (request.method !== 'GET') {
    return true;
  }
  const { pathname } = url;
  if (
    pathname.startsWith('/api/ocr-') ||
    pathname.startsWith('/api/agent/') ||
    pathname === '/api/agent' ||
    pathname.startsWith('/api/voice') ||
    pathname.startsWith('/api/')
  ) {
    return true;
  }
  return false;
}

function createOfflineApiResponse() {
  return new Response(OFFLINE_API_Payload, {
    status: 503,
    statusText: 'Service Unavailable (Offline)',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        PRECACHE_URLS.map(async (assetUrl) => {
          const response = await fetch(assetUrl, { cache: 'no-cache' });
          if (response && response.ok) {
            await cache.put(assetUrl, response.clone());
          }
        }),
      );
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((staleKey) => caches.delete(staleKey)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Only manage same-origin requests; let external CDNs/tiles follow browser defaults.
  if (url.origin !== self.location.origin) {
    return;
  }

  // Privacy & API rule: NEVER cache POST requests or /api/ocr-*, /api/agent/*, or any /api/* route.
  if (isUncacheableApiOrMutation(request, url)) {
    event.respondWith(
      fetch(request).catch(() => {
        if (url.pathname.startsWith('/api/') || request.method === 'POST') {
          return createOfflineApiResponse();
        }
        return new Response('Offline', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }),
    );
    return;
  }

  // Stale-while-revalidate for /config/tariff.json, shell navigations, and static GET same-origin assets.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      let cached = await cache.match(request);
      if (!cached && request.mode === 'navigate') {
        cached = (await cache.match('/index.html')) || (await cache.match('/'));
      }

      const networkUpdate = fetch(request)
        .then(async (networkResponse) => {
          if (
            networkResponse &&
            networkResponse.ok &&
            (networkResponse.type === 'basic' || networkResponse.type === 'default')
          ) {
            const cacheKey =
              request.mode === 'navigate' && url.pathname === '/' ? '/index.html' : request;
            await cache.put(cacheKey, networkResponse.clone());
            if (request.mode === 'navigate' && url.pathname === '/') {
              await cache.put('/', networkResponse.clone());
            }
          }
          return networkResponse;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkUpdate);
        return cached;
      }

      const freshResponse = await networkUpdate;
      if (freshResponse) {
        return freshResponse;
      }

      if (request.mode === 'navigate') {
        const fallbackDoc = (await cache.match('/index.html')) || (await cache.match('/'));
        if (fallbackDoc) return fallbackDoc;
      }

      return new Response('Offline — resource unavailable in cache.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    })(),
  );
});

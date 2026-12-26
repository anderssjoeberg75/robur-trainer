const CACHE_NAME = 'robur-indoor-cycling-shell-v1.6.1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './background.jpg',
  './app.js',
  './account.js',
  './bluetooth.js',
  './cockpit.js',
  './history.js',
  './library.js',
  './state.js',
  './views.js',
  './ble-hardware-manager.js',
  './web-desktop-bridge.js',
  './pwa-install.js',
  './manifest.webmanifest',
  './icon.png',
  './icon-192.png',
  './icon-512.png',
  './core/auto-dispatch.js',
  './core/ble-protocols.js',
  './core/format.js',
  './core/robur-api-client.js',
  './core/robur-auth-service.js',
  './core/session-engine.js',
  './core/simulator.js',
  './core/update-check.js',
  './core/workout-analytics.js',
  './core/workout-parser.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) =>
                (k.startsWith('robur-indoor-cycling-shell-') ||
                  k.startsWith('robur-trainer-shell-')) &&
                k !== CACHE_NAME
            )
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;

  event.respondWith(
    fetch(req)
      .then((networkRes) => {
        if (networkRes && networkRes.ok) {
          const copy = networkRes.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(req, copy))
            .catch(() => {});
        }
        return networkRes;
      })
      .catch(() =>
        caches.match(req).then((cached) => cached || caches.match('./index.html'))
      )
  );
});

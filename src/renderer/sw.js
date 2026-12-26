const CACHE_NAME = 'robur-indoor-cycling-shell-v1.7.0';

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
  './world.js',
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
  './core/nordmarken-data.js',
  './core/nordmarken-ground.js',
  './core/nordmarken-route.js',
  './core/ride-view.js',
  './core/robur-api-client.js',
  './core/robur-auth-service.js',
  './core/session-engine.js',
  './core/simulator.js',
  './core/update-check.js',
  './core/workout-analytics.js',
  './core/workout-parser.js',
  './core/world-ride.js',
  './core/world-settings.js',
];

// The 3D world is large. It is stored on its own, so that a failed download never
// stops the rest of the app from working offline.
const WORLD_ASSETS = [
  './world3d/assets/rider-eyebrows.png',
  './world3d/assets/rider-eyes.jpg',
  './world3d/assets/rider-hair.png',
  './world3d/assets/rider-skin.jpg',
  './world3d/assets/rider.bin',
  './world3d/assets/rider.gltf',
  './world3d/cyclist.js',
  './world3d/forest.js',
  './world3d/quality.js',
  './world3d/scene.js',
  './world3d/scenery.js',
  './world3d/sky.js',
  './world3d/terrain.js',
  './world3d/textures.js',
  './world3d/three.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(APP_SHELL_ASSETS).catch(() => {});
        await Promise.all(WORLD_ASSETS.map((url) => cache.add(url).catch(() => {})));
      })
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

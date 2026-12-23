// A request made by the service worker itself, which fails.
self.addEventListener('install', (event) => {
  event.waitUntil(fetch('/missing-from-worker').catch(() => {}));
});

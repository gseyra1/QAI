// A service worker that logs an error when the page asks it to sync.
self.addEventListener('message', () => {
  console.error('Background sync failed');
});

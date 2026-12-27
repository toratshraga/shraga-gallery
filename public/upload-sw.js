// Receives photos shared from WhatsApp or the phone's gallery and hands them to the upload page.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/upload/share') return;
  event.respondWith((async () => {
    try {
      const files = (await event.request.formData()).getAll('photos');
      const cache = await caches.open('shared-photos');
      const stamp = Date.now();
      await Promise.all(files.map((f, i) => cache.put(`/upload/shared/${stamp}-${i}`, new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'photo.jpg') },
      }))));
      return Response.redirect('/upload?shared=1', 303);
    } catch {
      return Response.redirect('/upload?shared=failed', 303);
    }
  })());
});

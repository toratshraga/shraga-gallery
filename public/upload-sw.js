self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const name of await caches.keys()) if (name === 'upload-jobs' || name.startsWith('upload-files-')) await caches.delete(name);
  await self.clients.claim();
})()));

// 1. Photos shared from WhatsApp or the phone's gallery are handed to the upload page.
let counter = 0;
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/upload/share') return;
  event.respondWith((async () => {
    try {
      const cache = await caches.open('shared-photos');
      for (const f of (await event.request.formData()).getAll('photos')) {
        await cache.put(`/upload/shared/${Date.now()}-${counter++}`, new Response(f, {
          headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'photo.jpg') },
        }));
      }
      return Response.redirect('/upload?shared=1', 303);
    } catch {
      return Response.redirect('/upload?shared=failed', 303);
    }
  })());
});

// 2. If the page was closed with photos still waiting, Android wakes this up to send some more.
// It only gets a few minutes at a time. Whatever is left is sent when the page is next opened.
const MAX_BYTES = 14.5 * 1024 * 1024;
async function sendWaiting() {
  const stopAt = Date.now() + 140 * 1000;
  const cache = await caches.open('upload-queue');
  let left = 0;
  for (const req of await cache.keys()) {
    if (Date.now() > stopAt) { left++; continue; }
    const saved = await cache.match(req);
    if (!saved) continue;
    const bytes = await saved.arrayBuffer();
    const head = new Uint8Array(bytes.slice(0, 4));
    const type = head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : head[1] === 0x50 && head[2] === 0x4e ? 'image/png' : '';
    if (!type || bytes.byteLength > MAX_BYTES) continue; // needs converting, which only the page can do
    const event = decodeURIComponent(new URL(req.url).pathname.split('/')[3]);
    const name = decodeURIComponent(saved.headers.get('X-Name') || 'photo.jpg');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
    const signed = await fetch('/api/upload/sign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, photos: [{ name, type, size: bytes.byteLength, hash }] }),
    });
    if (signed.status === 401) return;
    if (!signed.ok) { left++; continue; }
    const link = (await signed.json()).results[0];
    if (link.error) continue;
    if (!link.exists) {
      const form = new FormData();
      Object.entries(link.fields).forEach(([k, v]) => form.append(k, v));
      form.append('file', new Blob([bytes], { type }), name);
      const res = await fetch(link.url, { method: 'POST', body: form });
      if (!res.ok) { left++; continue; }
    }
    await cache.delete(req);
    await (await caches.open('upload-results')).put(`/upload/result/${Date.now()}-${hash}`,
      new Response(JSON.stringify({ event, sent: link.exists ? 0 : 1, already: link.exists ? 1 : 0 })));
  }
  if (left) throw new Error('More photos are waiting'); // Android tries again later
}
self.addEventListener('sync', (event) => {
  if (event.tag !== 'photo-queue') return;
  event.waitUntil(self.navigator.locks.request('photo-uploader', { ifAvailable: true }, async (lock) => {
    if (lock) return sendWaiting();
    if ((await (await caches.open('upload-queue')).keys()).length) throw new Error('The page is still sending');
  }));
});

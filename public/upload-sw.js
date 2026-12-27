self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

let counter = 0;
async function keepPhoto(file, event) {
  const cache = await caches.open('shared-photos');
  await cache.put(`/upload/shared/${Date.now()}-${counter++}`, new Response(file, {
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Name': encodeURIComponent(file.name || 'photo.jpg'),
      'X-Event': encodeURIComponent(event || ''),
    },
  }));
}

// 1. Photos shared from WhatsApp or the phone's gallery are handed to the upload page.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/upload/share') return;
  event.respondWith((async () => {
    try {
      for (const f of (await event.request.formData()).getAll('photos')) await keepPhoto(f);
      return Response.redirect('/upload?shared=1', 303);
    } catch {
      return Response.redirect('/upload?shared=failed', 303);
    }
  })());
});

// 2. Uploads finish here even when the page is closed.
async function finish(event, cancelled) {
  const reg = event.registration;
  const jobs = await caches.open('upload-jobs');
  const saved = await jobs.match(`/upload/job/${reg.id}`);
  const job = saved ? await saved.json() : { event: '', total: 0, already: 0 };
  const copies = await caches.open(`upload-files-${reg.id}`);
  let failed = 0;
  const statuses = new Set();
  for (const record of await reg.matchAll()) {
    const res = await record.responseReady.catch(() => null);
    if (res && res.ok) continue;
    failed++;
    statuses.add(res ? res.status : 'no answer');
    if (cancelled) continue;
    // Keep the photo so the page can offer to try it again.
    const copy = await copies.match(`/upload/file/${new URL(record.request.url).hash.slice(1)}`);
    if (copy) {
      const blob = await copy.blob();
      await keepPhoto(new File([blob], decodeURIComponent(copy.headers.get('X-Name') || 'photo.jpg'), { type: blob.type }), job.event);
    }
  }
  await caches.delete(`upload-files-${reg.id}`);
  const { quota = 0, usage = 0 } = (await navigator.storage?.estimate().catch(() => null)) || {};
  await jobs.put(`/upload/job/${reg.id}`, new Response(JSON.stringify({ ...job, finished: true, cancelled, failed, reason: failed ? `${reg.failureReason || 'unknown'} (${[...statuses].join(', ')}), ${Math.round((quota - usage) / 1048576)} MB free` : undefined })));
  if (!cancelled) {
    const sent = job.total - failed;
    await event.updateUI({
      title: failed ? `${failed} of ${job.total} photos did not upload. Tap to try again.` : `${sent} ${sent === 1 ? 'photo' : 'photos'} added to ${job.event}`,
    }).catch(() => {});
  }
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage('upload-finished');
}
self.addEventListener('backgroundfetchsuccess', (e) => e.waitUntil(finish(e, false)));
self.addEventListener('backgroundfetchfail', (e) => e.waitUntil(finish(e, false)));
self.addEventListener('backgroundfetchabort', (e) => e.waitUntil(finish(e, true)));
self.addEventListener('backgroundfetchclick', (e) => e.waitUntil((async () => {
  const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => new URL(c.url).pathname === '/upload');
  return open ? open.focus() : self.clients.openWindow('/upload');
})()));

// Chrome's Background Fetch keeps an upload going after the page is closed or the phone is locked.
interface BgRegistration extends EventTarget { id: string; uploadTotal: number; uploaded: number }
interface BgManager {
  fetch(id: string, requests: Request[], options: { title: string; icons: { src: string; sizes: string; type: string }[]; uploadTotal: number }): Promise<BgRegistration>;
  get(id: string): Promise<BgRegistration | undefined>;
}
export interface Job { id: string; event: string; total: number; already: number; finished?: boolean; cancelled?: boolean; failed?: number; reason?: string; percent?: number }
export interface Upload { url: string; form: FormData; size: number; name: string; body: Blob }

async function manager(): Promise<BgManager | null> {
  if (!('serviceWorker' in navigator) || !('caches' in window)) return null;
  const reg = await navigator.serviceWorker.getRegistration('/upload');
  return reg?.active ? ((reg as unknown as { backgroundFetch?: BgManager }).backgroundFetch ?? null) : null;
}

const path = (id: string) => `/upload/job/${id}`;

/** Hands the photos to the phone. Returns false when this browser cannot do it. */
export async function startInBackground(uploads: Upload[], info: { event: string; total: number; already: number }) {
  const bg = await manager().catch(() => null);
  if (!bg) return false;
  const id = `up-${Date.now()}`;
  const cache = await caches.open('upload-jobs');
  try {
    await cache.put(path(id), new Response(JSON.stringify({ id, ...info })));
    // A copy of each photo, so any that fail can be tried again. Removed when the upload ends.
    const copies = await caches.open(`upload-files-${id}`);
    await Promise.all(uploads.map((u, n) => copies.put(`/upload/file/${n}`, new Response(u.body, {
      headers: { 'Content-Type': u.body.type, 'X-Name': encodeURIComponent(u.name) },
    }))));
    await bg.fetch(id, uploads.map((u, n) => new Request(`${u.url}#${n}`, { method: 'POST', body: u.form })), {
      title: `Uploading ${uploads.length} ${uploads.length === 1 ? 'photo' : 'photos'} to ${info.event}`,
      icons: [{ src: '/upload-icon-192.png', sizes: '192x192', type: 'image/png' }],
      uploadTotal: uploads.reduce((n, u) => n + u.size, 0),
    });
    return true;
  } catch {
    await cache.delete(path(id));
    await caches.delete(`upload-files-${id}`);
    return false;
  }
}

/** Current and just-finished background uploads. Finished ones are reported once, then forgotten. */
export async function readJobs(): Promise<Job[]> {
  if (!('caches' in window)) return [];
  const bg = await manager().catch(() => null);
  const cache = await caches.open('upload-jobs');
  const jobs: Job[] = [];
  for (const req of await cache.keys()) {
    const job: Job | undefined = await (await cache.match(req))?.json();
    if (!job) continue;
    if (job.finished) await cache.delete(req);
    else {
      const reg = await bg?.get(job.id);
      if (!reg) {
        // Either finishing this second, or lost (for example, site data was cleared).
        if (Date.now() - Number(job.id.slice(3)) > 24 * 3600 * 1000) { await cache.delete(req); await caches.delete(`upload-files-${job.id}`); continue; }
      } else job.percent = reg.uploadTotal ? Math.min(99, Math.round((reg.uploaded / reg.uploadTotal) * 100)) : undefined;
    }
    jobs.push(job);
  }
  return jobs;
}

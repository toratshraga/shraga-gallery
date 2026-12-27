// Photos are saved on this phone first, then sent one by one. If anything interrupts it (bad
// connection, app closed, phone restarted), the next visit carries on from where it stopped.
import { preparePhoto } from './preparePhoto';

const QUEUE = 'upload-queue';
const RESULTS = 'upload-results';
const LOCK = 'photo-uploader'; // shared with upload-sw.js so a photo is never sent twice
const AT_ONCE = 2;
const STALLED_AFTER = 60_000;

export interface EventProgress { event: string; waiting: number; sent: number; already: number; failed: number; reason?: string; percent: number }
export interface QueueState { events: EventProgress[]; running: boolean; weak: boolean; signedOut: boolean }

interface Tally { sent: number; already: number; reason?: string }
const tallies = new Map<string, Tally>();
const failed = new Map<string, string>(); // queue key -> event
const active = new Map<string, number>(); // queue key -> how much is sent, 0 to 1
const inFlight = new Set<string>(); // event + photo hash
let running = false, weak = false, signedOut = false;

class ConnectionProblem extends Error {}
class SignedOut extends Error {}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eventOf = (key: string) => decodeURIComponent(new URL(key).pathname.split('/')[3]);
const tally = (event: string) => {
  if (!tallies.has(event)) tallies.set(event, { sent: 0, already: 0 });
  return tallies.get(event)!;
};

export async function addToQueue(file: File, event: string) {
  const cache = await caches.open(QUEUE);
  const key = `/upload/queue/${encodeURIComponent(event)}/${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  await cache.put(key, new Response(file, {
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Name': encodeURIComponent(file.name) },
  }));
}

async function queueKeys() {
  return (await (await caches.open(QUEUE)).keys()).map((r) => r.url);
}

export async function readState(): Promise<QueueState> {
  if (!('caches' in window)) return { events: [], running, weak, signedOut };
  // Photos the service worker sent while the page was closed
  const results = await caches.open(RESULTS);
  for (const req of await results.keys()) {
    const res = await results.match(req);
    if (!(await results.delete(req)) || !res) continue;
    const { event, sent, already } = await res.json();
    tally(event).sent += sent;
    tally(event).already += already;
  }
  const keys = await queueKeys();
  const names = new Set([...tallies.keys(), ...keys.map(eventOf)]);
  const events = [...names].map((event) => {
    const mine = keys.filter((k) => eventOf(k) === event);
    const t = tally(event);
    const failures = mine.filter((k) => failed.has(k)).length;
    const partial = mine.reduce((n, k) => n + (active.get(k) ?? 0), 0);
    return {
      event, waiting: mine.length - failures, sent: t.sent, already: t.already, failed: failures,
      reason: failures ? t.reason : undefined,
      percent: Math.floor(((t.sent + t.already + partial) / Math.max(1, t.sent + t.already + mine.length)) * 100),
    };
  }).filter((e) => e.waiting || e.failed || e.sent || e.already);
  return { events, running, weak, signedOut };
}

async function getLink(event: string, name: string, type: string, size: number, hash: string) {
  const res = await fetch('/api/upload/sign', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, photos: [{ name, type, size, hash }] }),
  }).catch(() => { throw new ConnectionProblem(); });
  if (res.status === 401) throw new SignedOut();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The site answered ${res.status}.`);
  if (data.results[0].error) throw new Error(data.results[0].error);
  return data.results[0] as { exists?: boolean; url: string; fields: Record<string, string> };
}

function send(url: string, form: FormData, onProgress: (share: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer = setTimeout(() => xhr.abort(), STALLED_AFTER);
    xhr.upload.onprogress = (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => xhr.abort(), STALLED_AFTER);
      weak = false;
      onProgress(e.total ? e.loaded / e.total : 0);
    };
    xhr.onloadend = () => {
      clearTimeout(timer);
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(xhr.status ? new Error(`Photo storage answered ${xhr.status}.`) : new ConnectionProblem());
    };
    xhr.open('POST', url);
    xhr.send(form);
  });
}

async function sendOne(key: string) {
  const cache = await caches.open(QUEUE);
  const event = eventOf(key);
  for (let attempt = 1; ; attempt++) {
    let flight = '';
    try {
      const saved = await cache.match(key);
      if (!saved) return;
      const name = decodeURIComponent(saved.headers.get('X-Name') || 'photo.jpg');
      const blob = await saved.blob();
      const { body, type, hash } = await preparePhoto(new File([blob], name, { type: blob.type }))
        .catch(() => { throw new Error('This photo could not be read.'); });
      if (inFlight.has(event + hash)) { await wait(1000); attempt = 0; continue; } // same photo chosen twice
      flight = event + hash;
      inFlight.add(flight);
      const link = await getLink(event, name, type, body.size, hash);
      if (!link.exists) {
        const form = new FormData();
        Object.entries(link.fields).forEach(([k, v]) => form.append(k, v));
        form.append('file', body, name);
        await send(link.url, form, (share) => active.set(key, share));
      }
      tally(event)[link.exists ? 'already' : 'sent']++;
      await cache.delete(key);
      weak = false;
      return;
    } catch (e) {
      active.set(key, 0);
      if (e instanceof SignedOut) throw e;
      if (e instanceof ConnectionProblem) {
        weak = true;
        await wait(Math.min(20_000, attempt * 3000)); // keep trying for as long as the page is open
      } else if (attempt >= 3) {
        failed.set(key, event);
        tally(event).reason = (e as Error).message;
        return;
      } else await wait(attempt * 1500);
    } finally {
      if (flight) inFlight.delete(flight);
    }
  }
}

/** Sends everything that is waiting. Safe to call at any time. */
export async function runQueue() {
  if (running || !('caches' in window)) return;
  running = true;
  signedOut = false;
  try {
    const work = async () => {
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (!signedOut) {
          const key = (await queueKeys()).find((k) => !failed.has(k) && !active.has(k));
          if (!key || active.has(key)) { if (!key) return; continue; }
          active.set(key, 0);
          try { await sendOne(key); }
          catch { signedOut = true; }
          finally { active.delete(key); }
        }
      }));
    };
    if (navigator.locks) await navigator.locks.request(LOCK, work);
    else await work();
  } finally {
    running = false;
    weak = false;
  }
}

/** Asks Android to carry on for a while if the page gets closed. */
export async function askToContinue() {
  const reg = await navigator.serviceWorker?.getRegistration('/upload');
  await (reg as unknown as { sync?: { register(tag: string): Promise<void> } })?.sync?.register('photo-queue').catch(() => {});
}

export function retryFailed(event: string) {
  for (const [key, ev] of failed) if (ev === event) failed.delete(key);
}

export async function removeFailed(event: string) {
  const cache = await caches.open(QUEUE);
  for (const [key, ev] of failed) if (ev === event) { await cache.delete(key); failed.delete(key); }
}

export const forgetTally = (event: string) => tallies.delete(event);

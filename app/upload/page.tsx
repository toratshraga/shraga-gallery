'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { cleanEventName } from '@/lib/eventName';
import { looksLikePhoto, preparePhoto } from '@/lib/preparePhoto';
import { type Job, type Upload, readJobs, startInBackground } from '@/lib/backgroundUpload';

type Status = 'ready' | 'working' | 'done' | 'already' | 'failed';
interface Item { id: number; file: File; status: Status; error?: string; saved?: string }

class SignedOut extends Error {}
let nextId = 1;
const AT_ONCE = 3;
const GROUP = 10; // photos handed to the phone at a time, so a big selection never overloads it

type Signed = { exists?: boolean; error?: string; url?: string; fields?: Record<string, string> };
type Prepared = Awaited<ReturnType<typeof preparePhoto>>;

async function getUploadLinks(event: string, photos: { name: string; prepared: Prepared }[]): Promise<Signed[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch('/api/upload/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, photos: photos.map(({ name, prepared: p }) => ({ name, type: p.type, size: p.body.size, hash: p.hash })) }),
      });
      if (res.status === 401) throw new SignedOut();
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return data.results;
    } catch (e) {
      if (e instanceof SignedOut || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

async function sendNow({ url, form }: Upload) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', body: form });
      if (!res.ok) throw new Error(`Photo storage refused this photo (${res.status}).`);
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

async function inParallel<T>(list: T[], work: (item: T) => Promise<void>) {
  const queue = [...list];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

// Photos saved on this phone stay saved until they are uploaded or cleared, even if the app restarts.
async function forgetSaved(items: Item[]) {
  const keys = items.flatMap((i) => i.saved ?? []);
  if (!keys.length) return;
  const cache = await caches.open('shared-photos');
  await Promise.all(keys.map((k) => cache.delete(k)));
}

// A big selection goes out as several small groups. Show them as one upload per event.
function combineJobs(jobs: Job[]): Job[] {
  const byEvent = new Map<string, Job[]>();
  jobs.forEach((j) => byEvent.set(j.event, [...(byEvent.get(j.event) ?? []), j]));
  return [...byEvent.entries()].map(([event, list]) => {
    const sum = (f: (j: Job) => number) => list.reduce((n, j) => n + f(j), 0);
    const total = sum((j) => j.total);
    return {
      id: event, event, total, already: 0,
      finished: list.every((j) => j.finished),
      cancelled: list.every((j) => j.cancelled),
      failed: sum((j) => j.failed ?? 0),
      reason: [...new Set(list.flatMap((j) => j.reason ?? []))].join('; ') || undefined,
      percent: Math.round(sum((j) => j.total * (j.finished ? 100 : j.percent ?? 0)) / Math.max(1, total)),
    };
  });
}

const count = (n: number) => `${n} ${n === 1 ? 'photo' : 'photos'}`;

export default function UploadPage() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [passcode, setPasscode] = useState('');
  const [notice, setNotice] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [event, setEvent] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'sending'>('idle');
  const [preparedCount, setPreparedCount] = useState(0);
  const [batchSize, setBatchSize] = useState(1);
  const [jobs, setJobs] = useState<Job[]>([]);
  const busy = phase !== 'idle';
  const [finishedEvent, setFinishedEvent] = useState('');
  const folderInput = useRef<HTMLInputElement>(null);

  const loaded = useRef(new Set<string>());

  const addFiles = useCallback((list: File[], saved?: Map<File, string>) => {
    const photos = list.filter(looksLikePhoto);
    const skipped = list.length - photos.length;
    setNotice(skipped ? `${skipped} ${skipped === 1 ? 'file was' : 'files were'} left out because only photos can be uploaded.` : '');
    setFinishedEvent('');
    setItems((prev) => {
      const kept = prev.filter((i) => i.status !== 'done' && i.status !== 'already');
      const seen = new Set(kept.map((i) => `${i.file.name}|${i.file.size}|${i.file.lastModified}`));
      const fresh = photos.filter((f) => !seen.has(`${f.name}|${f.size}|${f.lastModified}`));
      return [...kept, ...fresh.map((file) => ({ id: nextId++, file, status: 'ready' as Status, saved: saved?.get(file) }))];
    });
    const folder = photos[0]?.webkitRelativePath?.split('/')[0];
    if (folder) setEvent((cur) => cur || cleanEventName(folder));
  }, []);

  // Photos from the phone's Share button, and any that a background upload could not send
  const loadWaitingPhotos = useCallback(async () => {
    if (!('caches' in window)) return;
    const cache = await caches.open('shared-photos');
    const files = new Map<File, string>();
    let forEvent = '';
    for (const req of await cache.keys()) {
      if (loaded.current.has(req.url)) continue;
      loaded.current.add(req.url);
      const res = await cache.match(req);
      if (!res) continue;
      const blob = await res.blob();
      forEvent = decodeURIComponent(res.headers.get('X-Event') || '') || forEvent;
      files.set(new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'photo.jpg'), { type: blob.type, lastModified: loaded.current.size }), req.url);
    }
    if (files.size) addFiles([...files.keys()], files);
    if (forEvent) setEvent((cur) => cur || forEvent);
  }, [addFiles]);

  const refreshJobs = useCallback(async () => {
    const latest = await readJobs().catch(() => [] as Job[]);
    setJobs((prev) => [...prev.filter((j) => j.finished && !latest.some((l) => l.id === j.id)), ...latest]);
  }, []);

  useEffect(() => {
    fetch('/api/upload/login').then((r) => r.json()).then((d) => setSignedIn(!!d.signedIn)).catch(() => setSignedIn(false));
    supabase.from('unique_event_names').select('event_name').then(({ data }) => {
      if (data) setEvents(data.map((e) => e.event_name).filter(Boolean));
    });
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/upload-sw.js', { scope: '/upload' }).catch(() => {});

    if ('caches' in window && new URLSearchParams(location.search).get('shared') === 'failed') {
      setNotice('The shared photos did not come through. Please choose them here instead.');
    }
    if (location.search) history.replaceState(null, '', '/upload');

    const refresh = () => { loadWaitingPhotos(); refreshJobs(); };
    refresh();
    const timer = setInterval(refreshJobs, 2000);
    navigator.serviceWorker?.addEventListener('message', refresh);
    return () => { clearInterval(timer); navigator.serviceWorker?.removeEventListener('message', refresh); };
  }, [loadWaitingPhotos, refreshJobs]);

  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setNotice('');
    const res = await fetch('/api/upload/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode }),
    }).catch(() => null);
    if (res?.ok) { setSignedIn(true); setPasscode(''); }
    else setNotice((await res?.json().catch(() => null))?.error || 'Could not reach the site. Check your connection.');
  }

  const cleaned = cleanEventName(event);
  const existing = events.find((n) => n.toLowerCase() === cleaned.toLowerCase());
  const eventName = existing || cleaned;
  const suggestions = existing ? [] : events.filter((n) => n.toLowerCase().includes(cleaned.toLowerCase()));
  const todo = items.filter((i) => i.status === 'ready' || i.status === 'failed');
  const sent = items.filter((i) => i.status === 'done' || i.status === 'already').length;
  const already = items.filter((i) => i.status === 'already').length;
  const failed = items.filter((i) => i.status === 'failed');

  async function upload() {
    const batch = [...todo];
    const target = eventName;
    const mark = (id: number, patch: Partial<Item>) => setItems((p) => p.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    const message = (e: unknown) => (e instanceof TypeError ? 'Connection problem.' : (e as Error).message);
    setPhase('preparing');
    setPreparedCount(0);
    setBatchSize(batch.length);
    setNotice('');
    setFinishedEvent('');
    setJobs((p) => (p.every((j) => j.finished) ? [] : p));
    const lock = await navigator.wakeLock?.request('screen').catch(() => null);
    let sentFromPage = false;
    let problems = 0;
    let already = 0;
    try {
      for (let start = 0; start < batch.length; start += GROUP) {
        // 1. Get a small group ready. This is the only part that needs the page open.
        const ready: { item: Item; prepared: Prepared }[] = [];
        await inParallel(batch.slice(start, start + GROUP), async (item) => {
          mark(item.id, { status: 'working', error: undefined });
          try { ready.push({ item, prepared: await preparePhoto(item.file) }); }
          catch { problems++; mark(item.id, { status: 'failed', error: 'This photo could not be read.' }); }
          setPreparedCount((n) => n + 1);
        });
        if (!ready.length) continue;
        const links = await getUploadLinks(target, ready.map(({ item, prepared }) => ({ name: item.file.name, prepared })));
        const uploads: { item: Item; upload: Upload }[] = [];
        ready.forEach(({ item, prepared }, n) => {
          const link = links[n];
          if (link.exists) { already++; mark(item.id, { status: 'already' }); forgetSaved([item]); return; }
          if (!link.url || !link.fields) { problems++; mark(item.id, { status: 'failed', error: link.error }); return; }
          const form = new FormData();
          Object.entries(link.fields).forEach(([k, v]) => form.append(k, v));
          form.append('file', prepared.body, item.file.name);
          uploads.push({ item, upload: { url: link.url, form, size: prepared.body.size, name: item.file.name, body: prepared.body } });
        });
        if (!uploads.length) continue;
        // 2. Hand the group to the phone, or send it from here if the phone cannot take over.
        const problem = await startInBackground(uploads.map((u) => u.upload), { event: target, total: uploads.length, already: 0 });
        if (problem === null) {
          await forgetSaved(uploads.map((u) => u.item));
          const handed = new Set(uploads.map((u) => u.item.id));
          setItems((p) => p.filter((i) => !handed.has(i.id)));
          await refreshJobs();
          continue;
        }
        sentFromPage = true;
        setPhase('sending');
        setNotice(`Background uploading is not available, so please keep this page open. (${problem})`);
        await inParallel(uploads, async ({ item, upload: u }) => {
          try { await sendNow(u); mark(item.id, { status: 'done' }); forgetSaved([item]); }
          catch (e) { problems++; mark(item.id, { status: 'failed', error: message(e) }); }
        });
        setPhase('preparing');
      }
      if (sentFromPage || already === batch.length) setFinishedEvent(target);
      else {
        setItems((p) => p.filter((i) => i.status !== 'already'));
        if (already) setNotice(`${count(already)} already in ${target}, so ${already === 1 ? 'it was' : 'they were'} skipped.`);
        if (!problems) setEvent('');
      }
    } catch (e) {
      setItems((p) => p.map((i) => (i.status === 'working' ? { ...i, status: 'ready' } : i)));
      if (e instanceof SignedOut) { setSignedIn(false); setNotice('Please sign in again. Your photos are still here.'); }
      else setNotice(`${message(e)} Your photos are still here, so you can try again.`);
    } finally {
      await lock?.release().catch(() => {});
      setPhase('idle');
    }
  }

  const button = 'block w-full rounded-lg px-4 py-4 text-center text-base font-bold cursor-pointer disabled:opacity-40 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#003366] focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#003366]';
  const field = 'w-full rounded-lg border border-slate-400 bg-white px-4 py-3 text-base text-slate-900';

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 font-sans">
      <header className="bg-white border-b-4 border-[#003366] px-4 py-3">
        <div className="max-w-xl mx-auto flex items-center gap-3">
          <img src="/logo.png" alt="Yeshivat Torat Shraga" className="h-14 w-auto" />
          <h1 className="text-xl font-serif font-black text-[#003366]">Upload photos</h1>
          <Link href="/" className="ml-auto py-3 text-sm font-bold text-[#003366] underline">Gallery</Link>
        </div>
      </header>

      <main className="max-w-xl mx-auto p-4 pb-16 space-y-6">
        {notice && <p role="alert" className="rounded-lg bg-amber-100 px-4 py-3 text-amber-950">{notice}</p>}

        {signedIn === null && <p className="py-10 text-center text-slate-600">Loading…</p>}

        {signedIn === false && (
          <form onSubmit={signIn} className="space-y-4 pt-4">
            {items.length > 0 && <p>{items.length} {items.length === 1 ? 'photo is' : 'photos are'} waiting. Sign in to continue.</p>}
            <label className="block font-bold" htmlFor="passcode">Upload passcode</label>
            <input id="passcode" type="password" autoComplete="current-password" className={field} value={passcode} onChange={(e) => setPasscode(e.target.value)} />
            <button className={`${button} bg-[#003366] text-white`} disabled={!passcode}>Sign in</button>
            <p className="text-sm text-slate-600">This device stays signed in for six months.</p>
          </form>
        )}

        {signedIn && (
          <>
            {combineJobs(jobs).map((j) => (
              <section key={j.id} aria-live="polite" className={`space-y-2 rounded-lg px-4 py-4 ${j.finished && !j.cancelled && !j.failed ? 'bg-emerald-50 text-emerald-950' : j.finished ? 'bg-red-50 text-red-950' : 'bg-blue-50 text-blue-950'}`}>
                {!j.finished && (
                  <>
                    <p className="font-bold">Uploading {count(j.total)} to {j.event}</p>
                    <progress className="h-3 w-full accent-[#003366]" value={j.percent} max={100} />
                    {!!j.failed && <p>{j.failed} could not be sent so far. {j.reason && `Reason: ${j.reason}`}</p>}
                    <p>{busy ? 'Wait until the rest are ready before you leave.' : 'You can leave this page, use other apps or lock your phone.'} Just don’t swipe the app away or restart it, because that stops the upload. Your notifications show when it is done.</p>
                  </>
                )}
                {j.finished && j.cancelled && <p className="font-bold">The upload to {j.event} was cancelled.</p>}
                {j.finished && !j.cancelled && !!j.failed && <p className="font-bold">{j.failed} of {count(j.total)} did not upload to {j.event}. Ready below to try again.{j.reason && <span className="block text-sm font-normal">Reason: {j.reason}</span>}</p>}
                {j.finished && !j.cancelled && !j.failed && (
                  <p>
                    <span className="font-bold">{count(j.total)} added to {j.event}.</span> Faces are being matched now, and photos appear in the gallery as they finish.{' '}
                    <a className="font-bold underline" href={`/?event=${encodeURIComponent(j.event)}`}>Open {j.event}</a>
                  </p>
                )}
                {!!j.already && <p className="text-sm">{j.already} more {j.already === 1 ? 'was' : 'were'} already in this event.</p>}
              </section>
            ))}

            <section className="space-y-3">
              <h2 className="text-lg font-bold text-[#003366]">Photos</h2>
              <div className="grid grid-cols-2 gap-3">
                <label className={`${button} bg-white border-2 border-[#003366] text-[#003366] ${busy ? 'opacity-40 pointer-events-none' : ''}`}>
                  Choose photos
                  <input type="file" accept="image/*" multiple disabled={busy} className="sr-only" data-testid="photos"
                    onChange={(e) => { addFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />
                </label>
                <button type="button" disabled={busy} onClick={() => folderInput.current?.click()} className={`${button} bg-white border-2 border-[#003366] text-[#003366]`}>
                  Choose a folder
                </button>
                <input ref={(el) => { folderInput.current = el; el?.setAttribute('webkitdirectory', ''); }} type="file" multiple hidden data-testid="folder"
                  onChange={(e) => { addFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />
              </div>
              {items.length > 0 && !busy && todo.length > 0 && (
                <p className="flex items-center justify-between">
                  <span>{todo.length} {todo.length === 1 ? 'photo' : 'photos'} ready</span>
                  <button type="button" className="py-2 font-bold text-[#003366] underline" onClick={() => { forgetSaved(items); setItems([]); setFinishedEvent(''); }}>Clear</button>
                </p>
              )}
            </section>

            <section className="space-y-3">
              <label className="block text-lg font-bold text-[#003366]" htmlFor="event">Event</label>
              <input id="event" className={field} value={event} disabled={busy} autoComplete="off" placeholder="Pick an event below or type a new one"
                onChange={(e) => { setEvent(e.target.value); setFinishedEvent(''); }} />
              {cleaned && !busy && !finishedEvent && (
                <p className="text-sm text-slate-700">{existing ? `Adds to the existing event “${existing}”.` : `Creates a new event called “${cleaned}”.`}</p>
              )}
              {suggestions.length > 0 && !busy && !finishedEvent && (
                <ul aria-label="Existing events" className="max-h-72 overflow-y-auto divide-y divide-slate-200 rounded-lg border border-slate-300 bg-white">
                  {suggestions.map((n) => (
                    <li key={n}><button type="button" className="w-full px-4 py-3 text-left" onClick={() => setEvent(n)}>{n}</button></li>
                  ))}
                </ul>
              )}
            </section>

            {phase === 'preparing' && (
              <section aria-live="polite" className="space-y-2">
                <progress className="h-3 w-full accent-[#003366]" value={preparedCount} max={batchSize} />
                <p className="font-bold">Getting photos ready: {preparedCount} of {batchSize}. Keep this page open and your phone unlocked.</p>
              </section>
            )}

            {(phase === 'sending' || finishedEvent) && items.length > 0 && (
              <section aria-live="polite" className="space-y-2">
                <progress className="h-3 w-full accent-[#003366]" value={sent + (busy ? 0 : failed.length)} max={items.length} />
                <p className="font-bold">{sent} of {items.length} uploaded</p>
                {busy && <p className="text-sm text-slate-700">Keep this page open until it finishes.</p>}
                {already > 0 && !busy && <p className="text-sm text-slate-700">{already} {already === 1 ? 'was' : 'were'} already in this event, so nothing was duplicated.</p>}
              </section>
            )}

            {failed.length > 0 && !busy && (
              <section className="rounded-lg bg-red-50 px-4 py-3 text-red-950">
                <p className="font-bold">{failed.length} did not upload</p>
                <ul className="mt-1 text-sm">
                  {failed.slice(0, 5).map((i) => <li key={i.id} className="break-words">{i.file.name}: {i.error}</li>)}
                  {failed.length > 5 && <li>and {failed.length - 5} more</li>}
                </ul>
              </section>
            )}

            {finishedEvent && todo.length === 0 ? (
              <p className="rounded-lg bg-emerald-50 px-4 py-4 text-emerald-950">
                All done. Faces are being matched now, and photos appear in the gallery as they finish.{' '}
                <a className="font-bold underline" href={`/?event=${encodeURIComponent(finishedEvent)}`}>Open {finishedEvent}</a>
              </p>
            ) : (
              <button type="button" onClick={upload} disabled={busy || !todo.length || !eventName} className={`${button} bg-[#003366] text-white`}>
                {phase === 'preparing' ? 'Getting ready…' : busy ? 'Uploading…' : finishedEvent && failed.length ? `Try ${todo.length} again` : todo.length ? `Upload ${todo.length} ${todo.length === 1 ? 'photo' : 'photos'}` : 'Upload'}
              </button>
            )}
          </>
        )}
      </main>
    </div>
  );
}

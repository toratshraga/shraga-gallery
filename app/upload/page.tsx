'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { cleanEventName } from '@/lib/eventName';
import { looksLikePhoto } from '@/lib/preparePhoto';
import { type QueueState, addToQueue, askToContinue, forgetTally, readState, removeFailed, retryFailed, runQueue } from '@/lib/uploadQueue';

interface Item { id: number; file: File; saved?: string }
let nextId = 1;

// Shared photos stay saved on this phone until they are queued or cleared.
async function forgetSaved(items: Item[]) {
  const keys = items.flatMap((i) => i.saved ?? []);
  if (!keys.length) return;
  const cache = await caches.open('shared-photos');
  await Promise.all(keys.map((k) => cache.delete(k)));
}

const count = (n: number) => `${n} ${n === 1 ? 'photo' : 'photos'}`;

export default function UploadPage() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [passcode, setPasscode] = useState('');
  const [notice, setNotice] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [event, setEvent] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [savedCount, setSavedCount] = useState<number | null>(null);
  const [queue, setQueue] = useState<QueueState>({ events: [], running: false, weak: false, signedOut: false });
  const folderInput = useRef<HTMLInputElement>(null);
  const loaded = useRef(new Set<string>());
  const busy = savedCount !== null;

  const addFiles = useCallback((list: File[], saved?: Map<File, string>) => {
    const photos = list.filter(looksLikePhoto);
    const skipped = list.length - photos.length;
    setNotice(skipped ? `${skipped} ${skipped === 1 ? 'file was' : 'files were'} left out because only photos can be uploaded.` : '');
    setItems((prev) => {
      const id = (f: File) => `${f.name}|${f.size}|${f.lastModified}`;
      const seen = new Set(prev.map((i) => id(i.file)));
      return [...prev, ...photos.filter((f) => !seen.has(id(f))).map((file) => ({ id: nextId++, file, saved: saved?.get(file) }))];
    });
    const folder = photos[0]?.webkitRelativePath?.split('/')[0];
    if (folder) setEvent((cur) => cur || cleanEventName(folder));
  }, []);

  const refresh = useCallback(async () => {
    const next = await readState().catch(() => null);
    if (next) setQueue(next);
    if (next?.signedOut) setSignedIn(false);
  }, []);

  // Photos from the phone's Share button. Any left from an earlier failed upload go straight back in the queue.
  const loadSharedPhotos = useCallback(async () => {
    if (!('caches' in window)) return;
    const cache = await caches.open('shared-photos');
    const files = new Map<File, string>();
    for (const req of await cache.keys()) {
      if (loaded.current.has(req.url)) continue;
      loaded.current.add(req.url);
      const res = await cache.match(req);
      if (!res) continue;
      const blob = await res.blob();
      const file = new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'photo.jpg'), { type: blob.type, lastModified: loaded.current.size });
      const forEvent = cleanEventName(decodeURIComponent(res.headers.get('X-Event') || ''));
      if (forEvent) { await addToQueue(file, forEvent); await cache.delete(req); }
      else files.set(file, req.url);
    }
    if (files.size) addFiles([...files.keys()], files);
  }, [addFiles]);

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
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [refresh]);

  // Carry on with anything still waiting, on opening the page and on coming back to it
  useEffect(() => {
    if (!signedIn) { loadSharedPhotos(); return; }
    const resume = () => { if (document.visibilityState === 'visible') runQueue(); else askToContinue(); };
    loadSharedPhotos().then(resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => { document.removeEventListener('visibilitychange', resume); window.removeEventListener('online', resume); };
  }, [signedIn, loadSharedPhotos]);

  // Keep the screen on while photos are going
  useEffect(() => {
    if (!queue.running) return;
    let lock: WakeLockSentinel | null = null;
    const hold = async () => { if (document.visibilityState === 'visible') lock = await navigator.wakeLock?.request('screen').catch(() => null) ?? null; };
    hold();
    document.addEventListener('visibilitychange', hold);
    return () => { document.removeEventListener('visibilitychange', hold); lock?.release().catch(() => {}); };
  }, [queue.running]);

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

  async function upload() {
    const batch = [...items];
    const target = eventName;
    setNotice('');
    setSavedCount(0);
    let done = 0;
    try {
      for (const item of batch) {
        await addToQueue(item.file, target);
        await forgetSaved([item]);
        setItems((p) => p.filter((i) => i.id !== item.id));
        setSavedCount(++done);
      }
      setEvent('');
    } catch (e) {
      setNotice(`${count(batch.length - done)} could not be saved on this phone, which usually means it is low on space. (${(e as Error).name})`);
    }
    setSavedCount(null);
    askToContinue();
    runQueue();
    refresh();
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
            {queue.events.map((q) => {
              const done = q.sent + q.already;
              const total = done + q.waiting + q.failed;
              const tone = q.waiting ? 'bg-blue-50 text-blue-950' : q.failed ? 'bg-red-50 text-red-950' : 'bg-emerald-50 text-emerald-950';
              return (
                <section key={q.event} className={`space-y-2 rounded-lg px-4 py-4 ${tone}`}>
                  {q.waiting > 0 && (
                    <>
                      <p className="font-bold">Uploading to {q.event}: {done} of {total} sent</p>
                      <progress className="h-3 w-full accent-[#003366]" value={q.percent} max={100} aria-label={`${q.percent}% sent`} />
                      {queue.weak && <p className="font-bold">The connection is weak. Still trying.</p>}
                      <p>Fastest with this page open. If you leave and it stops, open this page again and it carries on by itself. Nothing is lost.</p>
                    </>
                  )}
                  {!q.waiting && done > 0 && (
                    <p>
                      <span className="font-bold">{q.sent ? `${count(q.sent)} added to ${q.event}.` : `These photos were already in ${q.event}.`}</span>{' '}
                      {q.sent > 0 && 'Faces are being matched now, and photos appear in the gallery as they finish. '}
                      {q.sent > 0 && q.already > 0 && `${q.already} more ${q.already === 1 ? 'was' : 'were'} already there. `}
                      <a className="font-bold underline" href={`/?event=${encodeURIComponent(q.event)}`}>Open {q.event}</a>
                    </p>
                  )}
                  {q.failed > 0 && (
                    <>
                      <p><span className="font-bold">{count(q.failed)} could not be sent.</span> Reason: {q.reason}</p>
                      <p className="flex gap-6">
                        <button type="button" className="py-2 font-bold underline" onClick={() => { retryFailed(q.event); runQueue(); refresh(); }}>Try again</button>
                        <button type="button" className="py-2 underline" onClick={() => removeFailed(q.event).then(refresh)}>Remove from list</button>
                      </p>
                    </>
                  )}
                  {!q.waiting && !q.failed && <button type="button" className="py-2 text-sm underline" onClick={() => { forgetTally(q.event); refresh(); }}>Hide</button>}
                </section>
              );
            })}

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
              {items.length > 0 && !busy && (
                <p className="flex items-center justify-between">
                  <span>{count(items.length)} chosen</span>
                  <button type="button" className="py-2 font-bold text-[#003366] underline" onClick={() => { forgetSaved(items); setItems([]); }}>Clear</button>
                </p>
              )}
            </section>

            <section className="space-y-3">
              <label className="block text-lg font-bold text-[#003366]" htmlFor="event">Event</label>
              <input id="event" className={field} value={event} disabled={busy} autoComplete="off" placeholder="Pick an event below or type a new one"
                onChange={(e) => setEvent(e.target.value)} />
              {cleaned && !busy && (
                <p className="text-sm text-slate-700">{existing ? `Adds to the existing event “${existing}”.` : `Creates a new event called “${cleaned}”.`}</p>
              )}
              {suggestions.length > 0 && !busy && (
                <ul aria-label="Existing events" className="max-h-72 overflow-y-auto divide-y divide-slate-200 rounded-lg border border-slate-300 bg-white">
                  {suggestions.map((n) => (
                    <li key={n}><button type="button" className="w-full px-4 py-3 text-left" onClick={() => setEvent(n)}>{n}</button></li>
                  ))}
                </ul>
              )}
            </section>

            <button type="button" onClick={upload} disabled={busy || !items.length || !eventName} className={`${button} bg-[#003366] text-white`}>
              {busy ? `Saving on this phone: ${savedCount} of ${savedCount! + items.length}` : items.length ? `Upload ${count(items.length)}` : 'Upload'}
            </button>
          </>
        )}
      </main>
    </div>
  );
}

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { cleanEventName } from '@/lib/eventName';
import { looksLikePhoto, preparePhoto } from '@/lib/preparePhoto';

type Status = 'ready' | 'working' | 'done' | 'already' | 'failed';
interface Item { id: number; file: File; status: Status; error?: string }

class SignedOut extends Error {}
let nextId = 1;
const AT_ONCE = 3;

async function sendPhoto(file: File, event: string): Promise<'done' | 'already'> {
  const { body, type, hash } = await preparePhoto(file);
  for (let attempt = 1; ; attempt++) {
    try {
      const signed = await fetch('/api/upload/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, name: file.name, type, size: body.size, hash }),
      });
      if (signed.status === 401) throw new SignedOut();
      const data = await signed.json();
      if (!signed.ok) throw new Error(data.error);
      const put = await fetch(data.url, { method: 'PUT', body, headers: { 'Content-Type': type, 'If-None-Match': '*' } });
      if (put.status === 412) return 'already';
      if (!put.ok) throw new Error(`Photo storage refused this photo (${put.status}).`);
      return 'done';
    } catch (e) {
      if (e instanceof SignedOut || attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

export default function UploadPage() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [passcode, setPasscode] = useState('');
  const [notice, setNotice] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [event, setEvent] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [finishedEvent, setFinishedEvent] = useState('');
  const folderInput = useRef<HTMLInputElement>(null);

  const addFiles = useCallback((list: File[]) => {
    const photos = list.filter(looksLikePhoto);
    const skipped = list.length - photos.length;
    setNotice(skipped ? `${skipped} ${skipped === 1 ? 'file was' : 'files were'} left out because only photos can be uploaded.` : '');
    setFinishedEvent('');
    setItems((prev) => {
      const kept = prev.filter((i) => i.status !== 'done' && i.status !== 'already');
      const seen = new Set(kept.map((i) => `${i.file.name}|${i.file.size}|${i.file.lastModified}`));
      const fresh = photos.filter((f) => !seen.has(`${f.name}|${f.size}|${f.lastModified}`));
      return [...kept, ...fresh.map((file) => ({ id: nextId++, file, status: 'ready' as Status }))];
    });
    const folder = photos[0]?.webkitRelativePath?.split('/')[0];
    if (folder) setEvent((cur) => cur || cleanEventName(folder));
  }, []);

  useEffect(() => {
    fetch('/api/upload/login').then((r) => r.json()).then((d) => setSignedIn(!!d.signedIn)).catch(() => setSignedIn(false));
    supabase.from('unique_event_names').select('event_name').then(({ data }) => {
      if (data) setEvents(data.map((e) => e.event_name).filter(Boolean));
    });
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/upload-sw.js', { scope: '/upload' }).catch(() => {});

    // Photos that arrived through the phone's Share button
    (async () => {
      if (!('caches' in window)) return;
      if (new URLSearchParams(location.search).get('shared') === 'failed') setNotice('The shared photos did not come through. Please choose them here instead.');
      const cache = await caches.open('shared-photos');
      const files: File[] = [];
      for (const req of await cache.keys()) {
        const res = await cache.match(req);
        await cache.delete(req);
        if (!res) continue;
        const blob = await res.blob();
        files.push(new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'photo.jpg'), { type: blob.type, lastModified: files.length }));
      }
      if (files.length) addFiles(files);
      if (location.search) history.replaceState(null, '', '/upload');
    })();
  }, [addFiles]);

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
    const queue = [...todo];
    const target = eventName;
    const mark = (id: number, patch: Partial<Item>) => setItems((p) => p.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    setBusy(true);
    setNotice('');
    setFinishedEvent('');
    const lock = await navigator.wakeLock?.request('screen').catch(() => null);
    let signedOut = false;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let item = queue.shift(); item && !signedOut; item = queue.shift()) {
        mark(item.id, { status: 'working', error: undefined });
        try {
          mark(item.id, { status: await sendPhoto(item.file, target) });
        } catch (e) {
          if (e instanceof SignedOut) { signedOut = true; mark(item.id, { status: 'ready' }); }
          else mark(item.id, { status: 'failed', error: e instanceof TypeError ? 'Connection problem.' : (e as Error).message });
        }
      }
    }));
    await lock?.release().catch(() => {});
    setBusy(false);
    if (signedOut) { setSignedIn(false); setNotice('Please sign in again. Your photos are still here.'); }
    else setFinishedEvent(target);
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
                  <button type="button" className="py-2 font-bold text-[#003366] underline" onClick={() => { setItems([]); setFinishedEvent(''); }}>Clear</button>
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

            {(busy || finishedEvent) && items.length > 0 && (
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
                {busy ? 'Uploading…' : finishedEvent && failed.length ? `Try ${todo.length} again` : todo.length ? `Upload ${todo.length} ${todo.length === 1 ? 'photo' : 'photos'}` : 'Upload'}
              </button>
            )}
          </>
        )}
      </main>
    </div>
  );
}

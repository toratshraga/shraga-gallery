'use client';

import { useState, useEffect, use, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import AutocompleteSearch from '@/components/AutocompleteSearch';
import Lightbox from '@/components/Lightbox';
import MultiSearchModal from '@/components/MultiSearchModal';
import { useRouter } from 'next/navigation';
import Image from 'next/image';

const PAGE_SIZE = 48;

interface Photo {
  id?: number;
  storage_path: string;
  event_name: string;
  student_ids: number[];
  rabbi_ids: number[];
  student_names?: string[];
  rabbi_names?: string[];
}

interface Props {
  searchParams: Promise<{ studentId?: string; rabbiId?: string; event?: string }>;
}

export default function GalleryPage({ searchParams }: Props) {
  const params = use(searchParams);
  const router = useRouter();
  
  const studentIds = params.studentId ? params.studentId.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)) : [];
  const rabbiIds = params.rabbiId ? params.rabbiId.split(',').map(id => parseInt(id)).filter(id => !isNaN(id)) : [];
  const currentEvent = params.event || '';

  const isParentView = studentIds.length === 1 && rabbiIds.length === 0 && !currentEvent;

  const [photos, setPhotos] = useState<Photo[]>([]);
  const [events, setEvents] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const requestId = useRef(0);
  const [selectedPhoto, setSelectedPhoto] = useState<Photo | null>(null);
  const [isMatchMakerOpen, setIsMatchMakerOpen] = useState(false);
  const [parentStudentName, setParentStudentName] = useState<string>('');

  const s3Prefix = "https://yeshiva-photos.s3.eu-west-2.amazonaws.com/";
  const observerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isParentView && studentIds[0]) {
      async function getStudentName() {
        const { data } = await supabase.from('students').select('name').eq('id', studentIds[0]).single();
        if (data) setParentStudentName(data.name);
      }
      getStudentName();
    }
  }, [isParentView, studentIds]);

  useEffect(() => {
    async function getEventNames() {
      const { data } = await supabase.from('unique_event_names').select('event_name');
      if (data) setEvents(data.map(e => e.event_name));
    }
    getEventNames();
  }, []);

  const buildQuery = (from: number, withCount: boolean) => {
    let query = supabase
      .from('gallery_display_view')
      .select('*', withCount ? { count: 'exact' } : undefined)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (studentIds.length > 0) query = query.contains('student_ids', studentIds);
    if (rabbiIds.length > 0) query = query.contains('rabbi_ids', rabbiIds);
    if (currentEvent) query = query.eq('event_name', currentEvent);
    return query;
  };

  // First page (and a fresh start whenever the filters change)
  useEffect(() => {
    const myRequest = ++requestId.current;
    async function getFirstPage() {
      setLoading(true);
      setPhotos([]);
      setHasMore(false);
      const { data, error, count } = await buildQuery(0, true);
      if (myRequest !== requestId.current) return; // a newer filter was chosen
      if (!error) {
        const rows = (data as Photo[]) || [];
        setPhotos(rows);
        setTotalCount(count ?? rows.length);
        setHasMore(rows.length === PAGE_SIZE && (count == null || rows.length < count));
      }
      setLoading(false);
    }
    getFirstPage();
  }, [params.studentId, params.rabbiId, params.event]);

  // Next pages, fetched as the user scrolls
  const loadMore = async () => {
    if (loading || loadingMore || !hasMore) return;
    const myRequest = requestId.current;
    setLoadingMore(true);
    const { data, error } = await buildQuery(photos.length, false);
    if (myRequest !== requestId.current) return;
    if (!error) {
      const rows = (data as Photo[]) || [];
      setPhotos((prev) => {
        const seen = new Set(prev.map((p) => p.storage_path));
        return [...prev, ...rows.filter((r) => !seen.has(r.storage_path))];
      });
      setHasMore(rows.length === PAGE_SIZE);
    }
    setLoadingMore(false);
  };

  useEffect(() => {
    if (loading || !hasMore) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) loadMore();
    }, { threshold: 0.1, rootMargin: '600px 0px' });
    if (observerRef.current) observer.observe(observerRef.current);
    return () => observer.disconnect();
  }, [loading, hasMore, loadingMore, photos.length]);

  const handleDownload = async (e: React.MouseEvent, photo: Photo) => {
    e.stopPropagation();
    try {
      const fullUrl = `${s3Prefix}${photo.storage_path.split('/').map(s => encodeURIComponent(s)).join('/')}`;
      let fileName = '';
      if (isParentView) {
        const studentName = parentStudentName || (photo.student_names?.[0] || 'Student');
        fileName = `${studentName} - ${photo.event_name}`;
      } else {
        const formattedRabbis = (photo.rabbi_names || []).map(name => `R-${name.split(' ')[0]}`);
        const formattedStudents = (photo.student_names || []).map(name => name.split(' ')[0]);
        const allPeople = [...formattedRabbis, ...formattedStudents];
        const peopleSlug = allPeople.length > 0 ? '-' + allPeople.slice(0, 3).join('-') : '';
        fileName = `${photo.event_name.replace(/\s+/g, '-')}${peopleSlug}`;
      }

      const finalFileName = fileName.replace(/[/\\?%*:|"<>]/g, '-').trim() + '.jpg';
      const response = await fetch(`${fullUrl}?t=${Date.now()}`);
      const blob = await response.blob();
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = finalFileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);
    } catch (err) {
      window.open(`${s3Prefix}${photo.storage_path}`, '_blank');
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 font-sans">
      {selectedPhoto && (
        <Lightbox 
          src={`${s3Prefix}${selectedPhoto.storage_path.split('/').map(s => encodeURIComponent(s)).join('/')}`} 
          eventName={selectedPhoto.event_name} 
          studentNames={selectedPhoto.student_names || []}
          rabbiNames={selectedPhoto.rabbi_names || []}
          isParentView={isParentView}
          parentStudentName={parentStudentName}
          onClose={() => setSelectedPhoto(null)} 
        />
      )}

      {isMatchMakerOpen && <MultiSearchModal onClose={() => setIsMatchMakerOpen(false)} />}

      <header className="sticky top-0 z-30 bg-white border-b-4 border-[#003366] px-4 py-4 shadow-md">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-y-4">
          <div 
            className={`flex items-center gap-3 md:gap-4 ${!isParentView ? 'cursor-pointer' : ''}`} 
            onClick={() => !isParentView && router.push('/')}
          >
            <img src="/logo.png" alt="YTS" className="h-10 md:h-16 w-auto" />
            <div className="flex flex-col">
              <h1 className="text-xs md:text-xl font-serif font-black text-[#003366] uppercase">Yeshivat Torat Shraga</h1>
              <span className="text-[8px] md:text-[11px] font-bold text-[#C5A059] uppercase mt-1">Official Photo Gallery</span>
            </div>
          </div>

          {!isParentView && (
            <div className="flex flex-1 md:flex-none items-center justify-center md:justify-end gap-2 md:gap-3 min-w-full md:min-w-0">
              <button 
                onClick={() => setIsMatchMakerOpen(true)} 
                className="bg-[#C5A059] text-white px-3 py-2 md:px-5 md:py-2 rounded text-[10px] md:text-xs font-bold shadow-md hover:brightness-110 shrink-0"
              >
                Multi-Search
              </button>
              <div className="flex gap-2 items-center flex-1 md:flex-none">
                <AutocompleteSearch table="students" placeholder="Students..." />
                <AutocompleteSearch table="rabbis" placeholder="Rabbis..." />
              </div>
            </div>
          )}
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-4 md:p-10">
        {!isParentView && (
          <div className="mb-6 md:mb-10 flex justify-end">
            <select 
              value={currentEvent} 
              onChange={(e) => {
                const url = new URL(window.location.href);
                if (e.target.value) url.searchParams.set('event', e.target.value);
                else url.searchParams.delete('event');
                router.push(url.pathname + url.search);
              }} 
              className="w-full md:w-auto bg-white border border-slate-200 text-[#003366] text-sm font-bold rounded-lg px-4 py-2 shadow-sm"
            >
              <option value="">All Events</option>
              {events.map((e) => <option key={e} value={e}>{e}</option>)}
            </select>
          </div>
        )}

        {isParentView && (
          <div className="mb-12">
            <div className="bg-[#003366] rounded-3xl py-12 md:py-32 px-6 text-center text-white shadow-2xl border-b-[12px] border-[#C5A059] relative overflow-hidden">
              <div className="relative z-10 max-w-4xl mx-auto">
                <h2 className="text-3xl md:text-7xl font-serif font-extrabold leading-tight">Wishing you a Chag Kasher V’Sameach</h2>
                <div className="w-16 md:w-20 h-1 bg-[#C5A059] mx-auto my-6 md:my-8"></div>
                <p className="text-base md:text-3xl font-light">
                  We are proud to share snapshots of <span className="font-bold text-[#C5A059]">{parentStudentName || 'Your Son'}</span> 
                </p>
                <p className="mt-4 text-white/70 italic text-xs md:text-xl">(He may be hiding in the crowd in some of the photos but he's certainly there 😉)</p>
                <div className="mt-10 md:mt-16 inline-flex items-center gap-4 bg-white/10 px-6 py-2 rounded-full border border-white/20">
                  <span className="text-xs md:text-lg font-black">{totalCount ?? photos.length} Photos</span>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6 md:gap-8">
          {photos.map((photo) => (
            <div key={photo.storage_path} onClick={() => setSelectedPhoto(photo)} className="group bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden cursor-zoom-in relative">
              <button onClick={(e) => handleDownload(e, photo)} className="absolute top-3 right-3 z-20 bg-white/90 p-2 rounded-full shadow-md md:opacity-0 group-hover:opacity-100 transition-opacity hover:bg-[#C5A059] hover:text-white">
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </button>
              <div className="aspect-[4/5] bg-slate-100 overflow-hidden relative">
                <Image
                  src={`${s3Prefix}${photo.storage_path.split('/').map(s => encodeURIComponent(s)).join('/')}`}
                  alt=""
                  fill
                  sizes="(min-width: 1280px) 25vw, (min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw"
                  quality={70}
                  className="object-cover group-hover:scale-105 transition-transform duration-700"
                  loading="lazy"
                />
              </div>
              <div className="p-4">
                <p className="text-[10px] text-[#C5A059] uppercase font-black">{photo.event_name}</p>
                {!isParentView && (
                  <div className="flex flex-wrap gap-1.5 mt-3">
                    {photo.rabbi_names?.map((name, i) => <span key={i} className="text-[9px] md:text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#003366] text-white">R- {name}</span>)}
                    {photo.student_names?.map((name, i) => <span key={i} className="text-[9px] md:text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-[#003366] border">{name}</span>)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
        {hasMore && <div ref={observerRef} className="h-20 w-full" />}
        {loadingMore && <p className="text-center text-sm text-slate-400 py-6">Loading more photos…</p>}
      </main>
      <footer className="mt-20 py-10 bg-[#003366] text-white/50 text-center text-[8px] md:text-[10px] uppercase tracking-[.4em]">Yeshivat Torat Shraga &bull; {new Date().getFullYear()}</footer>
    </div>
  );
}
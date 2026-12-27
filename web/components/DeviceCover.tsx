'use client';
import { useEffect, useRef, useState } from 'react';
import { getCurrentUser, img } from '@/lib/api';
import { getPageBlob, rememberOfflineCover, type OfflineChapter } from '@/lib/downloads';
import { Img } from './ui';

// Save from the already decoded image. An optional offline copy must never delay
// the normal Library image or require a second request through the iOS gateway.
function saveThumbnail(chapter: OfflineChapter, image: HTMLImageElement) {
  const source = image.getAttribute('src');
  if (!source || (chapter.cover && chapter.coverSource === source) || getCurrentUser() !== chapter.userId) return;
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 400 / image.naturalWidth, 600 / image.naturalHeight);
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => {
      if (blob) void rememberOfflineCover(chapter, source, blob).catch(() => {});
    }, 'image/jpeg', 0.88);
  } catch { /* The visible cover is still usable if the browser cannot export it. */ }
}

type CoverProps = { chapter: OfflineChapter; className: string };

export function DeviceCover({ chapter, online, className, eager, coverRefresh }: CoverProps & {
  online: boolean; eager?: boolean; coverRefresh?: number;
}) {
  const local = <LocalCover chapter={chapter} className={className} />;
  if (!online) return local;
  return <Img src={img.seriesThumb(chapter.seriesId)} alt="" eager={eager} instantIfReady coverRefresh={coverRefresh} className={className}
    errorFallback={local} onImageLoad={image => saveThumbnail(chapter, image)} />;
}

function LocalCover({ chapter, className }: CoverProps) {
  const [failedCover, setFailedCover] = useState<Blob>();
  const [url, setURL] = useState<string>();
  const container = useRef<HTMLSpanElement>(null);
  const { bookId, userId, cover, pages } = chapter;
  const thumbnail = cover !== failedCover ? cover : undefined;
  const page = pages?.find(p => !p.junk && !p.removed && !p.missing)?.number ?? 1;
  useEffect(() => {
    let objectURL: string | undefined;
    const controller = new AbortController();
    const show = (image?: Blob) => {
      if (!image || controller.signal.aborted || getCurrentUser() !== userId) return;
      if (objectURL) URL.revokeObjectURL(objectURL);
      objectURL = URL.createObjectURL(image);
      setURL(objectURL);
    };
    // Avoid reading a full page for every series before it scrolls into view.
    const load = () => {
      if (thumbnail?.size) { show(thumbnail); return; }
      void getPageBlob(bookId, page, userId).then(show).catch(() => {});
    };
    let observer: IntersectionObserver | undefined;
    if (!container.current || typeof IntersectionObserver === 'undefined') load();
    else {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry?.isIntersecting || controller.signal.aborted) return;
        observer?.disconnect();
        load();
      }, { rootMargin: '200px' });
      observer.observe(container.current);
    }
    return () => {
      observer?.disconnect();
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [bookId, userId, thumbnail, page, chapter.savedAt]);
  return (
    <span ref={container} className={`block shrink-0 overflow-hidden bg-ink-850 ${className}`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {url && <img src={url} alt="" className="h-full w-full object-cover"
        onError={() => { setURL(undefined); if (thumbnail?.size) setFailedCover(thumbnail); }} />}
    </span>
  );
}

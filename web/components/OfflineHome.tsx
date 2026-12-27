'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { getCurrentUser } from '@/lib/api';
import { getPageBlob, listDownloads } from '@/lib/downloads';
import { t as tr } from '@/lib/i18n';
import { offlineHomeRails, type SavedCard } from '@/lib/offlineHome';
import { AdultRevealButton, useAdultShown } from './AdultToggle';
import { Lockup } from './Brand';
import { ContinueCard } from './cards';
import { IcDownload } from './icons';
import { CARD_RAIL, ScrollRail } from './ScrollRail';
import { SectionTitle } from './ui';

function SavedArtwork({ ownerId, bookId, page }: { ownerId: string; bookId: string; page?: number }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!page) return;
    let live = true;
    let url: string | undefined;
    void getPageBlob(bookId, page, ownerId).then(blob => {
      if (!live || !blob || getCurrentUser() !== ownerId) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => {});
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [bookId, page, ownerId]);

  // Title and chapter stay usable even if artwork is missing or unreadable.
  return src
    ? <img src={src} alt="" className="absolute inset-0 h-full w-full object-cover" onError={() => setSrc(undefined)} />
    : <span className="absolute inset-0 bg-accent-soft" />;
}

function SavedRail({ title, cards, ownerId }: { title: string; cards: SavedCard[]; ownerId: string }) {
  if (!cards.length) return null;
  return (
    <section className="pt-6">
      <SectionTitle>{title}</SectionTitle>
      <ScrollRail label={title} className={`${CARD_RAIL} [&>*]:max-w-full`}>
        {cards.map(({ book, firstPage }) => (
          <ContinueCard key={book.id} book={book}
            savedArtwork={<SavedArtwork key={firstPage} ownerId={ownerId} bookId={book.id} page={firstPage} />} />
        ))}
      </ScrollRail>
    </section>
  );
}

export function OfflineHome({ ownerId, greeting }: { ownerId: string; greeting: string }) {
  const adultShown = useAdultShown();
  const [canReveal, setCanReveal] = useState(false);
  const [rails, setRails] = useState<ReturnType<typeof offlineHomeRails>>();
  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      const chapters = await listDownloads(ownerId);
      if (current !== revision || getCurrentUser() !== ownerId) return;
      setCanReveal(chapters.some(({ seriesMetadata: m }) => m?.adultHiding !== false && (m?.adultConfigured ?? m?.adult)));
      setRails(offlineHomeRails(chapters, ownerId, adultShown));
    };
    void refresh();
    window.addEventListener('pageshow', refresh);
    window.addEventListener('uchiyomi-offline-chapters-changed', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      revision++;
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('uchiyomi-offline-chapters-changed', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [ownerId, adultShown]);
  return (
    <div data-offline-home className="min-h-screen-d" aria-busy={!rails}>
      <header className="safe-top px-5 pb-3 lg:hidden">
        <Lockup className="text-2xl" markSize={36} />
      </header>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-6">
        <p className="text-sm text-fog-400 lg:text-base">{greeting}</p>
        {canReveal && <AdultRevealButton offline />}
        <Link href="/downloads/" prefetch={false} className="btn-key min-h-10">
          <IcDownload width={15} height={15} aria-hidden />{tr('Open your downloads')}
        </Link>
      </div>
      {rails && <>
        <SavedRail title={tr('Keep reading')} cards={rails.reading} ownerId={ownerId} />
        <SavedRail title={tr('Recently added')} cards={rails.added} ownerId={ownerId} />
        {!rails.reading.length && !rails.added.length && <p className="px-4 pt-8 text-fog-400">{tr('No downloads yet')}</p>}
      </>}
    </div>
  );
}
